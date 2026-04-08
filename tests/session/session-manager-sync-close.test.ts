import { describe, it, expect, vi, afterEach } from 'vitest';
import pino from 'pino';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionManager } from '../../src/session/session-manager.js';
import { SessionTracker } from '../../src/logging/session-tracker.js';
import { cents, contracts, marketTicker, ok } from '../../src/api/types.js';
import type { Config, RiskLimits, TimingConfig } from '../../src/config.js';

const logger = pino({ level: 'silent' });
const TICKER = 'KXNBASPREAD-TEST';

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

describe('SessionManager close-time sync guard', () => {
  it('backfills a missed sell trade immediately and does not duplicate it on close', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-05T20:00:00.000Z'));

    const dir = mkdtempSync(join(tmpdir(), 'session-sync-close-'));
    const tracker = new SessionTracker(dir);
    const mgr = new SessionManager({
      config: makeConfig(),
      logger,
      rest: {
        placeOrder: vi.fn(async () => ok({ orderId: 'ord-1' as any, clientOrderId: 'cid-1' as any, status: 'resting' as const })),
        cancelOrder: vi.fn(async () => ok(undefined)),
      } as any,
      riskManager: {
        registerSession: vi.fn(),
        unregisterSession: vi.fn(),
        canBuy: vi.fn(() => ({ allowed: true })),
        confirmBuy: vi.fn(),
        recordSell: vi.fn(),
      } as any,
      rateLimiter: {
        tryAcquire: vi.fn(() => true),
      } as any,
      registry: {
        orderBooks: new Map(),
        marketToEvent: new Map([[TICKER, 'EVT-1']]),
      } as any,
      sessionTracker: tracker,
    });

    const session = mgr.createSession(TICKER, 'yes', {
      side: 'yes',
      entryPrice: cents(80),
      expectedExit: cents(84),
      expectedNetPnl: cents(4),
      spreadPercent: 10,
    } as any);

    expect(session).not.toBeNull();
    session!.injectRecoveryState(contracts(1), cents(80));
    session!.windDown();

    vi.setSystemTime(new Date('2026-04-05T20:00:02.000Z'));
    const syncResult = session!.syncLedgerWithKalshiFills([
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
    ]);

    expect(syncResult.backfilledTrades).toBe(1);
    expect(mgr.activeCount()).toBe(0);
    expect(tracker.getTrades()).toHaveLength(1);
    expect(tracker.getTrades()[0].market).toBe(TICKER);
    expect(tracker.getTrades()[0].contracts).toBe(1);
    expect(tracker.getTrades()[0].netPnlCents).toBe(4);
    expect(tracker.getTrades()[0].exchangeTradeId).toBe('ts1');
    expect(tracker.getTrades()[0].closedAt).toBe('2026-04-05T20:00:02.000Z');

    const secondSync = session!.syncLedgerWithKalshiFills([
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
    ]);

    expect(secondSync.backfilledTrades).toBe(0);
    expect(tracker.getTrades()).toHaveLength(1);

    rmSync(dir, { recursive: true, force: true });
  });
});
