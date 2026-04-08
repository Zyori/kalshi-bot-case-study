import type { Config } from '../config.js';
import type { RiskManager } from '../risk/risk-manager.js';
import type { KalshiRestClient } from '../api/kalshi-rest.js';
import { isBotManagedTicker } from '../api/kalshi-rest.js';
import type { KalshiWsClient } from '../api/kalshi-ws.js';
import type { MarketRegistry } from './market-registry.js';
import type { Scanner } from './scanner.js';
import type { SessionTracker } from '../logging/session-tracker.js';
import { buildSessionTradeRecord } from '../logging/session-trade-record.js';
import type { SessionManager } from '../session/session-manager.js';
import { EspnGameClock } from '../api/espn-game-clock.js';
import { reconcilePreviousSession } from '../utils/kalshi-reconcile.js';
import { startDashboardServer } from '../api/dashboard-server.js';
import { setupWsRouter } from './ws-router.js';
import {
  assessStartupPreflight,
  createStartupPreflightStatus,
  type StartupPreflightAssessment,
  type StartupPreflightStatus,
} from './startup-preflight.js';
import { recoverOpenPositionFromFills } from '../utils/recover-open-position.js';
import { rebuildSessionLedgerFromFills } from '../utils/rebuild-session-ledger.js';
import {
  cents,
  contracts,
  orderId,
  marketTicker,
  type Cents,
} from '../api/types.js';
import { writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import type pino from 'pino';

export interface StartupDeps {
  config: Config;
  logger: pino.Logger;
  sessionManager: SessionManager;
  riskManager: RiskManager;
  rest: KalshiRestClient;
  ws: KalshiWsClient;
  registry: MarketRegistry;
  scanner: Scanner;
  sessionTracker: SessionTracker;
  espnClock: EspnGameClock;
}

/**
 * Startup, recovery, and shutdown logic.
 * V5: session-first — no orchestrator, no seller, no auditor.
 */
export class Startup {
  private readonly deps: StartupDeps;
  private marketPollInterval: ReturnType<typeof setInterval> | null = null;
  private balancePollInterval: ReturnType<typeof setInterval> | null = null;
  private positionAuditInterval: ReturnType<typeof setInterval> | null = null;
  private gracefulShutdownRequested = false;
  private startupPreflight: StartupPreflightStatus = createStartupPreflightStatus();

  constructor(deps: StartupDeps) {
    this.deps = deps;
  }

  isShuttingDown(): boolean {
    return this.gracefulShutdownRequested;
  }

  getStartupPreflight(): { status: StartupPreflightStatus; assessment: StartupPreflightAssessment } {
    return {
      status: { ...this.startupPreflight },
      assessment: assessStartupPreflight(this.startupPreflight),
    };
  }

  private persistStartupPreflight(): void {
    try {
      writeFileSync(
        'sessions/last_startup_check.json',
        JSON.stringify(this.getStartupPreflight(), null, 2) + '\n',
      );
    } catch {
      /* best effort */
    }
  }

  // --- Market Discovery ---

  async discoverMarkets(): Promise<void> {
    const { rest, ws, registry, logger } = this.deps;

    logger.info('Discovering active markets');
    const result = await rest.getActiveMarkets();
    if (!result.ok) {
      logger.error({ error: result.error }, 'Failed to discover markets');
      return;
    }

    const markets = result.value;
    const tickers = markets.map((m) => m.ticker as string);

    for (const m of markets) {
      const tickerStr = m.ticker as string;
      registry.marketExpirations.set(tickerStr, m.expirationTime);
      registry.marketCloseTimes.set(tickerStr, m.closeTime);
      registry.marketToEvent.set(tickerStr, m.eventTicker);
      if (tickerStr.includes('TOTAL') || m.title.toLowerCase().includes('total') || m.title.toLowerCase().includes('over')) {
        registry.totalsMarkets.add(tickerStr);
      }
      registry.eventMarketCount.set(m.eventTicker, (registry.eventMarketCount.get(m.eventTicker) ?? 0) + 1);
    }

    logger.info({ count: tickers.length }, 'Found active markets');

    if (tickers.length > 0) {
      ws.subscribe('orderbook_delta', tickers);
    }

    ws.subscribe('fill', []);
    ws.subscribe('user_orders', []);
  }

  // --- Startup ---

  async startup(): Promise<void> {
    const { config, logger, rest, ws, sessionManager, riskManager, registry, scanner, sessionTracker, espnClock } = this.deps;

    logger.info({ environment: config.environment }, 'Bot starting');

    // Check balance
    const balanceResult = await rest.getBalance();
    if (balanceResult.ok) {
      logger.info({ balanceCents: balanceResult.value.balanceCents }, 'Current balance');
      sessionTracker.setStartingBalance(balanceResult.value.balanceCents);
      riskManager.setStartingBalance(balanceResult.value.balanceCents);
      this.startupPreflight.balanceOk = true;
      this.startupPreflight.balanceCents = balanceResult.value.balanceCents;
    } else {
      logger.error({ error: balanceResult.error }, 'Failed to get balance');
    }

    // Previous session reconciliation sweep
    try {
      const prevResult = await reconcilePreviousSession(rest, logger);
      if (prevResult.reconciled > 0 || prevResult.failed > 0) {
        logger.info({
          reconciled: prevResult.reconciled,
          failed: prevResult.failed,
          total: prevResult.total,
        }, 'Previous session reconciliation sweep complete');
      }
    } catch (e) {
      logger.warn({ err: e }, 'Previous session reconciliation sweep failed');
    }

    // Offline fill reconciliation from last shutdown
    const shutdownStateFile = 'sessions/last_shutdown.json';
    if (existsSync(shutdownStateFile)) {
      this.startupPreflight.shutdownStateFound = true;
      try {
        const shutdownState = JSON.parse(readFileSync(shutdownStateFile, 'utf-8'));

        // Reconcile session-level abandoned positions
        const abandonedSessions = shutdownState.sessions ?? shutdownState.abandonedPositions ?? [];
        this.startupPreflight.shutdownSessionsFound = abandonedSessions.length;
        if (abandonedSessions.length > 0) {
          logger.info({ count: abandonedSessions.length, since: shutdownState.savedAt ?? shutdownState.timestamp }, 'Reconciling offline fills');

          for (const pos of abandonedSessions) {
            const ticker = pos.ticker ?? pos.market;
            const side = pos.side as 'yes' | 'no';
            const startedAtMs = pos.startedAt ?? new Date(shutdownState.savedAt ?? Date.now()).getTime();
            const fillsResult = await rest.getRichFillsForMarket(ticker, Math.floor((startedAtMs - 1_000) / 1_000));

            if (!fillsResult.ok) {
              logger.warn({ market: ticker, side, error: fillsResult.error }, 'Failed to fetch rich fills for offline reconciliation');
              continue;
            }

            const rebuilt = rebuildSessionLedgerFromFills(
              fillsResult.value,
              side,
              startedAtMs,
              this.deps.config.risk.positionSize,
            );

            if (rebuilt.sellTrades.length === 0) {
              logger.info({ market: ticker, side }, 'Abandoned session position — no exit fills found, will check for recovery');
              continue;
            }

            for (const trade of rebuilt.sellTrades) {
              sessionTracker.recordTrade(buildSessionTradeRecord({
                market: ticker,
                eventTicker: null,
                side,
                entryPrice: trade.entryPrice,
                exitPrice: trade.exitPrice,
                exitType: trade.exitType,
                estimatedPnlCents: trade.netPnlCents,
                actualPnlCents: trade.netPnlCents,
                actualFeeCents: trade.feeCents,
                actualContracts: trade.contracts,
                contracts: trade.contracts,
                startedAtMs,
                closedAt: trade.closedAt,
                exchangeTradeId: trade.tradeId,
                kalshiOrderIds: [...new Set(fillsResult.value.map((f) => f.orderId).filter(Boolean))],
              }));
              riskManager.recordSell(
                marketTicker(ticker),
                cents(trade.entryPrice * trade.contracts),
                cents(trade.netPnlCents),
              );
              this.startupPreflight.shutdownTradesRecovered++;
            }

            logger.info({
              market: ticker,
              side,
              sellsRecovered: rebuilt.sellTrades.length,
              contracts: rebuilt.sellTrades.reduce((sum, trade) => sum + trade.contracts, 0),
              netPnlCents: rebuilt.sellTrades.reduce((sum, trade) => sum + trade.netPnlCents, 0),
            }, 'Reconciled offline fills from exchange ledger');
          }
        }
        unlinkSync(shutdownStateFile);
        logger.info('Shutdown state file consumed');
      } catch (e) {
        logger.error({ err: e }, 'Failed to reconcile offline fills');
      }
    }

    // Recovery: check for existing positions
    logger.info('Checking for existing positions and resting orders');

    const openOrdersResult = await rest.getOpenOrders();
    const positionsResult = await rest.getPositions();
    this.startupPreflight.openOrdersFetchOk = openOrdersResult.ok;
    this.startupPreflight.positionsFetchOk = positionsResult.ok;
    if (openOrdersResult.ok) {
      this.startupPreflight.botOpenOrdersAtBoot = openOrdersResult.value.filter((order) => isBotManagedTicker(order.marketTicker as string)).length;
    }
    if (positionsResult.ok) {
      this.startupPreflight.botPositionsAtBoot = positionsResult.value.filter((pos) => isBotManagedTicker(pos.marketTicker as string)).length;
    }

    // Cancel stale entry orders (buy orders without matching position)
    if (openOrdersResult.ok) {
      const positionMarkets = new Set(
        positionsResult.ok ? positionsResult.value.map((p: any) => p.marketTicker as string) : []
      );

      for (const order of openOrdersResult.value) {
        const ticker = order.marketTicker as string;
        if (!isBotManagedTicker(ticker)) continue;
        if (order.action === 'buy' || !positionMarkets.has(ticker)) {
          logger.info({ market: ticker, orderId: order.orderId, action: order.action }, 'Cancelling stale order on startup');
          await rest.cancelOrder(orderId(order.orderId as string)).catch(() => {});
          this.startupPreflight.staleOrdersCanceled++;
        }
      }

      const remainingOpenOrdersResult = await rest.getOpenOrders().catch(() => null);
      if (remainingOpenOrdersResult?.ok) {
        this.startupPreflight.openBotOrdersRemainingAfterCleanup = remainingOpenOrdersResult.value
          .filter((order) => isBotManagedTicker(order.marketTicker as string))
          .length;
      }
    }

    // Recover existing positions as sessions in wind-down mode
    if (positionsResult.ok && positionsResult.value.length > 0) {
      for (const pos of positionsResult.value) {
        const ticker = pos.marketTicker as string;
        if (!isBotManagedTicker(ticker)) {
          logger.info({ market: ticker, side: pos.side, quantity: pos.quantity }, 'Ignoring non-bot position on startup');
          continue;
        }

        await this.recoverPositionAsSession(ticker, pos.side, pos.quantity, 'startup');
        this.startupPreflight.recoveredPositions++;
      }
    }

    this.startupPreflight.checkedAt = new Date().toISOString();
    this.persistStartupPreflight();

    // Connect WebSocket
    ws.connect();

    // Set up WS router
    setupWsRouter({
      ws,
      sessionManager,
      registry,
      logger,
      onOrderBookUpdate: (ticker) => scanner.onOrderBookUpdate(ticker),
    });

    ws.once('connected', async () => {
      // Start dashboard
      startDashboardServer({
        riskManager,
        sessionTracker,
        orderBooks: registry.orderBooks,
        config,
        startedAt: new Date(),
        rest,
        espnClock,
        getScannerDiagnostics: () => scanner.getScannerDiagnostics(),
        onGracefulShutdown: () => this.gracefulShutdown(),
        isShuttingDown: () => this.gracefulShutdownRequested,
        sessionManager,
        getStartupPreflight: () => this.getStartupPreflight(),
      });
      logger.info('Dashboard API started on http://localhost:3456');

      await this.discoverMarkets();

      scanner.startDiagnosticsLoop();

      // Periodic market discovery
      this.marketPollInterval = setInterval(() => {
        this.discoverMarkets().catch((err) => {
          logger.error({ err }, 'Market discovery error');
        });
      }, config.timing.marketPollIntervalMs);

      // Periodic balance polling (every 30s)
      this.balancePollInterval = setInterval(async () => {
        const result = await rest.getBalance().catch(() => null);
        if (result && result.ok) {
          riskManager.updateBalance(result.value.balanceCents);
        }
      }, 30_000);

      // Position audit: bidirectional sync with Kalshi every 10s
      this.positionAuditInterval = setInterval(() => {
        this.runPositionAudit().catch((err) => {
          logger.error({ err }, 'Position audit error');
        });
      }, 10_000);
    });
  }

  // --- Position Audit (self-correcting orphan detection) ---

  private async runPositionAudit(): Promise<void> {
    const { logger, rest, sessionManager, riskManager } = this.deps;
    if (this.gracefulShutdownRequested) return;

    const positionsResult = await rest.getPositions().catch(() => null);
    const openOrdersResult = await rest.getOpenOrders().catch(() => null);
    if (!positionsResult || !positionsResult.ok) return;

    // Build Kalshi's source of truth: ticker → {side, quantity}
    const kalshiPositions = new Map<string, { side: string; quantity: number }>();
    for (const pos of positionsResult.value) {
      const ticker = pos.marketTicker as string;
      if (!isBotManagedTicker(ticker)) continue;
      kalshiPositions.set(ticker, { side: pos.side as string, quantity: pos.quantity as number });
    }

    const kalshiOpenOrders = new Map<string, Set<string>>();
    const canSyncOpenOrders = openOrdersResult?.ok === true;
    if (canSyncOpenOrders) {
      for (const order of openOrdersResult.value) {
        const ticker = order.marketTicker as string;
        if (!isBotManagedTicker(ticker)) continue;
        const marketOrders = kalshiOpenOrders.get(ticker) ?? new Set<string>();
        marketOrders.add(String(order.orderId));
        kalshiOpenOrders.set(ticker, marketOrders);
      }
    }

    // --- Direction 1: Sessions → Kalshi ---
    // For every active session, verify Kalshi agrees on the position
    const activeSessions = sessionManager.getActiveSessions();
    for (const [ticker, session] of activeSessions) {
      if (canSyncOpenOrders) {
        session.syncOpenOrdersWithKalshi(kalshiOpenOrders.get(ticker) ?? new Set<string>());
      }

      const kalshi = kalshiPositions.get(ticker);
      const kalshiQty = kalshi?.quantity ?? 0;
      const snap = session.getSnapshot();

      if (kalshi && kalshi.side !== session.side) {
        logger.error({
          market: ticker,
          sessionSide: session.side,
          kalshiSide: kalshi.side,
          sessionHeld: snap.pnl.contractsHeld,
          kalshiQty,
        }, 'Position audit: side mismatch between session and Kalshi');
        continue;
      }

      if (kalshiQty === snap.pnl.contractsHeld) continue;

      const richFillsResult = await rest.getRichFillsForMarket(ticker, Math.floor((session.startedAt - 1_000) / 1_000));
      if (richFillsResult.ok && richFillsResult.value.length > 0) {
        const synced = session.syncLedgerWithKalshiFills(richFillsResult.value);
        if (synced.changed) {
          riskManager.syncMarketCapital(marketTicker(ticker), cents(synced.openCostCents));
          riskManager.syncRealizedPnlDelta(marketTicker(ticker), cents(synced.realizedPnlDeltaCents), synced.sellFillDelta);
          logger.warn({
            market: ticker,
            side: session.side,
            kalshiQty,
            openCostCents: synced.openCostCents,
            realizedPnlDeltaCents: synced.realizedPnlDeltaCents,
            sellFillDelta: synced.sellFillDelta,
            backfilledTrades: synced.backfilledTrades,
          }, 'Position audit: rebuilt active session from exchange fills');
          continue;
        }
      }

      if (kalshiQty <= 0) {
        session.syncPositionWithKalshi(0);
        riskManager.syncMarketCapital(marketTicker(ticker), cents(0));
        continue;
      }

      const recovered = await recoverOpenPositionFromFills(rest, ticker, session.side, kalshiQty, logger);
      session.syncPositionWithKalshi(kalshiQty, recovered.entryPriceCents);
      riskManager.syncMarketCapital(marketTicker(ticker), cents(recovered.entryPriceCents * kalshiQty));
      logger.warn({
        market: ticker,
        side: session.side,
        kalshiQty,
        entryPrice: recovered.entryPriceCents,
        method: recovered.method,
        quantityMatched: recovered.quantityMatched,
      }, 'Position audit: synchronized active session to exchange snapshot');
    }

    // --- Direction 2: Kalshi → Sessions ---
    // For every Kalshi position, ensure a session exists
    for (const [ticker, pos] of kalshiPositions) {
      if (sessionManager.hasSessionOnMarket(ticker)) continue;

      // Orphaned position — Kalshi has it, we don't
      logger.warn({ market: ticker, side: pos.side, quantity: pos.quantity }, 'Position audit: orphaned position — creating recovery session');
      await this.recoverPositionAsSession(ticker, pos.side as 'yes' | 'no', pos.quantity, 'position_audit');
    }
  }

  private async recoverPositionAsSession(
    ticker: string,
    side: 'yes' | 'no',
    quantity: number,
    source: 'startup' | 'position_audit',
  ): Promise<void> {
    const { logger, rest, sessionManager } = this.deps;
    const recovered = await recoverOpenPositionFromFills(rest, ticker, side, quantity, logger);
    const entryPrice = cents(recovered.entryPriceCents);

    logger.info({
      market: ticker,
      side,
      quantity,
      entryPrice,
      method: recovered.method,
      quantityMatched: recovered.quantityMatched,
      source,
    }, 'Recovered entry price from fills');

    const session = sessionManager.createRecoverySession(ticker, side, quantity, entryPrice as number);
    if (session) {
      logger.info({ market: ticker, side, quantity, entryPrice, source }, 'Recovery session created (winding down)');
    } else {
      logger.error({ market: ticker, side, quantity, source }, 'Failed to create recovery session');
    }
  }

  // --- Shutdown (immediate — save state and exit, never sell) ---

  async shutdown(): Promise<void> {
    const { logger, sessionManager, rest, ws, riskManager, sessionTracker } = this.deps;

    logger.info('Shutting down — saving state');

    if (this.marketPollInterval) clearInterval(this.marketPollInterval);
    if (this.balancePollInterval) clearInterval(this.balancePollInterval);
    if (this.positionAuditInterval) clearInterval(this.positionAuditInterval);

    // Serialize session state for recovery on next startup
    const recoveryData = sessionManager.serializeForShutdown();
    try {
      writeFileSync('sessions/last_shutdown.json', JSON.stringify({
        ...recoveryData,
        timestampSeconds: Math.floor(Date.now() / 1000),
      }, null, 2) + '\n');
      logger.info({ sessions: recoveryData.sessions.length }, 'Saved shutdown state for recovery');
    } catch (e) {
      logger.error({ err: e }, 'Failed to save shutdown state');
    }

    // Get ending balance
    let endingBalance: number | null = null;
    try {
      const balanceResult = await Promise.race([
        rest.getBalance(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3_000)),
      ]);
      if (balanceResult.ok) endingBalance = balanceResult.value.balanceCents;
    } catch { /* best effort */ }

    // Generate summary
    const abandonedPositions = recoveryData.sessions.map(s => ({
      market: s.ticker,
      side: s.side,
      entryPrice: Math.round(s.weightedAvgEntryCents),
      currentExitPrice: null,
      state: s.state,
      enteredAt: new Date(s.startedAt).toISOString(),
      contracts: s.contractsHeld,
    }));

    const summary = sessionTracker.generateSummary(endingBalance, abandonedPositions);
    const summaryFile = sessionTracker.writeSummary(summary);
    const summaryText = sessionTracker.formatSummaryText(summary);

    console.log(summaryText);
    logger.info({ summaryFile }, 'Session summary written');

    ws.close();
    riskManager.destroy();

    logger.info('Shutdown complete');
    process.exit(0);
  }

  // --- Graceful Shutdown (wind down sessions, wait up to 5min, then save + exit) ---

  async gracefulShutdown(): Promise<void> {
    const { logger, sessionManager } = this.deps;

    if (this.gracefulShutdownRequested) return;
    this.gracefulShutdownRequested = true;
    logger.info('Graceful shutdown requested — winding down sessions');

    if (this.marketPollInterval) clearInterval(this.marketPollInterval);
    if (this.positionAuditInterval) clearInterval(this.positionAuditInterval);

    // Wind down all active sessions (stop buying, let sells fill)
    sessionManager.windDownAll();

    // Wait for sessions to drain — NO TIMEOUT. We do not exit with open positions.
    const startTime = Date.now();

    await new Promise<void>((resolve) => {
      const check = () => {
        if (sessionManager.allSessionsDrained()) {
          logger.info('Graceful shutdown: all sessions drained');
          resolve();
          return;
        }

        const snapshots = sessionManager.getAllSnapshots();
        const active = snapshots.filter(s => s.state !== 'closed');
        logger.info({
          activeSessions: active.length,
          totalHeld: active.reduce((sum, s) => sum + s.pnl.contractsHeld, 0),
          elapsed: Math.round((Date.now() - startTime) / 1000),
        }, 'Graceful shutdown: waiting for sessions to drain');
        setTimeout(check, 5_000);
      };
      check();
    });

    await this.shutdown();
  }

  // --- Signal Handlers ---

  setupSignalHandlers(): void {
    process.on('SIGINT', () => {
      if (this.gracefulShutdownRequested) {
        this.deps.logger.warn('SIGINT during graceful shutdown — forcing immediate save+exit');
        this.shutdown();
      } else {
        this.gracefulShutdown();
      }
    });

    process.on('SIGTERM', () => {
      if (this.gracefulShutdownRequested) {
        this.deps.logger.warn('SIGTERM during graceful shutdown — forcing immediate save+exit');
        this.shutdown();
      } else {
        this.deps.logger.info('SIGTERM received — saving state and exiting');
        this.shutdown();
      }
    });

    process.on('SIGUSR1', () => this.gracefulShutdown());
  }
}
