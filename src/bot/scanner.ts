import type { Config } from '../config.js';
import type { RiskManager } from '../risk/risk-manager.js';
import { EspnGameClock, estimateGameProgress } from '../api/espn-game-clock.js';
import type { KalshiRestClient } from '../api/kalshi-rest.js';
import type { MarketRegistry } from './market-registry.js';
import type { SessionTracker } from '../logging/session-tracker.js';
import { MarketTracker } from '../strategy/entry-scanner.js';
import {
  isStale,
  getDepth,
  getExitDepth,
  getBestYesBid,
  getBestNoBid,
  getSubstantialBid,
  getSubstantialAsk,
} from '../state/order-book.js';
import {
  contracts,
  type Cents,
} from '../api/types.js';
import { getSportFilter } from '../strategy/sports/sport-filter.js';
import type { SessionManager } from '../session/session-manager.js';
import type { NearMissSignal } from '../logging/session-tracker.js';
import type pino from 'pino';

const NEAR_MISS_REASONS = new Set(['spread_persistence', 'pnl_too_low', 'no_momentum', 'price_unstable', 'bid_drift_reset', 'ask_unstable', 'post_crash', 'book_active']);

export interface ScannerDeps {
  config: Config;
  logger: pino.Logger;
  sessionManager: SessionManager;
  riskManager: RiskManager;
  espnClock: EspnGameClock;
  rest: KalshiRestClient;
  registry: MarketRegistry;
  sessionTracker: SessionTracker;
  isShuttingDown: () => boolean;
}

/**
 * Scanner: evaluates orderbook updates, detects entry signals, creates sessions.
 * Single entry path — all entries go through SessionManager.
 */
export class Scanner {
  private readonly deps: ScannerDeps;
  private liveEligibleCount = 0;
  private fallbackEligibleCount = 0;

  constructor(deps: ScannerDeps) {
    this.deps = deps;
  }

  getLiveEligibleCount(): number { return this.liveEligibleCount; }

  // --- Scanner Diagnostics ---

  getScannerDiagnostics() {
    const { registry, espnClock, sessionManager } = this.deps;
    const reasons = new Map<string, number>();
    let withBids = 0;
    let twoSided = 0;
    let noTracker = 0;
    let noRejectReason = 0;
    for (const ticker of registry.orderBooks.keys()) {
      const book = registry.orderBooks.get(ticker)!;
      const hasYes = book.yes.length > 0;
      const hasNo = book.no.length > 0;
      if (hasYes || hasNo) withBids++;
      if (hasYes && hasNo) twoSided++;
      if ((hasYes || hasNo) && !(hasYes && hasNo)) {
        reasons.set('one_sided_book', (reasons.get('one_sided_book') ?? 0) + 1);
        continue;
      }
      const tracker = registry.marketTrackers.get(ticker);
      if (!tracker) {
        noTracker++;
        reasons.set('awaiting_tracker', (reasons.get('awaiting_tracker') ?? 0) + 1);
        continue;
      }
      if (tracker.lastRejectReason) {
        const key = tracker.lastRejectReason.split('(')[0];
        reasons.set(key, (reasons.get(key) ?? 0) + 1);
      } else {
        noRejectReason++;
      }
    }
    return {
      totalBooks: registry.orderBooks.size,
      liveEligible: this.liveEligibleCount,
      espnUnmatched: espnClock.getUnmatchedTickers().length,
      unmatchedTickers: espnClock.getUnmatchedTickers(),
      withBids,
      twoSided,
      noTracker,
      noRejectReason,
      activeSessions: sessionManager.activeCount(),
      rejectReasons: Object.fromEntries(reasons) as Record<string, number>,
    };
  }

