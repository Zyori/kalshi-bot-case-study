import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';
import type {
  Cents,
  Contracts,
  MarketTicker,
  OrderId,
  ClientOrderId,
  Result,
  OrderError,
  PlaceOrderParams,
  OrderResponse,
  PositionResponse,
  BalanceResponse,
  MarketInfo,
  Side,
} from './types.js';
import { ok, err, orderId, clientOrderId, marketTicker, cents, contracts } from './types.js';
import type { Config } from '../config.js';
import type pino from 'pino';

/** Series prefixes the bot is allowed to trade. Used for market discovery AND
 *  recovery filtering — positions whose tickers don't start with one of these
 *  prefixes are left untouched on startup. */
export const BOT_SERIES_PREFIXES = [
  // === ESPN-covered sports (have game clock protection) ===
  // NBA
  'KXNBAGAME', 'KXNBASPREAD', 'KXNBATOTAL', 'KXNBATEAMTOTAL',
  // NCAAB / March Madness (men's)
  'KXNCAAMBGAME', 'KXNCAAMBTOTAL', 'KXNCAAMBSPREAD',
  // NHL
  'KXNHLGAME', 'KXNHLSPREAD', 'KXNHLTOTAL',
  // Soccer — ESPN clock for all leagues
  'KXSOCCERSPREAD', 'KXEPLTOTAL', 'KXMLSSPREAD',
  'KXPREMIERLEAGUE',
  'KXUCLGAME', 'KXUCLTOTAL', 'KXUCLSPREAD',
  'KXINTLFRIENDLYGAME', 'KXINTLFRIENDLYSPREAD', 'KXINTLFRIENDLYTOTAL',

  // MLB (season started 2026-03-25)
  'KXMLBGAME', 'KXMLBSPREAD', 'KXMLBTOTAL',
  // MLB exotic (disabled — no strategy yet): 'KXMLBRFI', 'KXMLBHIT',
  //       'KXMLBSERIES', 'KXMLBSERIESEXACT', 'KXMLBSERIESGAMETOTAL',
  // College Baseball: 'KXNCAABBGAME', 'KXNCAABBSPREAD', 'KXNCAABBTOTAL',
  // WBC: 'KXWBCGAME', 'KXWBCSPREAD', 'KXWBCTOTAL',
  // Golf: 'KXPGAH2H', 'KXPGA3BALL', etc.
  // UFC: 'KXUFCFIGHT',
] as const;

/** Check if a ticker belongs to a series the bot trades */
export function isBotManagedTicker(ticker: string): boolean {
  return BOT_SERIES_PREFIXES.some(prefix => ticker.startsWith(prefix));
}

export class KalshiRestClient {
  private readonly keyId: string;
  private readonly privateKey: string;
  private readonly baseUrl: string;
  private readonly logger: pino.Logger;

  constructor(config: Config, logger: pino.Logger) {
    this.keyId = config.kalshiKeyId;
    this.privateKey = readFileSync(config.kalshiKeyPath, 'utf-8');
    this.baseUrl = config.restUrl;
    this.logger = logger.child({ component: 'rest-client' });
  }

  private sign(timestampMs: number, method: string, path: string): string {
    // Kalshi requires signing the full path with /trade-api/v2 prefix, without query params
    const pathWithoutQuery = path.split('?')[0];
    const fullPath = `/trade-api/v2${pathWithoutQuery}`;
    const message = `${timestampMs}${method}${fullPath}`;
    const signer = createSign('RSA-SHA256');
    signer.update(message);
    signer.end();
    return signer.sign(
      { key: this.privateKey, padding: 6 /* RSA_PKCS1_PSS_PADDING */, saltLength: 32 },
      'base64',
    );
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Result<T, OrderError>> {
    const timestampMs = Date.now();
    const signature = this.sign(timestampMs, method, path);
    const url = `${this.baseUrl}${path}`;

    const headers: Record<string, string> = {
      'KALSHI-ACCESS-KEY': this.keyId,
      'KALSHI-ACCESS-TIMESTAMP': String(timestampMs),
      'KALSHI-ACCESS-SIGNATURE': signature,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    try {
      const response = await fetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });

      if (response.status === 429) {
        const retryAfter = response.headers.get('Retry-After');
        return err({
          code: 'RATE_LIMITED',
          retryAfterMs: retryAfter ? parseInt(retryAfter, 10) * 1000 : 1000,
        });
      }

      if (!response.ok) {
        const text = await response.text();
        this.logger.warn({ status: response.status, body: text, method, path }, 'API error');
        return this.classifyError(response.status, text);
      }

      const data = (await response.json()) as T;
      return ok(data);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.error({ err: e, method, path }, 'Network error');
      return err({ code: 'NETWORK_ERROR', message });
    }
  }

