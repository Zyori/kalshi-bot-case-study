import type { Config } from '../config.js';
import type { KalshiRestClient } from '../api/kalshi-rest.js';
import type { RichFill } from '../api/kalshi-rest.js';
import type { RiskManager } from '../risk/risk-manager.js';
import { Priority } from '../risk/rate-limiter.js';
import type { PriorityRateLimiter } from '../risk/rate-limiter.js';
import type { MarketRegistry } from '../bot/market-registry.js';
import type { FillPayload, Side, Cents, Contracts, MarketTicker } from '../api/types.js';
import { cents, contracts, clientOrderId, marketTicker, orderId } from '../api/types.js';
import { getSubstantialAsk, getDepth, getExitDepth } from '../state/order-book.js';
import { calculateMakerFee, shouldUseTaker } from '../utils/fees.js';
import type { EntrySignal } from '../strategy/entry-scanner.js';
import { randomUUID } from 'node:crypto';
import type pino from 'pino';

import type {
  SessionState,
  SessionBuyOrder,
  SessionSellOrder,
  SessionPnL,
  SessionFillEntry,
  SessionSnapshot,
  SessionInvariantEvent,
  SessionInvariantEventKind,
} from './session-types.js';
import { createSessionPnL } from './session-types.js';
import { rebuildSessionLedgerFromFills } from '../utils/rebuild-session-ledger.js';

export const SESSION_BUY_FILL_ACCUM_MS = 1_000;
export const SESSION_WIND_DOWN_HYSTERESIS_TICKS = 3;
export const SESSION_CANCEL_GRACE_MS = 20_000;

// --- Callback types ---

export type RegisterCidFn = (cid: string, session: MarketSession, type: 'buy' | 'sell') => void;
export type RegisterOrderIdFn = (oid: string, session: MarketSession, type: 'buy' | 'sell') => void;
export type UnregisterCidFn = (cid: string) => void;

// --- Trade info for session tracker ---

export interface SessionTradeInfo {
  ticker: string;
  side: Side;
  entryPrice: number;
  exitPrice: number;
  contracts: number;
  netPnlCents: number;
  feeCents: number;
  holdTimeMs: number;
  exitType: 'maker' | 'taker';
  kalshiOrderIds: string[];
  exchangeTradeId: string;
  closedAt?: string;
}

// --- Dependencies ---

export interface MarketSessionDeps {
  config: Config;
  logger: pino.Logger;
  rest: KalshiRestClient;
  riskManager: RiskManager;
  rateLimiter: PriorityRateLimiter;
  registry: MarketRegistry;
  registerCid: RegisterCidFn;
  registerOrderId: RegisterOrderIdFn;
  unregisterCid: UnregisterCidFn;
  onSessionClosed: (ticker: string) => void;
  onTradeCompleted?: (trade: SessionTradeInfo) => void;
  onInvariantEvent?: (event: SessionInvariantEvent) => void;
}

// --- MarketSession ---

export class MarketSession {
  readonly ticker: string;
  readonly side: Side;
  readonly startedAt: number;

  private state: SessionState = 'active';
  private pnl: SessionPnL;
  private readonly deps: MarketSessionDeps;
  private readonly logger: pino.Logger;

  // Order tracking
  private activeBuy: SessionBuyOrder | null = null;
  private activeSells = new Map<string, SessionSellOrder>();
  private fillLog: SessionFillEntry[] = [];

  // Fill accumulation: batch partial buy fills before placing sell
  private pendingBuyFillAccum = 0;
  private pendingBuyFillCostCents = 0;
  private pendingSellPlacement = 0;
  private buyFillAccumTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly BUY_FILL_ACCUM_MS = SESSION_BUY_FILL_ACCUM_MS;

  // Reprice interval
  private repriceInterval: ReturnType<typeof setInterval> | null = null;

  // Wind-down hysteresis
  private windDownGoodTicks = 0;
  private readonly WIND_DOWN_HYSTERESIS = SESSION_WIND_DOWN_HYSTERESIS_TICKS;

  // Progressive exit: lower price by 1c per reprice cycle during wind-down
  private windDownRepriceCount = 0;

  // Dedup
  private processedTradeIds = new Set<string>();
  private buyFillCount = 0;
  private sellFillCount = 0;
  private recordedExitTradeIds = new Set<string>();
  private maxObservedContractsHeld = 0;
  private maxObservedEffectiveExposure = 0;
  private maxObservedListedContracts = 0;

  // All Kalshi order IDs this session has ever used (for reconciliation)
  private kalshiOrderIds = new Set<string>();

  // Cancel grace period
  private cancelGraceUntil = 0;
  private readonly CANCEL_GRACE_MS = SESSION_CANCEL_GRACE_MS;

  // Per-sport position size override
  private readonly positionSizeOverride: Contracts | null;

  constructor(deps: MarketSessionDeps, ticker: string, side: Side, positionSizeOverride?: Contracts) {
    this.deps = deps;
    this.ticker = ticker;
    this.side = side;
    this.startedAt = Date.now();
    this.pnl = createSessionPnL();
    this.positionSizeOverride = positionSizeOverride ?? null;
    this.logger = deps.logger.child({ component: 'session', market: ticker, side });

    this.logger.info({ maxHeld: this.getMaxHeldLimit(), positionSize: positionSizeOverride ?? deps.config.risk.positionSize }, 'Session created');
  }

  // --- Lifecycle ---

  getState(): SessionState { return this.state; }

  startRepriceLoop(): void {
    if (this.repriceInterval) return;
    this.repriceInterval = setInterval(() => {
      this.runRepriceConsolidation();
    }, this.deps.config.timing.sessionRepriceIntervalMs);
  }

  stopRepriceLoop(): void {
    if (this.repriceInterval) {
      clearInterval(this.repriceInterval);
      this.repriceInterval = null;
    }
  }

  // --- Scanner Signal Tick ---

  handleSignalTick(signal: EntrySignal | null): void {
    if (this.state === 'closed' || this.state === 'emergency_exit') return;

    if (this.state === 'active') {
      if (signal) {
        this.tryPlaceBuy(signal);
      } else {
        this.logger.info({ held: this.pnl.contractsHeld }, 'Signal lost — winding down');
        this.state = 'winding_down';
        this.windDownGoodTicks = 0;
        this.windDownRepriceCount = 0;
        this.cancelPendingBuy();
        this.checkForClose();
      }
      return;
    }

    if (this.state === 'winding_down') {
      if (signal) {
        this.windDownGoodTicks++;
        if (this.windDownGoodTicks >= this.WIND_DOWN_HYSTERESIS) {
          this.logger.info({ held: this.pnl.contractsHeld }, 'Signal recovered — resuming');
          this.state = 'active';
          this.windDownGoodTicks = 0;
          this.windDownRepriceCount = 0;
          this.tryPlaceBuy(signal);
        }
      } else {
        this.windDownGoodTicks = 0;
        this.cancelPendingBuy();
        this.checkForClose();
      }
    }
  }