  startDiagnosticsLoop(): void {
    const { espnClock, registry, sessionTracker, logger } = this.deps;

    setInterval(() => {
      espnClock.refreshAllSports().then(() => {
        return espnClock.countLiveEligible([...registry.orderBooks.keys()]);
      }).then((counts) => {
        this.liveEligibleCount = counts.espnLive;
        this.fallbackEligibleCount = counts.fallbackEligible;
      }).catch(() => {});

      const diag = this.getScannerDiagnostics();

      const SOFT_REJECTS = ['spread_persistence', 'price_unstable', 'bid_drift_reset', 'no_momentum', 'post_crash', 'book_active', 'ask_unstable'];
      const nearMisses: Array<{ ticker: string; reason: string; bid: number | null; ask: number | null; spread: number | null }> = [];
      for (const [ticker, tracker] of registry.marketTrackers) {
        if (!tracker.lastRejectReason) continue;
        const reasonKey = tracker.lastRejectReason.split('(')[0];
        if (!SOFT_REJECTS.includes(reasonKey)) continue;
        const book = registry.orderBooks.get(ticker);
        if (!book) continue;
        const yesBid = getBestYesBid(book);
        const noBid = getBestNoBid(book);
        const yesAsk = yesBid !== null && noBid !== null ? 100 - noBid : null;
        const bid = yesBid !== null && noBid !== null ? Math.max(yesBid, noBid) : (yesBid ?? noBid);
        const ask = yesAsk;
        const spread = bid !== null && ask !== null ? ask - bid : null;
        nearMisses.push({ ticker, reason: tracker.lastRejectReason, bid, ask, spread });
      }

      sessionTracker.recordScannerSnapshot({
        rejectReasons: diag.rejectReasons,
        totalBooks: diag.totalBooks,
        withBids: diag.withBids,
        twoSided: diag.twoSided,
        nearMisses: nearMisses.length > 0 ? nearMisses : undefined,
      });

      logger.info(diag, 'Scanner diagnostics');
    }, 60_000);
  }

  // --- Order Book Update Handler ---

