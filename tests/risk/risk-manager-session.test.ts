import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { RiskManager } from '../../src/risk/risk-manager.js';
import { cents, contracts, marketTicker } from '../../src/api/types.js';
import type { RiskLimits } from '../../src/config.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import pino from 'pino';

const logger = pino({ level: 'silent' });
const MKT = marketTicker('SESSION-MKT-1');
const MKT2 = marketTicker('SESSION-MKT-2');

const defaultLimits: RiskLimits = {
  maxOpenPositions: 12,
  maxPositionsPerMarket: 1,
  positionSize: contracts(3),
  dailyLossLimitCents: cents(500),
  maxCapitalDeployed: cents(2000),
  minTimeToResolutionMs: 300_000,
  killSwitch: false,
  maxContractsPerMarket: contracts(3),
  maxCapitalPerMarketCents: cents(800),
};

describe('RiskManager — session methods', () => {
  let rm: RiskManager;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'risk-session-test-'));
    rm = new RiskManager({ ...defaultLimits }, logger, tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('canSessionBuy', () => {
    it('allows session buy when within limits', () => {
      const check = rm.canSessionBuy(MKT, cents(300));
      expect(check.allowed).toBe(true);
    });

    it('blocks when kill switch is active', () => {
      const killed = new RiskManager({ ...defaultLimits, killSwitch: true }, logger, tmpDir);
      const check = killed.canSessionBuy(MKT, cents(100));
      expect(check.allowed).toBe(false);
      expect(check.reason).toContain('Kill switch');
    });

    it('blocks when daily loss limit reached', () => {
      // Simulate losses via orchestrator path
      rm.canEnter(MKT, cents(30));
      rm.confirmEntry(MKT, cents(30));
      rm.recordClose(MKT, cents(30), cents(-500));

      const check = rm.canSessionBuy(MKT, cents(100));
      expect(check.allowed).toBe(false);
      expect(check.reason).toContain('Daily loss limit');
    });

    it('blocks when would exceed max capital deployed', () => {
      // Deploy most capital first
      rm.confirmSessionBuy(MKT, cents(1900));

      const check = rm.canSessionBuy(MKT2, cents(200));
      expect(check.allowed).toBe(false);
      expect(check.reason).toContain('max capital');
    });

    it('blocks when would exceed per-market capital cap', () => {
      // maxCapitalPerMarketCents is 800
      rm.confirmSessionBuy(MKT, cents(700));

      const check = rm.canSessionBuy(MKT, cents(200));
      expect(check.allowed).toBe(false);
      expect(check.reason).toContain('per-market cap');
    });

    it('allows different market even when one is near cap', () => {
      rm.confirmSessionBuy(MKT, cents(700));

      const check = rm.canSessionBuy(MKT2, cents(200));
      expect(check.allowed).toBe(true);
    });
  });

  describe('confirmSessionBuy', () => {
    it('increments deployed capital', () => {
      rm.confirmSessionBuy(MKT, cents(300));

      // Now total deployed is 300 out of 2000 — check via canSessionBuy
      const check = rm.canSessionBuy(MKT2, cents(1800));
      expect(check.allowed).toBe(false); // 300 + 1800 > 2000
    });

    it('tracks per-market capital', () => {
      rm.confirmSessionBuy(MKT, cents(400));
      rm.confirmSessionBuy(MKT, cents(300));

      // Now MKT has 700, max is 800 — 200 more would exceed
      const check = rm.canSessionBuy(MKT, cents(200));
      expect(check.allowed).toBe(false);
    });
  });

  describe('recordSessionSell', () => {
    it('releases deployed capital', () => {
      rm.confirmSessionBuy(MKT, cents(1500));
      rm.recordSessionSell(MKT, cents(1500), cents(50));

      // Capital fully released — should be able to deploy again
      // Use amount within per-market cap (800) but validates global capital is free
      const check = rm.canSessionBuy(MKT2, cents(800));
      expect(check.allowed).toBe(true);
    });

    it('updates daily P&L with realized gains', () => {
      rm.confirmSessionBuy(MKT, cents(300));
      rm.recordSessionSell(MKT, cents(300), cents(15));

      expect(rm.getDailyPnl()).toBe(15);
    });

    it('updates daily P&L with realized losses', () => {
      rm.confirmSessionBuy(MKT, cents(300));
      rm.recordSessionSell(MKT, cents(300), cents(-50));

      expect(rm.getDailyPnl()).toBe(-50);
    });

    it('cleans up per-market tracking when fully released', () => {
      rm.confirmSessionBuy(MKT, cents(500));
      rm.recordSessionSell(MKT, cents(500), cents(10));

      // MKT should be fully released — can deploy up to 800 again
      const check = rm.canSessionBuy(MKT, cents(800));
      expect(check.allowed).toBe(true);
    });

    it('does not go negative on capital release', () => {
      rm.confirmSessionBuy(MKT, cents(200));
      // Release more than deployed (edge case from partial fill accounting)
      rm.recordSessionSell(MKT, cents(300), cents(5));

      // Should not crash, capital floors at 0
      // Use amount within per-market cap (800)
      const check = rm.canSessionBuy(MKT2, cents(800));
      expect(check.allowed).toBe(true);
    });

    it('accumulates losses across multiple sells until daily limit', () => {
      // Each sell loses 100c, daily limit is 500c
      for (let i = 0; i < 4; i++) {
        rm.confirmSessionBuy(MKT, cents(300));
        rm.recordSessionSell(MKT, cents(300), cents(-100));
      }
      // Total loss: -400, still under -500 limit
      const check1 = rm.canSessionBuy(MKT, cents(100));
      expect(check1.allowed).toBe(true);

      // One more loss pushes over
      rm.confirmSessionBuy(MKT, cents(300));
      rm.recordSessionSell(MKT, cents(300), cents(-100));
      // Total: -500
      const check2 = rm.canSessionBuy(MKT, cents(100));
      expect(check2.allowed).toBe(false);
    });
  });

  describe('session + orchestrator capital independence', () => {
    it('session capital and orchestrator capital share deployed pool', () => {
      // Orchestrator deploys some capital
      rm.canEnter(MKT, cents(1000));
      rm.confirmEntry(MKT, cents(1000));

      // Session should see the reduced available capital
      const check = rm.canSessionBuy(MKT2, cents(1100));
      expect(check.allowed).toBe(false); // 1000 + 1100 > 2000
    });
  });
});