  // --- Order Update Handler (from WS user_order messages) ---

  handleOrderUpdate(orderMsg: Record<string, unknown>): void {
    const status = orderMsg.status as string | undefined;
    const cid = orderMsg.client_order_id as string | undefined;
    if (!cid || !status) return;

    // Handle cancel confirmations
    if (status === 'canceled' || status === 'cancelled') {
      if (this.activeBuy && this.activeBuy.clientOrderId === cid) {
        this.activeBuy.status = 'cancelled';
      }
      const sell = this.activeSells.get(cid);
      if (sell) {
        sell.status = 'cancelled';
        this.activeSells.delete(cid);
        this.deps.unregisterCid(cid);
      }
    }
  }

  // --- Buy Logic ---

  private tryPlaceBuy(signal: EntrySignal): void {
    const { config, riskManager, rateLimiter, registry } = this.deps;
    this.enforceExposureCap('pre_buy');
    const pendingBuy = this.activeBuy?.status === 'pending' || this.activeBuy?.status === 'partial'
      ? (this.activeBuy.quantity - this.activeBuy.filledQuantity)
      : 0;

    // 1. Capacity check (session-local maxHeld)
    const capacity = this.getMaxHeldLimit() - this.pnl.contractsHeld - pendingBuy;
    if (capacity <= 0) return;

    // 2. Already have a pending buy
    if (this.activeBuy && (this.activeBuy.status === 'pending' || this.activeBuy.status === 'partial')) return;

    // 3. Resolution guard: don't buy if market resolving soon
    const closeTime = registry.marketCloseTimes.get(this.ticker);
    if (closeTime) {
      const timeToClose = new Date(closeTime).getTime() - Date.now();
      if (timeToClose < config.risk.minTimeToResolutionMs) {
        this.logger.debug({ timeToClose }, 'Too close to resolution for new buy');
        return;
      }
    }

    // 4. Quantity to buy
    const posSize = this.positionSizeOverride ?? config.risk.positionSize;
    const buyQty = contracts(Math.min(posSize, capacity));

    // 5. Exit depth check
    const book = registry.orderBooks.get(this.ticker);
    if (!book) return;
    const exitDepth = getExitDepth(book, this.side);
    if (exitDepth < (this.pnl.contractsHeld + buyQty) * 2) {
      this.logger.debug({ exitDepth, held: this.pnl.contractsHeld, buyQty }, 'Insufficient exit depth');
      return;
    }

    // 6. "Are we the book?" check
    if (exitDepth > 0 && this.pnl.contractsHeld / exitDepth > 0.25) {
      this.logger.debug({ held: this.pnl.contractsHeld, exitDepth }, 'Would exceed 25% of book');
      return;
    }

    // 7. Profitable spread check
    const substAsk = getSubstantialAsk(book, this.side, config.timing.sessionSubstantialDepth);
    if (substAsk === null) return;
    const estimatedFees = calculateMakerFee(contracts(1), signal.entryPrice) + calculateMakerFee(contracts(1), substAsk);
    if (substAsk - signal.entryPrice - estimatedFees < 1) {
      this.logger.debug({ ask: substAsk, entry: signal.entryPrice, fees: estimatedFees }, 'Spread not profitable after fees');
      return;
    }

    // 8. Risk manager check
    const costCents = cents(signal.entryPrice * buyQty);
    const riskCheck = riskManager.canBuy(marketTicker(this.ticker), costCents);
    if (!riskCheck.allowed) {
      this.logger.debug({ reason: riskCheck.reason }, 'Risk manager blocked buy');
      return;
    }

    // 9. Rate limiter
    if (!rateLimiter.tryAcquire(Priority.NEW_ENTRY)) {
      this.logger.debug('Rate limited for buy');
      return;
    }

    this.placeBuyOrder(signal.entryPrice, buyQty).catch((err) => {
      this.logger.error({ err }, 'Unhandled error placing buy');
      this.cleanupBuyOrder();
    });
  }

  private async placeBuyOrder(price: Cents, quantity: Contracts): Promise<void> {
    const { rest, config } = this.deps;
    const cid = clientOrderId(randomUUID());
    const mkt = marketTicker(this.ticker);

    const buyOrder: SessionBuyOrder = {
      clientOrderId: cid,
      orderId: null,
      price,
      quantity,
      filledQuantity: contracts(0),
      placedAt: Date.now(),
      status: 'pending',
    };
    this.activeBuy = buyOrder;
    this.deps.registerCid(cid, this, 'buy');
    this.observeExposure('buy_order_placed');

    this.logger.info({ price, quantity, cid }, 'Placing buy (maker)');

    const result = await rest.placeOrder({
      marketTicker: mkt,
      side: this.side,
      action: 'buy',
      yesPrice: this.side === 'yes' ? price : cents(100 - price),
      count: quantity,
      clientOrderId: cid,
      postOnly: true,
    });

    if (!result.ok) {
      if (result.error.code === 'POST_ONLY_REJECTED') {
        // Check if taker is still profitable before crossing the spread
        const book = this.deps.registry.orderBooks.get(this.ticker);
        const substAsk = book ? getSubstantialAsk(book, this.side, config.timing.sessionSubstantialDepth) : null;
        if (substAsk !== null && shouldUseTaker(price, substAsk, quantity)) {
          this.logger.info({ price }, 'postOnly rejected — taker profitable, retrying');
          const takerCid = clientOrderId(randomUUID());
          buyOrder.clientOrderId = takerCid;
          this.deps.registerCid(takerCid, this, 'buy');
          this.deps.unregisterCid(cid);

          const takerResult = await rest.placeOrder({
            marketTicker: mkt,
            side: this.side,
            action: 'buy',
            yesPrice: this.side === 'yes' ? price : cents(100 - price),
            count: quantity,
            clientOrderId: takerCid,
            postOnly: false,
          });

          if (!takerResult.ok) {
            this.logger.warn({ error: takerResult.error }, 'Buy taker also rejected');
            this.cleanupBuyOrder();
            return;
          }
          buyOrder.orderId = takerResult.value.orderId;
          this.deps.registerOrderId(takerResult.value.orderId, this, 'buy');
          this.kalshiOrderIds.add(takerResult.value.orderId);
        } else {
          this.logger.debug({ price }, 'postOnly rejected — taker not profitable, skipping');
          this.cleanupBuyOrder();
          return;
        }
      } else {
        this.logger.warn({ error: result.error }, 'Buy rejected');
        if (result.error.code === 'INSUFFICIENT_BALANCE') {
          this.deps.riskManager.pauseForInsufficientBalance();
        }
        this.cleanupBuyOrder();
        return;
      }
    } else {
      buyOrder.orderId = result.value.orderId;
      this.deps.registerOrderId(result.value.orderId, this, 'buy');
      this.kalshiOrderIds.add(result.value.orderId);
    }

    // Entry timeout
    setTimeout(() => {
      if (this.activeBuy === buyOrder && (buyOrder.status === 'pending' || buyOrder.status === 'partial')) {
        this.logger.info({ filled: buyOrder.filledQuantity, ordered: buyOrder.quantity }, 'Buy timeout');
        if (buyOrder.orderId) {
          rest.cancelOrder(orderId(buyOrder.orderId)).catch(() => {});
        }
        buyOrder.status = 'cancelled';
        this.flushBuyFillAccum();
        this.deps.unregisterCid(buyOrder.clientOrderId);
        this.activeBuy = null;
        this.checkForClose();
      }
    }, config.timing.entryTimeoutMs);
  }

