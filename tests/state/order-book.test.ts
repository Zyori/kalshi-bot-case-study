import { describe, it, expect } from 'vitest';
import {
  createOrderBook,
  applySnapshot,
  applyDelta,
  getBestYesBid,
  getBestNoBid,
  getYesAsk,
  getNoAsk,
  getYesSpread,
  getNoSpread,
  getDepth,
  isStale,
} from '../../src/state/order-book.js';
import { marketTicker, cents } from '../../src/api/types.js';

const TICKER = marketTicker('TEST-MKT');

describe('OrderBook', () => {
  it('creates empty book', () => {
    const book = createOrderBook(TICKER);
    expect(book.yes).toHaveLength(0);
    expect(book.no).toHaveLength(0);
    expect(getBestYesBid(book)).toBeNull();
  });

  describe('applySnapshot', () => {
    it('applies and sorts snapshot', () => {
      let book = createOrderBook(TICKER);
      book = applySnapshot(book, [[30, 5], [40, 10], [35, 3]], [[55, 8], [60, 4]], 1);

      expect(getBestYesBid(book)).toBe(40);
      expect(getBestNoBid(book)).toBe(60);
      expect(book.yes).toHaveLength(3);
      expect(book.yes[0].price).toBe(40); // sorted descending
      expect(book.yes[1].price).toBe(35);
      expect(book.yes[2].price).toBe(30);
    });
  });

  describe('applyDelta', () => {
    it('adds new price level', () => {
      let book = createOrderBook(TICKER);
      book = applySnapshot(book, [[40, 10]], [[55, 8]], 1);
      const updated = applyDelta(book, 'yes', 35, 5, 2);

      expect(updated.yes).toHaveLength(2);
      expect(updated.yes[1].price).toBe(35);
      expect(updated.yes[1].quantity).toBe(5);
    });

    it('updates existing price level', () => {
      let book = createOrderBook(TICKER);
      book = applySnapshot(book, [[40, 10]], [[55, 8]], 1);
      const updated = applyDelta(book, 'yes', 40, -3, 2);

      expect(updated.yes[0].quantity).toBe(7);
    });

    it('removes level when quantity reaches zero', () => {
      let book = createOrderBook(TICKER);
      book = applySnapshot(book, [[40, 10]], [[55, 8]], 1);
      const updated = applyDelta(book, 'yes', 40, -10, 2);

      expect(updated.yes).toHaveLength(0);
    });

    it('handles non-sequential seq numbers', () => {
      let book = createOrderBook(TICKER);
      book = applySnapshot(book, [[40, 10]], [[55, 8]], 1);
      const result = applyDelta(book, 'yes', 35, 5, 5); // gap is OK — seq is global, not per-book

      expect(result.yes).toHaveLength(2);
      expect(result.lastSeq).toBe(5);
    });

    it('handles sequential deltas', () => {
      let book = createOrderBook(TICKER);
      book = applySnapshot(book, [[40, 10]], [[55, 8]], 1);

      let updated = applyDelta(book, 'yes', 42, 3, 2);
      updated = applyDelta(updated, 'no', 58, 2, 3);
      expect(updated.lastSeq).toBe(3);
    });
  });

  describe('spread calculations', () => {
    it('calculates YES spread', () => {
      let book = createOrderBook(TICKER);
      // YES bid = 40, NO bid = 55 → YES ask = 45
      // YES spread = 45 - 40 = 5
      book = applySnapshot(book, [[40, 10]], [[55, 8]], 1);

      expect(getYesAsk(book)).toBe(45);
      expect(getYesSpread(book)).toBe(5);
    });

    it('calculates NO spread', () => {
      let book = createOrderBook(TICKER);
      // YES bid = 40, NO bid = 55
      // NO ask = 100 - 40 = 60
      // NO spread = 60 - 55 = 5
      book = applySnapshot(book, [[40, 10]], [[55, 8]], 1);

      expect(getNoAsk(book)).toBe(60);
      expect(getNoSpread(book)).toBe(5);
    });

    it('returns null spread when one side empty', () => {
      let book = createOrderBook(TICKER);
      book = applySnapshot(book, [[40, 10]], [], 1);

      expect(getYesSpread(book)).toBeNull();
      expect(getNoAsk(book)).toBe(60);
    });
  });

  describe('depth', () => {
    it('sums quantity across levels', () => {
      let book = createOrderBook(TICKER);
      book = applySnapshot(book, [[40, 10], [35, 5], [30, 3]], [[55, 8]], 1);

      expect(getDepth(book, 'yes')).toBe(18);
      expect(getDepth(book, 'no')).toBe(8);
    });
  });

  describe('staleness', () => {
    it('detects stale book', () => {
      let book = createOrderBook(TICKER);
      // Force old timestamp
      book = { ...book, lastUpdateMs: Date.now() - 15_000 };
      expect(isStale(book, 10_000)).toBe(true);
    });

    it('detects fresh book', () => {
      const book = createOrderBook(TICKER);
      expect(isStale(book, 10_000)).toBe(false);
    });
  });
});
