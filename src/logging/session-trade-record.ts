import { EspnGameClock } from '../api/espn-game-clock.js';
import type { Side } from '../api/types.js';
import type { CompletedTrade } from './session-tracker.js';

interface BuildSessionTradeRecordParams {
  market: string;
  side: Side;
  entryPrice: number;
  exitPrice: number;
  exitType: 'maker' | 'taker';
  estimatedPnlCents: number;
  contracts: number;
  startedAtMs: number;
  closedAt: string;
  eventTicker?: string | null;
  kalshiOrderIds?: string[];
  exchangeTradeId?: string;
  actualPnlCents?: number;
  actualFeeCents?: number;
  actualContracts?: number;
}

export function buildSessionTradeRecord(params: BuildSessionTradeRecordParams): CompletedTrade {
  const holdTimeMs = Math.max(0, new Date(params.closedAt).getTime() - params.startedAtMs);
  const trade: CompletedTrade = {
    market: params.market,
    eventTicker: params.eventTicker ?? null,
    sport: EspnGameClock.detectSport(params.market) ?? 'unknown',
    strategyName: 'session',
    side: params.side,
    entryPrice: params.entryPrice,
    exitPrice: params.exitPrice,
    exitType: params.exitType,
    temperature: 'warm',
    netPnlCents: params.actualPnlCents ?? params.estimatedPnlCents,
    estimatedPnlCents: params.estimatedPnlCents,
    contracts: params.contracts,
    enteredAt: new Date(params.startedAtMs).toISOString(),
    closedAt: params.closedAt,
    holdTimeMs,
    repriceCount: 0,
    kalshiOrderIds: params.kalshiOrderIds,
    exchangeTradeId: params.exchangeTradeId,
  };

  if (params.actualPnlCents != null) {
    trade.kalshiPnlCents = params.actualPnlCents;
  }
  if (params.actualFeeCents != null) {
    trade.kalshiFeesCents = params.actualFeeCents;
  }
  if (params.actualContracts != null) {
    trade.kalshiContracts = params.actualContracts;
  }

  return trade;
}
