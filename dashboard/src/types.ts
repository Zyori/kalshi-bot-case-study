export interface LiveData {
  sessions: MarketSessionSnapshot[];
  summary: {
    activeSessions: number;
    totalSessionPnlCents: number;
    totalContractsHeld: number;
    dailyPnlCents: number;
    dailyTradeCount: number;
    deployedCapitalCents: number;
    balanceCents: number;
    startingBalanceCents: number;
    killSwitch: boolean;
    isShuttingDown: boolean;
    invariantStats?: InvariantStats;
  };
  preflight: {
    status: StartupPreflightStatus;
    assessment: StartupPreflightAssessment;
  };
  scanner: {
    totalBooks: number;
    liveEligible: number;
    espnUnmatched: number;
    activeSessions: number;
    rejectReasons: Record<string, number>;
  };
  uptimeMs: number;
}

export interface MarketSessionSnapshot {
  ticker: string;
  state: 'active' | 'winding_down' | 'emergency_exit' | 'closed';
  side: string;
  sport?: string;
  pnl: {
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
  };
  activeBuys: Array<{ clientOrderId: string; price: number; quantity: number; filledQuantity: number; status: string }>;
  activeSells: Array<{ clientOrderId: string; price: number; quantity: number; filledQuantity: number; status: string }>;
  maxHeld: number;
  startedAt: number;
  fillLog: Array<{ type: 'buy' | 'sell'; price: number; quantity: number; ts: number }>;
  pendingBuyContracts: number;
  durationMs: number;
  currentBid: number | null;
  currentAsk: number | null;
}

export interface SessionSummary {
  sessionId: string;
  dataset?: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  startingBalanceCents: number;
  endingBalanceCents: number | null;
  trades: Trade[];
  abandonedPositions: AbandonedPosition[];
  stats: SessionStats;
}

export interface Trade {
  market: string;
  eventTicker: string | null;
  sport: string;
  strategyName?: string;
  side: string;
  entryPrice: number;
  exitPrice: number;
  exitType: string;
  temperature: string;
  netPnlCents: number;
  estimatedPnlCents?: number;
  kalshiPnlCents?: number;
  kalshiFeesCents?: number;
  kalshiContracts?: number;
  contracts: number;
  enteredAt: string;
  closedAt: string;
  holdTimeMs: number;
  repriceCount: number;
  cancelRaceFill?: boolean;
  recovered?: boolean;
  needsManualReconciliation?: boolean;
  gameContext?: {
    sport: string;
    gameState: string;
    period: number;
    clock: string;
    gameProgress: number;
    secondsRemaining: number | null;
    homeTeam: string;
    awayTeam: string;
    homeScore: number;
    awayScore: number;
  };
  entryBook?: {
    bestBid: number | null;
    bestAsk: number | null;
    bidDepth: number;
    askDepth: number;
    spread: number;
    oppositeBid: number | null;
  };
  entryDecision?: {
    spreadPercent: number;
    expectedNetPnl: number;
    stabilityScore: number | null;
    timeRemainingFraction: number | null;
    timeToResolutionMs: number | null;
    trackerAgeMs: number;
    crashCheck: string | null;
    isTotalsMarket: boolean;
    marketType: 'spread' | 'total' | 'moneyline' | 'other';
    spreadSize: number | null;
  };
  exitReasons?: string[];
}

export interface AbandonedPosition {
  market: string;
  side: string;
  entryPrice: number;
  currentExitPrice: number | null;
  state: string;
  enteredAt: string;
}

export interface SessionStats {
  totalTrades: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
  grossPnlCents: number;
  totalFeesCents: number;
  netPnlCents: number;
  avgHoldTimeMs: number;
  avgWinCents: number;
  avgLossCents: number;
  bestTradeCents: number;
  worstTradeCents: number;
  marketsTraded: string[];
  temperatureBreakdown?: Record<string, { trades: number; pnlCents: number; avgHoldTimeMs: number }>;
  invariantStats?: InvariantStats;
}

export interface InvariantStats {
  totalEvents: number;
  exposureCapBreaches: number;
  positionSyncCorrections: number;
  ledgerSyncCorrections: number;
  ghostSharesDetected: number;
  oversellDetections: number;
  staleOrdersCleared: number;
  maxEffectiveExposure: number;
  maxContractsHeld: number;
  maxListedContracts: number;
}

export interface StartupPreflightStatus {
  checkedAt: string | null;
  balanceOk: boolean;
  balanceCents: number | null;
  openOrdersFetchOk: boolean;
  positionsFetchOk: boolean;
  botOpenOrdersAtBoot: number;
  botPositionsAtBoot: number;
  staleOrdersCanceled: number;
  openBotOrdersRemainingAfterCleanup: number | null;
  recoveredPositions: number;
  shutdownStateFound: boolean;
  shutdownSessionsFound: number;
  shutdownTradesRecovered: number;
}

export interface StartupPreflightAssessment {
  mechanicallyReady: boolean;
  cleanStart: boolean;
  issues: string[];
  advisories: string[];
}

export interface AggregateSummary {
  totalSessions: number;
  totalTrades: number;
  winCount: number;
  lossCount: number;
  winRate: number;
  netPnlCents: number;
  avgWinCents: number;
  avgLossCents: number;
  avgHoldTimeMs: number;
  sportBreakdown: Record<string, {
    trades: number;
    pnl: number;
    wins: number;
    losses: number;
    winRate?: number;
    tradeShare?: number;
    profitFactor?: number | null;
  }>;
  exitTypeBreakdown: Record<string, { trades: number; pnl: number }>;
  dailyPnl: Record<string, number>;
  dailyReturnsPct?: Record<string, number | null>;
  worstTrades: Array<Record<string, unknown>>;
  bestTrades: Array<Record<string, unknown>>;
  publicStats?: {
    allTimeReturnPct: number | null;
    currentDayReturnPct: number | null;
    profitFactor: number | null;
    avgWinLossRatio: number | null;
    profitableDayRate: number | null;
    totalTradingDays: number;
    profitableDays: number;
  };
  currentSession: {
    trades: number;
    netPnlCents: number;
    dailyPnlCents: number;
    invariantStats?: InvariantStats;
  } | null;
  invariantTotals?: InvariantStats;
}
