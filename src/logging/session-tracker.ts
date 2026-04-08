import { writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cents, MarketTicker, Side } from '../api/types.js';
import {
  applyGroupedKalshiReconciliation,
  applyTradeKalshiReconciliation,
} from './trade-reconciliation.js';
import type { SessionInvariantEvent } from '../session/session-types.js';
type Temperature = 'hot' | 'warm' | 'cool' | 'cold' | 'freezing';

/** Game context from ESPN at entry time */
export interface EntryGameContext {
  sport: string;             // 'nba' | 'ncaamb' | 'nhl' | etc.
  gameState: string;         // 'pre' | 'in' | 'post'
  period: number;
  clock: string;             // "4:32" display clock
  gameProgress: number;      // 0.0–1.0 fraction of game completed
  secondsRemaining: number | null;
  homeTeam: string;
  awayTeam: string;
  homeScore: number;
  awayScore: number;
  scoreDiff: number | null;          // awayScore - homeScore (positive = away leading)
  marginVsSpread: number | null;     // for spread markets: scoreDiff - spreadSize (positive = covering)
}

/** Orderbook snapshot at entry fill time */
export interface EntryBookSnapshot {
  bestBid: number | null;
  bestAsk: number | null;    // implied ask
  bidDepth: number;          // contracts on entry side
  askDepth: number;          // contracts on exit side
  spread: number;            // ask - bid
  oppositeBid: number | null; // bid on the other side
  bookImbalance: number | null; // bidDepth / askDepth — >1 means more buyers
}

/** Orderbook snapshot at exit fill time */
export interface ExitBookSnapshot {
  bestBid: number | null;
  bestAsk: number | null;
  bidDepth: number;
  askDepth: number;
  spread: number | null;
  wallDepth: number;         // getDepthBelowExitPrice — liquidity wall ahead of our exit
}

/** Scanner/decision context captured at entry acceptance time */
export interface EntryDecisionContext {
  spreadPercent: number;         // spread % from EntrySignal
  expectedNetPnl: number;       // expected P&L from EntrySignal
  stabilityScore: number | null; // from PriceHistoryTracker (null if no history yet)
  timeRemainingFraction: number | null; // ESPN-derived, null if unavailable
  timeToResolutionMs: number | null;    // TTR at entry time
  trackerAgeMs: number;         // how long MarketTracker existed before entry
  crashCheck: string | null;    // long-term trend evaluation string
  isTotalsMarket: boolean;
  marketType: 'spread' | 'total' | 'moneyline' | 'other';
  spreadSize: number | null;    // parsed from ticker for spread markets
  openingTotal: number | null;  // pre-game over/under line from ESPN odds (e.g. 222.5)
  paceRatio: number | null;     // projected_total / opening_total — >1 means scoring ahead of opening line
}

/** Periodic orderbook snapshot captured during position hold — for ML dataset */
export interface HoldSnapshot {
  ts: number;                  // ms since entry
  bid: number | null;          // best bid on our side
  ask: number | null;          // implied ask on our side
  bidDepth: number;            // contracts at best bid
  askDepth: number;            // contracts at best ask
  exitPrice: number;           // our current resting exit price
  spread: number | null;       // ask - bid
}

/** Stop loss details when triggered */
export interface StopLossDetail {
  triggerReason: string;     // full reason string from StopLossTracker
  triggerBid: number | null; // bid at trigger moment
  triggerAsk: number | null; // ask at trigger moment
  threshold: number;         // stop loss price threshold
  temperature: Temperature;  // temperature at trigger moment
}

