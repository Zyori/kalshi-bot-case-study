import type { Config } from '../config.js';
import type { KalshiRestClient } from '../api/kalshi-rest.js';
import type { RiskManager } from '../risk/risk-manager.js';
import type { PriorityRateLimiter } from '../risk/rate-limiter.js';
import type { MarketRegistry } from '../bot/market-registry.js';
import type { EntrySignal } from '../strategy/entry-scanner.js';
import type { Side, Contracts, Cents } from '../api/types.js';
import { contracts as toContracts, cents as toCents, marketTicker } from '../api/types.js';
import type { SessionSnapshot, ShutdownSessionState, RecoverySessionData } from './session-types.js';
import { MarketSession } from './market-session.js';
import type { SessionTradeInfo } from './market-session.js';
import type { SessionTracker } from '../logging/session-tracker.js';
import { buildSessionTradeRecord } from '../logging/session-trade-record.js';
import { scheduleReconciliation } from '../utils/kalshi-reconcile.js';
import { recoverOpenPositionFromFills } from '../utils/recover-open-position.js';
import { rebuildSessionLedgerFromFills } from '../utils/rebuild-session-ledger.js';
import { isBotManagedTicker } from '../api/kalshi-rest.js';
import type { FillPayload } from '../api/types.js';
import type pino from 'pino';

export interface SessionManagerDeps {
  config: Config;
  logger: pino.Logger;
  rest: KalshiRestClient;
  riskManager: RiskManager;
  rateLimiter: PriorityRateLimiter;
  registry: MarketRegistry;
  sessionTracker?: SessionTracker;
}

/**
 * Single source of truth for all active sessions.
 * Owns: session lifecycle, CID routing, ownership registry, shutdown serialization.
 */
export class SessionManager {
  private readonly deps: SessionManagerDeps;
  private readonly logger: pino.Logger;

  private readonly sessions = new Map<string, MarketSession>();
  private readonly cidMap = new Map<string, { session: MarketSession; type: 'buy' | 'sell' }>();
  private readonly orderIdMap = new Map<string, { session: MarketSession; type: 'buy' | 'sell' }>();
  private readonly historicalOrderMeta = new Map<string, {
    ticker: string;
    side: Side;
    type: 'buy' | 'sell';
    sessionStartedAt: number;
    registeredAt: number;
  }>();
  private readonly recoveredUnknownTradeIds = new Set<string>();
  // Prevent re-entry on an event after a session closes — cooldown in ms
  private readonly recentlyClosedEvents = new Map<string, number>();
  private readonly EVENT_REENTRY_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
  private readonly HISTORICAL_ORDER_META_TTL_MS = 30 * 60 * 1000; // keep recent closed-session ownership for late fills
  private readonly MAX_HISTORICAL_ORDER_META = 10_000;

  constructor(deps: SessionManagerDeps) {
    this.deps = deps;
    this.logger = deps.logger.child({ component: 'session-manager' });
  }

  // --- Session Lifecycle ---

  createSession(ticker: string, side: Side, _signal: EntrySignal, positionSizeOverride?: Contracts): MarketSession | null {
    if (this.sessions.has(ticker)) {
      this.logger.warn({ ticker }, 'Session already exists for market');
      return null;
    }

    const session = new MarketSession(
      {
        config: this.deps.config,
        logger: this.deps.logger,
        rest: this.deps.rest,
        riskManager: this.deps.riskManager,
        rateLimiter: this.deps.rateLimiter,
        registry: this.deps.registry,
        registerCid: (cid, sess, type) => this.registerCid(cid, sess, type),
        registerOrderId: (oid, sess, type) => this.registerOrderId(oid, sess, type),
        unregisterCid: (cid) => this.unregisterCid(cid),
        onSessionClosed: (t) => this.handleSessionClosed(t),
        onTradeCompleted: (trade) => this.handleTradeCompleted(trade),
        onInvariantEvent: (event) => this.deps.sessionTracker?.recordInvariantEvent(event),
      },
      ticker,
      side,
      positionSizeOverride,
    );

    this.sessions.set(ticker, session);
    this.deps.riskManager.registerSession();
    session.startRepriceLoop();

    this.logger.info({ ticker, side, activeSessions: this.sessions.size, positionSize: positionSizeOverride ?? this.deps.config.risk.positionSize }, 'Session created');
    return session;
  }

