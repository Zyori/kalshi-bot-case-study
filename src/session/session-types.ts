import type { Cents, Contracts, Side } from '../api/types.js';

// --- Session State ---

export type SessionState = 'active' | 'winding_down' | 'emergency_exit' | 'closed';

// --- Order Tracking ---

export type SessionOrderStatus = 'pending' | 'partial' | 'filled' | 'cancelled';

export interface SessionBuyOrder {
  clientOrderId: string;
  orderId: string | null;
  price: Cents;
  quantity: Contracts;
  filledQuantity: Contracts;
  placedAt: number;
  status: SessionOrderStatus;
}

export interface SessionSellOrder {
  clientOrderId: string;
  orderId: string | null;
  price: Cents;
  quantity: Contracts;
  filledQuantity: Contracts;
  placedAt: number;
  status: SessionOrderStatus;
}

// --- P&L ---

export interface SessionPnL {
  totalContractsBought: number;
  totalContractsSold: number;
  totalBuyCostCents: number;
  totalSellRevenueCents: number;
  contractsHeld: number;
  weightedAvgEntryCents: number;
  realizedPnlCents: number;
  unrealizedPnlCents: number;
  roundTripsCompleted: number;
  estimatedFeesCents: number;
}

export function createSessionPnL(): SessionPnL {
  return {
    totalContractsBought: 0,
    totalContractsSold: 0,
    totalBuyCostCents: 0,
    totalSellRevenueCents: 0,
    contractsHeld: 0,
    weightedAvgEntryCents: 0,
    realizedPnlCents: 0,
    unrealizedPnlCents: 0,
    roundTripsCompleted: 0,
    estimatedFeesCents: 0,
  };
}

// --- Fill Log ---

export interface SessionFillEntry {
  type: 'buy' | 'sell';
  price: number;
  quantity: number;
  ts: number;
  tradeId: string;
}

export type SessionInvariantEventKind =
  | 'exposure_peak'
  | 'exposure_cap_breach'
  | 'ghost_shares_detected'
  | 'oversell_detected'
  | 'position_sync_correction'
  | 'ledger_sync_correction'
  | 'stale_buy_order_cleared'
  | 'stale_sell_order_cleared';

export interface SessionInvariantEvent {
  kind: SessionInvariantEventKind;
  market: string;
  side: Side;
  state: SessionState;
  ts: string;
  context?: string;
  held?: number;
  pendingBuy?: number;
  listed?: number;
  effectiveExposure?: number;
  limit?: number;
  sessionQuantity?: number;
  kalshiQuantity?: number;
  delta?: number;
  details?: Record<string, string | number | boolean | null>;
}

// --- Dashboard Snapshot ---

export interface SessionSnapshot {
  ticker: string;
  state: SessionState;
  side: Side;
  pnl: SessionPnL;
  activeBuys: SessionBuyOrder[];
  activeSells: SessionSellOrder[];
  maxHeld: number;
  startedAt: number;
  fillLog: SessionFillEntry[];
  pendingBuyContracts: number;
  durationMs: number;
  currentBid: number | null;
  currentAsk: number | null;
  sport?: string;
}

// --- Shutdown / Recovery ---

export interface ShutdownSessionState {
  ticker: string;
  side: Side;
  state: SessionState;
  contractsHeld: number;
  weightedAvgEntryCents: number;
  startedAt: number;
  pnl: SessionPnL;
}

export interface RecoverySessionData {
  sessions: ShutdownSessionState[];
  savedAt: string;
}
