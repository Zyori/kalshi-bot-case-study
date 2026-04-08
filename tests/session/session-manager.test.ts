import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SessionManager, type SessionManagerDeps } from '../../src/session/session-manager.js';
import { cents, contracts, marketTicker, orderId, clientOrderId, ok } from '../../src/api/types.js';
import type { OrderResponse, PlaceOrderParams } from '../../src/api/types.js';
import type { Config, RiskLimits, TimingConfig } from '../../src/config.js';
import type { OrderBookState } from '../../src/state/order-book.js';
import { createOrderBook, applySnapshot } from '../../src/state/order-book.js';
import pino from 'pino';

const logger = pino({ level: 'silent' });
const TICKER_A = 'NBA-GAME-A';
const TICKER_B = 'NBA-GAME-B';
const EVENT_A = 'EVT-NBA-A';
const EVENT_B = 'EVT-NBA-B';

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
      maxOpenPositions: 12,
      maxPositionsPerMarket: 1,
      positionSize: contracts(1),
      dailyLossLimitCents: cents(500),
      maxCapitalDeployed: cents(5000),
      minTimeToResolutionMs: 300_000,
      killSwitch: false,
      maxContractsPerMarket: contracts(3),
      maxCapitalPerMarketCents: cents(800),
    } as RiskLimits,
    timing: {
      entryTimeoutMs: 60_000,
      repriceThrottleMs: 2_000,
      ladderIntervalMs: 10_000,
      ladderAcceleratedIntervalMs: 5_000,
      accelerationThresholdMs: 120_000,
      emergencyFloorMs: 60_000,
      emergencyTakerMs: 30_000,
      emergencyMarketMs: 10_000,
      stalenessTimeoutMs: 30_000,
      heartbeatTimeoutMs: 60_000,
      marketPollIntervalMs: 60_000,
      spreadPersistenceSnapshots: 3,
      minSpreadPercent: 8,
      maxSpreadPercent: 15,
      minDepth: 200,
      minExitDepth: 100,
      minSubstantialDepth: 20,
      minEntryPrice: cents(76),
      maxEntryPrice: cents(91),
      maxHoldTimeMs: 300_000,
      maxHoldTimeTtrFraction: 0.3,
      stopLossAskThreshold: cents(45),
      stopLossConfirmationTicks: 5,
      stopLossBidConfirmationTicks: 10,
      stopLossBidDropFraction: 0.25,
      stalePositionMs: 300_000,
      temperatureEnabled: true,
      temperatureStabilityWindowMs: 900_000,
      temperatureMinDepth: 5,
      temperatureHotTimeRemaining: 0.25,
      temperatureHotStability: 0.7,
      temperatureHotMinPrice: cents(81),
      temperatureWarmTimeRemaining: 0.45,
      temperatureWarmStability: 0.5,
      temperatureWarmMinPrice: cents(77),
      temperatureColdStability: 0.3,
      sessionEnabled: true,
      sessionRepriceIntervalMs: 2_000,
      sessionEntryFloorCents: 2,
      sessionSubstantialDepth: 50,
    } as TimingConfig,
    strategies: {} as Config['strategies'],
  };
}

function makeBook(ticker: string): OrderBookState {
  let book = createOrderBook(marketTicker(ticker));
  book = applySnapshot(book, [[80, 100]], [[15, 100]], 1);
  return book;
}

function makeDeps(): SessionManagerDeps {
  const orderBooks = new Map<string, OrderBookState>();
  orderBooks.set(TICKER_A, makeBook(TICKER_A));
  orderBooks.set(TICKER_B, makeBook(TICKER_B));

  const marketToEvent = new Map<string, string>();
  marketToEvent.set(TICKER_A, EVENT_A);
  marketToEvent.set(TICKER_B, EVENT_B);

  return {
    config: makeConfig(),
    logger,
    rest: {
      placeOrder: vi.fn(async (params: PlaceOrderParams) =>
        ok({ orderId: orderId('ord-1'), clientOrderId: params.clientOrderId, status: 'resting' as const }),
      ),
      cancelOrder: vi.fn(async () => {}),
    } as any,
    riskManager: {
      canSessionBuy: vi.fn(() => ({ allowed: true })),
      confirmSessionBuy: vi.fn(),
      recordSessionSell: vi.fn(),
    } as any,
    rateLimiter: {
      tryAcquire: vi.fn(() => true),
    } as any,
    registry: {
      orderBooks,
      marketToEvent,
    } as any,
  };
}

const signal = {
  side: 'yes' as const,
  entryPrice: cents(80),
  expectedExit: cents(85),
  expectedNetPnl: cents(5),
  spreadPercent: 6,
};

