import type { Cents, MarketTicker, Side } from '../api/types.js';
import { cents } from '../api/types.js';

interface PriceLevel {
  price: Cents;
  quantity: number;
}

export interface OrderBookState {
  marketTicker: MarketTicker;
  yes: PriceLevel[];  // sorted descending by price (best bid first)
  no: PriceLevel[];   // sorted descending by price (best bid first)
  lastSeq: number;
  lastUpdateMs: number;
}

export function createOrderBook(marketTicker: MarketTicker): OrderBookState {
  return {
    marketTicker,
    yes: [],
    no: [],
    lastSeq: -1,
    lastUpdateMs: Date.now(),
  };
}

export function applySnapshot(
  book: OrderBookState,
  yesBids: Array<[number, number]>,
  noBids: Array<[number, number]>,
  seq: number,
): OrderBookState {
  return {
    ...book,
    yes: yesBids
      .map(([price, qty]) => ({ price: cents(price), quantity: qty }))
      .sort((a, b) => b.price - a.price),
    no: noBids
      .map(([price, qty]) => ({ price: cents(price), quantity: qty }))
      .sort((a, b) => b.price - a.price),
    lastSeq: seq,
    lastUpdateMs: Date.now(),
  };
}

/** Apply a delta update to the order book */
export function applyDelta(
  book: OrderBookState,
  side: Side,
  price: number,
  delta: number,
  seq: number,
): OrderBookState {
  const levels = side === 'yes' ? [...book.yes] : [...book.no];
  const priceCents = cents(price);

  const existingIdx = levels.findIndex((l) => l.price === priceCents);

  if (existingIdx >= 0) {
    const newQty = levels[existingIdx].quantity + delta;
    if (newQty <= 0) {
      levels.splice(existingIdx, 1);
    } else {
      levels[existingIdx] = { price: priceCents, quantity: newQty };
    }
  } else if (delta > 0) {
    levels.push({ price: priceCents, quantity: delta });
    levels.sort((a, b) => b.price - a.price);
  }

  return {
    ...book,
    [side]: levels,
    lastSeq: seq,
    lastUpdateMs: Date.now(),
  };
}

/** Highest YES bid price (best bid) */
export function getBestYesBid(book: OrderBookState): Cents | null {
  return book.yes.length > 0 ? book.yes[0].price : null;
}

/** Highest NO bid price (best NO bid) */
export function getBestNoBid(book: OrderBookState): Cents | null {
  return book.no.length > 0 ? book.no[0].price : null;
}

/**
 * YES ask = 100 - best NO bid (since Kalshi shows bids only).
 * If NO bid = 45, then YES ask = 55.
 */
export function getYesAsk(book: OrderBookState): Cents | null {
  const noBid = getBestNoBid(book);
  return noBid !== null ? cents(100 - noBid) : null;
}

/**
 * NO ask = 100 - best YES bid.
 * If YES bid = 60, then NO ask = 40.
 */
export function getNoAsk(book: OrderBookState): Cents | null {
  const yesBid = getBestYesBid(book);
  return yesBid !== null ? cents(100 - yesBid) : null;
}

/**
 * YES spread = YES ask - YES bid.
 * YES bid = best YES bid price.
 * YES ask = 100 - best NO bid.
 */
export function getYesSpread(book: OrderBookState): Cents | null {
  const bid = getBestYesBid(book);
  const ask = getYesAsk(book);
  if (bid === null || ask === null) return null;
  return cents(ask - bid);
}

/** NO spread = NO ask - NO bid */
export function getNoSpread(book: OrderBookState): Cents | null {
  const bid = getBestNoBid(book);
  const ask = getNoAsk(book);
  if (bid === null || ask === null) return null;
  return cents(ask - bid);
}

/** Depth on the exit side — opposite side's bids create the implied ask we sell into */
export function getExitDepth(book: OrderBookState, entrySide: Side): number {
  const exitSide: Side = entrySide === 'yes' ? 'no' : 'yes';
  return getDepth(book, exitSide);
}