  createRecoverySession(ticker: string, side: Side, quantity: number, estimatedEntryCents: number): MarketSession | null {
    const session = this.createSession(ticker, side, { entryPrice: 0, side, spreadPercent: 0, expectedNetPnl: 0 } as EntrySignal);
    if (session) {
      // CRITICAL: inject state BEFORE windDown — windDown calls checkForClose which
      // closes the session immediately if contractsHeld === 0
      session.injectRecoveryState(toContracts(quantity), toCents(estimatedEntryCents));
      this.deps.riskManager.confirmBuy(marketTicker(ticker), toCents(estimatedEntryCents * quantity));
      session.windDown();
    }
    return session;
  }

  // --- Fill / Order Routing ---

  findSessionForFill(fill: FillPayload): { session: MarketSession; type: 'buy' | 'sell' } | null {
    const cid = fill.client_order_id;
    if (cid) {
      const byCid = this.cidMap.get(cid);
      if (byCid) return byCid;
    }

    const byOrderId = this.orderIdMap.get(fill.order_id);
    if (byOrderId) return byOrderId;

    return null;
  }

  handleOrderUpdate(clientOrderId: string, orderMsg: Record<string, unknown>): void {
    const entry = this.cidMap.get(clientOrderId);
    if (entry) {
      entry.session.handleOrderUpdate(orderMsg);
    }
  }

  /** Check if an order ID belongs to any active session */
  isOwnedOrder(orderId: string): boolean {
    return this.historicalOrderMeta.has(orderId);
  }

  async handleUnknownFill(fill: FillPayload): Promise<boolean> {
    if (this.recoveredUnknownTradeIds.has(fill.trade_id)) {
      return true;
    }

    const cidMeta = fill.client_order_id ? this.historicalOrderMeta.get(fill.client_order_id) : null;
    const orderMeta = this.historicalOrderMeta.get(fill.order_id);
    const meta = cidMeta ?? orderMeta ?? null;
    if (!meta) {
      return false;
    }

    const liveSession = this.sessions.get(meta.ticker);
    if (liveSession && liveSession.startedAt === meta.sessionStartedAt) {
      if (meta.type === 'buy') liveSession.handleBuyFill(fill);
      else liveSession.handleSellFill(fill);
      return true;
    }

    this.recoveredUnknownTradeIds.add(fill.trade_id);
    if (this.recoveredUnknownTradeIds.size > 500) {
      const first = this.recoveredUnknownTradeIds.values().next().value;
      if (first !== undefined) this.recoveredUnknownTradeIds.delete(first);
    }

    if (!isBotManagedTicker(meta.ticker)) {
      return true;
    }

    try {
      const positionsResult = await this.deps.rest.getPositions();
      if (!positionsResult.ok) {
        this.logger.warn({ ticker: meta.ticker, error: positionsResult.error }, 'Unknown owned fill received but position recovery failed');
        return true;
      }

      const position = positionsResult.value.find((pos) => pos.marketTicker === meta.ticker);
      if (!position || position.quantity <= 0) {
        const recoveredTrades = await this.recoverClosedTradesFromLedger(meta.ticker, meta.side, meta.sessionStartedAt, fill.trade_id);
        this.logger.warn({ ticker: meta.ticker, tradeId: fill.trade_id, recoveredTrades }, 'Unknown owned fill received but Kalshi shows no open position');
        return true;
      }

      const recovered = await recoverOpenPositionFromFills(
        this.deps.rest,
        meta.ticker,
        position.side,
        position.quantity,
        this.logger,
      );

      const session = this.createRecoverySession(meta.ticker, position.side, position.quantity, recovered.entryPriceCents);
      if (session) {
        this.logger.warn({
          ticker: meta.ticker,
          side: position.side,
          quantity: position.quantity,
          entryPrice: recovered.entryPriceCents,
          method: recovered.method,
          tradeId: fill.trade_id,
        }, 'Recovered position immediately from unknown owned fill');
      }
      return true;
    } catch (err) {
      this.logger.error({ err, ticker: meta.ticker, tradeId: fill.trade_id }, 'Unknown owned fill recovery crashed');
      return true;
    }
  }

  // --- Query ---

  getSession(ticker: string): MarketSession | null {
    return this.sessions.get(ticker) ?? null;
  }

  hasSessionOnMarket(ticker: string): boolean {
    return this.sessions.has(ticker);
  }