  onOrderBookUpdate(ticker: string): void {
    const { config, registry, riskManager, espnClock, logger } = this.deps;
    const { sessionManager } = this.deps;

    if (riskManager.isKilled()) return;
    if (this.deps.isShuttingDown()) return;

    // If session exists on this market, feed it the signal
    const existingSession = sessionManager.getSession(ticker);
    if (existingSession) {
      if (existingSession.getState() === 'closed') return;
      let tracker = registry.marketTrackers.get(ticker);
      if (!tracker) { tracker = new MarketTracker(); registry.marketTrackers.set(ticker, tracker); }
      const book = registry.orderBooks.get(ticker);
      if (!book) { existingSession.handleSignalTick(null); return; }
      const isNcaab = ticker.startsWith('KXNCAAMB') || ticker.startsWith('KXNCAABB');
      const signal = tracker.evaluate(book, {
        minSpreadPercent: isNcaab ? 7 : config.timing.minSpreadPercent,
        maxSpreadPercent: config.timing.maxSpreadPercent,
        spreadPersistenceSnapshots: config.timing.spreadPersistenceSnapshots,
        minDepth: config.timing.minDepth,
        minExitDepth: config.timing.minExitDepth,
        minEntryPrice: config.timing.minEntryPrice,
        maxEntryPrice: config.timing.maxEntryPrice,
        startupCooldownMs: 30_000,
        minSubstantialDepth: config.timing.minSubstantialDepth,
      }, registry.totalsMarkets.has(ticker));
      existingSession.handleSignalTick(signal);
      return;
    }

    // Don't scan if pending entry on this market
    if (registry.pendingEntryMarkets.has(ticker)) return;

    // Event-level dedup (also check pending entries to prevent async race)
    const eventTicker = registry.marketToEvent.get(ticker);
    if (eventTicker && (sessionManager.hasSessionOnEvent(eventTicker) || registry.pendingEntryEvents.has(eventTicker))) return;

    // Sport-specific ticker-level filters
    const sport = EspnGameClock.detectSport(ticker);
    if (sport) {
      const filter = getSportFilter(sport);
      if (filter) {
        const evt = registry.marketToEvent.get(ticker);
        const count = evt ? (registry.eventMarketCount.get(evt) ?? 0) : 0;
        const tickerReject = filter.checkTicker(ticker, count);
        if (tickerReject) return;
      }
    }

    // ESPN pre-filter
    const espnBlock = espnClock.isLikelyScannable(ticker);
    if (espnBlock) {
      let tracker = registry.marketTrackers.get(ticker);
      if (!tracker) {
        tracker = new MarketTracker();
        registry.marketTrackers.set(ticker, tracker);
      }
      tracker.lastRejectReason = espnBlock;
      return;
    }

    // Can we create a new session?
    const sessionCheck = riskManager.canCreateSession();
    if (!sessionCheck.allowed) return;

    const book = registry.orderBooks.get(ticker);
    if (!book) return;

    // Evaluate entry signal
    let tracker = registry.marketTrackers.get(ticker);
    if (!tracker) {
      tracker = new MarketTracker();
      registry.marketTrackers.set(ticker, tracker);
    }

    const isNcaab = ticker.startsWith('KXNCAAMB') || ticker.startsWith('KXNCAABB');
    const signal = tracker.evaluate(book, {
      minSpreadPercent: isNcaab ? 7 : config.timing.minSpreadPercent,
      maxSpreadPercent: config.timing.maxSpreadPercent,
      spreadPersistenceSnapshots: config.timing.spreadPersistenceSnapshots,
      minDepth: config.timing.minDepth,
      minExitDepth: config.timing.minExitDepth,
      minEntryPrice: config.timing.minEntryPrice,
      maxEntryPrice: config.timing.maxEntryPrice,
      startupCooldownMs: 30_000,
      minSubstantialDepth: config.timing.minSubstantialDepth,
    }, registry.totalsMarkets.has(ticker));

    if (!signal) {
      // Record near-miss if rejection was a soft reason (close to threshold)
      if (tracker.lastRejectReason) {
        const reasonKey = tracker.lastRejectReason.split('(')[0];
        if (NEAR_MISS_REASONS.has(reasonKey)) {
          const yesBid = getBestYesBid(book);
          const noBid = getBestNoBid(book);
          const bid = yesBid !== null && noBid !== null ? Math.max(yesBid, noBid) : (yesBid ?? noBid);
          const oppBid = yesBid !== null && noBid !== null ? Math.min(yesBid, noBid) : null;
          const impliedAsk = oppBid !== null ? 100 - oppBid : null;
          const spread = bid !== null && impliedAsk !== null ? impliedAsk - bid : 0;
          const spreadPct = bid !== null && bid > 0 ? (spread / bid) * 100 : 0;

          if (spreadPct >= 5) {
            const detectedSport = EspnGameClock.detectSport(ticker);
            const espnCached = this.deps.espnClock.getGameStatusCached(ticker);
            const progress = espnCached
              ? estimateGameProgress(espnCached.sport, espnCached.status.period, espnCached.status.clock, espnCached.status.state, espnCached.status.detail)
              : null;

            this.deps.sessionTracker.recordNearMiss({
              ticker,
              timestamp: Date.now(),
              side: yesBid !== null && noBid !== null && yesBid >= noBid ? 'yes' : 'no',
              bid,
              impliedAsk,
              spreadPercent: Math.round(spreadPct * 10) / 10,
              rejectReason: tracker.lastRejectReason,
              depth: getDepth(book, yesBid !== null && noBid !== null && yesBid >= noBid ? 'yes' : 'no'),
              exitDepth: getExitDepth(book, yesBid !== null && noBid !== null && yesBid >= noBid ? 'yes' : 'no'),
              gameProgress: progress,
              sport: detectedSport,
            });
          }
        }
      }
      return;
    }

    // Capture entry decision context
    const expiration = registry.marketExpirations.get(ticker);
    const ttrAtEntry = expiration ? new Date(expiration).getTime() - Date.now() : null;

    // Resolution guard: don't enter if too close to resolution
    if (ttrAtEntry !== null && ttrAtEntry < config.risk.minTimeToResolutionMs) {
      logger.debug({ market: ticker, ttrAtEntry }, 'Too close to resolution');
      return;
    }

    const isTotals = registry.totalsMarkets.has(ticker);
    const marketType: 'spread' | 'total' | 'moneyline' | 'other' =
      ticker.includes('SPREAD') ? 'spread' :
      isTotals ? 'total' :
      (ticker.includes('KXNBA') || ticker.includes('KXNHL') || ticker.includes('KXNCAAM') || ticker.includes('KXMLB')) && !ticker.includes('SPREAD') && !isTotals ? 'moneyline' : 'other';
    let spreadSize: number | null = null;
    if (marketType === 'spread') {
      const sm = ticker.match(/[A-Z]+(\d+)$/);
      if (sm) spreadSize = parseInt(sm[1], 10);
    }
    registry.pendingEntryDecisions.set(ticker, {
      spreadPercent: signal.spreadPercent,
      expectedNetPnl: signal.expectedNetPnl,
      stabilityScore: null,
      timeRemainingFraction: null,
      timeToResolutionMs: ttrAtEntry,
      trackerAgeMs: Date.now() - tracker.createdAt,
      crashCheck: tracker.lastCrashCheck,
      isTotalsMarket: isTotals,
      marketType,
      spreadSize,
      openingTotal: null,
      paceRatio: null,
    });

    // Create session (async ESPN + sport checks)
    registry.pendingEntryMarkets.add(ticker);
    if (eventTicker) registry.pendingEntryEvents.add(eventTicker);
    this.handleEntrySignal(ticker, signal).catch((err) => {
      logger.error({ err }, 'Error creating session');
    }).finally(() => {
      registry.pendingEntryMarkets.delete(ticker);
      if (eventTicker) registry.pendingEntryEvents.delete(eventTicker);
    });
  }