/** Total quantity on a given side */
export function getDepth(book: OrderBookState, side: Side): number {
  const levels = side === 'yes' ? book.yes : book.no;
  return levels.reduce((sum, l) => sum + l.quantity, 0);
}

/**
 * Count contracts at implied asks cheaper than our exit price.
 * These represent a "wall" of liquidity we're sitting behind.
 *
 * When selling YES: cheaper YES asks come from NO bids > (100 - ourPrice).
 *   e.g. our exit at 85 → implied ask from NO bid at 16 = YES ask of 84, cheaper.
 *   So count NO bids where bid > (100 - ourPrice).
 *
 * When selling NO: cheaper NO asks come from YES bids > (100 - ourPrice).
 */
export function getDepthBelowExitPrice(book: OrderBookState, side: Side, exitPrice: Cents): number {
  // Opposite side's bids create implied asks on our side
  const oppositeLevels = side === 'yes' ? book.no : book.yes;
  const threshold = 100 - exitPrice; // NO bids above this create cheaper YES asks

  return oppositeLevels
    .filter(l => l.price > threshold)
    .reduce((sum, l) => sum + l.quantity, 0);
}

/**
 * Find the next implied ask price above our exit price.
 * Returns null if there's no ask above us (we're at the top of the book).
 *
 * When selling YES: implied asks come from NO bids. Our exit at 69 means
 * we need NO bids below (100-69)=31. The next ask above us comes from
 * the next-lower NO bid: if NO bids are [35,31,28], asks are [65,69,72].
 * Our exit at 69 corresponds to NO bid 31. Next ask above = 72 (from NO bid 28).
 */
export function getNextAskAbove(book: OrderBookState, side: Side, exitPrice: Cents): Cents | null {
  // Opposite side's bids create implied asks on our side
  const oppositeLevels = side === 'yes' ? book.no : book.yes;
  const ourThreshold = 100 - exitPrice; // the opposite bid that creates our exit price level

  // Find opposite bids BELOW our threshold — these create asks ABOVE our exit price
  // Opposite levels are sorted descending, so we want bids < ourThreshold
  const bidsBelow = oppositeLevels.filter(l => l.price < ourThreshold);
  if (bidsBelow.length === 0) return null;

  // Highest bid below threshold → lowest ask above our exit
  const highestBelow = bidsBelow[0].price; // already sorted desc
  return cents(100 - highestBelow);
}

/**
 * Depth-aware bid: skip thin levels (bot scalpers) to find the "real" bid.
 * Returns the best bid that has at least minDepth contracts behind it.
 * Falls back to absolute best bid if no level meets the threshold.
 */
export function getSubstantialBid(book: OrderBookState, side: Side, minDepth: number): Cents | null {
  const levels = side === 'yes' ? book.yes : book.no;
  if (levels.length === 0) return null;
  for (const level of levels) {
    if (level.quantity >= minDepth) return level.price;
  }
  return levels[0].price; // fallback to best bid even if thin
}

/**
 * Depth-aware ask: skip thin levels (bot scalpers) to find the "real" ask.
 * The ask on our side is implied from opposite side's bids (100 - oppBid).
 * Returns the lowest ask with at least minDepth contracts.
 * Falls back to absolute best ask if no level meets the threshold.
 */
export function getSubstantialAsk(book: OrderBookState, side: Side, minDepth: number): Cents | null {
  // Opposite side's bids create implied asks, sorted descending by bid price = ascending by ask price
  const oppLevels = side === 'yes' ? book.no : book.yes;
  if (oppLevels.length === 0) return null;
  // oppLevels sorted descending by bid price. Highest opp bid = lowest ask on our side.
  // Walk from highest opp bid (lowest ask) to find one with enough depth.
  for (const level of oppLevels) {
    if (level.quantity >= minDepth) return cents(100 - level.price);
  }
  return cents(100 - oppLevels[0].price); // fallback
}

/** Check if order book data is stale */
export function isStale(book: OrderBookState, stalenessMs: number): boolean {
  return Date.now() - book.lastUpdateMs > stalenessMs;
}
