import type { Cents, Side } from '../api/types.js';
import { cents } from '../api/types.js';
import type { OrderBookState } from '../state/order-book.js';
import { getBestYesBid, getBestNoBid, getDepth, getExitDepth, getSubstantialBid } from '../state/order-book.js';
import { calculateNetPnl } from '../utils/fees.js';
import { contracts } from '../api/types.js';

export interface EntrySignal {
  side: Side;
  entryPrice: Cents;     // bid+1
  expectedExit: Cents;   // implied ask - 1
  expectedNetPnl: Cents;
  spreadPercent: number;
}

export interface ScannerConfig {
  minSpreadPercent: number;
  maxSpreadPercent: number;
  spreadPersistenceSnapshots: number;
  minDepth: number;
  minExitDepth: number;
  minEntryPrice: number;
  maxEntryPrice: number;
  startupCooldownMs: number;
  minSubstantialDepth: number;
}

export const DEFAULT_SCANNER_CONFIG: ScannerConfig = {
  minSpreadPercent: 8,
  maxSpreadPercent: 15,
  spreadPersistenceSnapshots: 4,
  minDepth: 1,
  minExitDepth: 1,
  minEntryPrice: 40,
  maxEntryPrice: 85,
  startupCooldownMs: 30_000,
  minSubstantialDepth: 10,
};

/** Minimum quiet period (ms) with no bid movement before placing an entry */
export const BOOK_QUIET_MS = 5_000;

/** Tracks price history and spread persistence per market */
export class MarketTracker {
  private priceHistory: number[] = [];
  private askHistory: number[] = [];
  private spreadAboveThresholdCount = 0;
  private lastSpreadAboveThreshold = false;
  readonly createdAt = Date.now();
  private lastBidChangeAt = Date.now();
  private lastSeenBid: number | null = null;
  /** Longer lookback buffer for crash detection (2-3 min / ~60-90 snapshots at 2s intervals) */
  private longPriceHistory: number[] = [];

  /** Last reason this market was rejected (for diagnostics) */
  lastRejectReason: string | null = null;
  /** Last crash detection evaluation (always populated for diagnostics, even when passed) */
  lastCrashCheck: string | null = null;