export interface CompletedTrade {
  market: string;
  eventTicker: string | null; // groups markets from the same game
  sport: string;             // derived from ticker prefix
  strategyName?: string;     // 'maker' | 'reversion' | 'pregame' (optional for backward compat)
  side: Side;
  entryPrice: number;
  exitPrice: number;
  exitType: 'maker' | 'taker';
  temperature: Temperature;
  netPnlCents: number;        // best available: kalshiPnlCents if set, else estimate
  estimatedPnlCents?: number; // our fee-model estimate (always present after v2.1)
  kalshiPnlCents?: number;    // actual PnL from Kalshi's fill API (source of truth)
  kalshiFeesCents?: number;   // actual fees charged by Kalshi
  kalshiContracts?: number;   // actual contract count from Kalshi fills
  contracts: number;
  enteredAt: string;    // ISO timestamp
  closedAt: string;     // ISO timestamp
  holdTimeMs: number;
  repriceCount: number;
  cancelRaceFill?: boolean; // true if this entry filled while bot was trying to cancel
  manualHold?: boolean;     // true if user used hold button to override stop-loss
  manualDump?: boolean;     // true if user used dump button for manual taker exit
  gameContext?: EntryGameContext;    // ESPN game state at entry
  entryBook?: EntryBookSnapshot;    // orderbook at entry fill
  entryDecision?: EntryDecisionContext; // scanner context at entry acceptance
  exitReasons?: string[];           // reprice reasons: 'ladder_up', 'ask_follow_up', 'stale_guard_down', 'ladder_down', 'emergency_floor', etc.
  stopLoss?: StopLossDetail;        // present only if exit was stop-loss
  holdSnapshots?: HoldSnapshot[];    // periodic orderbook snapshots during hold (every ~10s)
  exitBook?: ExitBookSnapshot;       // orderbook at exit fill time
  exitGameContext?: EntryGameContext; // ESPN game state at exit time
  kalshiOrderIds?: string[];           // Kalshi order IDs for all entry+exit orders (for startup reconciliation)
  exchangeTradeId?: string;            // exit fill trade_id for deduplicating repeated fill processing
  recovered?: boolean;                 // true if position was inherited from a killed session
  needsManualReconciliation?: boolean; // true if Kalshi never returned fills — needs manual PnL fix
  entryPlacedAt?: string;            // ISO timestamp — when entry order was submitted (vs enteredAt = fill time)
  timeToFillMs?: number;             // enteredAt - entryPlacedAt — how long the entry order rested before fill
  // exitTimeToFillMs — deferred until exit placement timestamp is tracked
  eventLossCount?: number;           // how many positions in the same event have already lost this session
  stopLossRecovery?: {               // outcome of late-game recovery window (null if no pending)
    enteredPendingMs: number;        // timestamp when pending state started
    outcome: 'recovered' | 'expired' | 'resolution_override';
    durationMs: number;              // how long the recovery window lasted
    priceAtPending: number | null;   // best bid when pending started
    priceAtResolution: number | null; // best bid when resolved
  };
  stopLossFollowUp?: {              // market price after stop-loss exit
    bid2min: number | null;          // bid 2 min after stop-loss
    ask2min: number | null;          // ask 2 min after stop-loss
    bid5min: number | null;          // bid 5 min after stop-loss
    ask5min: number | null;          // ask 5 min after stop-loss
  };
}

export interface AbandonedPosition {
  market: string;
  side: Side;
  entryPrice: number;
  currentExitPrice: number | null;
  state: string;
  enteredAt: string;
  contracts: number;
}

export interface SessionSummary {
  sessionId: string;
  dataset?: string;  // e.g. "v1" — sessions without this are pre-v1 beta data
  startedAt: string;
  endedAt: string;
  durationMs: number;
  startingBalanceCents: number;
  endingBalanceCents: number | null;
  trades: CompletedTrade[];
  abandonedPositions: AbandonedPosition[];
  stats: {
    totalTrades: number;
    wins: number;
    losses: number;
    breakeven: number;
    winRate: number;
    grossPnlCents: number;
    totalFeesCents: number;
    netPnlCents: number;
    avgHoldTimeMs: number;
    avgWinCents: number;
    avgLossCents: number;
    bestTradeCents: number;
    worstTradeCents: number;
    marketsTraded: string[];
    temperatureBreakdown: Record<Temperature, { trades: number; pnlCents: number; avgHoldTimeMs: number }>;
    strategyBreakdown?: Record<string, { trades: number; pnlCents: number; wins: number; losses: number }>;
    slotUtilization?: {
      samples: number;
      avgActive: number;
      maxObserved: number;
      maxSlots: number;
      pctAtCapacity: number; // % of samples where active == max
    };
    manualInterventions?: {
      holds: number;   // trades where user used hold button
      dumps: number;   // trades where user used dump button
      holdTrades: string[]; // market tickers for review
      dumpTrades: string[];
    };
    scannerStats?: {
      samples: number;
      avgTotalBooks: number;
      avgWithBids: number;
      avgTwoSided: number;
      avgRejectReasons: Record<string, number>; // average counts per reason
    };
    invariantStats?: {
      totalEvents: number;
      exposureCapBreaches: number;
      positionSyncCorrections: number;
      ledgerSyncCorrections: number;
      ghostSharesDetected: number;
      oversellDetections: number;
      staleOrdersCleared: number;
      maxEffectiveExposure: number;
      maxContractsHeld: number;
      maxListedContracts: number;
    };
  };
}

