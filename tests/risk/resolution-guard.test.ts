import { describe, it, expect } from 'vitest';
import { ResolutionGuard, ExitUrgency } from '../../src/risk/resolution-guard.js';
import type { TimingConfig, RiskLimits } from '../../src/config.js';
import { cents } from '../../src/api/types.js';

const timing: TimingConfig = {
  entryTimeoutMs: 30_000,
  repriceThrottleMs: 2_000,
  ladderIntervalMs: 10_000,
  ladderAcceleratedIntervalMs: 5_000,
  accelerationThresholdMs: 120_000,
  emergencyFloorMs: 60_000,
  emergencyTakerMs: 30_000,
  emergencyMarketMs: 10_000,
  stalenessTimeoutMs: 10_000,
  heartbeatTimeoutMs: 30_000,
  marketPollIntervalMs: 30_000,
  spreadPersistenceSnapshots: 3,
  minSpreadPercent: 5,
};

const risk: RiskLimits = {
  maxOpenPositions: 1,
  maxPositionsPerMarket: 1,
  dailyLossLimitCents: cents(500),
  maxCapitalDeployed: cents(5000),
  minTimeToResolutionMs: 120_000,
  killSwitch: false,
};

describe('ResolutionGuard', () => {
  const guard = new ResolutionGuard(timing, risk);

  describe('canEnter', () => {
    it('allows entry with plenty of time', () => {
      expect(guard.canEnter(300_000)).toBe(true);
    });

    it('blocks entry at exactly minTimeToResolution', () => {
      expect(guard.canEnter(120_000)).toBe(false);
    });

    it('blocks entry with insufficient time', () => {
      expect(guard.canEnter(60_000)).toBe(false);
    });

    it('blocks entry at zero time', () => {
      expect(guard.canEnter(0)).toBe(false);
    });

    it('blocks entry with negative time', () => {
      expect(guard.canEnter(-1000)).toBe(false);
    });
  });

  describe('getExitUrgency', () => {
    it('returns NORMAL when plenty of time', () => {
      expect(guard.getExitUrgency(120_000)).toBe(ExitUrgency.NORMAL);
    });

    it('returns FLOOR at T-60s', () => {
      expect(guard.getExitUrgency(60_000)).toBe(ExitUrgency.FLOOR);
    });

    it('returns FLOOR at T-45s', () => {
      expect(guard.getExitUrgency(45_000)).toBe(ExitUrgency.FLOOR);
    });

    it('returns TAKER at T-30s', () => {
      expect(guard.getExitUrgency(30_000)).toBe(ExitUrgency.TAKER);
    });

    it('returns TAKER at T-15s', () => {
      expect(guard.getExitUrgency(15_000)).toBe(ExitUrgency.TAKER);
    });

    it('returns MARKET at T-10s', () => {
      expect(guard.getExitUrgency(10_000)).toBe(ExitUrgency.MARKET);
    });

    it('returns MARKET at T-1s', () => {
      expect(guard.getExitUrgency(1_000)).toBe(ExitUrgency.MARKET);
    });
  });

  describe('ladder acceleration', () => {
    it('uses normal interval when far from resolution', () => {
      expect(guard.shouldAccelerateLadder(300_000)).toBe(false);
      expect(guard.getLadderInterval(300_000)).toBe(10_000);
    });

    it('accelerates within threshold', () => {
      expect(guard.shouldAccelerateLadder(100_000)).toBe(true);
      expect(guard.getLadderInterval(100_000)).toBe(5_000);
    });
  });

  describe('timeToResolution', () => {
    it('calculates time remaining', () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      const ttl = ResolutionGuard.timeToResolution(future);
      expect(ttl).toBeGreaterThan(59_000);
      expect(ttl).toBeLessThanOrEqual(60_000);
    });

    it('returns 0 for past time', () => {
      const past = new Date(Date.now() - 10_000).toISOString();
      expect(ResolutionGuard.timeToResolution(past)).toBe(0);
    });
  });
});
