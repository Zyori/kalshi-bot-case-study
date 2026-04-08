import type { KalshiRestClient, RichFill } from '../api/kalshi-rest.js';
import type { SessionTracker } from '../logging/session-tracker.js';
import { recomputeSummaryStats } from '../logging/session-tracker.js';
import {
  applyGroupedKalshiReconciliation,
  applyTradeKalshiReconciliation,
} from '../logging/trade-reconciliation.js';
import type pino from 'pino';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ReconcileResult {
  kalshiPnlCents: number;
  kalshiFeesCents: number;
  kalshiContracts: number;
  buyFills: number;
  sellFills: number;
}

interface SummaryTradeLike {
  market: string;
  closedAt: string;
  enteredAt: string;
  contracts: number;
  netPnlCents: number;
  side: 'yes' | 'no';
  kalshiPnlCents?: number;
  kalshiOrderIds?: string[];
  estimatedPnlCents?: number;
  kalshiFeesCents?: number;
  kalshiContracts?: number;
  needsManualReconciliation?: boolean;
}

function normalizeOrderKey(orderIds?: string[]): string | null {
  if (!orderIds || orderIds.length === 0) return null;
  return [...new Set(orderIds)].sort().join(',');
}

function selectTradeGroup<T extends SummaryTradeLike>(
  trades: T[],
  market: string,
  kalshiOrderIds?: string[],
  closedAt?: string,
): T[] {
  const marketTrades = trades.filter((trade) => trade.market === market && trade.kalshiPnlCents == null);
  if (marketTrades.length <= 1) return marketTrades;

  const orderKey = normalizeOrderKey(kalshiOrderIds);
  if (orderKey) {
    const grouped = marketTrades.filter((trade) => normalizeOrderKey(trade.kalshiOrderIds) === orderKey);
    if (grouped.length > 0) return grouped;
  }

  if (closedAt) {
    const target = new Date(closedAt).getTime();
    const nearby = marketTrades.filter((trade) => Math.abs(new Date(trade.closedAt).getTime() - target) <= 60_000);
    if (nearby.length > 0) return nearby;
  }

  return marketTrades;
}

/**
 * Fetch actual fills from Kalshi for a specific trade and compute real PnL.
 *
 * Kalshi's fill API is the source of truth. Matching strategy (in priority order):
 *   1. Order ID matching — direct match on tracked order IDs
 *   2. Exit-anchored matching — find exit fills near closedAt, then match
 *      most recent entry fills (same side) with matching contract count.
 *      Safe for multiple trades per market: each trade has a unique closedAt.
 *
 * Kalshi fill semantics:
 * - All fills report yesPrice regardless of which side you're on
 * - For YES positions: buy YES = entry, sell YES = exit
 * - For NO positions: buy NO = entry (side='no'), sell YES = exit (closing NO)
 * - Cost for YES buy = yesPrice; cost for NO buy = 100 - yesPrice
 * - Revenue for YES sell = yesPrice; revenue for NO exit (sell YES) = 100 - yesPrice
 */
