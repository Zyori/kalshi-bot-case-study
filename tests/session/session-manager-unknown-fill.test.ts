import { describe, it, expect, vi, afterEach } from 'vitest';
import pino from 'pino';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionManager } from '../../src/session/session-manager.js';
import { SessionTracker } from '../../src/logging/session-tracker.js';
import { cents, contracts, marketTicker, orderId, clientOrderId, ok } from '../../src/api/types.js';
import type { Config, RiskLimits, TimingConfig } from '../../src/config.js';
import { createOrderBook, applySnapshot } from '../../src/state/order-book.js';

const logger = pino({ level: 'silent' });
const TICKER = 'KXNBASPREAD-LATE-TEST';

function makeConfig(): Config {
  return {
    kalshiKeyId: 'test',
    kalshiKeyPath: 'test',
    environment: 'demo',
    restUrl: '',
    wsUrl: '',
    logLevel: 'silent',
    nodeEnv: 'test',
    risk: {
      maxActiveSessions: 8,
      positionSize: contracts(1),
      dailyLossLimitCents: cents(1000),
      maxCapitalDeployed: cents(5000),
      minTimeToResolutionMs: 300000,
      killSwitch: false,
      maxContractsPerMarket: contracts(3),
      maxCapitalPerMarketCents: cents(1000),
    } as RiskLimits,
    timing: {
      entryTimeoutMs: 60000,
      repriceThrottleMs: 2000,
      ladderIntervalMs: 10000,
      ladderAcceleratedIntervalMs: 5000,
      accelerationThresholdMs: 120000,
      emergencyFloorMs: 60000,
      emergencyTakerMs: 30000,
      emergencyMarketMs: 10000,
      stalenessTimeoutMs: 30000,
      heartbeatTimeoutMs: 60000,
      marketPollIntervalMs: 60000,
      spreadPersistenceSnapshots: 3,
      minSpreadPercent: 8,
      maxSpreadPercent: 15,
      minDepth: 200,
      minExitDepth: 100,
      minSubstantialDepth: 20,
      minEntryPrice: cents(76),
      maxEntryPrice: cents(91),
      maxHoldTimeMs: 300000,
      maxHoldTimeTtrFraction: 0.3,
      stopLossAskThreshold: cents(45),
      stopLossConfirmationTicks: 5,
      stopLossBidConfirmationTicks: 10,
      stopLossBidDropFraction: 0.25,
      stalePositionMs: 300000,
      temperatureEnabled: true,
      temperatureStabilityWindowMs: 900000,
      temperatureMinDepth: 5,
      temperatureHotTimeRemaining: 0.25,
      temperatureHotStability: 0.7,
      temperatureHotMinPrice: cents(81),
      temperatureWarmTimeRemaining: 0.45,
      temperatureWarmStability: 0.5,
      temperatureWarmMinPrice: cents(77),
      temperatureColdStability: 0.3,
      sessionEnabled: true,
      sessionRepriceIntervalMs: 2000,
      sessionEntryFloorCents: 2,
      sessionSubstantialDepth: 50,
    } as TimingConfig,
    strategies: {} as Config['strategies'],
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SessionManager.handleUnknownFill', () => {
  it('backfills a late sell after session close when Kalshi is already flat', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-05T20:00:00.000Z'));

    const dir = mkdtempSync(join(tmpdir(), 'session-unknown-fill-'));
    const tracker = new SessionTracker(dir);
    const placeOrder = vi.fn()
      .mockResolvedValueOnce(ok({ orderId: orderId('buy-1'), clientOrderId: clientOrderId('buy-cid'), status: 'resting' as const }))
      .mockResolvedValueOnce(ok({ orderId: orderId('sell-1'), clientOrderId: clientOrderId('sell-cid'), status: 'resting' as const }));
    const riskManager = {
      registerSession: vi.fn(),
      unregisterSession: vi.fn(),
      canBuy: vi.fn(() => ({ allowed: true })),
      confirmBuy: vi.fn(),
      recordSell: vi.fn(),
    };

    const orderBooks = new Map();
    let book = createOrderBook(marketTicker(TICKER));
    book = applySnapshot(book, [[80, 100]], [[15, 100]], 1);
    orderBooks.set(TICKER, book);

    const mgr = new SessionManager({
      config: makeConfig(),
      logger,
      rest: {
        placeOrder,
        cancelOrder: vi.fn(async () => ok(undefined)),
        getPositions: vi.fn(async () => ok([])),
        getRichFillsForMarket: vi.fn(async () => ok([
          {
            marketTicker: TICKER,
            side: 'yes',
            action: 'buy',
            yesPrice: 80,
            count: 1,
            isTaker: false,
            createdTime: '2026-04-05T20:00:01.000Z',
            orderId: 'buy-1',
            tradeId: 'tb1',
            feeCostCents: 0,
          },
          {
            marketTicker: TICKER,
            side: 'yes',
            action: 'sell',
            yesPrice: 84,
            count: 1,
            isTaker: false,
            createdTime: '2026-04-05T20:00:02.000Z',
            orderId: 'sell-1',
            tradeId: 'ts1',
            feeCostCents: 0,
          },
        ])),
      } as any,
      riskManager: riskManager as any,
      rateLimiter: {
        tryAcquire: vi.fn(() => true),
      } as any,
      registry: {
        orderBooks,
        marketToEvent: new Map([[TICKER, 'EVT-1']]),
        marketCloseTimes: new Map(),
      } as any,
      sessionTracker: tracker,
    });

    const session = mgr.createSession(TICKER, 'yes', {
      side: 'yes',
      entryPrice: cents(80),
      expectedExit: cents(85),
      expectedNetPnl: cents(5),
      spreadPercent: 10,
    } as any);
    expect(session).not.toBeNull();

    session!.handleSignalTick({
      side: 'yes',
      entryPrice: cents(80),
      expectedExit: cents(85),
      expectedNetPnl: cents(5),
      spreadPercent: 10,
    } as any);
    await vi.advanceTimersByTimeAsync(0);

    session!.handleBuyFill({
      trade_id: 'tb1',
      order_id: 'buy-1',
      market_ticker: TICKER,
      side: 'yes',
      yes_price: 80,
      count: 1,
      is_taker: false,
      action: 'buy',
      client_order_id: 'buy-cid',
    });
    await vi.advanceTimersByTimeAsync(0);

    session!.windDown();
    session!.syncPositionWithKalshi(0);
    expect(mgr.activeCount()).toBe(0);

    const handled = await mgr.handleUnknownFill({
      trade_id: 'ts1',
      order_id: 'sell-1',
      market_ticker: TICKER,
      side: 'yes',
      yes_price: 84,
      count: 1,
      is_taker: false,
      action: 'sell',
      client_order_id: 'sell-cid',
    });

    expect(handled).toBe(true);
    expect(tracker.getTrades()).toHaveLength(1);
    expect(tracker.getTrades()[0].exchangeTradeId).toBe('ts1');
    expect(tracker.getTrades()[0].kalshiPnlCents).toBe(4);
    expect(riskManager.recordSell).toHaveBeenCalledWith(marketTicker(TICKER), cents(80), cents(4));

    rmSync(dir, { recursive: true, force: true });
  });

  it('prunes stale historical order metadata for closed sessions while keeping live-session ownership', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-05T20:00:00.000Z'));

    const dir = mkdtempSync(join(tmpdir(), 'session-order-meta-'));
    const mgr = new SessionManager({
      config: makeConfig(),
      logger,
      rest: {} as any,
      riskManager: {
        registerSession: vi.fn(),
        unregisterSession: vi.fn(),
      } as any,
      rateLimiter: {} as any,
      registry: {
        orderBooks: new Map(),
        marketToEvent: new Map(),
        marketCloseTimes: new Map(),
      } as any,
      sessionTracker: new SessionTracker(dir),
    });

    const liveSession = { ticker: 'LIVE-1', side: 'yes', startedAt: Date.now() } as any;
    const closedSession = { ticker: 'CLOSED-1', side: 'yes', startedAt: Date.now() - 60_000 } as any;

    (mgr as any).sessions.set('LIVE-1', liveSession);
    (mgr as any).setHistoricalOrderMeta('live-order', liveSession, 'buy');
    (mgr as any).setHistoricalOrderMeta('closed-order', closedSession, 'sell');

    expect((mgr as any).historicalOrderMeta.has('live-order')).toBe(true);
    expect((mgr as any).historicalOrderMeta.has('closed-order')).toBe(true);

    vi.advanceTimersByTime(31 * 60 * 1000);
    (mgr as any).pruneHistoricalOrderMeta();

    expect((mgr as any).historicalOrderMeta.has('live-order')).toBe(true);
    expect((mgr as any).historicalOrderMeta.has('closed-order')).toBe(false);

    rmSync(dir, { recursive: true, force: true });
  });
});