export function getCanonicalTradeNetPnl(trade: CompletedTrade): number {
  return trade.kalshiPnlCents ?? trade.netPnlCents;
}

export function getEstimatedTradeNetPnl(trade: CompletedTrade): number {
  return trade.estimatedPnlCents ?? trade.netPnlCents;
}

export function getTradeGrossPnlCents(trade: CompletedTrade): number {
  if (trade.kalshiPnlCents != null && trade.kalshiFeesCents != null) {
    return trade.kalshiPnlCents + trade.kalshiFeesCents;
  }
  return (trade.exitPrice - trade.entryPrice) * trade.contracts;
}

export function getTradeFeeCents(trade: CompletedTrade): number {
  if (trade.kalshiFeesCents != null) return trade.kalshiFeesCents;
  return getTradeGrossPnlCents(trade) - getCanonicalTradeNetPnl(trade);
}

function computeSummaryStats(
  trades: CompletedTrade[],
  invariantEvents: SessionInvariantEvent[],
  existing?: SessionSummary['stats'],
): SessionSummary['stats'] {
  const wins = trades.filter(t => getCanonicalTradeNetPnl(t) > 0);
  const losses = trades.filter(t => getCanonicalTradeNetPnl(t) < 0);
  const breakeven = trades.filter(t => getCanonicalTradeNetPnl(t) === 0);
  const netPnl = trades.reduce((sum, t) => sum + getCanonicalTradeNetPnl(t), 0);
  const holdTimes = trades.map(t => t.holdTimeMs);
  const markets = [...new Set(trades.map(t => t.market))];

  const tempBreakdown: Record<Temperature, { trades: number; pnlCents: number; totalHoldMs: number }> = {
    hot: { trades: 0, pnlCents: 0, totalHoldMs: 0 },
    warm: { trades: 0, pnlCents: 0, totalHoldMs: 0 },
    cool: { trades: 0, pnlCents: 0, totalHoldMs: 0 },
    cold: { trades: 0, pnlCents: 0, totalHoldMs: 0 },
    freezing: { trades: 0, pnlCents: 0, totalHoldMs: 0 },
  };
  for (const t of trades) {
    const bucket = tempBreakdown[t.temperature];
    bucket.trades++;
    bucket.pnlCents += getCanonicalTradeNetPnl(t);
    bucket.totalHoldMs += t.holdTimeMs;
  }

  const stratMap = new Map<string, { trades: number; pnlCents: number; wins: number; losses: number }>();
  for (const t of trades) {
    const name = t.strategyName ?? 'maker';
    let bucket = stratMap.get(name);
    if (!bucket) {
      bucket = { trades: 0, pnlCents: 0, wins: 0, losses: 0 };
      stratMap.set(name, bucket);
    }
    bucket.trades++;
    bucket.pnlCents += getCanonicalTradeNetPnl(t);
    if (getCanonicalTradeNetPnl(t) > 0) bucket.wins++;
    if (getCanonicalTradeNetPnl(t) < 0) bucket.losses++;
  }

  const holdTrades = trades.filter(t => t.manualHold);
  const dumpTrades = trades.filter(t => t.manualDump);
  const manualInterventions = (holdTrades.length > 0 || dumpTrades.length > 0) ? {
    holds: holdTrades.length,
    dumps: dumpTrades.length,
    holdTrades: holdTrades.map(t => t.market),
    dumpTrades: dumpTrades.map(t => t.market),
  } : undefined;

  const invariantStats = invariantEvents.length > 0 ? (() => {
    let exposureCapBreaches = 0;
    let positionSyncCorrections = 0;
    let ledgerSyncCorrections = 0;
    let ghostSharesDetected = 0;
    let oversellDetections = 0;
    let staleOrdersCleared = 0;
    let maxEffectiveExposure = 0;
    let maxContractsHeld = 0;
    let maxListedContracts = 0;

    for (const event of invariantEvents) {
      switch (event.kind) {
        case 'exposure_cap_breach':
          exposureCapBreaches++;
          break;
        case 'position_sync_correction':
          positionSyncCorrections++;
          break;
        case 'ledger_sync_correction':
          ledgerSyncCorrections++;
          break;
        case 'ghost_shares_detected':
          ghostSharesDetected++;
          break;
        case 'oversell_detected':
          oversellDetections++;
          break;
        case 'stale_buy_order_cleared':
        case 'stale_sell_order_cleared':
          staleOrdersCleared++;
          break;
        default:
          break;
      }

      maxEffectiveExposure = Math.max(maxEffectiveExposure, event.effectiveExposure ?? 0);
      maxContractsHeld = Math.max(maxContractsHeld, event.held ?? 0);
      maxListedContracts = Math.max(maxListedContracts, event.listed ?? 0);
    }

    return {
      totalEvents: invariantEvents.length,
      exposureCapBreaches,
      positionSyncCorrections,
      ledgerSyncCorrections,
      ghostSharesDetected,
      oversellDetections,
      staleOrdersCleared,
      maxEffectiveExposure,
      maxContractsHeld,
      maxListedContracts,
    };
  })() : existing?.invariantStats;

  return {
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    breakeven: breakeven.length,
    winRate: trades.length > 0 ? wins.length / trades.length : 0,
    grossPnlCents: trades.reduce((sum, t) => sum + getTradeGrossPnlCents(t), 0),
    totalFeesCents: trades.reduce((sum, t) => sum + getTradeFeeCents(t), 0),
    netPnlCents: netPnl,
    avgHoldTimeMs: holdTimes.length > 0 ? holdTimes.reduce((a, b) => a + b, 0) / holdTimes.length : 0,
    avgWinCents: wins.length > 0 ? wins.reduce((sum, t) => sum + getCanonicalTradeNetPnl(t), 0) / wins.length : 0,
    avgLossCents: losses.length > 0 ? losses.reduce((sum, t) => sum + getCanonicalTradeNetPnl(t), 0) / losses.length : 0,
    bestTradeCents: trades.length > 0 ? Math.max(...trades.map(t => getCanonicalTradeNetPnl(t))) : 0,
    worstTradeCents: trades.length > 0 ? Math.min(...trades.map(t => getCanonicalTradeNetPnl(t))) : 0,
    marketsTraded: markets,
    temperatureBreakdown: Object.fromEntries(
      Object.entries(tempBreakdown).map(([k, v]) => [k, {
        trades: v.trades,
        pnlCents: v.pnlCents,
        avgHoldTimeMs: v.trades > 0 ? v.totalHoldMs / v.trades : 0,
      }]),
    ) as Record<Temperature, { trades: number; pnlCents: number; avgHoldTimeMs: number }>,
    strategyBreakdown: stratMap.size > 0 ? Object.fromEntries(stratMap) : undefined,
    slotUtilization: existing?.slotUtilization,
    manualInterventions,
    scannerStats: existing?.scannerStats,
    invariantStats,
  };
}