  hasSessionOnEvent(eventTicker: string): boolean {
    const { registry } = this.deps;
    for (const [ticker] of this.sessions) {
      if (registry.marketToEvent.get(ticker) === eventTicker) return true;
    }
    // Also block if a session on this event closed recently
    const closedAt = this.recentlyClosedEvents.get(eventTicker);
    if (closedAt && Date.now() - closedAt < this.EVENT_REENTRY_COOLDOWN_MS) return true;
    return false;
  }

  activeCount(): number {
    return this.sessions.size;
  }

  // --- Wind Down / Emergency ---

  windDownSession(ticker: string): void {
    const session = this.sessions.get(ticker);
    if (!session) return;
    session.windDown();
    this.logger.info({ ticker }, 'Session wind-down requested');
  }

  windDownAll(): void {
    for (const [ticker, session] of this.sessions) {
      if (session.getState() === 'active') {
        session.windDown();
        this.logger.info({ ticker }, 'Wind down all — session winding down');
      }
    }
  }

  async emergencyExitSession(ticker: string): Promise<void> {
    const session = this.sessions.get(ticker);
    if (!session) return;
    await session.emergencyExit();
    this.logger.warn({ ticker }, 'Session emergency exit triggered');
  }

  async emergencyExitAll(): Promise<void> {
    this.logger.fatal({ count: this.sessions.size }, 'Emergency exit ALL sessions');
    const promises: Promise<void>[] = [];
    for (const [, session] of this.sessions) {
      promises.push(session.emergencyExit());
    }
    await Promise.allSettled(promises);
  }

  // --- Shutdown Serialization ---

  serializeForShutdown(): RecoverySessionData {
    const sessions: ShutdownSessionState[] = [];
    for (const [, session] of this.sessions) {
      const snap = session.getSnapshot();
      if (snap.pnl.contractsHeld > 0 || snap.activeSells.length > 0) {
        sessions.push({
          ticker: snap.ticker,
          side: snap.side,
          state: snap.state,
          contractsHeld: snap.pnl.contractsHeld,
          weightedAvgEntryCents: snap.pnl.weightedAvgEntryCents,
          startedAt: snap.startedAt,
          pnl: snap.pnl,
        });
      }
    }
    return { sessions, savedAt: new Date().toISOString() };
  }

  /** Are all sessions fully closed (no contracts held, no open orders)? */
  allSessionsDrained(): boolean {
    for (const [, session] of this.sessions) {
      const snap = session.getSnapshot();
      if (snap.pnl.contractsHeld > 0 || snap.activeBuys.length > 0 || snap.activeSells.length > 0) {
        return false;
      }
    }
    return true;
  }

  /** Iterate all active sessions — used by position audit for bidirectional sync */
  getActiveSessions(): Map<string, MarketSession> {
    return this.sessions;
  }

  // --- Dashboard ---

  getAllSnapshots(): SessionSnapshot[] {
    const snapshots: SessionSnapshot[] = [];
    for (const [, session] of this.sessions) {
      snapshots.push(session.getSnapshot());
    }
    return snapshots;
  }

  getSummary(): { activeSessions: number; totalSessionPnlCents: number; totalContractsHeld: number } {
    let totalPnl = 0;
    let totalHeld = 0;
    for (const [, session] of this.sessions) {
      const snap = session.getSnapshot();
      totalPnl += snap.pnl.realizedPnlCents + snap.pnl.unrealizedPnlCents;
      totalHeld += snap.pnl.contractsHeld;
    }
    return { activeSessions: this.sessions.size, totalSessionPnlCents: Math.round(totalPnl), totalContractsHeld: totalHeld };
  }

  // --- CID Registration (called by MarketSession) ---

  private registerCid(cid: string, session: MarketSession, type: 'buy' | 'sell'): void {
    this.cidMap.set(cid, { session, type });
    this.setHistoricalOrderMeta(cid, session, type);
  }

  private registerOrderId(orderId: string, session: MarketSession, type: 'buy' | 'sell'): void {
    this.orderIdMap.set(orderId, { session, type });
    this.setHistoricalOrderMeta(orderId, session, type);
  }

  private unregisterCid(cid: string): void {
    this.cidMap.delete(cid);
    // Keep in ownedOrderIds — ownership persists for shutdown safety
  }

  // --- Internal ---