  private cleanupBuyOrder(): void {
    if (this.activeBuy) {
      this.deps.unregisterCid(this.activeBuy.clientOrderId);
      this.activeBuy = null;
      this.observeExposure('buy_order_cleared');
    }
  }

  private cancelPendingBuy(): void {
    if (!this.activeBuy) return;
    if (this.activeBuy.status === 'filled' || this.activeBuy.status === 'cancelled') return;

    if (this.activeBuy.orderId) {
      this.deps.rest.cancelOrder(orderId(this.activeBuy.orderId)).catch(() => {});
    }
    this.activeBuy.status = 'cancelled';
    this.flushBuyFillAccum();
    const cancelledCid = this.activeBuy.clientOrderId;
    this.activeBuy = null;
    this.observeExposure('buy_order_cancelled');
    this.cancelGraceUntil = Date.now() + this.CANCEL_GRACE_MS;
    setTimeout(() => {
      this.deps.unregisterCid(cancelledCid);
      this.checkForClose();
    }, this.CANCEL_GRACE_MS);
  }

  // --- Buy Fill Handler ---

  handleBuyFill(fill: FillPayload): void {
    if (!this.rememberProcessedTradeId(fill.trade_id)) return;

    const fillCount = fill.count ?? 1;
    const actualPrice = this.side === 'yes' ? fill.yes_price : 100 - fill.yes_price;

    if (this.activeBuy) {
      this.activeBuy.filledQuantity = contracts(this.activeBuy.filledQuantity + fillCount);
      if (this.activeBuy.filledQuantity >= this.activeBuy.quantity) {
        this.activeBuy.status = 'filled';
      } else {
        this.activeBuy.status = 'partial';
      }
    } else {
      this.logger.warn({ fill, price: actualPrice, count: fillCount }, 'Buy fill after order cleared — tracking as late fill');
    }

    // Update P&L
    const oldHeld = this.pnl.contractsHeld;
    const oldAvg = this.pnl.weightedAvgEntryCents;
    this.pnl.totalContractsBought += fillCount;
    this.pnl.totalBuyCostCents += actualPrice * fillCount;
    this.pnl.contractsHeld += fillCount;
    this.pnl.weightedAvgEntryCents = oldHeld + fillCount > 0
      ? (oldAvg * oldHeld + actualPrice * fillCount) / (oldHeld + fillCount)
      : 0;

    // Confirm with risk manager
    this.deps.riskManager.confirmBuy(marketTicker(this.ticker), cents(actualPrice * fillCount));
    this.buyFillCount++;

    this.fillLog.push({ type: 'buy', price: actualPrice, quantity: fillCount, ts: Date.now(), tradeId: fill.trade_id });
    this.logger.info({
      price: actualPrice, count: fillCount, held: this.pnl.contractsHeld,
      avgEntry: Math.round(this.pnl.weightedAvgEntryCents * 100) / 100,
    }, 'Buy fill');
    this.observeExposure('buy_fill');
    this.enforceExposureCap('buy_fill');

    // Late fill during emergency — list at floor, not 1c panic sell
    if (this.state === 'emergency_exit') {
      this.logger.warn({ count: fillCount, price: actualPrice }, 'Late buy fill during emergency — listing at floor');
      this.pendingBuyFillAccum = 0;
      this.pendingBuyFillCostCents = 0;
      this.placeSellOrder(contracts(fillCount), cents(actualPrice)).catch((err) => {
        this.logger.error({ err }, 'Failed to list late fill');
      });
      return;
    }

    // Accumulate fills before placing sell
    this.pendingBuyFillAccum += fillCount;
    this.pendingBuyFillCostCents += actualPrice * fillCount;

    if (this.buyFillAccumTimer) clearTimeout(this.buyFillAccumTimer);
    this.buyFillAccumTimer = setTimeout(() => {
      this.flushBuyFillAccum();
    }, this.BUY_FILL_ACCUM_MS);

    if (!this.activeBuy || this.activeBuy.status === 'filled') {
      if (this.buyFillAccumTimer) clearTimeout(this.buyFillAccumTimer);
      this.flushBuyFillAccum();
      if (this.activeBuy) {
        this.deps.unregisterCid(this.activeBuy.clientOrderId);
        this.activeBuy = null;
      }
    }
  }

  private flushBuyFillAccum(): void {
    this.buyFillAccumTimer = null;
    if (this.pendingBuyFillAccum <= 0) return;

    const qty = contracts(this.pendingBuyFillAccum);
    const avgCost = cents(Math.round(this.pendingBuyFillCostCents / this.pendingBuyFillAccum));
    this.pendingBuyFillAccum = 0;
    this.pendingBuyFillCostCents = 0;

    this.pendingSellPlacement += qty;

    this.placeSellOrder(qty, avgCost)
      .catch((err) => {
        this.logger.error({ err, qty }, 'Unhandled error placing sell — ghost audit will recover');
      })
      .finally(() => {
        this.pendingSellPlacement = Math.max(0, this.pendingSellPlacement - qty);
      });
  }

  // --- Sell Logic ---

