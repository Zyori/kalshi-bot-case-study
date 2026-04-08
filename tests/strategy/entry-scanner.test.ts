import { describe, it, expect } from 'vitest';
import { MarketTracker } from '../../src/strategy/entry-scanner.js';
import { createOrderBook, applySnapshot } from '../../src/state/order-book.js';
import { marketTicker } from '../../src/api/types.js';

const TICKER = marketTicker('TEST-MKT');

// Config matching production defaults — cooldown disabled for unit tests
const cfg = {
  minSpreadPercent: 8,
  maxSpreadPercent: 15,
  spreadPersistenceSnapshots: 5,
  minDepth: 1,
  minExitDepth: 1,
  minEntryPrice: 15,
  maxEntryPrice: 40,
  startupCooldownMs: 0,
};

function makeBook(yesBids: Array<[number, number]>, noBids: Array<[number, number]>) {
  let book = createOrderBook(TICKER);
  return applySnapshot(book, yesBids, noBids, 1);
}

describe('MarketTracker', () => {
  it('returns null on first evaluation (insufficient history)', () => {
    const tracker = new MarketTracker();
    // Single-sided YES book at 30 → entry=31, within cfg range [15,40]
    const book = makeBook([[30, 10]], []);
    const singleCfg = { ...cfg, minExitDepth: 0 };
    expect(tracker.evaluate(book, singleCfg)).toBeNull();
    expect(tracker.lastRejectReason).toBe('price_unstable');
  });

  it('returns null on empty book', () => {
    const tracker = new MarketTracker();
    const book = makeBook([], []);
    expect(tracker.evaluate(book, cfg)).toBeNull();
    expect(tracker.lastRejectReason).toBe('empty_book');
  });

  it('works with single-sided YES book', () => {
    const tracker = new MarketTracker();
    // Only YES bids at 30 — implied ask capped at min(40, 95) = 40
    // spread = 10, entry at 31, exit at 39
    // Single-sided: no exit depth, so minExitDepth must be 0
    const singleCfg = { ...cfg, minExitDepth: 0 };
    const book = makeBook([[30, 10]], []);
    let signal = null;
    for (let i = 0; i < 7; i++) {
      signal = tracker.evaluate(book, singleCfg);
    }
    expect(signal).not.toBeNull();
    expect(signal!.side).toBe('yes');
    expect(signal!.entryPrice).toBe(31);
  });

  it('works with single-sided NO book', () => {
    const tracker = new MarketTracker();
    // Only NO bids at 30 — entry at 31
    const singleCfg = { ...cfg, minExitDepth: 0 };
    const book = makeBook([], [[30, 8]]);
    let signal = null;
    for (let i = 0; i < 7; i++) {
      signal = tracker.evaluate(book, singleCfg);
    }
    expect(signal).not.toBeNull();
    expect(signal!.side).toBe('no');
    expect(signal!.entryPrice).toBe(31);
  });

  it('detects entry signal with two-sided book — buys the favorite', () => {
    const tracker = new MarketTracker();
    // YES bid=30, NO bid=60
    // NO is the favorite (higher bid). NO ask = 100-30 = 70, spread = 70-60 = 10
    // Entry at 61 — but that exceeds maxEntryPrice(40), so use wider config
    const wideCfg = { ...cfg, maxEntryPrice: 65 };
    const book = makeBook([[30, 10]], [[60, 8]]);
    let signal = null;
    for (let i = 0; i < 7; i++) {
      signal = tracker.evaluate(book, wideCfg);
    }
    expect(signal).not.toBeNull();
    expect(signal!.side).toBe('no'); // NO is the favorite (higher bid)
    expect(signal!.entryPrice).toBe(61);
    expect(signal!.expectedNetPnl).toBeGreaterThan(0);
  });

  it('rejects when entry price too high', () => {
    const tracker = new MarketTracker();
    // YES bid=50, NO bid=30 → YES is favorite, entry=51 exceeds maxEntryPrice=40
    const book = makeBook([[50, 10]], [[30, 8]]);
    for (let i = 0; i < 10; i++) {
      tracker.evaluate(book, cfg);
    }
    expect(tracker.lastRejectReason).toContain('price_too_high');
  });

  it('rejects when entry price too low', () => {
    const tracker = new MarketTracker();
    // YES bid=10, no NO bids → entry=11, below minEntryPrice=15
    const book = makeBook([[10, 5]], []);
    for (let i = 0; i < 10; i++) {
      tracker.evaluate(book, cfg);
    }
    expect(tracker.lastRejectReason).toContain('price_too_low');
  });

  it('rejects when spread too narrow', () => {
    const tracker = new MarketTracker();
    // Single-sided YES bid=30 → impliedAsk=40, spread=10
    // Use minSpreadPercent=12 so the 10c spread is too narrow
    const narrowCfg = { ...cfg, minSpreadPercent: 12 };
    const book = makeBook([[30, 10]], []);
    for (let i = 0; i < 10; i++) {
      tracker.evaluate(book, narrowCfg);
    }
    expect(tracker.evaluate(book, narrowCfg)).toBeNull();
    expect(tracker.lastRejectReason).toContain('spread_persistence');
  });

  it('resets spread count when spread narrows', () => {
    const tracker = new MarketTracker();
    const wideBook = makeBook([[30, 10]], []);
    tracker.evaluate(wideBook, cfg);
    tracker.evaluate(wideBook, cfg);

    // Narrow spread interrupts
    const narrowBook = makeBook([[48, 10]], [[50, 10]]);
    tracker.evaluate(narrowBook, cfg);

    // Wide again — needs persistence count to rebuild
    const signal = tracker.evaluate(wideBook, cfg);
    expect(signal).toBeNull();
  });

  it('resets tracker state', () => {
    const tracker = new MarketTracker();
    const book = makeBook([[30, 10]], []);
    for (let i = 0; i < 6; i++) {
      tracker.evaluate(book, cfg);
    }
    tracker.reset();
    expect(tracker.evaluate(book, cfg)).toBeNull();
  });

  it('rejects when exit-side depth is zero', () => {
    const tracker = new MarketTracker();
    // YES bid=30, no NO bids → exit depth for YES is NO side = 0
    const book = makeBook([[30, 10]], []);
    const strictCfg = { ...cfg, minExitDepth: 5 };
    for (let i = 0; i < 10; i++) {
      tracker.evaluate(book, strictCfg);
    }
    expect(tracker.lastRejectReason).toContain('low_exit_depth');
  });

  it('totals under bias: prefers NO when bids are close', () => {
    const tracker = new MarketTracker();
    const wideCfg = { ...cfg, maxEntryPrice: 50 };
    const book = makeBook([[45, 10]], [[46, 10]]);
    let signal = null;
    for (let i = 0; i < 7; i++) {
      signal = tracker.evaluate(book, wideCfg, true); // isTotalsMarket=true
    }
    expect(signal).not.toBeNull();
    expect(signal!.side).toBe('no');
  });

  it('totals under bias: no effect when bids are far apart', () => {
    const tracker = new MarketTracker();
    const wideCfg = { ...cfg, maxEntryPrice: 65 };
    const book = makeBook([[60, 10]], [[30, 10]]);
    let signal = null;
    for (let i = 0; i < 7; i++) {
      signal = tracker.evaluate(book, wideCfg, true);
    }
    expect(signal).not.toBeNull();
    expect(signal!.side).toBe('yes');
  });

  it('totals under bias: no effect on non-totals markets', () => {
    const tracker = new MarketTracker();
    const wideCfg = { ...cfg, maxEntryPrice: 50 };
    const book = makeBook([[46, 10]], [[45, 10]]);
    let signal = null;
    for (let i = 0; i < 7; i++) {
      signal = tracker.evaluate(book, wideCfg, false); // isTotalsMarket=false
    }
    expect(signal).not.toBeNull();
    expect(signal!.side).toBe('yes');
  });

  it('rejects falling knife — 3 consecutive declining bids', () => {
    const tracker = new MarketTracker();
    const singleCfg = { ...cfg, minExitDepth: 0 };
    // Feed declining bids: 35 → 33 → 31
    tracker.evaluate(makeBook([[35, 10]], []), singleCfg);
    tracker.evaluate(makeBook([[33, 10]], []), singleCfg);
    const result = tracker.evaluate(makeBook([[31, 10]], []), singleCfg);
    expect(result).toBeNull();
    expect(tracker.lastRejectReason).toBe('price_unstable');
  });

  it('allows entry when price stabilizes after decline', () => {
    const tracker = new MarketTracker();
    const singleCfg = { ...cfg, minExitDepth: 0 };
    // Decline then flatten: 35 → 33 → 31 → 31 → 31 ...
    tracker.evaluate(makeBook([[35, 10]], []), singleCfg);
    tracker.evaluate(makeBook([[33, 10]], []), singleCfg);
    tracker.evaluate(makeBook([[31, 10]], []), singleCfg); // falling knife
    // Now stabilize at 31
    let signal = null;
    for (let i = 0; i < 7; i++) {
      signal = tracker.evaluate(makeBook([[31, 10]], []), singleCfg);
    }
    expect(signal).not.toBeNull();
    expect(signal!.entryPrice).toBe(32);
  });

  it('startup cooldown rejects during cooldown period', () => {
    const tracker = new MarketTracker();
    const cooldownCfg = { ...cfg, startupCooldownMs: 30_000 };
    const book = makeBook([[30, 10]], []);
    // Should be rejected due to cooldown (tracker was just created)
    const result = tracker.evaluate(book, cooldownCfg);
    expect(result).toBeNull();
    expect(tracker.lastRejectReason).toContain('startup_cooldown');
  });
});
