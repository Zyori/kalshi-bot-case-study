import { z } from 'zod';
import type { KalshiWsMessage, Result } from './types.js';
import { ok, err } from './types.js';

// --- Helpers: Convert production dollar strings to our internal cent numbers ---

/** Convert dollar string (e.g. "0.7930") to cents (79) */
function dollarsToCents(dollars: string): number {
  return Math.round(parseFloat(dollars) * 100);
}

/** Convert dollar-string tuples to [cents, quantity] number tuples */
function convertBookSide(entries: Array<[string, string]>): Array<[number, number]> {
  return entries.map(([price, qty]) => [dollarsToCents(price), parseFloat(qty)]);
}

// --- Raw Payload Schemas (match production wire format) ---

const rawBookEntry = z.tuple([z.string(), z.string()]); // [price_dollars, quantity_fp]

const rawOrderbookSnapshotPayloadSchema = z.object({
  market_ticker: z.string(),
  market_id: z.string(),
  yes_dollars_fp: z.array(rawBookEntry).optional(),
  no_dollars_fp: z.array(rawBookEntry).optional(),
});

const rawOrderbookDeltaPayloadSchema = z.object({
  market_ticker: z.string(),
  market_id: z.string(),
  price_dollars: z.string(),
  delta_fp: z.string(),
  side: z.enum(['yes', 'no']),
  ts: z.string().optional(),
});

// Production user_order format uses `ticker`, dollar strings, and fp strings
const rawUserOrderPayloadSchema = z.object({
  order_id: z.string(),
  client_order_id: z.string().optional(),
  ticker: z.string(),
  side: z.enum(['yes', 'no']),
  status: z.enum(['resting', 'canceled', 'executed']),
  yes_price_dollars: z.string(),
  remaining_count_fp: z.string(),
  // Fields we accept but don't use internally
  user_id: z.string().optional(),
  is_yes: z.boolean().optional(),
  fill_count_fp: z.string().optional(),
  initial_count_fp: z.string().optional(),
  taker_fill_cost_dollars: z.string().optional(),
  maker_fill_cost_dollars: z.string().optional(),
  taker_fees_dollars: z.string().optional(),
  maker_fees_dollars: z.string().optional(),
  created_time: z.string().optional(),
  last_update_time: z.string().optional(),
  subaccount_number: z.number().optional(),
});

// Production fill format — need to discover actual format
// For now, make it flexible with both possible formats
const rawFillPayloadSchema = z.object({
  trade_id: z.string(),
  order_id: z.string(),
  ticker: z.string().optional(),
  market_ticker: z.string().optional(),
  side: z.enum(['yes', 'no']),
  yes_price: z.number().optional(),
  yes_price_dollars: z.string().optional(),
  count: z.number().optional(),
  count_fp: z.string().optional(),
  is_taker: z.boolean(),
  action: z.enum(['buy', 'sell']).optional(),
  client_order_id: z.string().optional(),
});

export const subscribedPayloadSchema = z.object({
  channel: z.string(),
  market_tickers: z.array(z.string()).optional(),
  sid: z.number().optional(),
});

export const marketLifecyclePayloadSchema = z.object({
  market_ticker: z.string(),
  status: z.string(),
});

// --- Top-Level Message Schemas ---

const rawOrderbookSnapshotMessageSchema = z.object({
  type: z.literal('orderbook_snapshot'),
  sid: z.number(),
  seq: z.number(),
  msg: rawOrderbookSnapshotPayloadSchema,
});

const rawOrderbookDeltaMessageSchema = z.object({
  type: z.literal('orderbook_delta'),
  sid: z.number(),
  seq: z.number(),
  msg: rawOrderbookDeltaPayloadSchema,
});

const rawFillMessageSchema = z.object({
  type: z.literal('fill'),
  sid: z.number(),
  msg: rawFillPayloadSchema,
});

const rawUserOrderMessageSchema = z.object({
  type: z.literal('user_order'),
  sid: z.number(),
  msg: rawUserOrderPayloadSchema,
});

const subscribedMessageSchema = z.object({
  type: z.literal('subscribed'),
  id: z.number().optional(),
  msg: subscribedPayloadSchema,
});

