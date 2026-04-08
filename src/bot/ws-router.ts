import type { KalshiWsMessage } from '../api/types.js';
import type { KalshiWsClient } from '../api/kalshi-ws.js';
import type { SessionManager } from '../session/session-manager.js';
import type { MarketRegistry } from './market-registry.js';
import {
  createOrderBook,
  applySnapshot,
  applyDelta,
} from '../state/order-book.js';
import { marketTicker } from '../api/types.js';
import type pino from 'pino';

export interface WsRouterDeps {
  ws: KalshiWsClient;
  sessionManager: SessionManager;
  registry: MarketRegistry;
  logger: pino.Logger;
  onOrderBookUpdate: (ticker: string) => void;
}

export function setupWsRouter(deps: WsRouterDeps): void {
  const { ws, sessionManager, registry, logger, onOrderBookUpdate } = deps;

  ws.on('message', (msg: KalshiWsMessage) => {
    switch (msg.type) {
      case 'orderbook_snapshot': {
        const ticker = msg.msg.market_ticker;
        let book = registry.orderBooks.get(ticker) ?? createOrderBook(marketTicker(ticker));
        book = applySnapshot(book, msg.msg.yes, msg.msg.no, msg.seq);
        registry.orderBooks.set(ticker, book);
        onOrderBookUpdate(ticker);
        break;
      }

      case 'orderbook_delta': {
        const ticker = msg.msg.market_ticker;
        const book = registry.orderBooks.get(ticker);
        if (!book) break;

        const updated = applyDelta(book, msg.msg.side, msg.msg.price, msg.msg.delta, msg.seq);
        registry.orderBooks.set(ticker, updated);
        onOrderBookUpdate(ticker);
        break;
      }

      case 'fill': {
        const sessionMatch = sessionManager.findSessionForFill(msg.msg);
        if (sessionMatch) {
          if (sessionMatch.type === 'buy') sessionMatch.session.handleBuyFill(msg.msg);
          else sessionMatch.session.handleSellFill(msg.msg);
        } else {
          void sessionManager.handleUnknownFill(msg.msg).then((handled) => {
            if (!handled) {
              logger.warn({
                cid: msg.msg.client_order_id,
                orderId: msg.msg.order_id,
                ticker: msg.msg.market_ticker,
                tradeId: msg.msg.trade_id,
              }, 'Fill for unknown order — no active session or owned-order recovery match');
            }
          }).catch((err) => {
            logger.error({ err, ticker: msg.msg.market_ticker, tradeId: msg.msg.trade_id }, 'Unknown fill recovery failed');
          });
        }
        break;
      }

      case 'user_order': {
        const cid = msg.msg.client_order_id;
        if (cid) {
          sessionManager.handleOrderUpdate(cid, msg.msg as unknown as Record<string, unknown>);
        }
        break;
      }

      case 'subscribed':
        logger.info({ channel: msg.msg.channel }, 'Subscribed');
        break;

      case 'market_lifecycle':
        logger.info({ market: msg.msg.market_ticker, status: msg.msg.status }, 'Market lifecycle');
        if (msg.msg.status === 'closed' || msg.msg.status === 'finalized') {
          registry.orderBooks.delete(msg.msg.market_ticker);
          registry.marketTrackers.delete(msg.msg.market_ticker);
          if (sessionManager.hasSessionOnMarket(msg.msg.market_ticker)) {
            logger.warn({ market: msg.msg.market_ticker }, 'Market closing — emergency exiting session');
            sessionManager.emergencyExitSession(msg.msg.market_ticker).catch(() => {});
          }
        }
        break;
    }
  });

  ws.on('disconnected', () => {
    logger.warn('WebSocket disconnected — sessions will wind down on next tick if signal lost');
  });

  ws.on('sequenceGap', ({ marketTicker: ticker }) => {
    registry.orderBooks.delete(ticker);
    registry.marketTrackers.delete(ticker);
    logger.warn({ market: ticker }, 'Cleared orderbook due to sequence gap');
  });
}