describe('SessionManager', () => {
  describe('createSession', () => {
    it('creates a new session and returns it', () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      const session = mgr.createSession(TICKER_A, 'yes', signal);

      expect(session).not.toBeNull();
      expect(mgr.activeCount()).toBe(1);
      expect(mgr.hasSessionOnMarket(TICKER_A)).toBe(true);
    });

    it('returns null if session already exists for ticker', () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      mgr.createSession(TICKER_A, 'yes', signal);
      const dup = mgr.createSession(TICKER_A, 'yes', signal);

      expect(dup).toBeNull();
      expect(mgr.activeCount()).toBe(1);
    });

    it('allows sessions on different tickers', () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      mgr.createSession(TICKER_A, 'yes', signal);
      const sessionB = mgr.createSession(TICKER_B, 'yes', signal);

      expect(sessionB).not.toBeNull();
      expect(mgr.activeCount()).toBe(2);
    });
  });

  describe('CID routing via findSessionForFill', () => {
    it('routes fill to correct session by CID', async () => {
      vi.useFakeTimers();
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      const session = mgr.createSession(TICKER_A, 'yes', signal)!;

      // Trigger a buy so the session registers a CID
      session.handleSignalTick(signal);
      // Advance just enough for the buy promise to resolve (not the reprice interval)
      await vi.advanceTimersByTimeAsync(100);

      const buyCall = (deps.rest.placeOrder as ReturnType<typeof vi.fn>).mock.calls[0][0] as PlaceOrderParams;
      const cid = buyCall.clientOrderId;

      const found = mgr.findSessionForFill(cid);
      expect(found).not.toBeNull();
      expect(found!.session).toBe(session);
      expect(found!.type).toBe('buy');

      session.stopRepriceLoop();
      vi.useRealTimers();
    });

    it('returns null for unknown CID', () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      mgr.createSession(TICKER_A, 'yes', signal);

      expect(mgr.findSessionForFill('unknown-cid')).toBeNull();
    });
  });

  describe('event-level dedup', () => {
    it('hasSessionOnEvent returns true when market on same event', () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      mgr.createSession(TICKER_A, 'yes', signal);

      expect(mgr.hasSessionOnEvent(EVENT_A)).toBe(true);
      expect(mgr.hasSessionOnEvent(EVENT_B)).toBe(false);
    });

    it('returns false after session closed', async () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      const session = mgr.createSession(TICKER_A, 'yes', signal)!;

      // Emergency exit with no contracts → immediate close
      await session.emergencyExit();

      expect(mgr.hasSessionOnEvent(EVENT_A)).toBe(false);
      expect(mgr.activeCount()).toBe(0);
    });
  });

  describe('closeSession (wind down)', () => {
    it('winds down a session by ticker', () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      const session = mgr.createSession(TICKER_A, 'yes', signal)!;

      mgr.closeSession(TICKER_A);
      // With 0 contracts held and no pending buy, wind-down triggers close
      expect(session.getState()).toBe('closed');
    });

    it('is a no-op for unknown ticker', () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      mgr.closeSession('NONEXISTENT'); // should not throw
    });
  });

  describe('emergencyExitSession', () => {
    it('triggers emergency exit on a specific session', async () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      mgr.createSession(TICKER_A, 'yes', signal);

      await mgr.emergencyExitSession(TICKER_A);

      // No contracts held → closes immediately
      expect(mgr.activeCount()).toBe(0);
    });
  });

  describe('emergencyExitAll', () => {
    it('exits all sessions', async () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      mgr.createSession(TICKER_A, 'yes', signal);
      mgr.createSession(TICKER_B, 'yes', signal);
      expect(mgr.activeCount()).toBe(2);

      await mgr.emergencyExitAll();

      expect(mgr.activeCount()).toBe(0);
    });
  });

  describe('createRecoverySession', () => {
    it('creates session in winding_down state', () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      const session = mgr.createRecoverySession(TICKER_A, 'yes');

      expect(session).not.toBeNull();
      // Recovery session with 0 contracts held should close immediately after windDown
      expect(session!.getState()).toBe('closed');
    });
  });

  describe('dashboard snapshots', () => {
    it('getAllSnapshots returns one per active session', () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      mgr.createSession(TICKER_A, 'yes', signal);
      mgr.createSession(TICKER_B, 'yes', signal);

      const snaps = mgr.getAllSnapshots();
      expect(snaps.length).toBe(2);
    });

    it('getSummary aggregates P&L', () => {
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      mgr.createSession(TICKER_A, 'yes', signal);

      const summary = mgr.getSummary();
      expect(summary.activeSessions).toBe(1);
      expect(summary.totalSessionPnlCents).toBe(0);
      expect(summary.totalContractsHeld).toBe(0);
    });
  });

  describe('cleanup on close', () => {
    it('removes CID entries when session closes', async () => {
      vi.useFakeTimers();
      const deps = makeDeps();
      const mgr = new SessionManager(deps);
      const session = mgr.createSession(TICKER_A, 'yes', signal)!;

      // Trigger buy to register CID
      session.handleSignalTick(signal);
      await vi.advanceTimersByTimeAsync(100);

      const buyCall = (deps.rest.placeOrder as ReturnType<typeof vi.fn>).mock.calls[0][0] as PlaceOrderParams;
      const cid = buyCall.clientOrderId;

      // Before close: CID is registered
      expect(mgr.findSessionForFill(cid)).not.toBeNull();

      // Emergency exit → close (no contracts held)
      await session.emergencyExit();

      // After close: CID should be cleaned up
      expect(mgr.findSessionForFill(cid)).toBeNull();
      expect(mgr.activeCount()).toBe(0);

      vi.useRealTimers();
    });
  });
});