export function recomputeSummaryStats(summary: SessionSummary): void {
  summary.stats = computeSummaryStats(summary.trades, [], summary.stats);
}

/** Near-miss signal that was close to triggering an entry */
export interface NearMissSignal {
  ticker: string;
  timestamp: number;
  side: string;
  bid: number | null;
  impliedAsk: number | null;
  spreadPercent: number;
  rejectReason: string;
  depth: number;
  exitDepth: number;
  gameProgress: number | null;
  sport: string | null;
}

export class SessionTracker {
  private readonly sessionId: string;
  private readonly startedAt: Date;
  private readonly sessionDir: string;
  private readonly sessionFile: string;
  private readonly signalsFile: string;
  private readonly trades: CompletedTrade[] = [];
  private readonly invariantEvents: SessionInvariantEvent[] = [];
  private startingBalanceCents = 0;
  private nearMissCount = 0;

  // Slot utilization sampling
  private slotSamples: Array<{ ts: number; active: number; max: number }> = [];

  // Scanner rejection snapshots (sampled periodically)
  private scannerSnapshots: Array<{ ts: number; rejectReasons: Record<string, number>; totalBooks: number; withBids: number; twoSided: number }> = [];

  constructor(sessionDir = 'sessions') {
    this.startedAt = new Date();
    this.sessionId = this.startedAt.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    this.sessionDir = sessionDir;
    mkdirSync(this.sessionDir, { recursive: true });
    this.sessionFile = join(this.sessionDir, `${this.sessionId}.jsonl`);
    this.signalsFile = join(this.sessionDir, `${this.sessionId}_signals.jsonl`);
  }