  /**
   * Evaluate orderbook for entry opportunity.
   * Works with single-sided books — Kalshi markets often only show bids on one side.
   * A YES bid at 30 implies a NO ask at 70, and vice versa.
   */
  evaluate(book: OrderBookState, config: ScannerConfig = DEFAULT_SCANNER_CONFIG, isTotalsMarket: boolean = false): EntrySignal | null {
    // Startup cooldown: don't enter for first N seconds after tracker creation
    // This prevents acting on the initial orderbook snapshot flood
    const age = Date.now() - this.createdAt;
    if (age < config.startupCooldownMs) {
      // Still track price history during cooldown so we have data when it ends
      const rawYesCooldown = getBestYesBid(book);
      const rawNoCooldown = getBestNoBid(book);
      if (rawYesCooldown !== null || rawNoCooldown !== null) {
        const yesBidCooldown = rawYesCooldown !== null ? (getSubstantialBid(book, 'yes', config.minSubstantialDepth) ?? rawYesCooldown) : null;
        const noBidCooldown = rawNoCooldown !== null ? (getSubstantialBid(book, 'no', config.minSubstantialDepth) ?? rawNoCooldown) : null;
        const bid = (yesBidCooldown !== null && noBidCooldown !== null)
          ? Math.max(yesBidCooldown, noBidCooldown)
          : (yesBidCooldown ?? noBidCooldown!);
        this.priceHistory.push(bid);
        if (this.priceHistory.length > 10) this.priceHistory.shift();
        this.longPriceHistory.push(bid);
        if (this.longPriceHistory.length > 90) this.longPriceHistory.shift();
      }
      this.lastRejectReason = `startup_cooldown(${Math.round((config.startupCooldownMs - age) / 1000)}s remaining)`;
      return null;
    }

    const rawYesBid = getBestYesBid(book);
    const rawNoBid = getBestNoBid(book);

    // Need at least one side with bids
    if (rawYesBid === null && rawNoBid === null) {
      this.lastRejectReason = 'empty_book';
      return null;
    }

    // Use substantial bids for pricing — skip thin levels (1-2 contract bot noise)
    const minSub = config.minSubstantialDepth;
    const yesBid = rawYesBid !== null ? (getSubstantialBid(book, 'yes', minSub) ?? rawYesBid) : null;
    const noBid = rawNoBid !== null ? (getSubstantialBid(book, 'no', minSub) ?? rawNoBid) : null;

    // Determine which side to enter based on available data
    let side: Side;
    let bid: number;
    let impliedAsk: number;

    if (yesBid !== null && noBid !== null) {
      // Both sides have bids — buy the favorite (higher-probability side).
      // Favorites have more exit liquidity and wide spreads on favorites
      // represent temporary inefficiency, not fundamental disagreement.
      // The favorite is the side where the bid is higher (market consensus).
      //
      // Totals under bias: on totals markets, recreational bettors overbet
      // the over (YES). When bids are within 3c, prefer NO (under) side.
      const bidsClose = Math.abs(yesBid - noBid) <= 3;
      const preferNo = isTotalsMarket && bidsClose;

      if (preferNo || (noBid > yesBid)) {
        side = 'no';
        bid = noBid;
        impliedAsk = 100 - yesBid; // NO ask = 100 - YES bid
      } else {
        side = 'yes';
        bid = yesBid;
        impliedAsk = 100 - noBid; // YES ask = 100 - NO bid
      }
    } else if (yesBid !== null) {
      side = 'yes';
      bid = yesBid;
      impliedAsk = Math.min(bid + 10, 95);
    } else {
      side = 'no';
      bid = noBid!;
      impliedAsk = Math.min(bid + 10, 95);
    }

    const spread = impliedAsk - bid;
    const spreadPercent = spread; // spread is already in cents out of 100
    const rawEntryPrice = bid + 1;

    // --- Price range filter: avoid longshots and expensive mid-range bets ---
    if (rawEntryPrice < config.minEntryPrice) {
      this.lastRejectReason = `price_too_low(entry=${rawEntryPrice}c)`;
      return null;
    }
    if (rawEntryPrice > config.maxEntryPrice) {
      this.lastRejectReason = `price_too_high(entry=${rawEntryPrice}c)`;
      return null;
    }

    // --- Max spread filter: wide spreads are illiquid or traps ---
    if (spreadPercent > config.maxSpreadPercent) {
      this.lastRejectReason = `spread_too_wide(${spreadPercent}%)`;
      return null;
    }

    // --- Track bid changes for quiet-book detection ---
    if (this.lastSeenBid !== null && bid !== this.lastSeenBid) {
      this.lastBidChangeAt = Date.now();
    }
    this.lastSeenBid = bid;

    // --- Track price and ask for stabilization ---
    this.priceHistory.push(bid);
    if (this.priceHistory.length > 10) this.priceHistory.shift();
    this.askHistory.push(impliedAsk);
    if (this.askHistory.length > 10) this.askHistory.shift();
    this.longPriceHistory.push(bid);
    if (this.longPriceHistory.length > 90) this.longPriceHistory.shift(); // ~3 min at 2s intervals

    if (!this.isPriceStabilized()) {
      this.lastRejectReason = 'price_unstable';
      return null;
    }

    // --- Spread persistence (reset if bid moved >2c during window) ---
    if (this.priceHistory.length >= config.spreadPersistenceSnapshots) {
      const windowStart = this.priceHistory[this.priceHistory.length - config.spreadPersistenceSnapshots];
      const bidDrift = Math.abs(bid - windowStart);
      if (bidDrift > 3) {
        this.spreadAboveThresholdCount = 0;
        this.lastRejectReason = `bid_drift_reset(${bidDrift}c over ${config.spreadPersistenceSnapshots} snapshots)`;
        return null;
      }
    }

    if (spreadPercent >= config.minSpreadPercent) {
      this.spreadAboveThresholdCount++;
      this.lastSpreadAboveThreshold = true;
    } else {
      this.spreadAboveThresholdCount = 0;
      this.lastSpreadAboveThreshold = false;
    }

    if (this.spreadAboveThresholdCount < config.spreadPersistenceSnapshots) {
      this.lastRejectReason = `spread_persistence(${this.spreadAboveThresholdCount}/${config.spreadPersistenceSnapshots},spread=${spreadPercent.toFixed(1)}%)`;
      return null;
    }

    // --- Ask price stability: reject if the ask we'd buy at has drifted >2c
    //     during the spread persistence window. A stable spread with a falling
    //     ask means we're entering a declining market. ---
    if (!this.isAskStable(config.spreadPersistenceSnapshots)) {
      this.lastRejectReason = `ask_unstable(drift=${this.getAskDrift(config.spreadPersistenceSnapshots)}c)`;
      return null;
    }

    // --- Price momentum filter: reject falling markets. We count up vs down
    //     ticks and require the market is not declining. Flat is fine.
    //     Uses a wider window (6 snapshots ~12s) than spread persistence
    //     because momentum needs more data points to be meaningful. ---
    const momentumWindow = Math.max(config.spreadPersistenceSnapshots, 6);
    if (!this.hasBidMomentum(momentumWindow)) {
      this.lastRejectReason = `no_momentum(${this.getMomentumDescription(momentumWindow)})`;
      return null;
    }

    // --- Long-window crash detection: reject if price dropped significantly over 2-3 min.
    //     This catches the "crash then pause" pattern where a market drops 10c+,
    //     stabilizes briefly, and our short-window checks see "flat" and let us in.
    //     The spread we see is the aftermath of a crash, not a real opportunity. ---
    if (!this.isLongTermTrendOk()) {
      this.lastRejectReason = `post_crash(${this.getLongTermDescription()})`;
      return null;
    }

    // --- Depth check (only on the side we're entering) ---
    const entryDepth = getDepth(book, side);
    if (entryDepth < config.minDepth) {
      this.lastRejectReason = `low_depth(${side}=${entryDepth})`;
      return null;
    }

    // --- Exit-side depth check: don't enter if nobody to sell to ---
    const exitDepth = getExitDepth(book, side);
    if (exitDepth < config.minExitDepth) {
      this.lastRejectReason = `low_exit_depth(${side}_exit=${exitDepth})`;
      return null;
    }

    // --- Book quiet check: don't enter while the book is actively moving ---
    const msSinceLastChange = Date.now() - this.lastBidChangeAt;
    if (msSinceLastChange < BOOK_QUIET_MS) {
      this.lastRejectReason = `book_active(${Math.round((BOOK_QUIET_MS - msSinceLastChange) / 1000)}s until quiet)`;
      return null;
    }

    // --- Pre-entry P&L check ---
    const entryPrice = cents(bid + 1); // bid+1 to get priority
    const expectedExit = cents(impliedAsk - 1); // ask-1

    if (expectedExit <= entryPrice) {
      this.lastRejectReason = `no_spread(entry=${entryPrice},exit=${expectedExit})`;
      return null;
    }

    const expectedNetPnl = calculateNetPnl(entryPrice, expectedExit, contracts(1));
    if (expectedNetPnl < 1) {
      this.lastRejectReason = `pnl_too_low(net=${expectedNetPnl}c)`;
      return null;
    }

    this.lastRejectReason = null;
    return {
      side,
      entryPrice,
      expectedExit,
      expectedNetPnl,
      spreadPercent,
    };
  }