  private async placeSellOrder(quantity: Contracts, batchEntryCost: Cents): Promise<void> {
    // OVERSELL GUARD
    const totalCommitted = this.getContractsListed() + this.pendingSellPlacement - quantity;
    const safeMax = Math.max(0, this.pnl.contractsHeld - totalCommitted);
    if (quantity > safeMax) {
      this.logger.warn({ requested: quantity, safeMax, held: this.pnl.contractsHeld, listed: this.getContractsListed(), pendingSell: this.pendingSellPlacement },
        'OVERSELL GUARD: clamping sell quantity');
      if (safeMax <= 0) return;
      quantity = contracts(safeMax);
    }

    const { rest, config, registry } = this.deps;
    const book = registry.orderBooks.get(this.ticker);
    const floor = cents(Math.ceil(this.pnl.weightedAvgEntryCents) + config.timing.sessionEntryFloorCents);

    let price: Cents;
    if (book) {
      const substAsk = getSubstantialAsk(book, this.side, config.timing.sessionSubstantialDepth);
      price = substAsk !== null && substAsk >= floor ? substAsk : floor;
    } else {
      price = floor;
    }

    // Progressive exit: during wind-down, lower price by 1c per reprice cycle
    if (this.state === 'winding_down' && this.windDownRepriceCount > 0) {
      const progressivePrice = cents(Math.max(floor, price - this.windDownRepriceCount));
      if (progressivePrice < price) {
        this.logger.debug({ original: price, progressive: progressivePrice, repriceCount: this.windDownRepriceCount }, 'Progressive exit price');
        price = progressivePrice;
      }
    }

    const cid = clientOrderId(randomUUID());
    const mkt = marketTicker(this.ticker);

    const sellOrder: SessionSellOrder = {
      clientOrderId: cid,
      orderId: null,
      price,
      quantity,
      filledQuantity: contracts(0),
      placedAt: Date.now(),
      status: 'pending',
    };
    this.activeSells.set(cid, sellOrder);
    this.deps.registerCid(cid, this, 'sell');
    this.observeExposure('sell_order_placed');

    this.logger.info({ price, quantity, cid, floor }, 'Placing sell (maker)');

    const result = await rest.placeOrder({
      marketTicker: mkt,
      side: this.side,
      action: 'sell',
      yesPrice: this.side === 'yes' ? price : cents(100 - price),
      count: quantity,
      clientOrderId: cid,
      postOnly: true,
    });

    if (!result.ok) {
      if (result.error.code === 'POST_ONLY_REJECTED' && shouldUseTaker(cents(Math.ceil(this.pnl.weightedAvgEntryCents)), price, quantity)) {
        this.logger.info({ price }, 'Sell postOnly rejected — taker profitable, retrying');
        const takerCid = clientOrderId(randomUUID());
        sellOrder.clientOrderId = takerCid;
        this.activeSells.delete(cid);
        this.activeSells.set(takerCid, sellOrder);
        this.deps.unregisterCid(cid);
        this.deps.registerCid(takerCid, this, 'sell');

        const takerResult = await rest.placeOrder({
          marketTicker: mkt,
          side: this.side,
          action: 'sell',
          yesPrice: this.side === 'yes' ? price : cents(100 - price),
          count: quantity,
          clientOrderId: takerCid,
          postOnly: false,
        });

        if (!takerResult.ok) {
          const takerMsg = String('message' in takerResult.error ? takerResult.error.message : takerResult.error.code);
          const takerDead = takerMsg.includes('market_not_found') || takerMsg.includes('market_closed') || takerMsg.includes('market closed');
          if (takerDead) {
            this.logger.warn({ error: takerResult.error }, 'Market is dead (taker) — Kalshi will settle, force-closing session');
            this.activeSells.delete(takerCid);
            this.deps.unregisterCid(takerCid);
            this.pnl.contractsHeld = 0;
            this.close();
            return;
          }
          this.logger.error({ error: takerResult.error }, 'Sell taker also rejected');
          this.activeSells.delete(takerCid);
          this.deps.unregisterCid(takerCid);
        } else {
          sellOrder.orderId = takerResult.value.orderId;
          this.deps.registerOrderId(takerResult.value.orderId, this, 'sell');
          this.kalshiOrderIds.add(takerResult.value.orderId);
        }
      } else {
        const errorMsg = String('message' in result.error ? result.error.message : result.error.code);
        const marketDead = errorMsg.includes('market_not_found') || errorMsg.includes('market_closed') || errorMsg.includes('market closed');
        if (marketDead) {
          this.logger.warn({ error: result.error }, 'Market is dead — Kalshi will settle, force-closing session');
          this.activeSells.delete(cid);
          this.deps.unregisterCid(cid);
          this.pnl.contractsHeld = 0;
          this.close();
          return;
        }
        this.logger.error({ error: result.error }, 'Sell rejected');
        this.activeSells.delete(cid);
        this.deps.unregisterCid(cid);
      }
    } else {
      sellOrder.orderId = result.value.orderId;
      this.deps.registerOrderId(result.value.orderId, this, 'sell');
      this.kalshiOrderIds.add(result.value.orderId);
    }
  }

  // --- Sell Fill Handler ---

  handleSellFill(fill: FillPayload): void {
    if (!this.rememberProcessedTradeId(fill.trade_id)) return;

    const fillCount = fill.count ?? 1;
    const actualPrice = this.side === 'yes' ? fill.yes_price : 100 - fill.yes_price;

    const cid = fill.client_order_id;
    const sellOrder = cid ? this.activeSells.get(cid) : null;
    if (sellOrder) {
      sellOrder.filledQuantity = contracts(sellOrder.filledQuantity + fillCount);
      if (sellOrder.filledQuantity >= sellOrder.quantity) {
        sellOrder.status = 'filled';
        this.activeSells.delete(sellOrder.clientOrderId);
        this.deps.unregisterCid(sellOrder.clientOrderId);
      } else {
        sellOrder.status = 'partial';
      }
    } else {
      this.logger.warn({ fill }, 'Sell fill for unknown order — still processing');
    }

    // Update P&L
    const revenue = actualPrice * fillCount;
    const cost = this.pnl.weightedAvgEntryCents * fillCount;
    const entryFee = calculateMakerFee(contracts(fillCount), cents(Math.round(this.pnl.weightedAvgEntryCents)));
    const exitFee = calculateMakerFee(contracts(fillCount), cents(actualPrice));
    const fee = entryFee + exitFee;
    const pnl = revenue - cost - fee;

    this.pnl.totalContractsSold += fillCount;
    this.pnl.totalSellRevenueCents += revenue;
    this.pnl.contractsHeld = Math.max(0, this.pnl.contractsHeld - fillCount);
    this.pnl.realizedPnlCents += pnl;
    this.pnl.estimatedFeesCents += fee;
    this.pnl.roundTripsCompleted = Math.floor(Math.min(this.pnl.totalContractsBought, this.pnl.totalContractsSold) / this.deps.config.risk.positionSize);

    const releasedCost = cents(Math.round(this.pnl.weightedAvgEntryCents * fillCount));
    this.deps.riskManager.recordSell(marketTicker(this.ticker), releasedCost, cents(Math.round(pnl)));
    this.sellFillCount++;

    this.fillLog.push({ type: 'sell', price: actualPrice, quantity: fillCount, ts: Date.now(), tradeId: fill.trade_id });
    this.logger.info({
      price: actualPrice, count: fillCount, held: this.pnl.contractsHeld,
      pnlCents: Math.round(pnl), realizedTotal: Math.round(this.pnl.realizedPnlCents),
    }, 'Sell fill');
    this.observeExposure('sell_fill');

    if (this.deps.onTradeCompleted) {
      const tradeInfo: SessionTradeInfo = {
        ticker: this.ticker,
        side: this.side,
        entryPrice: Math.round(this.pnl.weightedAvgEntryCents),
        exitPrice: actualPrice,
        contracts: fillCount,
        netPnlCents: Math.round(pnl),
        feeCents: Math.round(fee),
        holdTimeMs: Date.now() - this.startedAt,
        exitType: this.state === 'emergency_exit' ? 'taker' : 'maker',
        kalshiOrderIds: [...this.kalshiOrderIds],
        exchangeTradeId: fill.trade_id,
      };
      this.deps.onTradeCompleted(tradeInfo);
      this.rememberRecordedExitTradeId(tradeInfo.exchangeTradeId);
    }

    this.checkForClose();
  }

