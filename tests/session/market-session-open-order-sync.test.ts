import { describe, it, expect, vi, afterEach } from 'vitest';
import pino from 'pino';
import { MarketSession } from '../../src/session/market-session.js';
import { cents, contracts, marketTicker, orderId, clientOrderId, ok } from '../../src/api/types.js';
import type { Config, RiskLimits, TimingConfig } from '../../src/config.js';
import { createOrderBook, applySnapshot } from '../../src/state/order-book.js';

const logger = pino({ level: 'silent' });
const TICKER = 'KXNBASPREAD-OPEN-TEST';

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

describe('MarketSession.syncOpenOrdersWithKalshi', () => {
  it('clears a stale pending buy that is no longer resting on Kalshi', async () => {
    vi.useFakeTimers();

    const cidMap = new Map<string, string>();
    const orderBooks = new Map();
    let book = createOrderBook(marketTicker(TICKER));
    book = applySnapshot(book, [[80, 100]], [[15, 100]], 1);
    orderBooks.set(TICKER, book);

    const session = new MarketSession({
      config: makeConfig(),
      logger,
      rest: {
        placeOrder: vi.fn(async (params: any) => ok({
          orderId: orderId('buy-1'),
          clientOrderId: params.clientOrderId ?? clientOrderId('cid-1'),
          status: 'resting' as const,
        })),
        cancelOrder: vi.fn(async () => ok(undefined)),
      } as any,
      riskManager: {
        canBuy: vi.fn(() => ({ allowed: true })),
        confirmBuy: vi.fn(),
        recordSell: vi.fn(),
      } as any,
      rateLimiter: {
        tryAcquire: vi.fn(() => true),
      } as any,
      registry: {
        orderBooks,
        marketToEvent: new Map(),
        marketCloseTimes: new Map(),
      } as any,
      registerCid: (cid) => { cidMap.set(cid, cid); },
      registerOrderId: vi.fn(),
      unregisterCid: (cid) => { cidMap.delete(cid); },
      onSessionClosed: vi.fn(),
      onTradeCompleted: vi.fn(),
    }, TICKER, 'yes');

    session.handleSignalTick({
      side: 'yes',
      entryPrice: cents(80),
      expectedExit: cents(85),
      expectedNetPnl: cents(5),
      spreadPercent: 10,
    } as any);

    await vi.advanceTimersByTimeAsync(0);
    expect(session.getSnapshot().activeBuys).toHaveLength(1);
    expect(cidMap.size).toBe(1);

    const changed = session.syncOpenOrdersWithKalshi(new Set());

    expect(changed).toBe(true);
    expect(session.getSnapshot().activeBuys).toHaveLength(0);
    expect(cidMap.size).toBe(0);
  });
});
