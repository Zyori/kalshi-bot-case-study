import { describe, it, expect } from 'vitest';

/**
 * Tests the recovery logic that parses Kalshi API responses.
 *
 * These test the exact data transformations that caused the bug:
 * 1. Kalshi uses yes_price_dollars (decimal), not yes_price (cents)
 * 2. For NO positions, the exit price in cents = 100 - (yes_price_dollars * 100)
 * 3. Entry price is estimated as exitPrice - 3
 */

// Simulate the getOpenOrders price parsing (from kalshi-rest.ts)
function parseOrderPrice(order: Record<string, unknown>): number {
  const yesPriceDollars = (order.yes_price_dollars ?? 0) as number;
  const noPriceDollars = (order.no_price_dollars ?? 0) as number;
  const yesPrice = yesPriceDollars > 0
    ? Math.round(yesPriceDollars * 100)
    : (noPriceDollars > 0 ? 100 - Math.round(noPriceDollars * 100) : 0);
  return yesPrice;
}

// Simulate the recovery entry price estimation (from index.ts)
function estimateEntryPrice(side: string, yesPrice: number): number {
  const exitPriceCents = side === 'yes'
    ? yesPrice
    : (100 - yesPrice);
  return exitPriceCents - 3;
}

// Simulate recovery exit price calculation (from index.ts)
function recoveryExitPrice(side: string, yesPrice: number): number {
  return side === 'yes'
    ? yesPrice
    : (100 - yesPrice);
}