export async function reconcileTradeWithKalshi(
  rest: KalshiRestClient,
  market: string,
  side: 'yes' | 'no',
  entryTimestamp: string,
  exitTimestamp: string,
  logger: pino.Logger,
  kalshiOrderIds?: string[],
  expectedContracts?: number,
): Promise<ReconcileResult | null> {
  const result = await rest.getRichFillsForMarket(market);
  if (!result.ok) {
    logger.warn({ market, error: result.error }, 'Failed to fetch fills for reconciliation');
    return null;
  }

  const fills = result.value;
  if (fills.length === 0) {
    logger.debug({ market }, 'No fills found for reconciliation');
    return null;
  }

  // --- Strategy 1: Order ID matching (preferred) ---
  let matchedFills: typeof fills = [];
  const orderIdSet = kalshiOrderIds?.length ? new Set(kalshiOrderIds) : null;
  if (orderIdSet) {
    const oidFills = fills.filter(f => orderIdSet.has(f.orderId));
    // Only use order ID matching if we found BOTH entry and exit fills.
    // Recovered positions have synthetic entry order IDs that won't match —
    // partial matches (only exits) would cause us to skip the fallback strategy.
    const hasEntries = oidFills.some(f => f.action === 'buy' && f.side === side);
    const hasExits = oidFills.some(f => f.action === 'sell');
    if (hasEntries && hasExits) {
      matchedFills = oidFills;
    }
    logger.debug({ market, orderIds: kalshiOrderIds, matched: oidFills.length, usable: matchedFills.length }, 'Reconciling by order ID');
  }

  // --- Strategy 2: Contract-count matching anchored on closedAt ---
  // 1. Find the last sell fill at closedAt (±5s) — this is our anchor.
  // 2. Collect ALL sell fills that are part of this trade by walking backwards
  //    from the anchor. Sell fills for the same trade may span many minutes
  //    (partial fills as exit order gets filled in chunks).
  // 3. Once we have the sell fills (and their total quantity), find the most
  //    recent entry fills (buy on our side) that sum to expectedContracts.
  //
  // Safe for multiple trades per market: each trade has a unique closedAt,
  // and we use contract count to avoid over-counting.
  if (matchedFills.length === 0) {
    const exitMs = new Date(exitTimestamp).getTime();
    const targetQty = expectedContracts ?? 0;

    // Find the sell fill closest to closedAt — this is our anchor point
    const allSells = fills
      .filter(f => f.action === 'sell')
      .map(f => ({ ...f, _dist: Math.abs(new Date(f.createdTime).getTime() - exitMs) }))
      .sort((a, b) => a._dist - b._dist);

    const anchor = allSells[0];
    if (anchor && targetQty > 0) {
      // Collect sell fills for this trade: start with anchor, expand backwards
      // through earlier sells until we reach targetQty contracts.
      // Sort sells newest-first so we collect from anchor backwards.
      const sellsByTime = fills
        .filter(f => f.action === 'sell')
        .sort((a, b) => new Date(b.createdTime).getTime() - new Date(a.createdTime).getTime());

      const exitFills: typeof fills = [];
      let exitRemaining = targetQty;
      // Start with the anchor sell, then collect earlier sells
      const anchorTime = new Date(anchor.createdTime).getTime();
      for (const sell of sellsByTime) {
        if (exitRemaining <= 0) break;
        const sellTime = new Date(sell.createdTime).getTime();
        // Only include sells at or before the anchor (this trade's sells)
        if (sellTime <= anchorTime + 1_000) {
          exitFills.push(sell);
          exitRemaining -= sell.count;
        }
      }

      const exitQty = exitFills.reduce((sum, f) => sum + f.count, 0);

      // Find entry fills: buy on our side, before earliest exit, newest-first
      // Take fills summing to targetQty
      const earliestExit = Math.min(...exitFills.map(f => new Date(f.createdTime).getTime()));
      const candidateEntries = fills
        .filter(f => f.action === 'buy' && f.side === side)
        .filter(f => new Date(f.createdTime).getTime() <= earliestExit + 1_000)
        .sort((a, b) => new Date(b.createdTime).getTime() - new Date(a.createdTime).getTime());

      const entryFills: typeof fills = [];
      let entryRemaining = targetQty;
      for (const fill of candidateEntries) {
        if (entryRemaining <= 0) break;
        entryFills.push(fill);
        entryRemaining -= fill.count;
      }

      if (entryFills.length > 0 && entryRemaining <= 0 && exitQty >= targetQty) {
        matchedFills = [...entryFills, ...exitFills];
        logger.debug({
          market, exitFills: exitFills.length, entryFills: entryFills.length,
          targetQty, exitQty, method: 'contract-count-anchored',
        }, 'Matched fills via contract-count-anchored strategy');
      }
    }

    // Last resort: broad window (entryTimestamp to closedAt with ±5s)
    if (matchedFills.length === 0) {
      const entryMs = new Date(entryTimestamp).getTime();
      matchedFills = fills.filter(f => {
        const ts = new Date(f.createdTime).getTime();
        return ts >= entryMs - 5_000 && ts <= exitMs + 5_000;
      });
    }
  }

  if (matchedFills.length === 0) {
    logger.debug({ market, side, totalFills: fills.length }, 'No fills matched any strategy');
    return null;
  }

  // Entry fills: buys on our side
  const entryFills = matchedFills.filter(f => f.action === 'buy' && f.side === side);
  // Exit fills: sells (may be opposite side for NO positions)
  const exitFills = matchedFills.filter(f => f.action === 'sell');

  if (entryFills.length === 0) {
    logger.debug({ market, side, matchedFills: matchedFills.length }, 'No entry fills in matched set');
    return null;
  }

  // If we have entry fills but no exit fills, the data is incomplete — don't record bogus loss
  if (exitFills.length === 0) {
    logger.debug({ market, side, entryFills: entryFills.length }, 'Entry fills found but no exit fills — incomplete, will retry');
    return null;
  }

  // Cost basis
  let totalCostCents = 0;
  let totalBuyContracts = 0;
  for (const fill of entryFills) {
    const price = side === 'yes' ? fill.yesPrice : (100 - fill.yesPrice);
    totalCostCents += price * fill.count;
    totalBuyContracts += fill.count;
  }

  // Revenue from exits
  let totalRevenueCents = 0;
  let totalSellContracts = 0;
  let totalFeesCents = 0;
  for (const fill of exitFills) {
    const price = side === 'yes' ? fill.yesPrice : (100 - fill.yesPrice);
    totalRevenueCents += price * fill.count;
    totalSellContracts += fill.count;
    totalFeesCents += fill.feeCostCents;
  }

  for (const fill of entryFills) {
    totalFeesCents += fill.feeCostCents;
  }

  const kalshiPnlCents = totalRevenueCents - totalCostCents - totalFeesCents;

  return {
    kalshiPnlCents,
    kalshiFeesCents: totalFeesCents,
    kalshiContracts: Math.max(totalBuyContracts, totalSellContracts),
    buyFills: entryFills.length,
    sellFills: exitFills.length,
  };
}