  // --- Reprice Consolidation ---

  private runRepriceConsolidation(): void {
    if (this.state === 'closed' || this.state === 'emergency_exit') return;

    // Track wind-down reprices for progressive exit
    if (this.state === 'winding_down') {
      this.windDownRepriceCount++;
    }

    // Ghost share audit
    const contractsListed = this.getContractsListed();
    const ghost = this.pnl.contractsHeld - contractsListed - this.pendingBuyFillAccum - this.pendingSellPlacement;
    if (ghost > 0) {
      this.emitInvariantEvent('ghost_shares_detected', 'reprice', {
        details: { ghost },
      });
      this.logger.warn({ ghost, held: this.pnl.contractsHeld, listed: contractsListed }, 'Ghost shares detected — listing');
      const avgEntry = cents(Math.ceil(this.pnl.weightedAvgEntryCents));
      this.placeSellOrder(contracts(ghost), avgEntry).catch((err) => {
        this.logger.error({ err }, 'Failed to list ghost shares');
      });
      return;
    }
    if (ghost < 0) {
      this.emitInvariantEvent('oversell_detected', 'reprice', {
        details: { ghost },
      });
      this.logger.warn({ ghost, held: this.pnl.contractsHeld, listed: contractsListed }, 'Oversold — cancelling newest excess sell');
      let newest: SessionSellOrder | null = null;
      for (const [, sell] of this.activeSells) {
        if (sell.status === 'pending' || sell.status === 'partial') {
          if (!newest || sell.placedAt > newest.placedAt) newest = sell;
        }
      }
      if (newest && newest.orderId) {
        this.deps.rest.cancelOrder(orderId(newest.orderId)).catch(() => {});
        this.activeSells.delete(newest.clientOrderId);
        this.deps.unregisterCid(newest.clientOrderId);
      }
      return;
    }

    if (this.activeSells.size === 0) return;

    const { config, registry } = this.deps;
    const book = registry.orderBooks.get(this.ticker);
    if (!book) return;

    const substAsk = getSubstantialAsk(book, this.side, config.timing.sessionSubstantialDepth);
    if (substAsk === null) return;

    const floor = cents(Math.ceil(this.pnl.weightedAvgEntryCents) + config.timing.sessionEntryFloorCents);
    let targetPrice = substAsk >= floor ? substAsk : floor;

    // Progressive exit during wind-down
    if (this.state === 'winding_down' && this.windDownRepriceCount > 0) {
      targetPrice = cents(Math.max(floor, targetPrice - this.windDownRepriceCount));
    }

    let needsReprice = false;
    for (const [, sell] of this.activeSells) {
      if (sell.price !== targetPrice && sell.status !== 'filled') {
        needsReprice = true;
        break;
      }
    }
    if (!needsReprice) return;

    this.cancelAllSellsAndConsolidate(targetPrice);
  }

  private async cancelAllSellsAndConsolidate(newPrice: Cents): Promise<void> {
    const { rest } = this.deps;

    const sellsToCancel: SessionSellOrder[] = [];
    for (const [, sell] of this.activeSells) {
      if (sell.orderId && sell.status !== 'filled') {
        sellsToCancel.push(sell);
      }
    }

    if (sellsToCancel.length === 0) return;

    this.logger.info({ count: sellsToCancel.length, newPrice }, 'Consolidating sells');

    let totalRemaining = 0;
    for (const sell of sellsToCancel) {
      const remaining = sell.quantity - sell.filledQuantity;
      if (remaining <= 0) continue;

      try {
        await rest.cancelOrder(orderId(sell.orderId!));
        totalRemaining += remaining;
        this.activeSells.delete(sell.clientOrderId);
        this.deps.unregisterCid(sell.clientOrderId);
      } catch {
        this.logger.warn({ cid: sell.clientOrderId }, 'Failed to cancel sell during consolidation — leaving tracked');
      }
    }

    if (totalRemaining > 0) {
      const avgEntry = cents(Math.ceil(this.pnl.weightedAvgEntryCents));
      await this.placeSellForConsolidation(contracts(totalRemaining), newPrice, avgEntry);
    }
  }

  private async placeSellForConsolidation(quantity: Contracts, price: Cents, batchEntryCost: Cents): Promise<void> {
    const { rest } = this.deps;
    const cid = clientOrderId(randomUUID());
    const mkt = marketTicker(this.ticker);

    const sellOrder: SessionSellOrder = {
      clientOrderId: cid,
      orderId: null,
      price,
      quantity,
      filledQuantity: contracts(0),
      placedAt: Date.now(),
      status: 'pending',
    };
    this.activeSells.set(cid, sellOrder);
    this.deps.registerCid(cid, this, 'sell');

    const result = await rest.placeOrder({
      marketTicker: mkt,
      side: this.side,
      action: 'sell',
      yesPrice: this.side === 'yes' ? price : cents(100 - price),
      count: quantity,
      clientOrderId: cid,
      postOnly: true,
    });

    if (!result.ok) {
      if (result.error.code === 'POST_ONLY_REJECTED' && shouldUseTaker(cents(Math.ceil(this.pnl.weightedAvgEntryCents)), price, quantity)) {
        const takerCid = clientOrderId(randomUUID());
        sellOrder.clientOrderId = takerCid;
        this.activeSells.delete(cid);
        this.activeSells.set(takerCid, sellOrder);
        this.deps.unregisterCid(cid);
        this.deps.registerCid(takerCid, this, 'sell');

        const takerResult = await rest.placeOrder({
          marketTicker: mkt,
          side: this.side,
          action: 'sell',
          yesPrice: this.side === 'yes' ? price : cents(100 - price),
          count: quantity,
          clientOrderId: takerCid,
          postOnly: false,
        });

        if (!takerResult.ok) {
          const takerMsg = String('message' in takerResult.error ? takerResult.error.message : takerResult.error.code);
          const takerDead = takerMsg.includes('market_not_found') || takerMsg.includes('market_closed') || takerMsg.includes('market closed');
          if (takerDead) {
            this.logger.warn({ error: takerResult.error }, 'Market is dead (consolidated taker) — Kalshi will settle, force-closing session');
            this.activeSells.delete(takerCid);
            this.deps.unregisterCid(takerCid);
            this.pnl.contractsHeld = 0;
            this.close();
            return;
          }
          this.logger.error({ error: takerResult.error }, 'Consolidated sell taker also rejected');
          this.activeSells.delete(takerCid);
          this.deps.unregisterCid(takerCid);
        } else {
          sellOrder.orderId = takerResult.value.orderId;
          this.deps.registerOrderId(takerResult.value.orderId, this, 'sell');
          this.kalshiOrderIds.add(takerResult.value.orderId);
        }
      } else {
        const errorMsg = String('message' in result.error ? result.error.message : result.error.code);
        const marketDead = errorMsg.includes('market_not_found') || errorMsg.includes('market_closed') || errorMsg.includes('market closed');
        if (marketDead) {
          this.logger.warn({ error: result.error }, 'Market is dead (consolidated) — Kalshi will settle, force-closing session');
          this.activeSells.delete(cid);
          this.deps.unregisterCid(cid);
          this.pnl.contractsHeld = 0;
          this.close();
          return;
        }
        this.logger.warn({ error: result.error, price }, 'Consolidated sell rejected');
        this.activeSells.delete(cid);
        this.deps.unregisterCid(cid);
      }
    } else {
      sellOrder.orderId = result.value.orderId;
      this.deps.registerOrderId(result.value.orderId, this, 'sell');
      this.kalshiOrderIds.add(result.value.orderId);
    }
  }

