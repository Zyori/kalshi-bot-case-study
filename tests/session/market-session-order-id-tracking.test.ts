import { describe, it, expect, vi, afterEach } from 'vitest';
import pino from 'pino';
import { MarketSession } from '../../src/session/market-session.js';
import { cents, contracts, marketTicker, orderId, clientOrderId, ok, err } from '../../src/api/types.js';
import type { Config, RiskLimits, TimingConfig } from '../../src/config.js';
import { createOrderBook, applySnapshot } from '../../src/state/order-book.js';

const logger = pino({ level: 'silent' });
const TICKER = 'KXNBASPREAD-ORDERID-TEST';

function makeConfig(maxContractsPerMarket = 3, positionSize = 1): Config {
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
      positionSize: contracts(positionSize),
      dailyLossLimitCents: cents(1000),
      maxCapitalDeployed: cents(5000),
      minTimeToResolutionMs: 300000,
      killSwitch: false,
      maxContractsPerMarket: contracts(maxContractsPerMarket),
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

function makeDeps(placeOrderImpl: ReturnType<typeof vi.fn>) {
  const orderBooks = new Map();
  let book = createOrderBook(marketTicker(TICKER));
  book = applySnapshot(book, [[80, 100]], [[15, 100]], 1);
  orderBooks.set(TICKER, book);

  return {
    config: makeConfig(),
    logger,
    rest: {
      placeOrder: placeOrderImpl,
      cancelOrder: vi.fn(async () => ok(undefined)),
    } as any,
    riskManager: {
      canBuy: vi.fn(() => ({ allowed: true })),
      confirmBuy: vi.fn(),
      recordSell: vi.fn(),
      pauseForInsufficientBalance: vi.fn(),
    } as any,
    rateLimiter: {
      tryAcquire: vi.fn(() => true),
    } as any,
    registry: {
      orderBooks,
      marketToEvent: new Map(),
      marketCloseTimes: new Map(),
    } as any,
    registerCid: vi.fn(),
    registerOrderId: vi.fn(),
    unregisterCid: vi.fn(),
    onSessionClosed: vi.fn(),
  };
}

const signal = {
  side: 'yes' as const,
  entryPrice: cents(80),
  expectedExit: cents(85),
  expectedNetPnl: cents(5),
  spreadPercent: 10,
};

afterEach(() => {
  vi.useRealTimers();
});

describe('MarketSession Kalshi order id tracking', () => {
  it('keeps taker buy fallback order ids for reconciliation', async () => {
    vi.useFakeTimers();
    const placeOrder = vi
      .fn()
      .mockResolvedValueOnce(err({ code: 'POST_ONLY_REJECTED', message: 'crosses' } as any))
      .mockResolvedValueOnce(ok({
        orderId: orderId('ord-buy-taker'),
        clientOrderId: clientOrderId('cid-buy-taker'),
        status: 'resting' as const,
      }));

    const session = new MarketSession(makeDeps(placeOrder) as any, TICKER, 'yes');
    session.handleSignalTick(signal);
    await vi.runAllTimersAsync();

    expect(session.getKalshiOrderIds()).toContain('ord-buy-taker');
  });

  it('keeps taker sell fallback order ids for reconciliation', async () => {
    vi.useFakeTimers();
    const placeOrder = vi
      .fn()
      .mockResolvedValueOnce(ok({
        orderId: orderId('ord-buy-maker'),
        clientOrderId: clientOrderId('cid-buy-maker'),
        status: 'resting' as const,
      }))
      .mockResolvedValueOnce(err({ code: 'POST_ONLY_REJECTED', message: 'crosses' } as any))
      .mockResolvedValueOnce(ok({
        orderId: orderId('ord-sell-taker'),
        clientOrderId: clientOrderId('cid-sell-taker'),
        status: 'resting' as const,
      }));

    const session = new MarketSession(makeDeps(placeOrder) as any, TICKER, 'yes');
    session.handleSignalTick(signal);
    await vi.runAllTimersAsync();

    session.handleBuyFill({
      order_id: 'ord-buy-maker',
      market_ticker: TICKER,
      side: 'yes',
      yes_price: 80,
      count: 1,
      is_taker: false,
      action: 'buy',
      client_order_id: 'cid-buy-maker',
      trade_id: 'trade-buy-1',
      created_time: new Date().toISOString(),
    });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.runAllTimersAsync();

    expect(session.getKalshiOrderIds()).toContain('ord-buy-maker');
    expect(session.getKalshiOrderIds()).toContain('ord-sell-taker');
  });
});
