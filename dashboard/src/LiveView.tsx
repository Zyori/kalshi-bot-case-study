import { useState } from 'react';
import { usePolling } from './hooks';
import { SourceBanner } from './SourceBanner';
import { shortMarket, kalshiUrl } from './utils';
import type { LiveData, Trade, MarketSessionSnapshot } from './types';

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function formatPnl(cents: number): string {
  const sign = cents >= 0 ? '+' : '';
  return `${sign}${cents}c`;
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatHealthLabel(summary: LiveData['summary'], preflight: LiveData['preflight']): { label: string; className: string } {
  if (summary.isShuttingDown) return { label: 'Shutting Down', className: 'ops-warn' };
  if (summary.killSwitch) return { label: 'Killed', className: 'ops-danger' };
  if (!preflight.assessment.mechanicallyReady) return { label: 'Needs Attention', className: 'ops-danger' };
  if (summary.activeSessions > 0) return { label: 'Live Trading', className: 'ops-good' };
  return { label: 'Standing By', className: 'ops-good' };
}

function OperatorOverview({ data }: { data: LiveData }) {
  const { summary, scanner, preflight } = data;
  const health = formatHealthLabel(summary, preflight);

  const cards = [
    {
      label: 'System',
      value: health.label,
      sub: `${formatDuration(data.uptimeMs)} uptime`,
      tone: health.className,
    },
    {
      label: 'Daily P&L',
      value: formatPnl(summary.dailyPnlCents),
      sub: `${summary.dailyTradeCount} trades`,
      tone: summary.dailyPnlCents >= 0 ? 'pnl-positive' : 'pnl-negative',
    },
    {
      label: 'Exposure',
      value: `${summary.totalContractsHeld} held`,
      sub: `${formatCents(summary.deployedCapitalCents)} deployed`,
      tone: '',
    },
    {
      label: 'Sessions',
      value: `${summary.activeSessions}`,
      sub: `${summary.totalSessionPnlCents >= 0 ? '+' : ''}${summary.totalSessionPnlCents}c open`,
      tone: summary.totalSessionPnlCents >= 0 ? 'pnl-positive' : 'pnl-negative',
    },
    {
      label: 'Markets',
      value: `${scanner.liveEligible} live`,
      sub: `${scanner.totalBooks} tracked today`,
      tone: '',
    },
    {
      label: 'Feed Gaps',
      value: `${scanner.espnUnmatched}`,
      sub: 'ESPN unmatched',
      tone: scanner.espnUnmatched > 0 ? 'pnl-negative' : 'pnl-positive',
    },
    {
      label: 'Balance',
      value: formatCents(summary.balanceCents),
      sub: `started ${formatCents(summary.startingBalanceCents)}`,
      tone: '',
    },
    {
      label: 'Corrections',
      value: `${(summary.invariantStats?.positionSyncCorrections ?? 0) + (summary.invariantStats?.ledgerSyncCorrections ?? 0)}`,
      sub: `${summary.invariantStats?.exposureCapBreaches ?? 0} cap breaches`,
      tone: (summary.invariantStats?.exposureCapBreaches ?? 0) > 0 ? 'pnl-negative' : 'pnl-positive',
    },
  ];

  return (
    <div className="operator-overview">
      <div className="operator-header">
        <div className="operator-header-copy">
          <div className={`ops-badge ${health.className}`}>{health.label}</div>
          <h2>Operator Console</h2>
          <p>
            Mechanical health, active exposure, and intervention state for the live engine.
          </p>
        </div>
        <div className="operator-header-actions">
          {summary.killSwitch && <div className="kill-badge">KILLED</div>}
          <ShutdownButton shuttingDown={summary.isShuttingDown} />
        </div>
      </div>

      <div className="operator-summary-grid">
        {cards.map((card) => (
          <div key={card.label} className="operator-summary-card">
            <span className="label">{card.label}</span>
            <span className={`value big ${card.tone}`.trim()}>{card.value}</span>
            <span className="operator-summary-sub">{card.sub}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function PreflightPanel({ data }: { data: LiveData['preflight'] }) {
  const { assessment, status } = data;

  return (
    <div className="ops-card">
      <div className="ops-card-header">
        <h2>Preflight</h2>
        <span className={`ops-badge ${assessment.mechanicallyReady ? 'ops-good' : 'ops-danger'}`}>
          {assessment.mechanicallyReady ? 'Mechanically Ready' : 'Not Ready'}
        </span>
      </div>
      <div className="ops-grid">
        <div className="ops-stat">
          <span className="label">Clean Start</span>
          <span className={`value ${assessment.cleanStart ? 'pnl-positive' : 'pnl-negative'}`}>
            {assessment.cleanStart ? 'Yes' : 'Recovered'}
          </span>
        </div>
        <div className="ops-stat">
          <span className="label">Stale Orders Canceled</span>
          <span className="value">{status.staleOrdersCanceled}</span>
        </div>
        <div className="ops-stat">
          <span className="label">Recovered Positions</span>
          <span className="value">{status.recoveredPositions}</span>
        </div>
        <div className="ops-stat">
          <span className="label">Open Orders Remaining</span>
          <span className={`value ${(status.openBotOrdersRemainingAfterCleanup ?? 0) === 0 ? 'pnl-positive' : 'pnl-negative'}`}>
            {status.openBotOrdersRemainingAfterCleanup ?? '—'}
          </span>
        </div>
      </div>
      {assessment.issues.length > 0 && (
        <div className="ops-notes ops-danger-block">
          {assessment.issues.map((issue) => <div key={issue}>{issue}</div>)}
        </div>
      )}
      {assessment.advisories.length > 0 && (
        <div className="ops-notes">
          {assessment.advisories.map((note) => <div key={note}>{note}</div>)}
        </div>
      )}
    </div>
  );
}

function InvariantPanel({ stats }: { stats: NonNullable<LiveData['summary']['invariantStats']> | undefined }) {
  const invariantStats = stats ?? {
    totalEvents: 0,
    exposureCapBreaches: 0,
    positionSyncCorrections: 0,
    ledgerSyncCorrections: 0,
    ghostSharesDetected: 0,
    oversellDetections: 0,
    staleOrdersCleared: 0,
    maxEffectiveExposure: 0,
    maxContractsHeld: 0,
    maxListedContracts: 0,
  };

  return (
    <div className="ops-card">
      <div className="ops-card-header">
        <h2>Runtime Invariants</h2>
        <span className={`ops-badge ${invariantStats.exposureCapBreaches === 0 ? 'ops-good' : 'ops-danger'}`}>
          {invariantStats.totalEvents} events
        </span>
      </div>
      <div className="ops-grid">
        <div className="ops-stat">
          <span className="label">Peak Exposure</span>
          <span className="value">{invariantStats.maxEffectiveExposure}</span>
        </div>
        <div className="ops-stat">
          <span className="label">Cap Breaches</span>
          <span className={`value ${invariantStats.exposureCapBreaches === 0 ? 'pnl-positive' : 'pnl-negative'}`}>
            {invariantStats.exposureCapBreaches}
          </span>
        </div>
        <div className="ops-stat">
          <span className="label">Sync Corrections</span>
          <span className="value">{invariantStats.positionSyncCorrections + invariantStats.ledgerSyncCorrections}</span>
        </div>
        <div className="ops-stat">
          <span className="label">Stale Orders Cleared</span>
          <span className="value">{invariantStats.staleOrdersCleared}</span>
        </div>
      </div>
      <div className="ops-notes">
        <div>Held peak: {invariantStats.maxContractsHeld}</div>
        <div>Listed peak: {invariantStats.maxListedContracts}</div>
        <div>Ghost shares: {invariantStats.ghostSharesDetected}</div>
        <div>Oversell detections: {invariantStats.oversellDetections}</div>
      </div>
    </div>
  );
}

function AttentionPanel({ data }: { data: LiveData }) {
  const { summary, scanner, preflight } = data;
  const alerts: Array<{ level: 'danger' | 'warn' | 'info'; title: string; detail: string }> = [];

  if (summary.killSwitch) {
    alerts.push({ level: 'danger', title: 'Kill Switch Active', detail: 'Trading is blocked until the bot is restarted with kill switch disabled.' });
  }
  if (summary.isShuttingDown) {
    alerts.push({ level: 'warn', title: 'Graceful Shutdown Running', detail: 'The engine is draining open sessions and refusing new work.' });
  }
  for (const issue of preflight.assessment.issues) {
    alerts.push({ level: 'danger', title: 'Startup Issue', detail: issue });
  }
  for (const advisory of preflight.assessment.advisories) {
    alerts.push({ level: 'warn', title: 'Startup Advisory', detail: advisory });
  }
  if ((summary.invariantStats?.exposureCapBreaches ?? 0) > 0) {
    alerts.push({
      level: 'danger',
      title: 'Exposure Cap Breaches',
      detail: `${summary.invariantStats?.exposureCapBreaches ?? 0} runtime breaches recorded this session.`,
    });
  }
  const syncCorrections = (summary.invariantStats?.positionSyncCorrections ?? 0) + (summary.invariantStats?.ledgerSyncCorrections ?? 0);
  if (syncCorrections > 0) {
    alerts.push({
      level: 'warn',
      title: 'Exchange Corrections Applied',
      detail: `${syncCorrections} session corrections were needed to stay aligned with Kalshi.`,
    });
  }
  if (scanner.espnUnmatched > 0) {
    alerts.push({
      level: 'warn',
      title: 'Unmatched ESPN Games',
      detail: `${scanner.espnUnmatched} tracked markets could not be matched to ESPN data.`,
    });
  }
  if (alerts.length === 0) {
    alerts.push({
      level: 'info',
      title: 'No Active Alerts',
      detail: 'Preflight is clean, invariants are quiet, and the engine does not currently need intervention.',
    });
  }

  return (
    <div className="operator-panel">
      <div className="ops-card-header">
        <h2>Attention</h2>
        <span className={`ops-badge ${alerts[0]?.level === 'danger' ? 'ops-danger' : alerts[0]?.level === 'warn' ? 'ops-warn' : 'ops-good'}`}>
          {alerts[0]?.level === 'danger' ? 'Action Needed' : alerts[0]?.level === 'warn' ? 'Watch Closely' : 'Stable'}
        </span>
      </div>
      <div className="attention-list">
        {alerts.map((alert, index) => (
          <div key={`${alert.title}-${index}`} className={`attention-item attention-${alert.level}`}>
            <div className="attention-title">{alert.title}</div>
            <div className="attention-detail">{alert.detail}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function SessionHuntingRow({ session }: { session: MarketSessionSnapshot }) {
  const stateColors: Record<string, string> = {
    active: '#22c55e',
    winding_down: '#f59e0b',
    emergency_exit: '#ef4444',
  };
  const activeBuy = session.activeBuys[0];
  return (
    <div className="pending-row">
      <a className="pending-market" href={kalshiUrl(session.ticker) ?? '#'} target="_blank" rel="noopener noreferrer">{shortMarket(session.ticker)}</a>
      <span className="pending-detail">{session.side.toUpperCase()}</span>
      <span className="pending-detail">{activeBuy ? `${activeBuy.quantity}x` : '—'}</span>
      <span className="pending-detail">{activeBuy ? `${activeBuy.price}c` : '—'}</span>
      <span className="pending-detail muted">{session.currentBid ?? '—'}/{session.currentAsk ?? '—'}</span>
      <span className="pending-detail">
        <span className="session-state-badge-sm" style={{ background: stateColors[session.state] ?? '#6b7280' }}>
          {session.state.replace('_', ' ')}
        </span>
      </span>
    </div>
  );
}

function SessionWindDownButton({ ticker }: { ticker: string }) {
  const [confirmed, setConfirmed] = useState(false);
  const handleClick = async () => {
    if (!confirmed) {
      setConfirmed(true);
      setTimeout(() => setConfirmed(false), 3000);
      return;
    }
    await fetch(`/api/sessions/${encodeURIComponent(ticker)}/close`, { method: 'POST' });
    setConfirmed(false);
  };
  return (
    <button className={`session-btn wind-down ${confirmed ? 'confirm' : ''}`} onClick={handleClick}>
      {confirmed ? 'Confirm wind down' : 'Wind Down'}
    </button>
  );
}

function SessionEmergencyButton({ ticker }: { ticker: string }) {
  const [confirmed, setConfirmed] = useState(false);
  const handleClick = async () => {
    if (!confirmed) {
      setConfirmed(true);
      setTimeout(() => setConfirmed(false), 5000);
      return;
    }
    await fetch(`/api/sessions/${encodeURIComponent(ticker)}/emergency`, { method: 'POST' });
    setConfirmed(false);
  };
  return (
    <button className={`session-btn emergency ${confirmed ? 'confirm' : ''}`} onClick={handleClick}>
      {confirmed ? 'Confirm emergency exit' : 'Emergency'}
    </button>
  );
}

function SessionCard({ session }: { session: MarketSessionSnapshot }) {
  const { pnl } = session;
  const totalPnl = pnl.realizedPnlCents + pnl.unrealizedPnlCents;
  const pnlClass = totalPnl >= 0 ? 'pnl-positive' : 'pnl-negative';
  const stateColors: Record<string, string> = {
    active: '#22c55e',
    winding_down: '#f59e0b',
    emergency_exit: '#ef4444',
    closed: '#6b7280',
  };

  return (
    <div className={`session-card ${session.state === 'active' ? 'session-active' : ''}`}>
      <div className="session-card-header">
        <a className="market-name" href={kalshiUrl(session.ticker) ?? '#'} target="_blank" rel="noopener noreferrer">
          {shortMarket(session.ticker)}
        </a>
        <span className="session-state-badge" style={{ background: stateColors[session.state] ?? '#6b7280' }}>
          {session.state.replace('_', ' ')}
        </span>
      </div>
      <div className="session-card-body">
        <div className="session-stats-grid">
          <div className="stat-row">
            <span className="label">Side</span>
            <span className="value">{session.side.toUpperCase()}</span>
          </div>
          <div className="stat-row">
            <span className="label">Held</span>
            <span className="value">
              {pnl.contractsHeld}
              {session.pendingBuyContracts > 0 && <span style={{ color: '#f59e0b' }}> +{session.pendingBuyContracts} pending</span>}
              <span className="muted"> / {session.maxHeld} max</span>
            </span>
          </div>
          <div className="stat-row">
            <span className="label">Avg Entry</span>
            <span className="value">{pnl.weightedAvgEntryCents > 0 ? `${Math.round(pnl.weightedAvgEntryCents)}c` : '—'}</span>
          </div>
          <div className="stat-row">
            <span className="label">Active Sells</span>
            <span className="value">
              {session.activeSells.length > 0
                ? session.activeSells.map(s => `${s.quantity}x@${s.price}c`).join(', ')
                : '—'
              }
            </span>
          </div>
          <div className="stat-row">
            <span className="label">Round Trips</span>
            <span className="value">{pnl.roundTripsCompleted}</span>
          </div>
          <div className="stat-row">
            <span className="label">Bought / Sold</span>
            <span className="value">{pnl.totalContractsBought} / {pnl.totalContractsSold}</span>
          </div>
          <div className="stat-row">
            <span className="label">Realized</span>
            <span className={`value ${pnl.realizedPnlCents >= 0 ? 'pnl-positive' : 'pnl-negative'}`}>
              {formatPnl(Math.round(pnl.realizedPnlCents))}
            </span>
          </div>
          <div className="stat-row">
            <span className="label">Unrealized</span>
            <span className={`value ${pnl.unrealizedPnlCents >= 0 ? 'pnl-positive' : 'pnl-negative'}`}>
              {formatPnl(Math.round(pnl.unrealizedPnlCents))}
            </span>
          </div>
          <div className="stat-row">
            <span className="label">Total P&L</span>
            <span className={`value big ${pnlClass}`}>
              {formatPnl(Math.round(totalPnl))}
            </span>
          </div>
          <div className="stat-row">
            <span className="label">Fees</span>
            <span className="value muted">{Math.round(pnl.estimatedFeesCents)}c</span>
          </div>
          <div className="stat-row">
            <span className="label">Duration</span>
            <span className="value">{formatDuration(session.durationMs)}</span>
          </div>
        </div>

        {session.fillLog.length > 0 && (
          <div className="session-fills">
            <span className="label">Recent fills:</span>
            <div className="session-fill-list">
              {session.fillLog.slice(-8).reverse().map((f, i) => (
                <span key={i} className={`session-fill ${f.type === 'buy' ? 'fill-buy' : 'fill-sell'}`}>
                  {f.type === 'buy' ? 'B' : 'S'} {f.quantity}x@{f.price}c
                </span>
              ))}
            </div>
          </div>
        )}

        <div className="session-actions">
          {session.state === 'active' && <SessionWindDownButton ticker={session.ticker} />}
          {session.state !== 'closed' && <SessionEmergencyButton ticker={session.ticker} />}
        </div>
      </div>
    </div>
  );
}

const REASON_LABELS: Record<string, string> = {
  espn_pre_game: 'Pre-game',
  espn_game_final: 'Game over',
  espn_too_early: 'Too early',
  espn_game_ending: 'Game ending',
  espn_no_match: 'No ESPN match',
  spread_persistence: 'Spread persist',
  price_too_low: 'Price low',
  price_too_high: 'Price high',
  spread_too_wide: 'Spread wide',
  low_depth: 'Low depth',
  low_exit_depth: 'Low exit depth',
  book_active: 'Book active',
  price_unstable: 'Price unstable',
  no_momentum: 'No momentum',
  bid_drift_reset: 'Bid drift',
  ask_unstable: 'Ask unstable',
  startup_cooldown: 'Cooldown',
  stale_book: 'Stale book',
  empty_book: 'Empty book',
  pnl_too_low: 'P&L low',
  no_spread: 'No spread',
  one_sided_book: 'One-sided book',
  awaiting_tracker: 'Awaiting tracker',
  post_crash: 'Post-crash',
};

const REASON_COLORS: Record<string, string> = {
  espn_pre_game: '#1e3a5f',
  espn_game_final: '#374151',
  espn_too_early: '#4a3728',
  espn_game_ending: '#4b5563',
  espn_no_match: '#92400e',
  spread_persistence: '#f59e0b',
  price_too_low: '#6366f1',
  price_too_high: '#8b5cf6',
  low_depth: '#ef4444',
  low_exit_depth: '#dc2626',
  book_active: '#3b82f6',
  price_unstable: '#f97316',
  no_momentum: '#ec4899',
  spread_too_wide: '#a855f7',
  startup_cooldown: '#6b7280',
  stale_book: '#78716c',
  empty_book: '#374151',
  bid_drift_reset: '#d97706',
  ask_unstable: '#e11d48',
  pnl_too_low: '#7c3aed',
  no_spread: '#4b5563',
  one_sided_book: '#525252',
  awaiting_tracker: '#6b7280',
  post_crash: '#b91c1c',
};

const REASON_TOOLTIPS: Record<string, string> = {
  espn_pre_game: 'Game hasn\'t started yet. Waiting for tipoff/puck drop.',
  espn_game_final: 'Game is over. No more trading on this market.',
  espn_too_early: 'Game is live but not far enough in. Each sport has a minimum progress threshold.',
  espn_game_ending: 'Less than 2 minutes left. Too close to resolution for a new entry.',
  espn_no_match: 'Can\'t match this Kalshi ticker to an ESPN game. Entry blocked without ESPN data.',
  spread_persistence: 'Spread is wide enough but hasn\'t been stable for enough consecutive snapshots (~6s).',
  price_too_low: 'Best bid is below minimum entry price. Too risky at this probability.',
  price_too_high: 'Best bid is above maximum entry price (91c). Spread too thin to profit.',
  spread_too_wide: 'Spread exceeds 15%. Market is illiquid or a trap.',
  low_depth: 'Total contracts on entry side below 200. Not enough liquidity to enter safely.',
  low_exit_depth: 'Total contracts on exit side below 100. Nobody to sell to.',
  book_active: 'Bid moved in the last 5 seconds. Waiting for the book to settle before entering.',
  price_unstable: 'Price is in a downtrend — 3 consecutive drops or net decline >2c over 5 ticks.',
  no_momentum: 'More down-ticks than up-ticks over ~12s. Market is falling, not stable.',
  bid_drift_reset: 'Bid drifted >3c during the spread persistence window. Counter reset.',
  ask_unstable: 'Ask price drifted >5c during spread persistence window. Entering a declining market.',
  startup_cooldown: 'Market was just discovered. 30s cooldown to collect orderbook data before evaluating.',
  stale_book: 'No orderbook updates received recently. Data may be outdated.',
  empty_book: 'No bids on either side. Market is completely inactive.',
  pnl_too_low: 'Expected net P&L after fees is less than 1c. Not worth the risk.',
  no_spread: 'Exit price would be at or below entry price. No profit margin.',
  one_sided_book: 'Only one side has bids. Need both YES and NO bids to calculate a spread.',
  awaiting_tracker: 'Market just discovered, hasn\'t been evaluated yet. Resolves within seconds.',
  post_crash: 'Price dropped 6c+ in last 2 minutes, or clear downtrend. Crash aftermath.',
};

const ALL_REASONS = [
  'espn_pre_game', 'espn_game_final', 'espn_too_early', 'espn_game_ending', 'espn_no_match',
  'spread_persistence', 'price_too_low', 'price_too_high', 'spread_too_wide',
  'low_depth', 'low_exit_depth', 'book_active', 'price_unstable',
  'no_momentum', 'bid_drift_reset', 'ask_unstable', 'startup_cooldown', 'stale_book',
  'empty_book', 'pnl_too_low', 'no_spread', 'post_crash', 'one_sided_book', 'awaiting_tracker',
];

function ScannerBreakdown({ diag }: { diag: LiveData['scanner'] }) {
  const active = Object.entries(diag.rejectReasons)
    .sort((a, b) => b[1] - a[1]);
  const total = active.reduce((s, [, v]) => s + v, 0);

  const activeKeys = new Set(active.map(([k]) => k));
  const inactiveReasons = ALL_REASONS.filter(r => !activeKeys.has(r));
  const allEntries: [string, number][] = [...active, ...inactiveReasons.map(r => [r, 0] as [string, number])];

  return (
    <div className="scanner-breakdown operator-panel">
      <h2>Scanner <span className="section-count">({diag.liveEligible} live / {diag.totalBooks} today)</span></h2>
      {total > 0 && (
        <div className="scanner-bar">
          {active.map(([reason, count]) => (
            <div
              key={reason}
              className="scanner-bar-segment"
              style={{
                width: `${(count / total) * 100}%`,
                background: REASON_COLORS[reason] ?? '#4b5563',
              }}
              title={`${REASON_LABELS[reason] ?? reason}: ${count}`}
            />
          ))}
        </div>
      )}
      <div className="scanner-legend">
        {allEntries.map(([reason, count]) => (
          <div key={reason} className={`scanner-legend-item${count === 0 ? ' scanner-inactive' : ''}`}>
            <span className="scanner-dot" style={{ background: REASON_COLORS[reason] ?? '#4b5563', opacity: count === 0 ? 0.3 : 1 }} />
            <span className="scanner-reason">{REASON_LABELS[reason] ?? reason}</span>
            <span className="scanner-count">{count}</span>
            {total > 0 && count > 0 && <span className="scanner-pct">{Math.round((count / total) * 100)}%</span>}
            {REASON_TOOLTIPS[reason] && <span className="scanner-tooltip">{REASON_TOOLTIPS[reason]}</span>}
          </div>
        ))}
      </div>
      <div className="scanner-meta">
        {diag.activeSessions} active sessions
      </div>
    </div>
  );
}

function TradesLedger() {
  const { data: trades } = usePolling<Trade[]>('/api/trades', 5000);
  if (!trades || trades.length === 0) {
    return (
      <div className="operator-panel">
        <h2>Session Trades</h2>
        <div className="empty-state-compact">No session trades recorded yet.</div>
      </div>
    );
  }

  const runningPnl = trades.reduce((sum, t) => sum + t.netPnlCents, 0);

  return (
    <div className="operator-panel">
      <h2>Session Trades <span className="section-count">({trades.length})</span></h2>
      <div className="trades-net">
        Net: <span className={runningPnl >= 0 ? 'pnl-positive' : 'pnl-negative'}>{formatPnl(runningPnl)}</span>
      </div>
      <div className="trades-feed">
        {[...trades].reverse().map((t, i) => (
          <div key={i} className={`trade-entry ${t.netPnlCents >= 0 ? 'trade-win' : 'trade-loss'}`}>
            <div className="trade-body">
              <div className="trade-left">
                <a className="trade-market" href={kalshiUrl(t.market) ?? '#'} target="_blank" rel="noopener noreferrer">{shortMarket(t.market)}</a>
                <div className="trade-details">
                  <span>{t.side.toUpperCase()} {t.contracts ?? 1}x</span>
                  <span>{t.entryPrice}c &rarr; {t.exitPrice}c</span>
                </div>
                <div className="trade-meta">
                  <span>{new Date(t.closedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</span>
                  <span>{t.exitType}{t.cancelRaceFill ? ' ⚡' : ''}</span>
                  <span>{Math.round(t.holdTimeMs / 1000)}s</span>
                </div>
              </div>
              <div className="trade-pnl-block">
                {t.kalshiPnlCents != null ? (
                  <>
                    <div className={`trade-pnl ${t.kalshiPnlCents >= 0 ? 'pnl-positive' : 'pnl-negative'}`}>
                      {formatPnl(t.kalshiPnlCents)}
                    </div>
                    {t.estimatedPnlCents != null && (
                      <div className="trade-pnl-estimate">
                        est {formatPnl(t.estimatedPnlCents)}
                      </div>
                    )}
                  </>
                ) : (
                  <div className={`trade-pnl trade-pnl-pending ${t.netPnlCents >= 0 ? 'pnl-positive' : 'pnl-negative'}`}>
                    ~{formatPnl(t.netPnlCents)}
                  </div>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ShutdownButton({ shuttingDown }: { shuttingDown: boolean }) {
  const [confirmed, setConfirmed] = useState(false);

  const handleClick = async () => {
    if (!confirmed) {
      setConfirmed(true);
      setTimeout(() => setConfirmed(false), 5000);
      return;
    }
    await fetch('/api/shutdown', { method: 'POST' });
    setConfirmed(false);
  };

  if (shuttingDown) {
    return <div className="shutdown-badge">SHUTTING DOWN — waiting for sessions to close</div>;
  }

  return (
    <button className={`shutdown-btn ${confirmed ? 'confirm' : ''}`} onClick={handleClick}>
      {confirmed ? 'Click again to confirm' : 'Graceful Shutdown'}
    </button>
  );
}

export function LiveView() {
  const { data, error, meta } = usePolling<LiveData>('/api/live', 2000);

  if (error && !data) {
    return (
      <div className="offline-banner">
        <h2>Bot Offline</h2>
        <p>Cannot connect to operator data. Start the bot to see live state, or use cached/session views.</p>
        {error && <p className="error-detail">{error}</p>}
      </div>
    );
  }

  if (!data) return <div className="loading">Connecting...</div>;

  const { summary, scanner } = data;
  const allSessions = data.sessions.filter(s => s.state !== 'closed');
  const huntingSessions = allSessions.filter(s => s.pnl.contractsHeld === 0);
  const holdingSessions = allSessions.filter(s => s.pnl.contractsHeld > 0);

  return (
    <div className="live-view">
      <SourceBanner meta={meta} />
      <OperatorOverview data={data} />

      <div className="ops-strip">
        <PreflightPanel data={data.preflight} />
        <InvariantPanel stats={summary.invariantStats} />
      </div>

      <div className="main-columns">
        <div className="left-column">
          <h2>Resting Orders {huntingSessions.length > 0 && <span className="section-count">({huntingSessions.length})</span>}</h2>
          <div className="positions-section">
            {huntingSessions.length === 0 ? (
              <div className="empty-state-compact">No resting orders</div>
            ) : (
              <div className="pending-list">
                <div className="pending-row pending-header-row">
                  <span className="pending-market">Market</span>
                  <span className="pending-detail">Side</span>
                  <span className="pending-detail">Qty</span>
                  <span className="pending-detail">Price</span>
                  <span className="pending-detail muted">Bid/Ask</span>
                  <span className="pending-detail muted">Status</span>
                </div>
                {huntingSessions.map(s => <SessionHuntingRow key={s.ticker} session={s} />)}
              </div>
            )}
          </div>

          <h2>In Position {holdingSessions.length > 0 && <span className="section-count">({holdingSessions.length})</span>}</h2>
          <div className="positions-section">
            {holdingSessions.length === 0 ? (
              <div className="empty-state-compact">No open positions</div>
            ) : (
              <div className="positions-grid">
                {holdingSessions.map(s => <SessionCard key={s.ticker} session={s} />)}
              </div>
            )}
          </div>
        </div>

        <div className="right-column">
          <AttentionPanel data={data} />
          <ScannerBreakdown diag={scanner} />
          <TradesLedger />
        </div>
      </div>
    </div>
  );
}