  // --- Emergency Exit ---

  async emergencyExit(): Promise<void> {
    this.logger.warn({ held: this.pnl.contractsHeld }, 'Emergency exit — cancelling orders, listing at floor');
    this.state = 'emergency_exit';

    const { rest } = this.deps;

    // Cancel pending buy
    if (this.activeBuy && this.activeBuy.orderId && this.activeBuy.status !== 'filled') {
      rest.cancelOrder(orderId(this.activeBuy.orderId)).catch(() => {});
      this.activeBuy.status = 'cancelled';
      this.activeBuy = null;
    }

    // Cancel all active sells — we'll relist at floor
    for (const [cid, sell] of this.activeSells) {
      if (sell.orderId && sell.status !== 'filled') {
        rest.cancelOrder(orderId(sell.orderId)).catch(() => {});
      }
      this.deps.unregisterCid(cid);
    }
    this.activeSells.clear();

    // List at floor price (entry + floor cents), not 1c panic
    if (this.pnl.contractsHeld > 0) {
      const floor = cents(Math.ceil(this.pnl.weightedAvgEntryCents) + this.deps.config.timing.sessionEntryFloorCents);
      const avgEntry = cents(Math.ceil(this.pnl.weightedAvgEntryCents));
      await this.placeSellOrder(contracts(this.pnl.contractsHeld), avgEntry).catch((err) => {
        this.logger.fatal({ err }, 'Emergency sell FAILED — manual intervention needed');
      });
    } else {
      this.close();
    }
  }

  // --- Close ---

  private checkForClose(): void {
    if (this.pnl.contractsHeld > 0) return;
    if (this.activeBuy && (this.activeBuy.status === 'pending' || this.activeBuy.status === 'partial')) return;
    if (this.state !== 'winding_down' && this.state !== 'emergency_exit') return;
    if (Date.now() < this.cancelGraceUntil) return;
    this.close();
  }

  private close(): void {
    this.state = 'closed';
    this.stopRepriceLoop();

    if (this.buyFillAccumTimer) {
      clearTimeout(this.buyFillAccumTimer);
      this.buyFillAccumTimer = null;
    }

    if (this.activeBuy) {
      this.deps.unregisterCid(this.activeBuy.clientOrderId);
      this.activeBuy = null;
    }
    for (const [cid] of this.activeSells) {
      this.deps.unregisterCid(cid);
    }
    this.activeSells.clear();

    this.logger.info({
      realizedPnl: Math.round(this.pnl.realizedPnlCents),
      totalBought: this.pnl.totalContractsBought,
      totalSold: this.pnl.totalContractsSold,
      roundTrips: this.pnl.roundTripsCompleted,
      durationMs: Date.now() - this.startedAt,
      fees: Math.round(this.pnl.estimatedFeesCents),
    }, 'Session closed');

    this.deps.onSessionClosed(this.ticker);
  }

  // --- Helpers ---

  private getContractsListed(): number {
    let total = 0;
    for (const [, sell] of this.activeSells) {
      if (sell.status !== 'filled' && sell.status !== 'cancelled') {
        total += sell.quantity - sell.filledQuantity;
      }
    }
    return total;
  }

  windDown(): void {
    if (this.state === 'active') {
      this.state = 'winding_down';
      this.windDownGoodTicks = 0;
      this.windDownRepriceCount = 0;
      this.logger.info({ held: this.pnl.contractsHeld }, 'Manual wind down');
      this.cancelPendingBuy();
      this.checkForClose();
    }
  }

  /**
   * Sync session's contractsHeld with Kalshi's actual position.
   * Kalshi is always the source of truth. Returns true if a correction was made.
   */
  syncPositionWithKalshi(kalshiQuantity: number, weightedAvgEntryCents?: number): boolean {
    const sessionHeld = this.pnl.contractsHeld;
    const hasEntryDrift = weightedAvgEntryCents != null
      && kalshiQuantity > 0
      && Math.round(this.pnl.weightedAvgEntryCents) !== Math.round(weightedAvgEntryCents);
    if (kalshiQuantity === sessionHeld && !hasEntryDrift) return false;

    this.logger.warn({
      sessionHeld,
      kalshiQuantity,
      delta: kalshiQuantity - sessionHeld,
      sessionEntry: Math.round(this.pnl.weightedAvgEntryCents),
      kalshiEntry: weightedAvgEntryCents != null ? Math.round(weightedAvgEntryCents) : undefined,
    }, 'Position sync: Kalshi disagrees with session — correcting');

    this.pnl.contractsHeld = kalshiQuantity;
    if (weightedAvgEntryCents != null && kalshiQuantity > 0) {
      this.pnl.weightedAvgEntryCents = weightedAvgEntryCents;
    }

    if (kalshiQuantity === 0) {
      // Kalshi says we hold nothing — contracts are gone (sold offline, settled, etc.)
      // Cancel any pending sells since there's nothing to sell
      for (const [cid, sell] of this.activeSells) {
        if (sell.orderId && sell.status !== 'filled') {
          this.deps.rest.cancelOrder(orderId(sell.orderId)).catch(() => {});
        }
        this.deps.unregisterCid(cid);
      }
      this.activeSells.clear();
      this.checkForClose();
    } else if (kalshiQuantity > sessionHeld) {
      // Kalshi has MORE than we thought — we missed buy fills
      // The reprice loop will detect ghost shares and list them on next tick
      this.logger.warn({
        missing: kalshiQuantity - sessionHeld,
        weightedAvgEntryCents: this.pnl.weightedAvgEntryCents,
      }, 'Position sync: missed buy fills — reprice will list them');
    } else {
      // Kalshi has FEWER than we thought — we missed sell fills
      // Cancel excess sells if we're over-listed
      this.logger.warn({
        excess: sessionHeld - kalshiQuantity,
        weightedAvgEntryCents: this.pnl.weightedAvgEntryCents,
      }, 'Position sync: missed sell fills — corrected held count');
    }

    this.emitInvariantEvent('position_sync_correction', 'position_sync', {
      sessionQuantity: sessionHeld,
      kalshiQuantity,
      delta: kalshiQuantity - sessionHeld,
    });
    this.observeExposure('position_sync');
    this.enforceExposureCap('position_sync');

    return true;
  }

