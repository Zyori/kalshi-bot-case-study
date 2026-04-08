import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import { recoverOpenPositionFromFills } from '../../src/utils/recover-open-position.js';
import {
  recomputeSummaryStats,
  getTradeFeeCents,
  getTradeGrossPnlCents,
  getEstimatedTradeNetPnl,
  getCanonicalTradeNetPnl,
  type SessionSummary,
} from '../../src/logging/session-tracker.js';
import { buildSessionTradeRecord } from '../../src/logging/session-trade-record.js';
import { reconcilePreviousSession } from '../../src/utils/kalshi-reconcile.js';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const logger = pino({ level: 'silent' });

describe('recoverOpenPositionFromFills', () => {
  it('reconstructs live weighted average through buys and sells', async () => {
    const rest = {
      getRichFillsForMarket: vi.fn(async () => ({
        ok: true as const,
        value: [
          { marketTicker: 'MKT', side: 'yes', action: 'buy', yesPrice: 80, count: 3, createdTime: '2026-04-05T20:00:00Z' },
          { marketTicker: 'MKT', side: 'yes', action: 'sell', yesPrice: 85, count: 1, createdTime: '2026-04-05T20:01:00Z' },
          { marketTicker: 'MKT', side: 'yes', action: 'buy', yesPrice: 70, count: 2, createdTime: '2026-04-05T20:02:00Z' },
        ],
      })),
    } as any;

    const recovered = await recoverOpenPositionFromFills(rest, 'MKT', 'yes', 4, logger);
    expect(recovered.method).toBe('weighted_live_lot');
    expect(recovered.entryPriceCents).toBe(75);
    expect(recovered.quantityMatched).toBe(4);
  });

  it('falls back to latest buys when live lot reconstruction does not match quantity', async () => {
    const rest = {
      getRichFillsForMarket: vi.fn(async () => ({
        ok: true as const,
        value: [
          { marketTicker: 'MKT', side: 'yes', action: 'buy', yesPrice: 60, count: 1, createdTime: '2026-04-05T20:00:00Z' },
        ],
      })),
    } as any;

    const recovered = await recoverOpenPositionFromFills(rest, 'MKT', 'yes', 3, logger);
    expect(recovered.method).toBe('latest_buys');
    expect(recovered.entryPriceCents).toBe(60);
    expect(recovered.quantityMatched).toBe(1);
  });
});

describe('recomputeSummaryStats', () => {
  it('refreshes derived summary breakdowns after trade pnl changes', () => {
    const summary: SessionSummary = {
      sessionId: 'test',
      dataset: 'v5',
      startedAt: '2026-04-05T20:00:00Z',
      endedAt: '2026-04-05T20:10:00Z',
      durationMs: 600000,
      startingBalanceCents: 10000,
      endingBalanceCents: 10002,
      abandonedPositions: [],
      trades: [{
        market: 'MKT',
        eventTicker: 'EVT',
        sport: 'nba',
        strategyName: 'session',
        side: 'yes',
        entryPrice: 79,
        exitPrice: 81,
        exitType: 'maker',
        temperature: 'warm',
        netPnlCents: 2,
        estimatedPnlCents: 0,
        kalshiPnlCents: 2,
        kalshiFeesCents: 0,
        kalshiContracts: 1,
        contracts: 1,
        enteredAt: '2026-04-05T20:01:00Z',
        closedAt: '2026-04-05T20:02:00Z',
        holdTimeMs: 60000,
        repriceCount: 0,
      }],
      stats: {
        totalTrades: 1,
        wins: 0,
        losses: 0,
        breakeven: 1,
        winRate: 0,
        grossPnlCents: 0,
        totalFeesCents: 2,
        netPnlCents: 0,
        avgHoldTimeMs: 0,
        avgWinCents: 0,
        avgLossCents: 0,
        bestTradeCents: 0,
        worstTradeCents: 0,
        marketsTraded: [],
        temperatureBreakdown: {
          hot: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
          warm: { trades: 1, pnlCents: 0, avgHoldTimeMs: 0 },
          cool: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
          cold: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
          freezing: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        },
        strategyBreakdown: {
          session: { trades: 1, pnlCents: 0, wins: 0, losses: 0 },
        },
      },
    };

    recomputeSummaryStats(summary);

    expect(summary.stats.netPnlCents).toBe(2);
    expect(summary.stats.wins).toBe(1);
    expect(summary.stats.temperatureBreakdown.warm.pnlCents).toBe(2);
    expect(summary.stats.strategyBreakdown?.session.pnlCents).toBe(2);
    expect(summary.stats.totalFeesCents).toBe(0);
  });

  it('uses explicit estimated and actual pnl fields consistently', () => {
    const trade = {
      market: 'MKT',
      eventTicker: 'EVT',
      sport: 'nba',
      side: 'yes' as const,
      entryPrice: 78,
      exitPrice: 81,
      exitType: 'maker' as const,
      temperature: 'warm' as const,
      netPnlCents: 2,
      estimatedPnlCents: 1,
      kalshiPnlCents: 2,
      kalshiFeesCents: 3,
      contracts: 1,
      enteredAt: '2026-04-05T20:01:00Z',
      closedAt: '2026-04-05T20:02:00Z',
      holdTimeMs: 60000,
      repriceCount: 0,
    };

    expect(getEstimatedTradeNetPnl(trade)).toBe(1);
    expect(getCanonicalTradeNetPnl(trade)).toBe(2);
    expect(getTradeGrossPnlCents(trade)).toBe(5);
    expect(getTradeFeeCents(trade)).toBe(3);
  });

  it('builds consistent session trade records for actual and estimated paths', () => {
    const estimated = buildSessionTradeRecord({
      market: 'KXNBATEST',
      eventTicker: 'EVT',
      side: 'yes',
      entryPrice: 80,
      exitPrice: 84,
      exitType: 'maker',
      estimatedPnlCents: 2,
      contracts: 1,
      startedAtMs: new Date('2026-04-05T20:00:00Z').getTime(),
      closedAt: '2026-04-05T20:01:00Z',
    });
    const actual = buildSessionTradeRecord({
      market: 'KXNBATEST',
      eventTicker: 'EVT',
      side: 'yes',
      entryPrice: 80,
      exitPrice: 84,
      exitType: 'maker',
      estimatedPnlCents: 2,
      actualPnlCents: 1,
      actualFeeCents: 3,
      actualContracts: 1,
      contracts: 1,
      startedAtMs: new Date('2026-04-05T20:00:00Z').getTime(),
      closedAt: '2026-04-05T20:01:00Z',
      exchangeTradeId: 'trade-1',
    });

    expect(estimated.estimatedPnlCents).toBe(2);
    expect(estimated.kalshiPnlCents).toBeUndefined();
    expect(estimated.netPnlCents).toBe(2);
    expect(actual.estimatedPnlCents).toBe(2);
    expect(actual.kalshiPnlCents).toBe(1);
    expect(actual.kalshiFeesCents).toBe(3);
    expect(actual.netPnlCents).toBe(1);
    expect(actual.exchangeTradeId).toBe('trade-1');
  });
});

