import type { RichFill } from '../api/kalshi-rest.js';
import type { Side } from '../api/types.js';

export interface RebuiltSessionLedger {
  totalContractsBought: number;
  totalContractsSold: number;
  totalBuyCostCents: number;
  totalSellRevenueCents: number;
  contractsHeld: number;
  weightedAvgEntryCents: number;
  realizedPnlCents: number;
  estimatedFeesCents: number;
  roundTripsCompleted: number;
  openCostCents: number;
  buyFillCount: number;
  sellFillCount: number;
  tradeIds: string[];
  sellTrades: Array<{
    tradeId: string;
    orderId: string;
    contracts: number;
    entryPrice: number;
    exitPrice: number;
    feeCents: number;
    netPnlCents: number;
    closedAt: string;
    exitType: 'maker' | 'taker';
  }>;
}

export function rebuildSessionLedgerFromFills(
  fills: RichFill[],
  side: Side,
  startedAtMs: number,
  positionSize: number,
): RebuiltSessionLedger {
  let totalContractsBought = 0;
  let totalContractsSold = 0;
  let totalBuyCostCents = 0;
  let totalSellRevenueCents = 0;
  let contractsHeld = 0;
  let weightedAvgEntryCents = 0;
  let realizedPnlCents = 0;
  let estimatedFeesCents = 0;
  let openEntryFeesCents = 0;
  let buyFillCount = 0;
  let sellFillCount = 0;

  const tradeIds: string[] = [];
  const sellTrades: RebuiltSessionLedger['sellTrades'] = [];
  const relevantFills = fills
    .filter((fill) => new Date(fill.createdTime).getTime() >= startedAtMs - 1_000)
    .filter((fill) => fill.action === 'sell' || fill.side === side)
    .sort((a, b) => new Date(a.createdTime).getTime() - new Date(b.createdTime).getTime());

  for (const fill of relevantFills) {
    tradeIds.push(fill.tradeId);
    const fillPrice = side === 'yes' ? fill.yesPrice : (100 - fill.yesPrice);

    if (fill.action === 'buy' && fill.side === side) {
      const oldHeld = contractsHeld;
      totalContractsBought += fill.count;
      totalBuyCostCents += fillPrice * fill.count;
      contractsHeld += fill.count;
      weightedAvgEntryCents = contractsHeld > 0
        ? ((weightedAvgEntryCents * oldHeld) + (fillPrice * fill.count)) / contractsHeld
        : 0;
      openEntryFeesCents += fill.feeCostCents;
      buyFillCount++;
      continue;
    }

    if (fill.action !== 'sell' || contractsHeld <= 0) continue;

    const qty = Math.min(fill.count, contractsHeld);
    const heldBefore = contractsHeld;
    const releasedCostCents = weightedAvgEntryCents * qty;
    const releasedEntryFeesCents = heldBefore > 0
      ? (openEntryFeesCents * qty) / heldBefore
      : 0;

    totalContractsSold += qty;
    totalSellRevenueCents += fillPrice * qty;
    contractsHeld = Math.max(0, contractsHeld - qty);
    openEntryFeesCents = Math.max(0, openEntryFeesCents - releasedEntryFeesCents);

    const feeCents = releasedEntryFeesCents + fill.feeCostCents;
    estimatedFeesCents += feeCents;
    realizedPnlCents += (fillPrice * qty) - releasedCostCents - feeCents;
    sellFillCount++;
    sellTrades.push({
      tradeId: fill.tradeId,
      orderId: fill.orderId,
      contracts: qty,
      entryPrice: Math.round(releasedCostCents / Math.max(qty, 1)),
      exitPrice: fillPrice,
      feeCents: Math.round(feeCents),
      netPnlCents: Math.round((fillPrice * qty) - releasedCostCents - feeCents),
      closedAt: fill.createdTime,
      exitType: fill.isTaker ? 'taker' : 'maker',
    });
  }

  return {
    totalContractsBought,
    totalContractsSold,
    totalBuyCostCents: Math.round(totalBuyCostCents),
    totalSellRevenueCents: Math.round(totalSellRevenueCents),
    contractsHeld,
    weightedAvgEntryCents: contractsHeld > 0 ? weightedAvgEntryCents : weightedAvgEntryCents,
    realizedPnlCents: Math.round(realizedPnlCents),
    estimatedFeesCents: Math.round(estimatedFeesCents),
    roundTripsCompleted: Math.floor(Math.min(totalContractsBought, totalContractsSold) / Math.max(positionSize, 1)),
    openCostCents: Math.round(weightedAvgEntryCents * contractsHeld),
    buyFillCount,
    sellFillCount,
    tradeIds,
    sellTrades,
  };
}