  syncLedgerWithKalshiFills(fills: RichFill[]): {
    changed: boolean;
    openCostCents: number;
    realizedPnlDeltaCents: number;
    sellFillDelta: number;
    backfilledTrades: number;
  } {
    const rebuilt = rebuildSessionLedgerFromFills(
      fills,
      this.side,
      this.startedAt,
      this.positionSizeOverride ?? this.deps.config.risk.positionSize,
    );

    const previousOpenCostCents = Math.round(this.pnl.weightedAvgEntryCents * this.pnl.contractsHeld);
    const previousHeld = this.pnl.contractsHeld;
    const previousRealizedPnlCents = Math.round(this.pnl.realizedPnlCents);
    const previousSellFillCount = this.sellFillCount;
    const changed = rebuilt.contractsHeld !== this.pnl.contractsHeld
      || Math.round(rebuilt.weightedAvgEntryCents) !== Math.round(this.pnl.weightedAvgEntryCents)
      || rebuilt.totalContractsBought !== this.pnl.totalContractsBought
      || rebuilt.totalContractsSold !== this.pnl.totalContractsSold
      || rebuilt.realizedPnlCents !== Math.round(this.pnl.realizedPnlCents);

    if (!changed) {
      for (const tradeId of rebuilt.tradeIds) this.rememberProcessedTradeId(tradeId);
      return {
        changed: false,
        openCostCents: previousOpenCostCents,
        realizedPnlDeltaCents: 0,
        sellFillDelta: 0,
        backfilledTrades: 0,
      };
    }

    this.logger.warn({
      sessionHeld: this.pnl.contractsHeld,
      kalshiHeld: rebuilt.contractsHeld,
      sessionBought: this.pnl.totalContractsBought,
      kalshiBought: rebuilt.totalContractsBought,
      sessionSold: this.pnl.totalContractsSold,
      kalshiSold: rebuilt.totalContractsSold,
      sessionRealizedPnl: Math.round(this.pnl.realizedPnlCents),
      kalshiRealizedPnl: rebuilt.realizedPnlCents,
    }, 'Session ledger drift detected — rebuilding from Kalshi fills');

    this.pnl.totalContractsBought = rebuilt.totalContractsBought;
    this.pnl.totalContractsSold = rebuilt.totalContractsSold;
    this.pnl.totalBuyCostCents = rebuilt.totalBuyCostCents;
    this.pnl.totalSellRevenueCents = rebuilt.totalSellRevenueCents;
    this.pnl.contractsHeld = rebuilt.contractsHeld;
    this.pnl.weightedAvgEntryCents = rebuilt.weightedAvgEntryCents;
    this.pnl.realizedPnlCents = rebuilt.realizedPnlCents;
    this.pnl.estimatedFeesCents = rebuilt.estimatedFeesCents;
    this.pnl.roundTripsCompleted = rebuilt.roundTripsCompleted;

    this.buyFillCount = rebuilt.buyFillCount;
    this.sellFillCount = rebuilt.sellFillCount;
    for (const tradeId of rebuilt.tradeIds) this.rememberProcessedTradeId(tradeId);
    this.emitInvariantEvent('ledger_sync_correction', 'ledger_sync', {
      sessionQuantity: previousHeld,
      kalshiQuantity: rebuilt.contractsHeld,
      details: {
        previousOpenCostCents,
        rebuiltOpenCostCents: rebuilt.openCostCents,
        previousHeld,
        rebuiltHeld: rebuilt.contractsHeld,
        previousRealizedPnlCents,
        rebuiltRealizedPnlCents: rebuilt.realizedPnlCents,
      },
    });
    this.observeExposure('ledger_sync');
    this.enforceExposureCap('ledger_sync');

    let backfilledTrades = 0;
    if (this.deps.onTradeCompleted) {
      for (const trade of rebuilt.sellTrades) {
        if (this.recordedExitTradeIds.has(trade.tradeId)) continue;
        this.deps.onTradeCompleted({
          ticker: this.ticker,
          side: this.side,
          entryPrice: trade.entryPrice,
          exitPrice: trade.exitPrice,
          contracts: trade.contracts,
          netPnlCents: trade.netPnlCents,
          feeCents: trade.feeCents,
          holdTimeMs: Math.max(0, new Date(trade.closedAt).getTime() - this.startedAt),
          exitType: trade.exitType,
          kalshiOrderIds: [...this.kalshiOrderIds, trade.orderId].filter(Boolean),
          exchangeTradeId: trade.tradeId,
          closedAt: trade.closedAt,
        });
        this.rememberRecordedExitTradeId(trade.tradeId);
        backfilledTrades++;
      }
    }

    if (rebuilt.contractsHeld === 0) {
      if (this.activeBuy && (this.activeBuy.status === 'pending' || this.activeBuy.status === 'partial')) {
        if (this.activeBuy.orderId) {
          this.deps.rest.cancelOrder(orderId(this.activeBuy.orderId)).catch(() => {});
        }
        this.deps.unregisterCid(this.activeBuy.clientOrderId);
        this.activeBuy = null;
      }

      for (const [cid, sell] of this.activeSells) {
        if (sell.orderId && sell.status !== 'filled') {
          this.deps.rest.cancelOrder(orderId(sell.orderId)).catch(() => {});
        }
        this.deps.unregisterCid(cid);
      }
      this.activeSells.clear();
      this.checkForClose();
    }

    return {
      changed: true,
      openCostCents: rebuilt.openCostCents,
      realizedPnlDeltaCents: rebuilt.realizedPnlCents - previousRealizedPnlCents,
      sellFillDelta: rebuilt.sellFillCount - previousSellFillCount,
      backfilledTrades,
    };
  }