describe('Recovery price parsing', () => {
  describe('parseOrderPrice - Kalshi API field mapping', () => {
    it('parses YES sell order (yes_price_dollars = 0.60 → 60c)', () => {
      // Selling YES at 60c: yes_price_dollars = 0.60
      const order = { yes_price_dollars: 0.60, no_price_dollars: 0.40 };
      expect(parseOrderPrice(order)).toBe(60);
    });

    it('parses NO sell order (no_price_dollars = 0.60 → yesPrice = 40c)', () => {
      // Selling NO at 60c: no_price_dollars = 0.60, so yes_price = 40
      const order = { yes_price_dollars: 0.40, no_price_dollars: 0.60 };
      expect(parseOrderPrice(order)).toBe(40);
    });

    it('handles the POR-BKN case: NO exit at 60c', () => {
      // We held NO at entry 56c, exit listed at 60c
      // Selling NO at 60c → no_price_dollars = 0.60, yes_price_dollars = 0.40
      const order = { yes_price_dollars: 0.40, no_price_dollars: 0.60 };
      const yesPrice = parseOrderPrice(order);
      expect(yesPrice).toBe(40);
    });

    it('handles the LA-NYR case: NO exit at 66c', () => {
      // We held NO at entry 63c, exit listed at 66c
      // Selling NO at 66c → no_price_dollars = 0.66, yes_price_dollars = 0.34
      const order = { yes_price_dollars: 0.34, no_price_dollars: 0.66 };
      const yesPrice = parseOrderPrice(order);
      expect(yesPrice).toBe(34);
    });

    it('returns 0 when both prices are 0/missing', () => {
      expect(parseOrderPrice({})).toBe(0);
      expect(parseOrderPrice({ yes_price_dollars: 0, no_price_dollars: 0 })).toBe(0);
    });

    it('prefers yes_price_dollars when both are set', () => {
      const order = { yes_price_dollars: 0.65, no_price_dollars: 0.35 };
      expect(parseOrderPrice(order)).toBe(65);
    });
  });

  describe('Recovery entry/exit price estimation', () => {
    it('YES position: exitPrice = yesPrice, entryPrice = yesPrice - 3', () => {
      // YES position, exit order yesPrice = 68c
      // Exit at 68c, estimated entry at 65c
      expect(recoveryExitPrice('yes', 68)).toBe(68);
      expect(estimateEntryPrice('yes', 68)).toBe(65);
    });

    it('NO position: exitPrice = 100 - yesPrice, entryPrice = exitPrice - 3', () => {
      // NO position, exit order yesPrice = 40c (means NO exit at 60c)
      // Exit at 60c, estimated entry at 57c
      expect(recoveryExitPrice('no', 40)).toBe(60);
      expect(estimateEntryPrice('no', 40)).toBe(57);
    });

    it('POR-BKN scenario: NO @ 56c, exit at 60c', () => {
      // Kalshi returns: yes_price_dollars = 0.40 (yesPrice = 40c)
      // NO exit price = 100 - 40 = 60c ✓
      // Estimated entry = 60 - 3 = 57c (close to real 56c) ✓
      const yesPrice = parseOrderPrice({ yes_price_dollars: 0.40, no_price_dollars: 0.60 });
      expect(yesPrice).toBe(40);
      expect(recoveryExitPrice('no', yesPrice)).toBe(60);
      expect(estimateEntryPrice('no', yesPrice)).toBe(57);
    });

    it('LA-NYR scenario: NO @ 63c, exit at 66c', () => {
      // Kalshi returns: yes_price_dollars = 0.34 (yesPrice = 34c)
      // NO exit price = 100 - 34 = 66c ✓
      // Estimated entry = 66 - 3 = 63c (exact match!) ✓
      const yesPrice = parseOrderPrice({ yes_price_dollars: 0.34, no_price_dollars: 0.66 });
      expect(yesPrice).toBe(34);
      expect(recoveryExitPrice('no', yesPrice)).toBe(66);
      expect(estimateEntryPrice('no', yesPrice)).toBe(63);
    });

    it('BOS-NJ scenario: NO @ 62c, exit at 65c', () => {
      const yesPrice = parseOrderPrice({ yes_price_dollars: 0.35, no_price_dollars: 0.65 });
      expect(yesPrice).toBe(35);
      expect(recoveryExitPrice('no', yesPrice)).toBe(65);
      expect(estimateEntryPrice('no', yesPrice)).toBe(62);
    });

    it('YES position at high price: YES @ 82c, exit at 85c', () => {
      const yesPrice = parseOrderPrice({ yes_price_dollars: 0.85, no_price_dollars: 0.15 });
      expect(yesPrice).toBe(85);
      expect(recoveryExitPrice('yes', yesPrice)).toBe(85);
      expect(estimateEntryPrice('yes', yesPrice)).toBe(82);
    });
  });

  describe('Order classification (entry vs exit)', () => {
    it('sell order on a position market = exit order (preserve)', () => {
      const order = { action: 'sell', marketTicker: 'KXNBA-DALCLE' };
      const positionMarkets = new Set(['KXNBA-DALCLE']);
      const isExitOrder = order.action === 'sell' && positionMarkets.has(order.marketTicker);
      expect(isExitOrder).toBe(true);
    });

    it('buy order on a position market = entry order (cancel)', () => {
      const order = { action: 'buy', marketTicker: 'KXNBA-DALCLE' };
      const positionMarkets = new Set(['KXNBA-DALCLE']);
      const isExitOrder = order.action === 'sell' && positionMarkets.has(order.marketTicker);
      expect(isExitOrder).toBe(false);
    });

    it('sell order on non-position market = orphaned (cancel)', () => {
      const order = { action: 'sell', marketTicker: 'KXNBA-OTHER' };
      const positionMarkets = new Set(['KXNBA-DALCLE']);
      const isExitOrder = order.action === 'sell' && positionMarkets.has(order.marketTicker);
      expect(isExitOrder).toBe(false);
    });

    it('buy order on non-position market = stale entry (cancel)', () => {
      const order = { action: 'buy', marketTicker: 'KXNBA-OTHER' };
      const positionMarkets = new Set(['KXNBA-DALCLE']);
      const isExitOrder = order.action === 'sell' && positionMarkets.has(order.marketTicker);
      expect(isExitOrder).toBe(false);
    });
  });
});
