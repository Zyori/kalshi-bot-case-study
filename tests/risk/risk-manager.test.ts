import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { RiskManager } from '../../src/risk/risk-manager.js';
import { cents, contracts, marketTicker } from '../../src/api/types.js';
import type { RiskLimits } from '../../src/config.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import pino from 'pino';

const logger = pino({ level: 'silent' });
const MKT = marketTicker('TEST-MKT');
const MKT2 = marketTicker('TEST-MKT-2');

const defaultLimits: RiskLimits = {
  maxOpenPositions: 2,
  maxPositionsPerMarket: 1,
  positionSize: contracts(1),
  dailyLossLimitCents: cents(500),
  maxCapitalDeployed: cents(5000),
  minTimeToResolutionMs: 120_000,
  killSwitch: false,
};

describe('RiskManager', () => {
  let rm: RiskManager;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'risk-test-'));
    rm = new RiskManager({ ...defaultLimits }, logger, tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('canEnter', () => {
    it('allows entry when limits not reached', () => {
      const check = rm.canEnter(MKT, cents(30));
      expect(check.allowed).toBe(true);
    });

    it('blocks entry when max open positions reached', () => {
      // Reserve 2 slots (max)
      rm.canEnter(MKT, cents(30));
      rm.canEnter(MKT2, cents(30));
      const check = rm.canEnter(marketTicker('MKT3'), cents(30));
      expect(check.allowed).toBe(false);
      expect(check.reason).toContain('Max open positions');
    });

    it('blocks entry when max per-market reached', () => {
      rm.canEnter(MKT, cents(30));
      rm.confirmEntry(MKT, cents(30));
      const check = rm.canEnter(MKT, cents(30));
      expect(check.allowed).toBe(false);
      expect(check.reason).toContain('Max positions per market');
    });

    it('blocks entry when capital would exceed limit', () => {
      const check = rm.canEnter(MKT, cents(6000));
      expect(check.allowed).toBe(false);
      expect(check.reason).toContain('max capital');
    });
  });

  describe('slot reservation', () => {
    it('reserves slot on canEnter', () => {
      rm.canEnter(MKT, cents(30));
      rm.canEnter(MKT2, cents(30));
      // Both slots reserved
      const check = rm.canEnter(marketTicker('MKT3'), cents(30));
      expect(check.allowed).toBe(false);
    });

    it('releases slot correctly', () => {
      rm.canEnter(MKT, cents(30));
      rm.canEnter(MKT2, cents(30));
      rm.releaseSlot(); // free one slot
      const check = rm.canEnter(marketTicker('MKT3'), cents(30));
      expect(check.allowed).toBe(true);
    });
  });

  describe('confirmEntry / recordClose', () => {
    it('tracks open positions', () => {
      rm.canEnter(MKT, cents(30));
      rm.confirmEntry(MKT, cents(30));
      expect(rm.getOpenPositionCount()).toBe(1);

      rm.recordClose(MKT, cents(30), cents(3));
      expect(rm.getOpenPositionCount()).toBe(0);
    });

    it('tracks daily P&L', () => {
      rm.canEnter(MKT, cents(30));
      rm.confirmEntry(MKT, cents(30));
      rm.recordClose(MKT, cents(30), cents(-200));
      expect(rm.getDailyPnl()).toBe(-200);
    });
  });

  describe('daily loss limit', () => {
    it('blocks entry after daily loss limit hit', () => {
      // Simulate losses
      rm.canEnter(MKT, cents(30));
      rm.confirmEntry(MKT, cents(30));
      rm.recordClose(MKT, cents(30), cents(-500));

      const check = rm.canEnter(MKT, cents(30));
      expect(check.allowed).toBe(false);
      expect(check.reason).toContain('Daily loss limit');
    });
  });

  describe('kill switch', () => {
    it('blocks all entries when killed', () => {
      const rm2 = new RiskManager({ ...defaultLimits, killSwitch: true }, logger);
      const check = rm2.canEnter(MKT, cents(30));
      expect(check.allowed).toBe(false);
      expect(check.reason).toContain('Kill switch');
      expect(rm2.isKilled()).toBe(true);
    });

    it('kill switch is irreversible', () => {
      const rm2 = new RiskManager({ ...defaultLimits, killSwitch: true }, logger);
      expect(rm2.isKilled()).toBe(true);
      // No way to un-kill
    });
  });

  describe('concurrent entry prevention', () => {
    it('prevents two signals from breaching limit', () => {
      // Simulate two near-simultaneous entry signals
      const check1 = rm.canEnter(MKT, cents(30));
      const check2 = rm.canEnter(MKT2, cents(30));
      expect(check1.allowed).toBe(true);
      expect(check2.allowed).toBe(true);

      // Third should be blocked (both slots reserved)
      const check3 = rm.canEnter(marketTicker('MKT3'), cents(30));
      expect(check3.allowed).toBe(false);
    });
  });
});