/**
 * Schedule a deferred reconciliation after an exit fill.
 * Retries on increasing delays if Kalshi hasn't posted the fill yet.
 */
const RECONCILE_DELAYS = [3_000, 10_000, 30_000, 60_000, 120_000];

export function scheduleReconciliation(
  rest: KalshiRestClient,
  sessionTracker: SessionTracker,
  market: string,
  side: 'yes' | 'no',
  entryTimestamp: string,
  closedAt: string,
  logger: pino.Logger,
  attempt = 0,
  kalshiOrderIds?: string[],
  expectedContracts?: number,
): void {
  const delay = RECONCILE_DELAYS[attempt] ?? RECONCILE_DELAYS[RECONCILE_DELAYS.length - 1];

  setTimeout(async () => {
    try {
      const result = await reconcileTradeWithKalshi(rest, market, side, entryTimestamp, closedAt, logger, kalshiOrderIds, expectedContracts);

      if (!result) {
        if (attempt < RECONCILE_DELAYS.length - 1) {
          logger.debug({ market, attempt: attempt + 1 }, 'Reconciliation found no fills, retrying');
          scheduleReconciliation(rest, sessionTracker, market, side, entryTimestamp, closedAt, logger, attempt + 1, kalshiOrderIds, expectedContracts);
        } else {
          logger.warn({ market, attempts: attempt + 1 }, 'Reconciliation gave up — no fills found after all retries');
        }
        return;
      }

      // Session-level reconciliation: distribute PnL across all trades for this market
      const trades = sessionTracker.getTrades();
      const unreconciledForMarket = selectTradeGroup(trades, market, kalshiOrderIds, closedAt);
      const totalEstimated = unreconciledForMarket.reduce((s, t) => s + t.netPnlCents, 0);

      if (unreconciledForMarket.length > 1) {
        // Multiple per-fill trades — use session-level reconciliation
        sessionTracker.reconcileTradeGroup(
          unreconciledForMarket,
          market,
          closedAt,
          result.kalshiPnlCents,
          result.kalshiFeesCents,
          result.kalshiContracts,
        );
      } else {
        // Single trade — use direct update
        sessionTracker.updateTradeKalshiPnl(
          market, closedAt,
          result.kalshiPnlCents, result.kalshiFeesCents, result.kalshiContracts,
        );
      }

      const drift = result.kalshiPnlCents - totalEstimated;
      logger.info({
        market,
        kalshiPnl: result.kalshiPnlCents,
        estimatedPnl: totalEstimated,
        drift,
        kalshiFees: result.kalshiFeesCents,
        kalshiContracts: result.kalshiContracts,
        fills: `${result.buyFills}buy/${result.sellFills}sell`,
        tradesReconciled: unreconciledForMarket.length,
        attempt: attempt + 1,
      }, drift !== 0
        ? `Kalshi reconciled — drift ${drift >= 0 ? '+' : ''}${drift}c`
        : 'Kalshi reconciled — matches estimate');
    } catch (e) {
      if (attempt < RECONCILE_DELAYS.length - 1) {
        logger.debug({ market, attempt: attempt + 1, err: e }, 'Reconciliation error, retrying');
        scheduleReconciliation(rest, sessionTracker, market, side, entryTimestamp, closedAt, logger, attempt + 1, kalshiOrderIds, expectedContracts);
      } else {
        logger.warn({ market, attempts: attempt + 1, err: e }, 'Kalshi reconciliation failed after all retries');
      }
    }
  }, delay);
}

/**
 * On startup, find the most recent session summary and retry reconciliation
 * for any trades that are still using fee-model estimates (no kalshiPnlCents).
 * This catches trades where the 60s retry window expired before Kalshi posted fills.
 */