describe('reconcilePreviousSession', () => {
  it('reconciles grouped trades by shared order ids without inflating each trade to full-session size', async () => {
    const sessionDir = join(tmpdir(), `kalshi-reconcile-${Date.now()}`);
    mkdirSync(sessionDir, { recursive: true });
    const summaryPath = join(sessionDir, '2026-04-05T20-15-36_summary.json');

    const summary = {
      sessionId: '2026-04-05T20-15-36',
      dataset: 'v5',
      startedAt: '2026-04-05T20:15:36.171Z',
      endedAt: '2026-04-05T20:20:36.171Z',
      durationMs: 300000,
      startingBalanceCents: 10000,
      endingBalanceCents: 10000,
      abandonedPositions: [],
      trades: [
        {
          market: 'MKT',
          eventTicker: 'EVT',
          sport: 'nba',
          strategyName: 'session',
          side: 'yes',
          entryPrice: 78,
          exitPrice: 80,
          exitType: 'maker',
          temperature: 'warm',
          netPnlCents: 0,
          contracts: 1,
          enteredAt: '2026-04-05T20:16:00.000Z',
          closedAt: '2026-04-05T20:17:00.000Z',
          holdTimeMs: 60000,
          repriceCount: 0,
          kalshiOrderIds: ['buy-1', 'sell-1'],
        },
        {
          market: 'MKT',
          eventTicker: 'EVT',
          sport: 'nba',
          strategyName: 'session',
          side: 'yes',
          entryPrice: 78,
          exitPrice: 80,
          exitType: 'maker',
          temperature: 'warm',
          netPnlCents: 2,
          contracts: 2,
          enteredAt: '2026-04-05T20:16:00.000Z',
          closedAt: '2026-04-05T20:17:01.000Z',
          holdTimeMs: 61000,
          repriceCount: 0,
          kalshiOrderIds: ['buy-1', 'sell-1'],
        },
      ],
      stats: {
        totalTrades: 2,
        wins: 1,
        losses: 0,
        breakeven: 1,
        winRate: 0.5,
        grossPnlCents: 6,
        totalFeesCents: 4,
        netPnlCents: 2,
        avgHoldTimeMs: 60500,
        avgWinCents: 2,
        avgLossCents: 0,
        bestTradeCents: 2,
        worstTradeCents: 0,
        marketsTraded: ['MKT'],
        temperatureBreakdown: {
          hot: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
          warm: { trades: 2, pnlCents: 2, avgHoldTimeMs: 60500 },
          cool: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
          cold: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
          freezing: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        },
        strategyBreakdown: {
          session: { trades: 2, pnlCents: 2, wins: 1, losses: 0 },
        },
      },
    };
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n');

    const rest = {
      getRichFillsForMarket: vi.fn(async () => ({
        ok: true as const,
        value: [
          { marketTicker: 'MKT', side: 'yes', action: 'buy', yesPrice: 78, count: 1, createdTime: '2026-04-05T20:16:00.000Z', orderId: 'buy-1', tradeId: 'tb1', feeCostCents: 0, isTaker: false },
          { marketTicker: 'MKT', side: 'yes', action: 'buy', yesPrice: 78, count: 2, createdTime: '2026-04-05T20:16:10.000Z', orderId: 'buy-1', tradeId: 'tb2', feeCostCents: 0, isTaker: false },
          { marketTicker: 'MKT', side: 'yes', action: 'sell', yesPrice: 80, count: 3, createdTime: '2026-04-05T20:17:01.000Z', orderId: 'sell-1', tradeId: 'ts1', feeCostCents: 4, isTaker: false },
        ],
      })),
    } as any;

    const result = await reconcilePreviousSession(rest, logger, sessionDir);
    const updated = JSON.parse(readFileSync(summaryPath, 'utf-8'));

    expect(result.reconciled).toBe(2);
    expect(updated.trades[0].contracts).toBe(1);
    expect(updated.trades[1].contracts).toBe(2);
    expect(updated.trades[0].kalshiPnlCents + updated.trades[1].kalshiPnlCents).toBe(2);
    expect(updated.stats.netPnlCents).toBe(2);

    rmSync(sessionDir, { recursive: true, force: true });
  });
});
