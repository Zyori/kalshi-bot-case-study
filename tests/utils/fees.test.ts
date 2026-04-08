import { describe, it, expect } from 'vitest';
import { calculateMakerFee, calculateTakerFee, calculateNetPnl } from '../../src/utils/fees.js';
import { cents, contracts } from '../../src/api/types.js';

describe('calculateMakerFee', () => {
  it('returns 0 fee at 50c (1 contract) — sub-cent floors to 0', () => {
    // 0.0175 * 1 * 0.50 * 0.50 * 100 = 0.4375 → floor → 0
    const fee = calculateMakerFee(contracts(1), cents(50));
    expect(fee).toBe(0);
  });

  it('returns 0 fee at 5c (1 contract)', () => {
    // 0.0175 * 1 * 0.05 * 0.95 * 100 = 0.083125 → floor → 0
    const fee = calculateMakerFee(contracts(1), cents(5));
    expect(fee).toBe(0);
  });

  it('returns 0 fee at 95c (1 contract)', () => {
    // 0.0175 * 1 * 0.95 * 0.05 * 100 = 0.083125 → floor → 0
    const fee = calculateMakerFee(contracts(1), cents(95));
    expect(fee).toBe(0);
  });

  it('scales with contract count', () => {
    // 0.0175 * 10 * 0.50 * 0.50 * 100 = 4.375 → floor → 4
    const fee = calculateMakerFee(contracts(10), cents(50));
    expect(fee).toBe(4);
  });

  it('returns 0 at price 0', () => {
    const fee = calculateMakerFee(contracts(1), cents(0));
    expect(fee).toBe(0);
  });

  it('returns 0 at price 100', () => {
    const fee = calculateMakerFee(contracts(1), cents(100));
    expect(fee).toBe(0);
  });
});

describe('calculateTakerFee', () => {
  it('returns 1c fee at 50c (1 contract)', () => {
    // 0.07 * 1 * 0.50 * 0.50 * 100 = 1.75 → floor → 1
    const fee = calculateTakerFee(contracts(1), cents(50));
    expect(fee).toBe(1);
  });

  it('returns 0 at 5c (1 contract)', () => {
    // 0.07 * 1 * 0.05 * 0.95 * 100 = 0.3325 → floor → 0
    const fee = calculateTakerFee(contracts(1), cents(5));
    expect(fee).toBe(0);
  });
});

describe('calculateNetPnl', () => {
  it('calculates net P&L for a typical spread capture', () => {
    // Buy at 30c, sell at 35c, 1 contract, both maker
    // Entry fee: floor(0.0175 * 0.30 * 0.70 * 100) = floor(0.3675) = 0
    // Exit fee:  floor(0.0175 * 0.35 * 0.65 * 100) = floor(0.398125) = 0
    // Gross: 5, Net: 5 - 0 - 0 = 5
    const pnl = calculateNetPnl(cents(30), cents(35), contracts(1));
    expect(pnl).toBe(5);
  });

  it('returns negative for losing trade', () => {
    // Buy at 50c, sell at 48c, both maker
    // Fees: 0 + 0 = 0
    // Gross: -2, Net: -2
    const pnl = calculateNetPnl(cents(50), cents(48), contracts(1));
    expect(pnl).toBe(-2);
  });

  it('uses taker fee on exit when exitType is taker', () => {
    // Buy at 70c (maker), stop-loss sell at 55c (taker)
    // Entry fee: floor(0.0175 * 0.70 * 0.30 * 100) = floor(0.3675) = 0
    // Exit fee:  floor(0.07 * 0.55 * 0.45 * 100) = floor(1.7325) = 1
    // Gross: -15, Net: -15 - 0 - 1 = -16
    const pnl = calculateNetPnl(cents(70), cents(55), contracts(1), 'taker');
    expect(pnl).toBe(-16);
  });

  it('taker fee is higher than or equal to maker fee for same trade', () => {
    // At higher contract counts where fees are non-zero
    const makerPnl = calculateNetPnl(cents(50), cents(55), contracts(10), 'maker');
    const takerPnl = calculateNetPnl(cents(50), cents(55), contracts(10), 'taker');
    expect(takerPnl).toBeLessThan(makerPnl);
  });

  it('defaults to maker exit when exitType omitted', () => {
    const defaultPnl = calculateNetPnl(cents(60), cents(65), contracts(1));
    const makerPnl = calculateNetPnl(cents(60), cents(65), contracts(1), 'maker');
    expect(defaultPnl).toBe(makerPnl);
  });
});