  private classifyError(status: number, body: string): Result<never, OrderError> {
    const lower = body.toLowerCase();

    if (lower.includes('post_only') || lower.includes('post only') || lower.includes('would cross')) {
      return err({ code: 'POST_ONLY_REJECTED' });
    }
    if (lower.includes('insufficient') || lower.includes('balance')) {
      return err({ code: 'INSUFFICIENT_BALANCE' });
    }
    if (lower.includes('halted') || lower.includes('closed')) {
      return err({ code: 'MARKET_HALTED' });
    }
    if (lower.includes('already') && lower.includes('executed')) {
      return err({ code: 'ALREADY_EXECUTED' });
    }

    return err({ code: 'UNKNOWN', message: `HTTP ${status}: ${body}` });
  }

  // --- Order Operations ---

  async placeOrder(params: PlaceOrderParams): Promise<Result<OrderResponse, OrderError>> {
    const body = {
      ticker: params.marketTicker,
      side: params.side,
      action: params.action,
      type: 'limit',
      yes_price: params.yesPrice,
      count: params.count,
      client_order_id: params.clientOrderId,
      post_only: params.postOnly,
    };

    this.logger.info({ params: { ...params } }, 'Placing order');

    const result = await this.request<{ order: { order_id: string; client_order_id: string; status: string } }>(
      'POST',
      '/portfolio/orders',
      body,
    );

    if (!result.ok) return result;

    return ok({
      orderId: orderId(result.value.order.order_id),
      clientOrderId: clientOrderId(result.value.order.client_order_id),
      status: result.value.order.status as 'resting' | 'canceled' | 'executed',
    });
  }

  async cancelOrder(oid: OrderId): Promise<Result<void, OrderError>> {
    this.logger.info({ orderId: oid }, 'Cancelling order');
    const result = await this.request<void>('DELETE', `/portfolio/orders/${oid}`);
    return result;
  }

  async amendOrder(oid: OrderId, params: {
    marketTicker: MarketTicker;
    side: Side;
    action: 'buy' | 'sell';
    yesPrice: Cents;
    count: Contracts;
    updatedClientOrderId?: ClientOrderId;
  }): Promise<Result<{ oldOrder: OrderResponse; order: OrderResponse }, OrderError>> {
    const body: Record<string, unknown> = {
      ticker: params.marketTicker,
      side: params.side,
      action: params.action,
      yes_price: params.yesPrice,
      count: params.count,
    };
    if (params.updatedClientOrderId) {
      body.updated_client_order_id = params.updatedClientOrderId;
    }

    this.logger.info({ orderId: oid, params: { ...params } }, 'Amending order');

    const result = await this.request<{
      old_order: { order_id: string; client_order_id: string; status: string };
      order: { order_id: string; client_order_id: string; status: string };
    }>('POST', `/portfolio/orders/${oid}/amend`, body);

    if (!result.ok) return result;

    return ok({
      oldOrder: {
        orderId: orderId(result.value.old_order.order_id),
        clientOrderId: clientOrderId(result.value.old_order.client_order_id),
        status: result.value.old_order.status as 'resting' | 'canceled' | 'executed',
      },
      order: {
        orderId: orderId(result.value.order.order_id),
        clientOrderId: clientOrderId(result.value.order.client_order_id),
        status: result.value.order.status as 'resting' | 'canceled' | 'executed',
      },
    });
  }

  // --- Portfolio Queries ---

  async getPositions(): Promise<Result<PositionResponse[], OrderError>> {
    const result = await this.request<{
      market_positions: Array<{
        ticker: string;
        position_fp: string;
        market_exposure_dollars: string;
      }>;
    }>('GET', '/portfolio/positions');

    if (!result.ok) return result;

    return ok(
      result.value.market_positions
        .filter((p) => parseFloat(p.position_fp) !== 0)
        .map((p) => {
          const pos = parseFloat(p.position_fp);
          return {
            marketTicker: marketTicker(p.ticker),
            side: (pos > 0 ? 'yes' : 'no') as Side,
            quantity: contracts(Math.abs(pos)),
          };
        }),
    );
  }

  async getBalance(): Promise<Result<BalanceResponse, OrderError>> {
    const result = await this.request<{ balance: number }>('GET', '/portfolio/balance');
    if (!result.ok) return result;
    return ok({ balanceCents: cents(result.value.balance) });
  }