  setStartingBalance(balanceCents: number): void {
    this.startingBalanceCents = balanceCents;
  }

  getStartingBalance(): number {
    return this.startingBalanceCents;
  }

  getTradeCount(): number {
    return this.trades.length;
  }

  recordSlotUtilization(active: number, max: number): void {
    this.slotSamples.push({ ts: Date.now(), active, max });
  }

  recordScannerSnapshot(snapshot: { rejectReasons: Record<string, number>; totalBooks: number; withBids: number; twoSided: number; nearMisses?: Array<{ ticker: string; reason: string; bid: number | null; ask: number | null; spread: number | null }> }): void {
    this.scannerSnapshots.push({ ts: Date.now(), ...snapshot });
  }

  recordNearMiss(signal: NearMissSignal): void {
    this.nearMissCount++;
    appendFileSync(this.signalsFile, JSON.stringify({ type: 'near_miss', ...signal }) + '\n');
  }

  getNearMissCount(): number {
    return this.nearMissCount;
  }

  getNetPnlCents(): number {
    return this.trades.reduce((sum, t) => sum + getCanonicalTradeNetPnl(t), 0);
  }

  getTrades(): CompletedTrade[] {
    return this.trades;
  }

  getInvariantEvents(): SessionInvariantEvent[] {
    return this.invariantEvents;
  }

  getCurrentInvariantStats(): SessionSummary['stats']['invariantStats'] {
    return computeSummaryStats(this.trades, this.invariantEvents, {
      totalTrades: 0,
      wins: 0,
      losses: 0,
      breakeven: 0,
      winRate: 0,
      grossPnlCents: 0,
      totalFeesCents: 0,
      netPnlCents: 0,
      avgHoldTimeMs: 0,
      avgWinCents: 0,
      avgLossCents: 0,
      bestTradeCents: 0,
      worstTradeCents: 0,
      marketsTraded: [],
      temperatureBreakdown: {
        hot: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        warm: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        cool: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        cold: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        freezing: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
      },
      strategyBreakdown: undefined,
      slotUtilization: undefined,
      manualInterventions: undefined,
      scannerStats: undefined,
      invariantStats: undefined,
    }).invariantStats;
  }

  recordTrade(trade: CompletedTrade): void {
    if (trade.exchangeTradeId) {
      const duplicate = this.trades.some((existing) => existing.exchangeTradeId === trade.exchangeTradeId);
      if (duplicate) return;
    }
    this.trades.push(trade);
    // Append to JSONL file immediately for crash safety
    appendFileSync(this.sessionFile, JSON.stringify({ type: 'trade', ...trade }) + '\n');
  }

  recordInvariantEvent(event: SessionInvariantEvent): void {
    this.invariantEvents.push(event);
    appendFileSync(this.sessionFile, JSON.stringify({ type: 'invariant', ...event }) + '\n');
  }