  /**
   * Check if price has stabilized:
   * - At least 5 snapshots of history
   * - Price is NOT in a downtrend (falling knife detection)
   *   Reject if net change over last 5 snapshots is down > 2c,
   *   OR if last 3 are strictly declining (classic knife pattern).
   *   This catches gradual declines and bouncy declines, not just
   *   strict monotonic drops.
   */
  private isPriceStabilized(): boolean {
    if (this.priceHistory.length < 5) return false;

    const len = this.priceHistory.length;

    // Classic knife: last 3 strictly declining
    const p1 = this.priceHistory[len - 3];
    const p2 = this.priceHistory[len - 2];
    const p3 = this.priceHistory[len - 1];
    if (p1 > p2 && p2 > p3) return false;

    // Wider net decline: reject if price dropped > 2c over last 5 snapshots.
    // Tightened from -3c to catch staircase declines (50→49→49→48→48).
    const netChange = this.priceHistory[len - 1] - this.priceHistory[len - 5];
    if (netChange < -2) return false;

    return true;
  }

  /** Check if the entry-side ask has been stable (drift ≤ 5c) over N snapshots */
  private isAskStable(snapshots: number): boolean {
    if (this.askHistory.length < snapshots) return true; // not enough data, allow
    return Math.abs(this.getAskDrift(snapshots)) <= 5;
  }

  /** Get ask price drift (max - min) over last N snapshots */
  private getAskDrift(snapshots: number): number {
    const recent = this.askHistory.slice(-snapshots);
    if (recent.length < 2) return 0;
    return Math.max(...recent) - Math.min(...recent);
  }