const marketLifecycleMessageSchema = z.object({
  type: z.literal('market_lifecycle'),
  sid: z.number(),
  msg: marketLifecyclePayloadSchema,
});

const kalshiWsMessageSchema = z.discriminatedUnion('type', [
  rawOrderbookSnapshotMessageSchema,
  rawOrderbookDeltaMessageSchema,
  rawFillMessageSchema,
  rawUserOrderMessageSchema,
  subscribedMessageSchema,
  marketLifecycleMessageSchema,
]);

/** Known message types we handle — anything else is silently ignored */
const KNOWN_TYPES = new Set([
  'orderbook_snapshot', 'orderbook_delta', 'fill', 'user_order', 'subscribed', 'market_lifecycle',
]);

/** Parse and validate raw WebSocket message at the boundary, converting dollar strings to cents */
export function parseWsMessage(raw: unknown): Result<KalshiWsMessage, { code: 'PARSE_ERROR' | 'UNKNOWN_TYPE'; message: string }> {
  let data: unknown;

  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw);
    } catch {
      return err({ code: 'PARSE_ERROR', message: 'Invalid JSON' });
    }
  } else {
    data = raw;
  }

  // Silently skip unknown message types (e.g. unsubscribed, error, heartbeat)
  if (typeof data === 'object' && data !== null && 'type' in data) {
    const msgType = (data as { type: unknown }).type;
    if (typeof msgType === 'string' && !KNOWN_TYPES.has(msgType)) {
      return err({ code: 'UNKNOWN_TYPE', message: `Unknown message type: ${msgType}` });
    }
  }

  const result = kalshiWsMessageSchema.safeParse(data);
  if (!result.success) {
    return err({ code: 'PARSE_ERROR', message: result.error.message });
  }

  const parsed = result.data;

  // Convert production dollar-string format to our internal cent/number format
  if (parsed.type === 'orderbook_snapshot') {
    return ok({
      type: 'orderbook_snapshot',
      sid: parsed.sid,
      seq: parsed.seq,
      msg: {
        market_ticker: parsed.msg.market_ticker,
        market_id: parsed.msg.market_id,
        yes: convertBookSide(parsed.msg.yes_dollars_fp ?? []),
        no: convertBookSide(parsed.msg.no_dollars_fp ?? []),
      },
    });
  }

  if (parsed.type === 'orderbook_delta') {
    return ok({
      type: 'orderbook_delta',
      sid: parsed.sid,
      seq: parsed.seq,
      msg: {
        market_ticker: parsed.msg.market_ticker,
        market_id: parsed.msg.market_id,
        price: dollarsToCents(parsed.msg.price_dollars),
        delta: parseFloat(parsed.msg.delta_fp),
        side: parsed.msg.side,
      },
    });
  }

  if (parsed.type === 'user_order') {
    return ok({
      type: 'user_order',
      sid: parsed.sid,
      msg: {
        order_id: parsed.msg.order_id,
        client_order_id: parsed.msg.client_order_id,
        market_ticker: parsed.msg.ticker,
        side: parsed.msg.side,
        status: parsed.msg.status,
        yes_price: dollarsToCents(parsed.msg.yes_price_dollars),
        remaining_count: parseFloat(parsed.msg.remaining_count_fp),
      },
    });
  }

  if (parsed.type === 'fill') {
    const msg = parsed.msg;
    return ok({
      type: 'fill',
      sid: parsed.sid,
      msg: {
        trade_id: msg.trade_id,
        order_id: msg.order_id,
        market_ticker: msg.ticker ?? msg.market_ticker ?? '',
        side: msg.side,
        yes_price: msg.yes_price ?? (msg.yes_price_dollars ? dollarsToCents(msg.yes_price_dollars) : 0),
        count: msg.count ?? (msg.count_fp ? parseFloat(msg.count_fp) : 0),
        is_taker: msg.is_taker,
        action: msg.action ?? 'buy',
        client_order_id: msg.client_order_id,
      },
    });
  }

  // Other message types already match our internal format
  return ok(parsed as KalshiWsMessage);
}