  private handleTradeCompleted(trade: SessionTradeInfo): void {
    const tracker = this.deps.sessionTracker;
    if (!tracker) return;

    const closedAt = trade.closedAt ?? new Date().toISOString();
    tracker.recordTrade(buildSessionTradeRecord({
      market: trade.ticker,
      eventTicker: this.deps.registry.marketToEvent.get(trade.ticker) ?? null,
      side: trade.side,
      entryPrice: trade.entryPrice,
      exitPrice: trade.exitPrice,
      exitType: trade.exitType,
      estimatedPnlCents: trade.netPnlCents,
      contracts: trade.contracts,
      startedAtMs: new Date(closedAt).getTime() - trade.holdTimeMs,
      closedAt,
      kalshiOrderIds: trade.kalshiOrderIds,
      exchangeTradeId: trade.exchangeTradeId,
    }));

    // NOTE: reconciliation is NOT scheduled here. It fires once at session close
    // (handleSessionClosed) with the full session's order IDs, preventing the bug
    // where per-fill reconciliation matched ALL session fills against each partial trade.
  }

  private async recoverClosedTradesFromLedger(
    ticker: string,
    side: Side,
    sessionStartedAt: number,
    triggerTradeId: string,
  ): Promise<number> {
    const tracker = this.deps.sessionTracker;
    const fillsResult = await this.deps.rest.getRichFillsForMarket(ticker, Math.floor((sessionStartedAt - 1_000) / 1_000));
    if (!fillsResult.ok) {
      this.logger.warn({ ticker, error: fillsResult.error, triggerTradeId }, 'Failed to fetch rich fills for closed-trade recovery');
      return 0;
    }

    const rebuilt = rebuildSessionLedgerFromFills(
      fillsResult.value,
      side,
      sessionStartedAt,
      this.deps.config.risk.positionSize,
    );
    if (rebuilt.sellTrades.length === 0) {
      return 0;
    }

    const knownTradeIds = new Set(
      tracker?.getTrades()
        .filter((trade) => trade.market === ticker)
        .map((trade) => trade.exchangeTradeId)
        .filter((tradeId): tradeId is string => Boolean(tradeId))
      ?? [],
    );
    const recoveredOrderIds = [...new Set(fillsResult.value.map((f) => f.orderId).filter(Boolean))];
    let recorded = 0;

    for (const trade of rebuilt.sellTrades) {
      const shouldRecord = tracker
        ? !knownTradeIds.has(trade.tradeId)
        : trade.tradeId === triggerTradeId;
      if (!shouldRecord) continue;

      if (tracker) {
        tracker.recordTrade(buildSessionTradeRecord({
          market: ticker,
          eventTicker: this.deps.registry.marketToEvent.get(ticker) ?? null,
          side,
          entryPrice: trade.entryPrice,
          exitPrice: trade.exitPrice,
          exitType: trade.exitType,
          estimatedPnlCents: trade.netPnlCents,
          actualPnlCents: trade.netPnlCents,
          actualFeeCents: trade.feeCents,
          actualContracts: trade.contracts,
          contracts: trade.contracts,
          startedAtMs: sessionStartedAt,
          closedAt: trade.closedAt,
          kalshiOrderIds: recoveredOrderIds,
          exchangeTradeId: trade.tradeId,
        }));
      }

      this.deps.riskManager.recordSell(
        marketTicker(ticker),
        toCents(trade.entryPrice * trade.contracts),
        toCents(trade.netPnlCents),
      );
      recorded++;
    }

    return recorded;
  }

