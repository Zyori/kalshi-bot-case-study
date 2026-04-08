import { describe, it, expect, vi, afterEach } from 'vitest';
import pino from 'pino';
import { MarketSession } from '../../src/session/market-session.js';
import { cents, contracts, marketTicker, orderId, clientOrderId, ok } from '../../src/api/types.js';
import type { Config, RiskLimits, TimingConfig } from '../../src/config.js';
import { createOrderBook, applySnapshot } from '../../src/state/order-book.js';

const logger = pino({ level: 'silent' });
const TICKER = 'KXNBASPREAD-CAP-TEST';

function makeConfig(maxContractsPerMarket = 3, positionSize = 3): Config {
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

function makeDeps(config: Config) {
  const placeOrderCalls: any[] = [];
  const cancelOrderCalls: string[] = [];
  const orderBooks = new Map();
  let book = createOrderBook(marketTicker(TICKER));
  book = applySnapshot(book, [[80, 100]], [[15, 100]], 1);
  orderBooks.set(TICKER, book);

  const deps = {
    config,
    logger,
    rest: {
      placeOrder: vi.fn(async (params: any) => {
        placeOrderCalls.push(params);
        return ok({
          orderId: orderId(`ord-${placeOrderCalls.length}`),
          clientOrderId: params.clientOrderId ?? clientOrderId(`cid-${placeOrderCalls.length}`),
          status: 'resting' as const,
        });
      }),
      cancelOrder: vi.fn(async (oid: string) => {
        cancelOrderCalls.push(oid);
        return ok(undefined);
      }),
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

  return { deps, placeOrderCalls, cancelOrderCalls };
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

describe('MarketSession exposure cap enforcement', () => {
  it('uses the current config cap rather than a stale constructor snapshot', async () => {
    vi.useFakeTimers();
    const config = makeConfig(6, 6);
    const { deps, placeOrderCalls } = makeDeps(config);
    const session = new MarketSession(deps as any, TICKER, 'yes');

    deps.config.risk.maxContractsPerMarket = contracts(3);
    session.handleSignalTick(signal);
    await vi.advanceTimersByTimeAsync(0);

    expect(placeOrderCalls).toHaveLength(1);
    expect(placeOrderCalls[0].count).toBe(3);
    expect(session.getSnapshot().maxHeld).toBe(3);
  });

  it('cancels a pending buy but stays active if effective exposure exceeds the cap', async () => {
    vi.useFakeTimers();
    const config = makeConfig(6, 6);
    const { deps, cancelOrderCalls } = makeDeps(config);
    const session = new MarketSession(deps as any, TICKER, 'yes');

    session.handleSignalTick(signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getSnapshot().activeBuys).toHaveLength(1);

    deps.config.risk.maxContractsPerMarket = contracts(3);
    session.handleSignalTick(signal);
    await vi.advanceTimersByTimeAsync(0);

    expect(cancelOrderCalls.length).toBeGreaterThanOrEqual(1);
    expect(session.getState()).toBe('active');
  });

  it('stays active and blocks new buys if Kalshi sync reports holdings above the cap', async () => {
    vi.useFakeTimers();
    const config = makeConfig(3, 3);
    const { deps, placeOrderCalls } = makeDeps(config);
    const session = new MarketSession(deps as any, TICKER, 'yes');

    session.syncPositionWithKalshi(4, 80);
    session.handleSignalTick(signal);
    await vi.advanceTimersByTimeAsync(0);

    expect(session.getState()).toBe('active');
    expect(session.getSnapshot().pnl.contractsHeld).toBe(4);
    expect(placeOrderCalls).toHaveLength(0);
  });
});
