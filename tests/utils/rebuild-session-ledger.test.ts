import { describe, it, expect } from 'vitest';
import { rebuildSessionLedgerFromFills } from '../../src/utils/rebuild-session-ledger.js';

describe('rebuildSessionLedgerFromFills', () => {
  it('rebuilds open position, realized pnl, and fees from chronological fills', () => {
    const ledger = rebuildSessionLedgerFromFills([
      {
        marketTicker: 'MKT',
        side: 'yes',
        action: 'buy',
        yesPrice: 80,
        count: 2,
        isTaker: false,
        createdTime: '2026-04-05T20:00:01.000Z',
        orderId: 'buy-1',
        tradeId: 'tb1',
        feeCostCents: 2,
      },
      {
        marketTicker: 'MKT',
        side: 'yes',
        action: 'sell',
        yesPrice: 84,
        count: 1,
        isTaker: false,
        createdTime: '2026-04-05T20:00:10.000Z',
        orderId: 'sell-1',
        tradeId: 'ts1',
        feeCostCents: 1,
      },
      {
        marketTicker: 'MKT',
        side: 'yes',
        action: 'buy',
        yesPrice: 70,
        count: 1,
        isTaker: false,
        createdTime: '2026-04-05T20:00:20.000Z',
        orderId: 'buy-2',
        tradeId: 'tb2',
        feeCostCents: 1,
      },
      {
        marketTicker: 'MKT',
        side: 'yes',
        action: 'sell',
        yesPrice: 75,
        count: 1,
        isTaker: false,
        createdTime: '2026-04-05T20:00:30.000Z',
        orderId: 'sell-2',
        tradeId: 'ts2',
        feeCostCents: 1,
      },
    ], 'yes', new Date('2026-04-05T20:00:00.000Z').getTime(), 1);

    expect(ledger.totalContractsBought).toBe(3);
    expect(ledger.totalContractsSold).toBe(2);
    expect(ledger.contractsHeld).toBe(1);
    expect(Math.round(ledger.weightedAvgEntryCents)).toBe(75);
    expect(ledger.openCostCents).toBe(75);
    expect(ledger.realizedPnlCents).toBe(0);
    expect(ledger.estimatedFeesCents).toBe(4);
    expect(ledger.buyFillCount).toBe(2);
    expect(ledger.sellFillCount).toBe(2);
    expect(ledger.tradeIds).toEqual(['tb1', 'ts1', 'tb2', 'ts2']);
    expect(ledger.sellTrades).toEqual([
      {
        tradeId: 'ts1',
        orderId: 'sell-1',
        contracts: 1,
        entryPrice: 80,
        exitPrice: 84,
        feeCents: 2,
        netPnlCents: 2,
        closedAt: '2026-04-05T20:00:10.000Z',
        exitType: 'maker',
      },
      {
        tradeId: 'ts2',
        orderId: 'sell-2',
        contracts: 1,
        entryPrice: 75,
        exitPrice: 75,
        feeCents: 2,
        netPnlCents: -2,
        closedAt: '2026-04-05T20:00:30.000Z',
        exitType: 'maker',
      },
    ]);
  });
});