  /**
   * Check bid is not in a downtrend. We are market makers, not momentum chasers.
   * We want STABLE or gently rising markets, not actively falling ones.
   * Reject if net change is negative (falling market) or more downs than ups.
   */
  private hasBidMomentum(snapshots: number): boolean {
    if (this.priceHistory.length < snapshots) return false;
    const recent = this.priceHistory.slice(-snapshots);
    let ups = 0;
    let downs = 0;
    for (let i = 1; i < recent.length; i++) {
      if (recent[i] > recent[i - 1]) ups++;
      else if (recent[i] < recent[i - 1]) downs++;
    }
    const netChange = recent[recent.length - 1] - recent[0];
    return ups >= downs && netChange >= 0;
  }

  private getMomentumDescription(snapshots: number): string {
    if (this.priceHistory.length < snapshots) return 'insufficient_data';
    const recent = this.priceHistory.slice(-snapshots);
    let ups = 0, downs = 0;
    for (let i = 1; i < recent.length; i++) {
      if (recent[i] > recent[i - 1]) ups++;
      else if (recent[i] < recent[i - 1]) downs++;
    }
    const net = recent[recent.length - 1] - recent[0];
    return `ups=${ups},downs=${downs},net=${net > 0 ? '+' : ''}${net}c`;
  }

  /**
   * Long-window trend check: reject entries where the market has dropped
   * significantly over a longer lookback. Soft filter — we mostly want to
   * catch clear downtrends, not block flat or gently rising markets.
   *
   * - Reject if price dropped >= 6c from 2-3 min ago (post-crash)
   * - Reject if the long window shows a clear downtrend (more downs than ups
   *   AND net negative). Flat or gently rising is fine.
   */
  private isLongTermTrendOk(): boolean {
    // Need at least 20 snapshots (~40s) to have meaningful data.
    // Lowered from 30 to close the gap where crashes go undetected.
    if (this.longPriceHistory.length < 20) {
      this.lastCrashCheck = `window_too_small(${this.longPriceHistory.length}/20)`;
      return true;
    }

    const len = this.longPriceHistory.length;
    const current = this.longPriceHistory[len - 1];

    // Check against price from ~2 min ago (60 snapshots back at 2s intervals)
    const lookback2min = Math.min(60, len - 1);
    const price2minAgo = this.longPriceHistory[len - 1 - lookback2min];
    const dropFrom2min = price2minAgo - current;

    // Soft trend check over full long window
    let ups = 0;
    let downs = 0;
    for (let i = 1; i < len; i++) {
      if (this.longPriceHistory[i] > this.longPriceHistory[i - 1]) ups++;
      else if (this.longPriceHistory[i] < this.longPriceHistory[i - 1]) downs++;
    }
    const netChange = current - this.longPriceHistory[0];

    // Always record the evaluation for diagnostics
    this.lastCrashCheck = `drop2m=${dropFrom2min}c,net=${netChange > 0 ? '+' : ''}${netChange}c,ups=${ups},downs=${downs},window=${len}`;

    // Hard reject: dropped 6c+ from 2 min ago — this is a crash aftermath.
    // On a 65-91c entry range, 6c is a significant move (7-9%).
    // Previous 10c threshold let too many post-crash entries through.
    if (dropFrom2min >= 6) return false;

    // Soft downtrend: net down 3c+ AND downs outnumber ups by 1.5x+
    // Tightened from -4c/2x to catch gradual bleeds that were slipping through
    if (netChange <= -3 && downs >= ups * 1.5) return false;

    return true;
  }

  private getLongTermDescription(): string {
    if (this.longPriceHistory.length < 2) return 'insufficient_data';
    const len = this.longPriceHistory.length;
    const current = this.longPriceHistory[len - 1];
    const lookback = Math.min(60, len - 1);
    const priceAgo = this.longPriceHistory[len - 1 - lookback];
    const drop = priceAgo - current;
    const net = current - this.longPriceHistory[0];
    return `drop_${lookback}snap=${drop}c,net=${net > 0 ? '+' : ''}${net}c,window=${len}`;
  }

  reset(): void {
    this.priceHistory = [];
    this.askHistory = [];
    this.longPriceHistory = [];
    this.spreadAboveThresholdCount = 0;
    this.lastSpreadAboveThreshold = false;
    this.lastRejectReason = null;
    this.lastBidChangeAt = Date.now();
    this.lastSeenBid = null;
  }
}
