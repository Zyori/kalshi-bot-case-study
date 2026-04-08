import type { KalshiRestClient } from '../api/kalshi-rest.js';
import type { Side } from '../api/types.js';
import type pino from 'pino';

export interface RecoveredOpenPosition {
  quantityMatched: number;
  entryPriceCents: number;
  method: 'weighted_live_lot' | 'latest_buys' | 'fallback';
}

/**
 * Recover an open position's average entry from fill history.
 *
 * We prefer a chronological weighted-average reconstruction of buys/sells for
 * the target side. If the fill history does not reconcile cleanly to the
 * expected open quantity, we fall back to the most recent buys that sum to the
 * current open position.
 */
export async function recoverOpenPositionFromFills(
  rest: KalshiRestClient,
  ticker: string,
  side: Side,
  expectedQuantity: number,
  logger: pino.Logger,
): Promise<RecoveredOpenPosition> {
  const fillsResult = await rest.getRichFillsForMarket(ticker);
  if (!fillsResult.ok || fillsResult.value.length === 0 || expectedQuantity <= 0) {
    return { quantityMatched: 0, entryPriceCents: 50, method: 'fallback' };
  }

  const fills = fillsResult.value
    .filter((fill) => fill.marketTicker === ticker)
    .sort((a, b) => new Date(a.createdTime).getTime() - new Date(b.createdTime).getTime());

  let held = 0;
  let avgEntry = 0;

  for (const fill of fills) {
    const fillPrice = side === 'yes' ? fill.yesPrice : (100 - fill.yesPrice);

    if (fill.action === 'buy' && fill.side === side) {
      avgEntry = held + fill.count > 0
        ? ((avgEntry * held) + (fillPrice * fill.count)) / (held + fill.count)
        : 0;
      held += fill.count;
      continue;
    }

    // Kalshi sell fills are not always consistent about side semantics for NO,
    // so once we have inventory on this market we treat sells as reducing it.
    if (fill.action === 'sell' && held > 0) {
      held = Math.max(0, held - fill.count);
      if (held === 0) avgEntry = 0;
    }
  }

  if (held >= expectedQuantity && avgEntry > 0) {
    return {
      quantityMatched: Math.min(held, expectedQuantity),
      entryPriceCents: Math.round(avgEntry),
      method: 'weighted_live_lot',
    };
  }

  const latestBuys = fills
    .filter((fill) => fill.action === 'buy' && fill.side === side)
    .sort((a, b) => new Date(b.createdTime).getTime() - new Date(a.createdTime).getTime());

  const matchedBuys: typeof latestBuys = [];
  let remaining = expectedQuantity;
  for (const fill of latestBuys) {
    if (remaining <= 0) break;
    matchedBuys.push(fill);
    remaining -= fill.count;
  }

  if (matchedBuys.length > 0) {
    const quantityMatched = matchedBuys.reduce((sum, fill) => sum + fill.count, 0);
    const weightedPrice = matchedBuys.reduce((sum, fill) => {
      const fillPrice = side === 'yes' ? fill.yesPrice : (100 - fill.yesPrice);
      return sum + (fillPrice * fill.count);
    }, 0);

    return {
      quantityMatched,
      entryPriceCents: Math.round(weightedPrice / Math.max(quantityMatched, 1)),
      method: 'latest_buys',
    };
  }

  logger.warn({ ticker, side, expectedQuantity }, 'Could not recover entry price from fills — using 50c fallback');
  return { quantityMatched: 0, entryPriceCents: 50, method: 'fallback' };
}