  /** Update a trade with actual PnL from Kalshi's fill API */
  updateTradeKalshiPnl(market: string, closedAt: string, kalshiPnl: number, kalshiFees: number, kalshiContracts: number): void {
    // Find the trade matching both market AND closedAt (unique key for multi-trade-per-market)
    for (let i = this.trades.length - 1; i >= 0; i--) {
      if (this.trades[i].market === market && this.trades[i].closedAt === closedAt) {
        const trade = this.trades[i];
        const estimatedPnlCents = applyTradeKalshiReconciliation(trade, {
          kalshiPnlCents: kalshiPnl,
          kalshiFeesCents: kalshiFees,
          kalshiContracts,
        });
        // Append reconciliation as JSONL entry for crash safety
        appendFileSync(this.sessionFile, JSON.stringify({
          type: 'kalshi_reconcile', market, closedAt,
          estimatedPnlCents,
          kalshiPnlCents: kalshiPnl, kalshiFeesCents: kalshiFees, kalshiContracts,
        }) + '\n');
        return;
      }
    }
    // No match — don't fall back to ticker-only matching (would corrupt multi-trade-per-market)
  }

  /** Reconcile ALL trades for a market as a single session.
   *  Distributes Kalshi PnL proportionally across per-fill trades. */
  reconcileSessionTrades(market: string, kalshiPnl: number, kalshiFees: number, kalshiContracts: number): void {
    const sessionTrades = this.trades.filter(t => t.market === market && t.kalshiPnlCents == null);
    if (sessionTrades.length === 0) return;

    this.reconcileTradeGroup(
      sessionTrades,
      market,
      sessionTrades[sessionTrades.length - 1].closedAt,
      kalshiPnl,
      kalshiFees,
      kalshiContracts,
    );
  }

  reconcileTradeGroup(
    trades: CompletedTrade[],
    market: string,
    closedAt: string,
    kalshiPnl: number,
    kalshiFees: number,
    kalshiContracts: number,
  ): void {
    if (trades.length === 0) return;

    const totalEstimated = applyGroupedKalshiReconciliation(trades, {
      kalshiPnlCents: kalshiPnl,
      kalshiFeesCents: kalshiFees,
      kalshiContracts,
    });

    // Single JSONL entry for the whole session reconciliation
    appendFileSync(this.sessionFile, JSON.stringify({
      type: 'kalshi_reconcile', market,
      closedAt,
      estimatedPnlCents: totalEstimated,
      kalshiPnlCents: kalshiPnl, kalshiFeesCents: kalshiFees, kalshiContracts,
      tradesReconciled: trades.length,
    }) + '\n');
  }

  /** Update a specific trade with stop-loss follow-up data */
  updateStopLossFollowUp(market: string, closedAt: string, followUp: NonNullable<CompletedTrade['stopLossFollowUp']>): void {
    // Match by market + closedAt (unique key for multi-trade-per-market)
    for (let i = this.trades.length - 1; i >= 0; i--) {
      if (this.trades[i].market === market && this.trades[i].closedAt === closedAt && this.trades[i].stopLoss) {
        this.trades[i].stopLossFollowUp = followUp;
        appendFileSync(this.sessionFile, JSON.stringify({ type: 'stop_loss_followup', market, closedAt, ...followUp }) + '\n');
        return;
      }
    }
  }

  generateSummary(endingBalanceCents: number | null, abandonedPositions: AbandonedPosition[]): SessionSummary {
    const now = new Date();
    // Slot utilization stats
    const slotUtil = this.slotSamples.length > 0 ? {
      samples: this.slotSamples.length,
      avgActive: this.slotSamples.reduce((s, x) => s + x.active, 0) / this.slotSamples.length,
      maxObserved: Math.max(...this.slotSamples.map(x => x.active)),
      maxSlots: this.slotSamples[this.slotSamples.length - 1].max,
      pctAtCapacity: this.slotSamples.filter(x => x.active >= x.max).length / this.slotSamples.length,
    } : undefined;

    // Scanner rejection stats (averaged across all snapshots)
    const scannerStats = this.scannerSnapshots.length > 0 ? (() => {
      const n = this.scannerSnapshots.length;
      const avgReasons: Record<string, number> = {};
      for (const snap of this.scannerSnapshots) {
        for (const [reason, count] of Object.entries(snap.rejectReasons)) {
          avgReasons[reason] = (avgReasons[reason] ?? 0) + count / n;
        }
      }
      // Round averages
      for (const k of Object.keys(avgReasons)) avgReasons[k] = Math.round(avgReasons[k]);
      return {
        samples: n,
        avgTotalBooks: Math.round(this.scannerSnapshots.reduce((s, x) => s + x.totalBooks, 0) / n),
        avgWithBids: Math.round(this.scannerSnapshots.reduce((s, x) => s + x.withBids, 0) / n),
        avgTwoSided: Math.round(this.scannerSnapshots.reduce((s, x) => s + x.twoSided, 0) / n),
        avgRejectReasons: avgReasons,
      };
    })() : undefined;

    const stats = computeSummaryStats(this.trades, this.invariantEvents, {
      totalTrades: 0,
      wins: 0,
      losses: 0,
      breakeven: 0,
      winRate: 0,
      grossPnlCents: 0,
      totalFeesCents: 0,
      netPnlCents: 0,
      avgHoldTimeMs: 0,
      avgWinCents: 0,
      avgLossCents: 0,
      bestTradeCents: 0,
      worstTradeCents: 0,
      marketsTraded: [],
      temperatureBreakdown: {
        hot: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        warm: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        cool: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        cold: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        freezing: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
      },
      strategyBreakdown: undefined,
      slotUtilization: slotUtil,
      manualInterventions: undefined,
      scannerStats,
      invariantStats: undefined,
    });

    return {
      sessionId: this.sessionId,
      dataset: 'v5',
      startedAt: this.startedAt.toISOString(),
      endedAt: now.toISOString(),
      durationMs: now.getTime() - this.startedAt.getTime(),
      startingBalanceCents: this.startingBalanceCents,
      endingBalanceCents,
      trades: this.trades,
      abandonedPositions,
      stats,
    };
  }

