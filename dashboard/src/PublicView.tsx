import { usePolling } from './hooks';
import { SourceBanner } from './SourceBanner';
import type { AggregateSummary, LiveData } from './types';

function formatPct(value: number | null | undefined, digits = 1): string {
  if (value == null || Number.isNaN(value)) return '—';
  const pct = value * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(digits)}%`;
}

function formatRatio(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return '—';
  return `${value.toFixed(2)}x`;
}

function clampParticleCount(value: number, min = 3, max = 14): number {
  return Math.max(min, Math.min(max, value));
}

function formatStatus(live: LiveData | null, offline: boolean): { label: string; tone: string } {
  if (offline || !live) return { label: 'Offline', tone: 'danger' };
  if (live.summary.isShuttingDown) return { label: 'Shutting Down', tone: 'warn' };
  if (live.summary.killSwitch) return { label: 'Killed', tone: 'danger' };
  if (live.summary.activeSessions > 0) return { label: 'Trading Live', tone: 'good' };
  return { label: 'Standing By', tone: 'neutral' };
}

function PublicHero({ live, aggregate, offline }: { live: LiveData | null; aggregate: AggregateSummary | null; offline: boolean }) {
  const status = formatStatus(live, offline);
  const todayTrades = live?.summary.dailyTradeCount ?? aggregate?.currentSession?.trades ?? 0;
  const totalTrades = aggregate?.totalTrades ?? 0;
  const winRate = aggregate?.winRate ?? 0;
  const stats = aggregate?.publicStats;
  const liveTodayReturnPct = live && live.summary.startingBalanceCents > 0
    ? live.summary.dailyPnlCents / live.summary.startingBalanceCents
    : null;
  const todayReturnPct = liveTodayReturnPct ?? stats?.currentDayReturnPct ?? null;

  return (
    <section className="public-hero">
      <div className="public-hero-copy">
        <div className={`public-status public-status-${status.tone}`}>{status.label}</div>
        <h2>Lutz Market Engine</h2>
        <p>
          Live sports market making on Kalshi. Public view tracks execution outcomes and activity
          without exposing market selection, sizing, or strategy mechanics.
        </p>
      </div>
      <div className="public-metrics-grid">
        <div className="public-metric-card">
          <span className="label">Today Return</span>
          <span className={`value big ${(todayReturnPct ?? 0) >= 0 ? 'pnl-positive' : 'pnl-negative'}`}>
            {formatPct(todayReturnPct)}
          </span>
          <span className="metric-sub">{todayTrades} trades today</span>
        </div>
        <div className="public-metric-card">
          <span className="label">Return Since Launch</span>
          <span className={`value big ${(stats?.allTimeReturnPct ?? 0) >= 0 ? 'pnl-positive' : 'pnl-negative'}`}>
            {formatPct(stats?.allTimeReturnPct)}
          </span>
          <span className="metric-sub">{totalTrades} all-time trades</span>
        </div>
        <div className="public-metric-card">
          <span className="label">Win Rate</span>
          <span className="value big">{formatPct(winRate, 0)}</span>
          <span className="metric-sub">{aggregate?.winCount ?? 0} wins / {aggregate?.lossCount ?? 0} losses</span>
        </div>
        <div className="public-metric-card">
          <span className="label">Profit Factor</span>
          <span className="value big">{formatRatio(stats?.profitFactor)}</span>
          <span className="metric-sub">gross wins vs gross losses</span>
        </div>
      </div>
    </section>
  );
}

function PerformanceProfile({ aggregate }: { aggregate: AggregateSummary }) {
  const stats = aggregate.publicStats;
  const rows = [
    {
      label: 'Avg Win / Loss',
      value: formatRatio(stats?.avgWinLossRatio),
      note: 'average win size relative to average loss size',
    },
    {
      label: 'Profitable Days',
      value: formatPct(stats?.profitableDayRate, 0),
      note: `${stats?.profitableDays ?? 0} green days out of ${stats?.totalTradingDays ?? 0}`,
    },
    {
      label: 'Avg Hold Time',
      value: `${Math.round((aggregate.avgHoldTimeMs ?? 0) / 1000)}s`,
      note: 'average time in market per completed trade',
    },
  ];

  return (
    <section className="public-section">
      <div className="section-header-row">
        <h2>Performance Profile</h2>
        <span className="section-count">sanitized metrics</span>
      </div>
      <div className="pulse-grid">
        {rows.map((row) => (
          <div key={row.label} className="pulse-card">
            <span className="label">{row.label}</span>
            <span className="value">{row.value}</span>
            <span className="metric-sub">{row.note}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function DailyReturnStrip({ dailyReturnsPct }: { dailyReturnsPct: Record<string, number | null> }) {
  const days = Object.entries(dailyReturnsPct)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-14);
  const maxAbs = Math.max(0.01, ...days.map(([, value]) => Math.abs(value ?? 0)));

  return (
    <section className="public-section">
      <div className="section-header-row">
        <h2>Daily Return</h2>
        <span className="section-count">{days.length} days</span>
      </div>
      <div className="daily-strip">
        {days.map(([day, value]) => {
          const pct = value ?? 0;
          return (
            <div key={day} className="daily-strip-item">
              <div
                className={`daily-strip-bar ${pct >= 0 ? 'daily-strip-bar-pos' : 'daily-strip-bar-neg'}`}
                style={{ height: `${Math.max(10, Math.round((Math.abs(pct) / maxAbs) * 120))}px` }}
                title={`${day}: ${formatPct(value)}`}
              />
              <span className="daily-strip-value">{formatPct(value)}</span>
              <span className="daily-strip-day">{day.slice(5)}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function SportBreakdown({ sports }: { sports: AggregateSummary['sportBreakdown'] }) {
  const rows = Object.entries(sports)
    .map(([sport, data]) => ({ sport, ...data }))
    .sort((a, b) => b.trades - a.trades);

  return (
    <section className="public-section">
      <div className="section-header-row">
        <h2>Sport Breakdown</h2>
        <span className="section-count">{rows.length} sports</span>
      </div>
      <div className="public-breakdown-grid">
        {rows.map((row) => (
          <div key={row.sport} className="public-breakdown-card">
            <div className="public-breakdown-top">
              <span className="public-breakdown-name">{row.sport}</span>
              <span className="public-breakdown-pnl">{formatPct(row.tradeShare, 0)} mix</span>
            </div>
            <div className="public-breakdown-meta">
              <span>{row.trades} trades</span>
              <span>{formatPct(row.winRate, 0)} win rate</span>
              <span>{formatRatio(row.profitFactor)} factor</span>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function CurrentPulse({ live }: { live: LiveData | null }) {
  const pulseRows = [
    { label: 'Engine Status', value: live?.summary.activeSessions ? 'Active' : 'Standing By' },
    { label: 'Active Sessions', value: String(live?.summary.activeSessions ?? 0) },
    { label: 'Live Eligible Markets', value: String(live?.scanner.liveEligible ?? 0) },
    { label: 'Sports Feed Gaps', value: String(live?.scanner.espnUnmatched ?? 0) },
  ];

  return (
    <section className="public-section">
      <div className="section-header-row">
        <h2>Current Pulse</h2>
        <span className="section-count">high-level live status</span>
      </div>
      <div className="pulse-grid">
        {pulseRows.map((row) => (
          <div key={row.label} className="pulse-card">
            <span className="label">{row.label}</span>
            <span className="value">{row.value}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function PublicActivityField({ live, aggregate }: { live: LiveData | null; aggregate: AggregateSummary | null }) {
  const todayTrades = live?.summary.dailyTradeCount ?? aggregate?.currentSession?.trades ?? 0;
  const activeSessions = live?.summary.activeSessions ?? 0;
  const liveEligible = live?.scanner.liveEligible ?? 0;

  const lanes = [
    {
      label: 'Watch',
      note: 'markets entering the field',
      count: clampParticleCount(Math.round(liveEligible / 2) || 3),
      speed: 9,
    },
    {
      label: 'Queue',
      note: 'live opportunities cycling',
      count: clampParticleCount(activeSessions * 2 + 3),
      speed: 7,
    },
    {
      label: 'Close',
      note: 'completed round trips',
      count: clampParticleCount(Math.round(todayTrades / 2) || 3),
      speed: 5,
    },
  ];

  return (
    <section className="public-section">
      <div className="section-header-row">
        <h2>Live Activity Field</h2>
        <span className="section-count">abstracted telemetry</span>
      </div>
      <div className="activity-field">
        {lanes.map((lane, laneIndex) => (
          <div key={lane.label} className="activity-lane">
            <div className="activity-lane-header">
              <span className="activity-lane-label">{lane.label}</span>
              <span className="activity-lane-note">{lane.note}</span>
            </div>
            <div className="activity-track">
              {Array.from({ length: lane.count }).map((_, index) => (
                <span
                  key={`${lane.label}-${index}`}
                  className="activity-particle"
                  style={{
                    animationDuration: `${lane.speed + (index % 4)}s`,
                    animationDelay: `${(index * 0.45) + laneIndex * 0.3}s`,
                    top: `${14 + ((index * 13) % 56)}%`,
                    opacity: 0.35 + ((index % 5) * 0.12),
                  }}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function PublicView() {
  const livePoll = usePolling<LiveData>('/api/live', 4000);
  const aggregatePoll = usePolling<AggregateSummary>('/api/session-summary', 30000);

  const liveOffline = !!(livePoll.error || (livePoll.data && (livePoll.data as any).offline));
  const aggregate = aggregatePoll.data && !(aggregatePoll.data as any).error ? aggregatePoll.data : null;

  if (!aggregate && !livePoll.data) {
    return <div className="loading">Loading public dashboard...</div>;
  }

  return (
    <div className="public-view">
      <SourceBanner meta={livePoll.meta?.source !== 'live' ? livePoll.meta : aggregatePoll.meta} />
      <PublicHero live={livePoll.data} aggregate={aggregate} offline={liveOffline} />
      <PublicActivityField live={livePoll.data} aggregate={aggregate} />
      <CurrentPulse live={livePoll.data} />
      {aggregate && <PerformanceProfile aggregate={aggregate} />}
      {aggregate?.dailyReturnsPct && <DailyReturnStrip dailyReturnsPct={aggregate.dailyReturnsPct} />}
      {aggregate && <SportBreakdown sports={aggregate.sportBreakdown} />}
    </div>
  );
}