  // --- Entry Signal → Session Creation ---

  private async handleEntrySignal(ticker: string, signal: import('../strategy/entry-scanner.js').EntrySignal): Promise<void> {
    const { config, espnClock, registry, logger } = this.deps;
    const { sessionManager } = this.deps;

    // ESPN game clock check
    const espnCheck = await espnClock.canEnterGame(ticker, 120);
    if (!espnCheck.allowed) {
      const level = espnCheck.reason === 'no_espn_match' ? 'warn' : 'debug';
      logger[level]({ market: ticker, reason: espnCheck.reason }, 'ESPN blocked entry');
      registry.pendingEntryDecisions.delete(ticker);
      return;
    }

    if (espnCheck.status) {
      // Enrich entry decision with pace data
      const pendingDecision = registry.pendingEntryDecisions.get(ticker);
      if (pendingDecision) {
        const openingTotal = espnClock.getOpeningTotal(ticker);
        pendingDecision.openingTotal = openingTotal;
        if (openingTotal && espnCheck.status.state === 'in') {
          const combined = espnCheck.status.homeScore + espnCheck.status.awayScore;
          const sport2 = EspnGameClock.detectSport(ticker);
          if (sport2) {
            const progress = estimateGameProgress(sport2, espnCheck.status.period, espnCheck.status.clock, espnCheck.status.state, espnCheck.status.detail);
            if (progress > 0.1) {
              const projected = combined / progress;
              pendingDecision.paceRatio = Math.round((projected / openingTotal) * 100) / 100;
            }
          }
        }
      }
    }

    // Sport-specific score/progress filters
    const sport = EspnGameClock.detectSport(ticker);
    if (sport && espnCheck.status && espnCheck.status.state === 'in') {
      const filter = getSportFilter(sport);
      if (filter) {
        const reject = filter.checkEntry(ticker, espnCheck.status, estimateGameProgress, signal.side);
        if (reject) {
          logger.debug({ market: ticker, reject }, 'Sport filter blocked entry');
          registry.pendingEntryDecisions.delete(ticker);
          return;
        }
      }
    }

    // Final spread check
    const preOrderBook = registry.orderBooks.get(ticker);
    if (preOrderBook) {
      const minSub = config.timing.minSubstantialDepth;
      const yb = getSubstantialBid(preOrderBook, 'yes', minSub) ?? getBestYesBid(preOrderBook);
      const nb = getSubstantialBid(preOrderBook, 'no', minSub) ?? getBestNoBid(preOrderBook);
      const bid = signal.side === 'yes' ? yb : nb;
      const oppBid = signal.side === 'yes' ? nb : yb;
      const ask = oppBid !== null ? (100 - oppBid) : null;
      if (bid !== null && ask !== null) {
        const currentSpread = ask - bid;
        if (currentSpread > config.timing.maxSpreadPercent) {
          logger.info({ market: ticker, spread: currentSpread, max: config.timing.maxSpreadPercent }, 'Pre-entry spread check failed');
          registry.pendingEntryDecisions.delete(ticker);
          return;
        }
      }
    }

    // Block during shutdown (async gap after ESPN check)
    if (this.deps.isShuttingDown()) {
      logger.debug({ market: ticker }, 'Shutdown in progress — skipping session creation');
      registry.pendingEntryDecisions.delete(ticker);
      return;
    }

    // Double-check no session created during async gap (market + event level)
    if (sessionManager.hasSessionOnMarket(ticker)) {
      registry.pendingEntryDecisions.delete(ticker);
      return;
    }
    const postCheckEvent = registry.marketToEvent.get(ticker);
    if (postCheckEvent && sessionManager.hasSessionOnEvent(postCheckEvent)) {
      registry.pendingEntryDecisions.delete(ticker);
      return;
    }

    // Per-sport position size override
    const SINGLE_CONTRACT_SPORTS: Set<string> = new Set(['mlb']);
    const positionSizeOverride = sport && SINGLE_CONTRACT_SPORTS.has(sport) ? contracts(1) : undefined;

    const session = sessionManager.createSession(ticker, signal.side, signal, positionSizeOverride);
    if (session) {
      session.handleSignalTick(signal);
      logger.info({ market: ticker, side: signal.side, spread: signal.spreadPercent, positionSize: positionSizeOverride ?? config.risk.positionSize }, 'Session created');
    }
  }
}
