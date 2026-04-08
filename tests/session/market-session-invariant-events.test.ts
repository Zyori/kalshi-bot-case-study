import { describe, it, expect, vi, afterEach } from 'vitest';
import pino from 'pino';
import { MarketSession } from '../../src/session/market-session.js';
import { cents, contracts, marketTicker, orderId, clientOrderId, ok } from '../../src/api/types.js';
import type { Config, RiskLimits, TimingConfig } from '../../src/config.js';
import { createOrderBook, applySnapshot } from '../../src/state/order-book.js';

const logger = pino({ level: 'silent' });
const TICKER = 'KXNBASPREAD-INVARIANT-TEST';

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

function makeDeps(config: Config, onInvariantEvent = vi.fn()) {
  const orderBooks = new Map();
  let book = createOrderBook(marketTicker(TICKER));
  book = applySnapshot(book, [[80, 100]], [[15, 100]], 1);
  orderBooks.set(TICKER, book);

  return {
    config,
    logger,
    rest: {
      placeOrder: vi.fn(async () => ok({
        orderId: orderId('ord-1'),
        clientOrderId: clientOrderId('cid-1'),
        status: 'resting' as const,
      })),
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
    onInvariantEvent,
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

describe('MarketSession invariant events', () => {
  it('emits exposure breach and position sync correction events with current exposure data', () => {
    const onInvariantEvent = vi.fn();
    const session = new MarketSession(makeDeps(makeConfig(3, 3), onInvariantEvent) as any, TICKER, 'yes');

    session.syncPositionWithKalshi(4, 80);

    const kinds = onInvariantEvent.mock.calls.map(([event]) => event.kind);
    expect(kinds).toContain('position_sync_correction');
    expect(kinds).toContain('exposure_peak');
    expect(kinds).toContain('exposure_cap_breach');

    const capEvent = onInvariantEvent.mock.calls
      .map(([event]) => event)
      .find((event) => event.kind === 'exposure_cap_breach');
    expect(capEvent.effectiveExposure).toBe(4);
    expect(capEvent.limit).toBe(3);
    expect(capEvent.context).toBe('position_sync');
  });

  it('emits stale order events when local open-order state is scrubbed', async () => {
    vi.useFakeTimers();
    const onInvariantEvent = vi.fn();
    const session = new MarketSession(makeDeps(makeConfig(3, 3), onInvariantEvent) as any, TICKER, 'yes');

    session.handleSignalTick(signal);
    await vi.advanceTimersByTimeAsync(0);
    session.syncOpenOrdersWithKalshi(new Set());

    const staleBuyEvent = onInvariantEvent.mock.calls
      .map(([event]) => event)
      .find((event) => event.kind === 'stale_buy_order_cleared');

    expect(staleBuyEvent).toBeDefined();
    expect(staleBuyEvent.context).toBe('open_order_sync');
  });
});