  syncOpenOrdersWithKalshi(openOrderIds: Set<string>): boolean {
    let changed = false;

    if (this.activeBuy
      && this.activeBuy.orderId
      && (this.activeBuy.status === 'pending' || this.activeBuy.status === 'partial')
      && !openOrderIds.has(this.activeBuy.orderId)) {
      this.logger.warn({ orderId: this.activeBuy.orderId, clientOrderId: this.activeBuy.clientOrderId }, 'Local buy order missing from Kalshi open orders — clearing stale state');
      this.emitInvariantEvent('stale_buy_order_cleared', 'open_order_sync', {
        details: {
          orderId: this.activeBuy.orderId,
          clientOrderId: this.activeBuy.clientOrderId,
        },
      });
      this.deps.unregisterCid(this.activeBuy.clientOrderId);
      this.activeBuy = null;
      this.observeExposure('stale_buy_order_cleared');
      changed = true;
    }

    for (const [cid, sell] of [...this.activeSells.entries()]) {
      if (!sell.orderId) continue;
      if (sell.status !== 'pending' && sell.status !== 'partial') continue;
      if (openOrderIds.has(sell.orderId)) continue;

      this.logger.warn({ orderId: sell.orderId, clientOrderId: cid }, 'Local sell order missing from Kalshi open orders — clearing stale state');
      this.emitInvariantEvent('stale_sell_order_cleared', 'open_order_sync', {
        details: {
          orderId: sell.orderId,
          clientOrderId: cid,
        },
      });
      this.deps.unregisterCid(cid);
      this.activeSells.delete(cid);
      this.observeExposure('stale_sell_order_cleared');
      changed = true;
    }

    if (changed) this.checkForClose();
    return changed;
  }

  /** Inject orphaned contracts found during recovery */
  injectRecoveryState(quantity: Contracts, estimatedEntryCents: Cents): void {
    this.pnl.contractsHeld = quantity;
    this.pnl.totalContractsBought = quantity;
    this.pnl.totalBuyCostCents = estimatedEntryCents * quantity;
    this.pnl.weightedAvgEntryCents = estimatedEntryCents;
    this.logger.warn({ quantity, estimatedEntryCents }, 'Recovery state injected — will list for sale on next reprice');
  }

  /** All Kalshi order IDs this session ever created (for reconciliation at close) */
  getKalshiOrderIds(): string[] {
    return [...this.kalshiOrderIds];
  }

  private rememberProcessedTradeId(tradeId: string): boolean {
    if (!tradeId) return false;
    if (this.processedTradeIds.has(tradeId)) return false;
    this.processedTradeIds.add(tradeId);
    if (this.processedTradeIds.size > 500) {
      const first = this.processedTradeIds.values().next().value;
      if (first !== undefined) this.processedTradeIds.delete(first);
    }
    return true;
  }

  private getMaxHeldLimit(): number {
    return this.deps.config.risk.maxContractsPerMarket;
  }

  private getPendingBuyContracts(): number {
    return this.activeBuy?.status === 'pending' || this.activeBuy?.status === 'partial'
      ? (this.activeBuy.quantity - this.activeBuy.filledQuantity)
      : 0;
  }

  private getObservedListedContracts(): number {
    return this.getContractsListed() + this.pendingSellPlacement;
  }

  private observeExposure(context: string): void {
    const pendingBuy = this.getPendingBuyContracts();
    const effectiveExposure = this.pnl.contractsHeld + pendingBuy;
    const listed = this.getObservedListedContracts();

    let changed = false;
    if (this.pnl.contractsHeld > this.maxObservedContractsHeld) {
      this.maxObservedContractsHeld = this.pnl.contractsHeld;
      changed = true;
    }
    if (effectiveExposure > this.maxObservedEffectiveExposure) {
      this.maxObservedEffectiveExposure = effectiveExposure;
      changed = true;
    }
    if (listed > this.maxObservedListedContracts) {
      this.maxObservedListedContracts = listed;
      changed = true;
    }

    if (!changed) return;

    this.emitInvariantEvent('exposure_peak', context, {
      held: this.maxObservedContractsHeld,
      pendingBuy,
      listed: this.maxObservedListedContracts,
      effectiveExposure: this.maxObservedEffectiveExposure,
    });
  }

  private emitInvariantEvent(
    kind: SessionInvariantEventKind,
    context?: string,
    overrides: Partial<SessionInvariantEvent> = {},
  ): void {
    if (!this.deps.onInvariantEvent) return;

    const pendingBuy = this.getPendingBuyContracts();
    const event: SessionInvariantEvent = {
      kind,
      market: this.ticker,
      side: this.side,
      state: this.state,
      ts: new Date().toISOString(),
      context,
      held: this.pnl.contractsHeld,
      pendingBuy,
      listed: this.getObservedListedContracts(),
      effectiveExposure: this.pnl.contractsHeld + pendingBuy,
      limit: this.getMaxHeldLimit(),
      ...overrides,
    };

    this.deps.onInvariantEvent(event);
  }

  private enforceExposureCap(context: 'pre_buy' | 'buy_fill' | 'ledger_sync' | 'position_sync'): void {
    const limit = this.getMaxHeldLimit();
    const pendingBuy = this.getPendingBuyContracts();
    const effectiveExposure = this.pnl.contractsHeld + pendingBuy;

    if (effectiveExposure <= limit) return;

    this.logger.error({
      context,
      held: this.pnl.contractsHeld,
      pendingBuy,
      effectiveExposure,
      limit,
      state: this.state,
    }, 'Exposure cap breached — cancelling pending entry and blocking new buys');
    this.emitInvariantEvent('exposure_cap_breach', context, {
      held: this.pnl.contractsHeld,
      pendingBuy,
      effectiveExposure,
      limit,
    });

    if (pendingBuy > 0) {
      this.cancelPendingBuy();
    }
  }

  private rememberRecordedExitTradeId(tradeId: string): void {
    if (!tradeId) return;
    this.recordedExitTradeIds.add(tradeId);
    if (this.recordedExitTradeIds.size > 500) {
      const first = this.recordedExitTradeIds.values().next().value;
      if (first !== undefined) this.recordedExitTradeIds.delete(first);
    }
  }

  // --- Snapshot ---

  getSnapshot(): SessionSnapshot {
    const book = this.deps.registry.orderBooks.get(this.ticker);
    const yesBid = book?.yes[0]?.price ?? null;
    const noBid = book?.no[0]?.price ?? null;
    const sideBid = this.side === 'yes' ? yesBid : noBid;
    const sideAsk = this.side === 'yes' ? (noBid != null ? 100 - noBid : null) : (yesBid != null ? 100 - yesBid : null);

    this.pnl.unrealizedPnlCents = ((sideBid ?? 0) - this.pnl.weightedAvgEntryCents) * this.pnl.contractsHeld;

    return {
      ticker: this.ticker,
      state: this.state,
      side: this.side,
      pnl: { ...this.pnl },
      activeBuys: this.activeBuy ? [{ ...this.activeBuy }] : [],
      activeSells: [...this.activeSells.values()].map(s => ({ ...s })),
      maxHeld: this.getMaxHeldLimit(),
      startedAt: this.startedAt,
      fillLog: this.fillLog.slice(-50),
      pendingBuyContracts: this.activeBuy && (this.activeBuy.status === 'pending' || this.activeBuy.status === 'partial')
        ? this.activeBuy.quantity - this.activeBuy.filledQuantity : 0,
      durationMs: Date.now() - this.startedAt,
      currentBid: sideBid,
      currentAsk: sideAsk,
    };
  }
}
