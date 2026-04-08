export interface TradeReconciliationTarget {
  netPnlCents: number;
  estimatedPnlCents?: number;
  kalshiPnlCents?: number;
  kalshiFeesCents?: number;
  kalshiContracts?: number;
  contracts: number;
}

export interface KalshiReconciliationValues {
  kalshiPnlCents: number;
  kalshiFeesCents: number;
  kalshiContracts: number;
}

function getEstimatedNetPnl(trade: TradeReconciliationTarget): number {
  return trade.estimatedPnlCents ?? trade.netPnlCents;
}

export function applyTradeKalshiReconciliation(
  trade: TradeReconciliationTarget,
  values: KalshiReconciliationValues,
): number {
  const estimatedPnlCents = getEstimatedNetPnl(trade);
  trade.estimatedPnlCents = estimatedPnlCents;
  trade.kalshiPnlCents = values.kalshiPnlCents;
  trade.kalshiFeesCents = values.kalshiFeesCents;
  trade.kalshiContracts = values.kalshiContracts;
  trade.contracts = values.kalshiContracts;
  trade.netPnlCents = values.kalshiPnlCents;
  return estimatedPnlCents;
}

export function applyGroupedKalshiReconciliation(
  trades: TradeReconciliationTarget[],
  values: KalshiReconciliationValues,
): number {
  if (trades.length === 0) return 0;

  const totalEstimated = trades.reduce((sum, trade) => sum + getEstimatedNetPnl(trade), 0);
  const totalContracts = trades.reduce((sum, trade) => sum + trade.contracts, 0);

  let distributedPnl = 0;
  let distributedFees = 0;

  for (let i = 0; i < trades.length; i++) {
    const trade = trades[i];
    trade.estimatedPnlCents = getEstimatedNetPnl(trade);

    if (i === trades.length - 1) {
      trade.kalshiPnlCents = values.kalshiPnlCents - distributedPnl;
      trade.kalshiFeesCents = values.kalshiFeesCents - distributedFees;
    } else {
      const pnlShare = totalContracts > 0
        ? Math.round((trade.contracts / totalContracts) * values.kalshiPnlCents)
        : Math.round(values.kalshiPnlCents / trades.length);
      const feeShare = totalContracts > 0
        ? Math.round((trade.contracts / totalContracts) * values.kalshiFeesCents)
        : Math.round(values.kalshiFeesCents / trades.length);

      trade.kalshiPnlCents = pnlShare;
      trade.kalshiFeesCents = feeShare;
      distributedPnl += pnlShare;
      distributedFees += feeShare;
    }

    trade.kalshiContracts = trade.contracts;
    trade.netPnlCents = trade.kalshiPnlCents;
  }

  return totalEstimated;
}