export async function reconcilePreviousSession(
  rest: KalshiRestClient,
  logger: pino.Logger,
  sessionDir = 'sessions',
): Promise<{ reconciled: number; failed: number; total: number }> {
  // Find most recent summary with trades
  const files = readdirSync(sessionDir)
    .filter(f => f.endsWith('_summary.json'))
    .sort()
    .reverse();

  let summaryFile: string | null = null;
  let summary: any = null;
  for (const f of files) {
    const path = join(sessionDir, f);
    const data = JSON.parse(readFileSync(path, 'utf-8'));
    if (data.trades && data.trades.length > 0) {
      summaryFile = path;
      summary = data;
      break;
    }
  }

  if (!summary || !summaryFile) {
    return { reconciled: 0, failed: 0, total: 0 };
  }

  const unreconciled = summary.trades.filter((t: any) => t.kalshiPnlCents == null);
  if (unreconciled.length === 0) {
    logger.info({ session: summary.sessionId, trades: summary.trades.length }, 'Previous session fully reconciled');
    return { reconciled: 0, failed: 0, total: summary.trades.length };
  }

  logger.info({
    session: summary.sessionId,
    unreconciled: unreconciled.length,
    total: summary.trades.length,
  }, 'Previous session has unreconciled trades — retrying');

  let reconciled = 0;
  let failed = 0;
  let modified = false;

  const pending = new Set<SummaryTradeLike & Record<string, any>>(unreconciled);
  while (pending.size > 0) {
    const trade = pending.values().next().value as (SummaryTradeLike & Record<string, any>) | undefined;
    if (!trade) break;

    const group = selectTradeGroup(summary.trades as Array<SummaryTradeLike & Record<string, any>>, trade.market, trade.kalshiOrderIds, trade.closedAt);
    for (const member of group) pending.delete(member);

    const enteredAt = [...group].sort((a, b) => new Date(a.enteredAt).getTime() - new Date(b.enteredAt).getTime())[0]?.enteredAt ?? trade.enteredAt;
    const groupClosedAt = [...group].sort((a, b) => new Date(b.closedAt).getTime() - new Date(a.closedAt).getTime())[0]?.closedAt ?? trade.closedAt;
    const mergedOrderIds = [...new Set(group.flatMap((item: any) => item.kalshiOrderIds ?? []))];
    const expectedContracts = group.reduce((sum: number, item: any) => sum + item.contracts, 0);

    const result = await reconcileTradeWithKalshi(
      rest,
      trade.market,
      trade.side,
      enteredAt,
      groupClosedAt,
      logger,
      mergedOrderIds.length > 0 ? mergedOrderIds : trade.kalshiOrderIds,
      expectedContracts || trade.contracts,
    );

    if (result) {
      modified = true;
      if (group.length > 1) {
        const totalEstimated = applyGroupedKalshiReconciliation(group, {
          kalshiPnlCents: result.kalshiPnlCents,
          kalshiFeesCents: result.kalshiFeesCents,
          kalshiContracts: result.kalshiContracts,
        });
        for (const member of group) {
          reconciled++;
        }
        logger.info({
          market: trade.market,
          trades: group.length,
          actual: result.kalshiPnlCents,
          estimated: totalEstimated,
          drift: result.kalshiPnlCents - totalEstimated,
        }, 'Startup reconciliation: fixed grouped trades');
      } else {
        const estimated = applyTradeKalshiReconciliation(trade, {
          kalshiPnlCents: result.kalshiPnlCents,
          kalshiFeesCents: result.kalshiFeesCents,
          kalshiContracts: result.kalshiContracts,
        });
        reconciled++;
        logger.info({
          market: trade.market,
          estimated,
          actual: result.kalshiPnlCents,
          drift: result.kalshiPnlCents - estimated,
        }, 'Startup reconciliation: fixed trade');
      }
    } else {
      for (const member of group) {
        member.needsManualReconciliation = true;
        failed++;
      }
      modified = true;
      logger.warn({ market: trade.market, trades: group.length, estimatedPnl: group.reduce((sum: number, item: any) => sum + item.netPnlCents, 0) }, 'Startup reconciliation: still no fills — flagged for manual fix');
    }
  }

  // Rewrite summary with corrected data
  if (modified) {
    recomputeSummaryStats(summary);

    writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + '\n');
    logger.info({
      session: summary.sessionId,
      reconciled,
      failed,
      newNetPnl: summary.stats.netPnlCents,
    }, 'Previous session summary updated with reconciled PnL');
  }

  return { reconciled, failed, total: summary.trades.length };
}
