import { describe, it, expect } from 'vitest';
import { SessionTracker } from '../../src/logging/session-tracker.js';
import { buildSessionTradeRecord } from '../../src/logging/session-trade-record.js';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('SessionTracker reconciliation grouping', () => {
  it('reconciles only the targeted trade group on a market', () => {
    const sessionDir = join(tmpdir(), `kalshi-session-tracker-${Date.now()}-a`);
    const tracker = new SessionTracker(sessionDir);
    const startedAtMs = Date.parse('2026-04-05T20:00:00.000Z');

    const groupA1 = buildSessionTradeRecord({
      market: 'MKT',
      side: 'yes',
      entryPrice: 78,
      exitPrice: 80,
      exitType: 'maker',
      estimatedPnlCents: 0,
      contracts: 1,
      startedAtMs,
      closedAt: '2026-04-05T20:01:00.000Z',
      kalshiOrderIds: ['buy-a', 'sell-a'],
      exchangeTradeId: 'trade-a1',
    });
    const groupA2 = buildSessionTradeRecord({
      market: 'MKT',
      side: 'yes',
      entryPrice: 78,
      exitPrice: 80,
      exitType: 'maker',
      estimatedPnlCents: 2,
      contracts: 2,
      startedAtMs,
      closedAt: '2026-04-05T20:01:01.000Z',
      kalshiOrderIds: ['buy-a', 'sell-a'],
      exchangeTradeId: 'trade-a2',
    });
    const groupB = buildSessionTradeRecord({
      market: 'MKT',
      side: 'yes',
      entryPrice: 79,
      exitPrice: 81,
      exitType: 'maker',
      estimatedPnlCents: 3,
      contracts: 1,
      startedAtMs,
      closedAt: '2026-04-05T20:03:00.000Z',
      kalshiOrderIds: ['buy-b', 'sell-b'],
      exchangeTradeId: 'trade-b1',
    });

    tracker.recordTrade(groupA1);
    tracker.recordTrade(groupA2);
    tracker.recordTrade(groupB);

    tracker.reconcileTradeGroup(
      [groupA1, groupA2],
      'MKT',
      '2026-04-05T20:01:01.000Z',
      2,
      1,
      3,
    );

    expect(groupA1.kalshiPnlCents).toBeDefined();
    expect(groupA2.kalshiPnlCents).toBeDefined();
    expect(groupA1.kalshiPnlCents! + groupA2.kalshiPnlCents!).toBe(2);
    expect((groupA1.kalshiFeesCents ?? 0) + (groupA2.kalshiFeesCents ?? 0)).toBe(1);
    expect(groupB.kalshiPnlCents).toBeUndefined();
    expect(groupB.kalshiFeesCents).toBeUndefined();
    expect(groupB.netPnlCents).toBe(3);

    rmSync(sessionDir, { recursive: true, force: true });
  });

  it('distributes grouped fees with an exact residual on the last trade', () => {
    const sessionDir = join(tmpdir(), `kalshi-session-tracker-${Date.now()}-b`);
    const tracker = new SessionTracker(sessionDir);
    const startedAtMs = Date.parse('2026-04-05T20:00:00.000Z');

    const trades = [0, 1, 2].map((idx) => buildSessionTradeRecord({
      market: 'MKT',
      side: 'yes',
      entryPrice: 78,
      exitPrice: 80,
      exitType: 'maker',
      estimatedPnlCents: 1,
      contracts: 1,
      startedAtMs,
      closedAt: `2026-04-05T20:01:0${idx}.000Z`,
      kalshiOrderIds: ['buy-c', 'sell-c'],
      exchangeTradeId: `trade-c${idx}`,
    }));

    for (const trade of trades) tracker.recordTrade(trade);

    tracker.reconcileTradeGroup(trades, 'MKT', '2026-04-05T20:01:02.000Z', 2, 1, 3);

    expect(trades.reduce((sum, trade) => sum + (trade.kalshiPnlCents ?? 0), 0)).toBe(2);
    expect(trades.reduce((sum, trade) => sum + (trade.kalshiFeesCents ?? 0), 0)).toBe(1);
    expect(trades[2].kalshiFeesCents).toBeGreaterThanOrEqual(0);

    rmSync(sessionDir, { recursive: true, force: true });
  });
});
