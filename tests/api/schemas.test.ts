import { describe, it, expect } from 'vitest';
import { parseWsMessage } from '../../src/api/schemas.js';

describe('parseWsMessage', () => {
  it('parses orderbook_snapshot', () => {
    const raw = JSON.stringify({
      type: 'orderbook_snapshot',
      sid: 1,
      seq: 1,
      msg: {
        market_ticker: 'NBA-YES-123',
        market_id: 'abc-123',
        yes_dollars_fp: [['0.5000', '10.00'], ['0.4900', '5.00']],
        no_dollars_fp: [['0.4500', '8.00']],
      },
    });
    const result = parseWsMessage(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.type).toBe('orderbook_snapshot');
      if (result.value.type === 'orderbook_snapshot') {
        expect(result.value.msg.yes).toEqual([[50, 10], [49, 5]]);
        expect(result.value.msg.no).toEqual([[45, 8]]);
      }
    }
  });

  it('parses orderbook_snapshot with empty book', () => {
    const raw = {
      type: 'orderbook_snapshot',
      sid: 1,
      seq: 1,
      msg: {
        market_ticker: 'NBA-YES-123',
        market_id: 'abc-123',
      },
    };
    const result = parseWsMessage(raw);
    expect(result.ok).toBe(true);
    if (result.ok && result.value.type === 'orderbook_snapshot') {
      expect(result.value.msg.yes).toEqual([]);
      expect(result.value.msg.no).toEqual([]);
    }
  });

  it('parses orderbook_delta', () => {
    const raw = {
      type: 'orderbook_delta',
      sid: 1,
      seq: 2,
      msg: {
        market_ticker: 'NBA-YES-123',
        market_id: 'abc-123',
        price_dollars: '0.5000',
        delta_fp: '-3.00',
        side: 'yes',
        ts: '2026-03-14T17:20:30.731432Z',
      },
    };
    const result = parseWsMessage(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.type).toBe('orderbook_delta');
      if (result.value.type === 'orderbook_delta') {
        expect(result.value.msg.price).toBe(50);
        expect(result.value.msg.delta).toBe(-3);
        expect(result.value.msg.side).toBe('yes');
      }
    }
  });

  it('parses fill message', () => {
    const raw = {
      type: 'fill',
      sid: 1,
      msg: {
        trade_id: 'trade-1',
        order_id: 'order-1',
        ticker: 'UFC-YES-456',
        side: 'yes',
        yes_price: 35,
        count: 1,
        is_taker: false,
        action: 'buy',
        client_order_id: 'client-1',
      },
    };
    const result = parseWsMessage(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.type).toBe('fill');
      if (result.value.type === 'fill') {
        expect(result.value.msg.client_order_id).toBe('client-1');
        expect(result.value.msg.market_ticker).toBe('UFC-YES-456');
      }
    }
  });

  it('parses user_order message (production format)', () => {
    const raw = {
      type: 'user_order',
      sid: 1,
      msg: {
        order_id: 'order-1',
        ticker: 'NBA-YES-123',
        side: 'no',
        status: 'resting',
        yes_price_dollars: '0.6000',
        remaining_count_fp: '1.00',
        client_order_id: 'client-1',
      },
    };
    const result = parseWsMessage(raw);
    expect(result.ok).toBe(true);
    if (result.ok && result.value.type === 'user_order') {
      expect(result.value.msg.market_ticker).toBe('NBA-YES-123');
      expect(result.value.msg.yes_price).toBe(60);
      expect(result.value.msg.remaining_count).toBe(1);
    }
  });

  it('parses subscribed message', () => {
    const raw = {
      type: 'subscribed',
      msg: { channel: 'orderbook_delta', market_tickers: ['NBA-YES-123'] },
    };
    const result = parseWsMessage(raw);
    expect(result.ok).toBe(true);
  });

  it('parses market_lifecycle message', () => {
    const raw = {
      type: 'market_lifecycle',
      sid: 1,
      msg: { market_ticker: 'UFC-YES-456', status: 'closed' },
    };
    const result = parseWsMessage(raw);
    expect(result.ok).toBe(true);
  });

  it('rejects invalid JSON string', () => {
    const result = parseWsMessage('not json');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('PARSE_ERROR');
    }
  });

  it('rejects unknown message type', () => {
    const raw = { type: 'unknown', sid: 1, msg: {} };
    const result = parseWsMessage(raw);
    expect(result.ok).toBe(false);
  });

  it('rejects fill with invalid side', () => {
    const raw = {
      type: 'fill',
      sid: 1,
      msg: {
        trade_id: 'trade-1',
        order_id: 'order-1',
        ticker: 'UFC-YES-456',
        side: 'maybe',
        yes_price: 35,
        count: 1,
        is_taker: false,
        action: 'buy',
      },
    };
    const result = parseWsMessage(raw);
    expect(result.ok).toBe(false);
  });

  it('accepts fill without optional client_order_id', () => {
    const raw = {
      type: 'fill',
      sid: 1,
      msg: {
        trade_id: 'trade-1',
        order_id: 'order-1',
        ticker: 'UFC-YES-456',
        side: 'no',
        yes_price: 65,
        count: 1,
        is_taker: true,
        action: 'sell',
      },
    };
    const result = parseWsMessage(raw);
    expect(result.ok).toBe(true);
  });
});