  async getOpenOrders(): Promise<Result<Array<{ orderId: OrderId; marketTicker: MarketTicker; status: string; side: string; action: string; yesPrice: number }>, OrderError>> {
    const result = await this.request<{
      orders: Array<Record<string, unknown>>;
    }>('GET', '/portfolio/orders?status=resting');

    if (!result.ok) return result;

    return ok(
      result.value.orders.map((o) => {
        // Kalshi API uses yes_price_dollars / no_price_dollars (decimal dollars, e.g. 0.60)
        const yesPriceDollars = (o.yes_price_dollars ?? 0) as number;
        const noPriceDollars = (o.no_price_dollars ?? 0) as number;
        // Convert to cents — use whichever is non-zero, prefer yes
        const yesPrice = yesPriceDollars > 0
          ? Math.round(yesPriceDollars * 100)
          : (noPriceDollars > 0 ? 100 - Math.round(noPriceDollars * 100) : 0);
        return {
          orderId: orderId(o.order_id as string),
          marketTicker: marketTicker(o.ticker as string),
          status: o.status as string,
          side: o.side as string,
          action: o.action as string,
          yesPrice,
        };
      }),
    );
  }

  async getFillsForMarket(ticker: MarketTicker): Promise<Result<Array<{ side: string; yesPrice: number; count: number; action: string; createdTime: string }>, OrderError>> {
    const result = await this.request<{
      fills: Array<Record<string, unknown>>;
    }>('GET', `/portfolio/fills?ticker=${ticker}&limit=20`);

    if (!result.ok) return result;

    return ok(
      result.value.fills.map((f) => {
        const yesPriceDollars = (f.yes_price_dollars ?? 0) as number;
        const countFp = parseFloat((f.count_fp ?? '1') as string);
        return {
          side: f.side as string,
          yesPrice: Math.round(yesPriceDollars * 100),
          count: countFp,
          action: f.action as string,
          createdTime: (f.created_time ?? '') as string,
        };
      }),
    );
  }

  /** Fetch rich fill data for a market — includes fees and PnL from Kalshi's ledger */
  async getRichFillsForMarket(ticker: string, minTsSeconds?: number): Promise<Result<RichFill[], OrderError>> {
    const allFills: RichFill[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 20; page++) {
      const cursorParam = cursor ? `&cursor=${cursor}` : '';
      const minTsParam = minTsSeconds != null ? `&min_ts=${minTsSeconds}` : '';
      const result = await this.request<{
        fills: Array<Record<string, unknown>>;
        cursor?: string;
      }>('GET', `/portfolio/fills?ticker=${ticker}&limit=100${minTsParam}${cursorParam}`);

      if (!result.ok) return result;

      allFills.push(...result.value.fills.map(parseRichFill));
      cursor = result.value.cursor as string | undefined;
      if (!cursor || result.value.fills.length < 100) break;
    }

    return ok(allFills);
  }

  /** Debug: return raw fill data with all fields */
  async getRawFills(limit = 5): Promise<Result<Array<Record<string, unknown>>, OrderError>> {
    const result = await this.request<{
      fills: Array<Record<string, unknown>>;
    }>('GET', `/portfolio/fills?limit=${limit}`);
    if (!result.ok) return result;
    return ok(result.value.fills);
  }

  async getFillsSince(minTsSeconds: number): Promise<Result<Array<{
    side: string; yesPrice: number; count: number; action: string;
    marketTicker: string; createdTime: string; isTaker: boolean;
  }>, OrderError>> {
    const allFills: Array<{
      side: string; yesPrice: number; count: number; action: string;
      marketTicker: string; createdTime: string; isTaker: boolean;
    }> = [];
    let cursor: string | undefined;

    // Paginate through all fills since the given timestamp
    for (let page = 0; page < 20; page++) {
      const cursorParam = cursor ? `&cursor=${cursor}` : '';
      const result = await this.request<{
        fills: Array<Record<string, unknown>>;
        cursor?: string;
      }>('GET', `/portfolio/fills?min_ts=${minTsSeconds}&limit=100${cursorParam}`);

      if (!result.ok) return result;

      for (const f of result.value.fills) {
        const yesPriceDollars = (f.yes_price_dollars ?? 0) as number;
        allFills.push({
          side: f.side as string,
          yesPrice: Math.round(yesPriceDollars * 100),
          count: parseFloat((f.count_fp ?? '1') as string),
          action: f.action as string,
          marketTicker: f.market_ticker as string,
          createdTime: f.created_time as string,
          isTaker: (f.is_taker ?? false) as boolean,
        });
      }

      cursor = result.value.cursor as string | undefined;
      if (!cursor || result.value.fills.length < 100) break;
    }

    return ok(allFills);
  }

