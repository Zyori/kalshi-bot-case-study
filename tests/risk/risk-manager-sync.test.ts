import { describe, it, expect } from 'vitest';
import pino from 'pino';
import { RiskManager } from '../../src/risk/risk-manager.js';
import { cents, marketTicker } from '../../src/api/types.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('RiskManager.syncMarketCapital', () => {
  it('forces open capital to exchange truth without changing realized pnl', () => {
    const dir = mkdtempSync(join(tmpdir(), 'risk-sync-'));
    const rm = new RiskManager({
      maxActiveSessions: 8,
      positionSize: 3 as any,
      dailyLossLimitCents: cents(1000),
      maxCapitalDeployed: cents(5000),
      minTimeToResolutionMs: 300000,
      killSwitch: false,
      maxContractsPerMarket: 3 as any,
      maxCapitalPerMarketCents: cents(1000),
    }, pino({ level: 'silent' }), dir);

    const market = marketTicker('MKT');
    rm.confirmBuy(market, cents(240));
    rm.syncMarketCapital(market, cents(160));

    expect(rm.getDeployedCapital()).toBe(160);
    expect(rm.getDailyPnl()).toBe(0);

    rm.syncMarketCapital(market, cents(0));
    expect(rm.getDeployedCapital()).toBe(0);

    rm.destroy();
    rmSync(dir, { recursive: true, force: true });
  });

  it('applies realized pnl drift without changing deployed capital', () => {
    const dir = mkdtempSync(join(tmpdir(), 'risk-sync-'));
    const rm = new RiskManager({
      maxActiveSessions: 8,
      positionSize: 3 as any,
      dailyLossLimitCents: cents(1000),
      maxCapitalDeployed: cents(5000),
      minTimeToResolutionMs: 300000,
      killSwitch: false,
      maxContractsPerMarket: 3 as any,
      maxCapitalPerMarketCents: cents(1000),
    }, pino({ level: 'silent' }), dir);

    const market = marketTicker('MKT');
    rm.confirmBuy(market, cents(240));
    rm.syncRealizedPnlDelta(market, cents(-37), 2);

    expect(rm.getDeployedCapital()).toBe(240);
    expect(rm.getDailyPnl()).toBe(-37);
    expect(rm.getDailyTradeCount()).toBe(2);

    rm.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
});
