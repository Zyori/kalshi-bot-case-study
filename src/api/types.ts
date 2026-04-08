// Branded types prevent unit-mismatch bugs (e.g., passing price where quantity expected)
export type Cents = number & { readonly __brand: 'Cents' };
export type Contracts = number & { readonly __brand: 'Contracts' };
export type MarketTicker = string & { readonly __brand: 'MarketTicker' };
export type OrderId = string & { readonly __brand: 'OrderId' };
export type ClientOrderId = string & { readonly __brand: 'ClientOrderId' };
export type TradeId = string & { readonly __brand: 'TradeId' };

// Constructor functions
export const cents = (n: number): Cents => n as Cents;
export const contracts = (n: number): Contracts => n as Contracts;
export const marketTicker = (s: string): MarketTicker => s as MarketTicker;
export const orderId = (s: string): OrderId => s as OrderId;
export const clientOrderId = (s: string): ClientOrderId => s as ClientOrderId;
export const tradeId = (s: string): TradeId => s as TradeId;

export type Side = 'yes' | 'no';
export type Action = 'buy' | 'sell';
export type OrderStatus = 'resting' | 'canceled' | 'executed';

// --- Trade Record ---

export interface TradeRecord {
  marketTicker: MarketTicker;
  side: Side;
  entryPrice: Cents;
  exitPrice: Cents;
  entryFee: Cents;
  exitFee: Cents;
  netPnl: Cents;
  holdTimeMs: number;
  timeToExitListingMs: number;
  repriceCount: number;
  ladderSteps: number;
  entryDepth: { yesBids: number; yesAsks: number; noBids: number; noAsks: number };
  stateTransitions: Array<{ from: string; to: string; timestamp: number }>;
}

// --- WebSocket Message Types ---

export interface OrderbookSnapshotPayload {
  market_ticker: string;
  market_id: string;
  yes: Array<[number, number]>; // [price_cents, quantity] — converted from dollar strings at parse boundary
  no: Array<[number, number]>;
}

export interface OrderbookDeltaPayload {
  market_ticker: string;
  market_id: string;
  price: number;  // cents — converted from dollar string at parse boundary
  delta: number;  // quantity — converted from dollar string at parse boundary
  side: 'yes' | 'no';
}

export interface FillPayload {
  trade_id: string;
  order_id: string;
  market_ticker: string;
  side: 'yes' | 'no';
  yes_price: number; // cents
  count: number;
  is_taker: boolean;
  action: 'buy' | 'sell';
  client_order_id?: string;
}

export interface UserOrderPayload {
  order_id: string;
  client_order_id?: string;
  market_ticker: string;
  side: 'yes' | 'no';
  status: 'resting' | 'canceled' | 'executed';
  yes_price: number;  // cents — converted from dollar string at parse boundary
  remaining_count: number;  // converted from fp string at parse boundary
}

export interface SubscribedPayload {
  channel: string;
  market_tickers?: string[];
  sid?: number;
}

export interface MarketLifecyclePayload {
  market_ticker: string;
  status: string;
}

export type KalshiWsMessage =
  | { type: 'orderbook_snapshot'; sid: number; seq: number; msg: OrderbookSnapshotPayload }
  | { type: 'orderbook_delta'; sid: number; seq: number; msg: OrderbookDeltaPayload }
  | { type: 'fill'; sid: number; msg: FillPayload }
  | { type: 'user_order'; sid: number; msg: UserOrderPayload }
  | { type: 'subscribed'; msg: SubscribedPayload }
  | { type: 'market_lifecycle'; sid: number; msg: MarketLifecyclePayload };

// --- Result Type ---

export type OrderError =
  | { code: 'POST_ONLY_REJECTED' }
  | { code: 'INSUFFICIENT_BALANCE' }
  | { code: 'MARKET_HALTED' }
  | { code: 'RATE_LIMITED'; retryAfterMs: number }
  | { code: 'ALREADY_EXECUTED' }
  | { code: 'NETWORK_ERROR'; message: string }
  | { code: 'UNKNOWN'; message: string };

export type Result<T, E = OrderError> =
  | { ok: true; value: T }
  | { ok: false; error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

// --- Order Placement ---

export interface PlaceOrderParams {
  marketTicker: MarketTicker;
  side: Side;
  action: Action;
  yesPrice: Cents;
  count: Contracts;
  clientOrderId: ClientOrderId;
  postOnly: boolean;
}

export interface OrderResponse {
  orderId: OrderId;
  clientOrderId: ClientOrderId;
  status: OrderStatus;
}

export interface PositionResponse {
  marketTicker: MarketTicker;
  side: Side;
  quantity: Contracts;
}

export interface BalanceResponse {
  balanceCents: Cents;
}

export interface MarketInfo {
  ticker: MarketTicker;
  eventTicker: string;
  title: string;
  status: string;
  category: string;
  closeTime: string;
  expirationTime: string;
}