  // --- Market Discovery ---

  /** Discover single-game sports markets via the events API.
   *  The /markets endpoint only returns combo/parlay markets.
   *  Single-game markets are nested under events, organized by series. */
  async getActiveMarkets(): Promise<Result<MarketInfo[], OrderError>> {
    const allMarkets: MarketInfo[] = [];

    for (const series of BOT_SERIES_PREFIXES) {
      let cursor: string | undefined;
      let seriesTotal = 0;
      let seriesFiltered = 0;

      // Paginate through all events for this series
      do {
        const url = `/events?series_ticker=${series}&limit=200&with_nested_markets=true${cursor ? `&cursor=${cursor}` : ''}`;
        const result = await this.request<{
          events: Array<{
            event_ticker: string;
            title: string;
            category: string;
            markets?: Array<{
              ticker: string;
              title: string;
              status: string;
              category: string;
              close_time: string;
              expiration_time: string;
              expected_expiration_time?: string;
            }>;
          }>;
          cursor?: string;
        }>('GET', url);

        if (!result.ok) {
          this.logger.warn({ series, error: result.error }, 'Failed to fetch events for series');
          break;
        }

        const events = result.value.events;
        cursor = result.value.cursor || undefined;

        for (const event of events) {
          for (const m of event.markets ?? []) {
            if (m.status !== 'active') continue;
            seriesTotal++;
            const expectedExp = m.expected_expiration_time ?? m.expiration_time;
            const hoursUntilExp = (new Date(expectedExp).getTime() - Date.now()) / 3_600_000;
            // Filter: only exclude clearly stale and far-future markets.
            // Kalshi expiration times are unreliable (often set to generic UTC
            // times hours before actual game time), so we use a generous window.
            // ESPN handles the real "is this game live?" check at entry time.
            if (hoursUntilExp < -12 || hoursUntilExp > 24) {
              seriesFiltered++;
              // Log filtered NCAAB for debugging missing games
              if (series.includes('NCAAMB') && seriesFiltered <= 5) {
                this.logger.info({ ticker: m.ticker, hoursUntilExp: hoursUntilExp.toFixed(1), expectedExp, title: m.title }, 'NCAAB market filtered');
              }
              continue;
            }
            allMarkets.push({
              ticker: marketTicker(m.ticker),
              eventTicker: event.event_ticker,
              title: m.title,
              status: m.status,
              category: m.category || event.category,
              closeTime: m.close_time,
              expirationTime: expectedExp,
            });
          }
        }

        // Stop paginating if we got fewer events than the limit (last page)
        if (events.length < 200) cursor = undefined;
      } while (cursor);

      if (seriesFiltered > 0) {
        this.logger.info({ series, active: seriesTotal, filtered: seriesFiltered, passed: seriesTotal - seriesFiltered }, 'Series scan');
      }
    }

    this.logger.info({ seriesCount: BOT_SERIES_PREFIXES.length, marketCount: allMarkets.length }, 'Discovered single-game markets');
    return ok(allMarkets);
  }
}

// --- Rich fill types for Kalshi PnL reconciliation ---

export interface RichFill {
  side: string;
  action: string;          // 'buy' | 'sell'
  yesPrice: number;        // cents
  count: number;           // contracts
  isTaker: boolean;
  marketTicker: string;
  createdTime: string;     // ISO timestamp
  orderId: string;
  tradeId: string;
  feeCostCents: number;    // actual fee charged by Kalshi for this fill
}

function parseRichFill(f: Record<string, unknown>): RichFill {
  const yesPriceDollars = (f.yes_price_dollars ?? 0) as number;
  return {
    side: f.side as string,
    action: f.action as string,
    yesPrice: Math.round(parseFloat(String(yesPriceDollars)) * 100),
    count: parseFloat((f.count_fp ?? '1') as string),
    isTaker: (f.is_taker ?? false) as boolean,
    marketTicker: f.market_ticker as string,
    createdTime: f.created_time as string,
    orderId: (f.order_id ?? '') as string,
    tradeId: (f.trade_id ?? '') as string,
    feeCostCents: dollarsToCents(f.fee_cost),
  };
}

function dollarsToCents(val: unknown): number {
  if (val === null || val === undefined) return 0;
  if (typeof val === 'number') return Math.round(val * 100);
  if (typeof val === 'string') return Math.round(parseFloat(val) * 100);
  return 0;
}
