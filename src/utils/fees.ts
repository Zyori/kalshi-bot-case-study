import type { Cents, Contracts } from '../api/types.js';
import { cents } from '../api/types.js';

const MAKER_RATE = 0.0175;
const TAKER_RATE = 0.07;

export function calculateMakerFee(numContracts: Contracts, priceCents: Cents): Cents {
  return calculateFee(MAKER_RATE, numContracts, priceCents);
}

export function calculateTakerFee(numContracts: Contracts, priceCents: Cents): Cents {
  return calculateFee(TAKER_RATE, numContracts, priceCents);
}

function calculateFee(rate: number, numContracts: Contracts, priceCents: Cents): Cents {
  const priceDecimal = priceCents / 100;
  const raw = rate * numContracts * priceDecimal * (1 - priceDecimal) * 100;
  if (raw === 0) return cents(0);
  return cents(Math.ceil(raw));
}

/** Net P&L for a round-trip. Both entry and exit pay fees.
 *  Fee = ceil(rate × C × P × (1−P)) where rate is 1.75% maker, 7% taker.
 *  Maker orders pay on both sides; taker exits pay the higher rate. */
export function calculateNetPnl(entryPrice: Cents, exitPrice: Cents, numContracts: Contracts, exitType: 'maker' | 'taker' = 'maker'): Cents {
  const gross = (exitPrice - entryPrice) * numContracts;
  const entryFee = calculateMakerFee(numContracts, entryPrice);
  const exitFee = exitType === 'taker'
    ? calculateTakerFee(numContracts, exitPrice)
    : calculateMakerFee(numContracts, exitPrice);
  return cents(gross - entryFee - exitFee);
}

/** Should we use taker? Only if net P&L after 7% taker fee is still positive. */
export function shouldUseTaker(entryPrice: Cents, exitPrice: Cents, numContracts: Contracts): boolean {
  const net = calculateNetPnl(entryPrice, exitPrice, numContracts, 'taker');
  return net > 0;
}