  writeSummary(summary: SessionSummary): string {
    const summaryFile = join(this.sessionDir, `${this.sessionId}_summary.json`);
    writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + '\n');
    return summaryFile;
  }

  formatSummaryText(summary: SessionSummary): string {
    const dur = Math.round(summary.durationMs / 60_000);
    const lines = [
      `\n${'═'.repeat(60)}`,
      `  SESSION SUMMARY — ${summary.sessionId}`,
      `${'═'.repeat(60)}`,
      `  Duration:    ${dur} minutes`,
      `  Balance:     ${summary.startingBalanceCents}c → ${summary.endingBalanceCents ?? '?'}c`,
      ``,
      `  Trades:      ${summary.stats.totalTrades} total (${summary.stats.wins}W / ${summary.stats.losses}L / ${summary.stats.breakeven}BE)`,
      `  Win rate:    ${(summary.stats.winRate * 100).toFixed(0)}%`,
      `  Net P&L:     ${summary.stats.netPnlCents >= 0 ? '+' : ''}${summary.stats.netPnlCents}c`,
      `  Gross P&L:   ${summary.stats.grossPnlCents >= 0 ? '+' : ''}${summary.stats.grossPnlCents}c`,
      `  Fees:        -${summary.stats.totalFeesCents}c`,
      `  Avg hold:    ${Math.round(summary.stats.avgHoldTimeMs / 1000)}s`,
      `  Best trade:  ${summary.stats.bestTradeCents >= 0 ? '+' : ''}${summary.stats.bestTradeCents}c`,
      `  Worst trade: ${summary.stats.worstTradeCents >= 0 ? '+' : ''}${summary.stats.worstTradeCents}c`,
    ];

    // Temperature breakdown
    const tb = summary.stats.temperatureBreakdown;
    const tempTiers = (['hot', 'warm', 'cool', 'cold', 'freezing'] as const).filter(t => tb[t].trades > 0);
    if (tempTiers.length > 0) {
      lines.push(``, `  Temperature breakdown:`);
      for (const tier of tempTiers) {
        const b = tb[tier];
        const pnlStr = `${b.pnlCents >= 0 ? '+' : ''}${b.pnlCents}c`;
        const holdStr = `${Math.round(b.avgHoldTimeMs / 1000)}s`;
        lines.push(`    ${tier.padEnd(5)}: ${b.trades} trades, ${pnlStr} P&L, avg hold ${holdStr}`);
      }
    }

    // Slot utilization
    if (summary.stats.slotUtilization) {
      const su = summary.stats.slotUtilization;
      lines.push(``, `  Slot utilization (${su.samples} samples):`);
      lines.push(`    Avg active: ${su.avgActive.toFixed(1)} / ${su.maxSlots}`);
      lines.push(`    Peak:       ${su.maxObserved} / ${su.maxSlots}`);
      lines.push(`    At capacity: ${(su.pctAtCapacity * 100).toFixed(0)}% of time`);
    }

    // Manual interventions
    if (summary.stats.manualInterventions) {
      const mi = summary.stats.manualInterventions;
      lines.push(``, `  Manual interventions:`);
      if (mi.holds > 0) lines.push(`    Hold overrides: ${mi.holds} — ${mi.holdTrades.join(', ')}`);
      if (mi.dumps > 0) lines.push(`    Manual dumps:   ${mi.dumps} — ${mi.dumpTrades.join(', ')}`);
    }

    if (summary.stats.invariantStats) {
      const inv = summary.stats.invariantStats;
      lines.push(``, `  Runtime invariants:`);
      lines.push(`    Events: ${inv.totalEvents}`);
      lines.push(`    Peak exposure: ${inv.maxEffectiveExposure} effective, ${inv.maxContractsHeld} held, ${inv.maxListedContracts} listed`);
      if (inv.exposureCapBreaches > 0) lines.push(`    Exposure cap breaches: ${inv.exposureCapBreaches}`);
      if (inv.positionSyncCorrections > 0) lines.push(`    Position sync corrections: ${inv.positionSyncCorrections}`);
      if (inv.ledgerSyncCorrections > 0) lines.push(`    Ledger sync corrections: ${inv.ledgerSyncCorrections}`);
      if (inv.staleOrdersCleared > 0) lines.push(`    Stale orders cleared: ${inv.staleOrdersCleared}`);
      if (inv.ghostSharesDetected > 0) lines.push(`    Ghost-share detections: ${inv.ghostSharesDetected}`);
      if (inv.oversellDetections > 0) lines.push(`    Oversell detections: ${inv.oversellDetections}`);
    }

    if (summary.abandonedPositions.length > 0) {
      lines.push(``, `  ⚠ Abandoned positions: ${summary.abandonedPositions.length}`);
      for (const pos of summary.abandonedPositions) {
        lines.push(`    - ${pos.market} (${pos.side} @ ${pos.entryPrice}c, state: ${pos.state})`);
      }
    }

    // Kalshi reconciliation status
    const reconciledTrades = this.trades.filter(t => t.kalshiPnlCents !== undefined);
    const unreconciledTrades = this.trades.filter(t => t.kalshiPnlCents === undefined);
    if (reconciledTrades.length > 0) {
      const totalDrift = reconciledTrades.reduce((sum, t) => sum + (getCanonicalTradeNetPnl(t) - getEstimatedTradeNetPnl(t)), 0);
      lines.push(``, `  Kalshi reconciliation: ${reconciledTrades.length}/${this.trades.length} trades verified`);
      if (unreconciledTrades.length > 0) {
        lines.push(`    ${unreconciledTrades.length} trades still using fee-model estimate`);
      }
      if (totalDrift !== 0) {
        lines.push(`    Total estimate drift: ${totalDrift >= 0 ? '+' : ''}${totalDrift}c`);
      }
    }

    // Balance reconciliation: compare Kalshi's actual balance change vs internal P&L
    if (summary.endingBalanceCents !== null && summary.startingBalanceCents > 0) {
      const actualChange = summary.endingBalanceCents - summary.startingBalanceCents;
      const internalPnl = summary.stats.netPnlCents;
      const drift = actualChange - internalPnl;
      if (drift !== 0) {
        lines.push(``, `  ⚠ P&L MISMATCH — Kalshi balance changed ${actualChange >= 0 ? '+' : ''}${actualChange}c but internal P&L is ${internalPnl >= 0 ? '+' : ''}${internalPnl}c (drift: ${drift >= 0 ? '+' : ''}${drift}c)`);
        lines.push(`    Kalshi is source of truth. Investigate if drift is significant.`);
      } else {
        lines.push(``, `  ✓ P&L reconciled: internal matches Kalshi balance change`);
      }
    }

    if (summary.stats.marketsTraded.length > 0) {
      lines.push(``, `  Markets: ${summary.stats.marketsTraded.join(', ')}`);
    }

    lines.push(`${'═'.repeat(60)}\n`);
    return lines.join('\n');
  }
}