  private handleSessionClosed(ticker: string): void {
    const session = this.sessions.get(ticker);
    if (!session) return;

    // Schedule reconciliation for the entire session (once, with all order IDs)
    const snap = session.getSnapshot();
    const tracker = this.deps.sessionTracker;
    if (tracker && snap.pnl.totalContractsSold > 0) {
      const kalshiOrderIds = session.getKalshiOrderIds();
      const totalContracts = Math.max(snap.pnl.totalContractsBought, snap.pnl.totalContractsSold);
      const enteredAt = new Date(snap.startedAt).toISOString();
      const closedAt = new Date().toISOString();
      const trades = tracker.getTrades();

      const hasSessionTrade = trades.some((trade) => {
        if (trade.market !== ticker) return false;
        const tradeEnteredAt = new Date(trade.enteredAt).getTime();
        if (tradeEnteredAt >= snap.startedAt - 5_000) return true;

        const tradeOrderIds = trade.kalshiOrderIds ?? [];
        return tradeOrderIds.some((oid) => kalshiOrderIds.includes(oid));
      });

      if (!hasSessionTrade) {
        const avgEntryPrice = snap.pnl.totalContractsBought > 0
          ? Math.round(snap.pnl.totalBuyCostCents / snap.pnl.totalContractsBought)
          : Math.round(snap.pnl.weightedAvgEntryCents);
        const avgExitPrice = snap.pnl.totalContractsSold > 0
          ? Math.round(snap.pnl.totalSellRevenueCents / snap.pnl.totalContractsSold)
          : avgEntryPrice;

        tracker.recordTrade(buildSessionTradeRecord({
          market: ticker,
          eventTicker: this.deps.registry.marketToEvent.get(ticker) ?? null,
          side: snap.side,
          entryPrice: avgEntryPrice,
          exitPrice: avgExitPrice,
          exitType: 'maker',
          estimatedPnlCents: Math.round(snap.pnl.realizedPnlCents),
          contracts: totalContracts,
          startedAtMs: snap.startedAt,
          closedAt,
          kalshiOrderIds,
        }));
      }

      // Find the LAST trade recorded for this market — reconciliation result goes there
      const lastTrade = [...trades].reverse().find(t => t.market === ticker);
      const lastClosedAt = lastTrade?.closedAt ?? closedAt;

      scheduleReconciliation(
        this.deps.rest, tracker, ticker, snap.side as 'yes' | 'no',
        enteredAt, lastClosedAt,
        this.logger,
        0,
        kalshiOrderIds,
        totalContracts,
      );
    }

    for (const [cid, entry] of this.cidMap) {
      if (entry.session === session) {
        this.cidMap.delete(cid);
      }
    }
    for (const [oid, entry] of this.orderIdMap) {
      if (entry.session === session) {
        this.orderIdMap.delete(oid);
      }
    }

    // Record event cooldown to prevent re-entry on same event
    const eventTicker = this.deps.registry.marketToEvent.get(ticker);
    if (eventTicker) {
      this.recentlyClosedEvents.set(eventTicker, Date.now());
    }

    this.sessions.delete(ticker);
    this.pruneHistoricalOrderMeta();
    this.deps.riskManager.unregisterSession();
    this.logger.info({ ticker, remaining: this.sessions.size }, 'Session closed and unregistered');
  }

  private setHistoricalOrderMeta(key: string, session: MarketSession, type: 'buy' | 'sell'): void {
    this.historicalOrderMeta.set(key, {
      ticker: session.ticker,
      side: session.side,
      type,
      sessionStartedAt: session.startedAt,
      registeredAt: Date.now(),
    });
    this.pruneHistoricalOrderMeta();
  }

  private pruneHistoricalOrderMeta(): void {
    const now = Date.now();

    for (const [key, meta] of this.historicalOrderMeta) {
      const liveSession = this.sessions.get(meta.ticker);
      const isLiveSession = Boolean(liveSession && liveSession.startedAt === meta.sessionStartedAt);
      if (!isLiveSession && now - meta.registeredAt > this.HISTORICAL_ORDER_META_TTL_MS) {
        this.historicalOrderMeta.delete(key);
      }
    }

    if (this.historicalOrderMeta.size <= this.MAX_HISTORICAL_ORDER_META) {
      return;
    }

    const entries = [...this.historicalOrderMeta.entries()].sort((a, b) => a[1].registeredAt - b[1].registeredAt);
    for (const [key, meta] of entries) {
      if (this.historicalOrderMeta.size <= this.MAX_HISTORICAL_ORDER_META) break;
      const liveSession = this.sessions.get(meta.ticker);
      const isLiveSession = Boolean(liveSession && liveSession.startedAt === meta.sessionStartedAt);
      if (!isLiveSession) {
        this.historicalOrderMeta.delete(key);
      }
    }

    if (this.historicalOrderMeta.size > this.MAX_HISTORICAL_ORDER_META) {
      const remaining = [...this.historicalOrderMeta.entries()].sort((a, b) => a[1].registeredAt - b[1].registeredAt);
      for (const [key] of remaining) {
        if (this.historicalOrderMeta.size <= this.MAX_HISTORICAL_ORDER_META) break;
        this.historicalOrderMeta.delete(key);
      }
      this.logger.warn({ size: this.historicalOrderMeta.size }, 'Pruned active historical order ownership metadata to enforce cap');
    }
  }
}
