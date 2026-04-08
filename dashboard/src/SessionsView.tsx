import { useState } from 'react';
import { usePolling } from './hooks';
import { SourceBanner } from './SourceBanner';
import { shortMarket, kalshiUrl } from './utils';
import type { SessionSummary, Trade } from './types';

function formatDuration(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function formatPnl(cents: number): string {
  const sign = cents >= 0 ? '+' : '';
  return `${sign}${cents}c`;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function sportLabel(market: string): string {
  if (market.startsWith('KXNBA')) return 'NBA';
  if (market.startsWith('KXNHL')) return 'NHL';
  if (market.startsWith('KXNCAAMB')) return 'NCAAB';
  if (market.startsWith('KXMLB')) return 'MLB';
  if (market.startsWith('KXMLS') || market.startsWith('KXSOCCER') || market.startsWith('KXPREMIER') || market.startsWith('KXEPL') || market.startsWith('KXUCL')) return 'Soccer';
  return '';
}

function sportColor(sport: string): string {
  switch (sport) {
    case 'NBA': return '#f59e0b';
    case 'NHL': return '#3b82f6';
    case 'NCAAB': return '#22c55e';
    case 'MLB': return '#ef4444';
    case 'Soccer': return '#8b5cf6';
    default: return '#9ca3af';
  }
}

function getSportBreakdown(trades: Trade[]): Array<{ sport: string; trades: number; pnl: number; wins: number; losses: number }> {
  const map = new Map<string, { trades: number; pnl: number; wins: number; losses: number }>();
  for (const t of trades) {
    const sport = sportLabel(t.market) || 'Other';
    const entry = map.get(sport) ?? { trades: 0, pnl: 0, wins: 0, losses: 0 };
    const pnl = t.kalshiPnlCents ?? t.netPnlCents;
    entry.trades++;
    entry.pnl += pnl;
    if (pnl > 0) entry.wins++;
    if (pnl < 0) entry.losses++;
    map.set(sport, entry);
  }
  return [...map.entries()]
    .map(([sport, data]) => ({ sport, ...data }))
    .sort((a, b) => b.trades - a.trades);
}


function TradeRow({ trade }: { trade: Trade }) {
  const actualPnl = trade.kalshiPnlCents ?? trade.netPnlCents;
  const pnlClass = actualPnl >= 0 ? 'pnl-positive' : 'pnl-negative';
  const hasActual = trade.kalshiPnlCents != null;
  const qty = trade.contracts ?? 1;
  const pnlPerContract = qty > 1 ? Math.round(actualPnl / qty) : null;

  return (
    <tr>
      <td><a href={kalshiUrl(trade.market) ?? '#'} target="_blank" rel="noopener noreferrer">{shortMarket(trade.market)}</a></td>
      <td style={{ color: 'var(--text-muted)', fontSize: 11 }}>{sportLabel(trade.market)}</td>
      <td>{trade.side.toUpperCase()}</td>
      <td style={{ textAlign: 'center' }}>{qty}</td>
      <td>{trade.entryPrice}c</td>
      <td>{trade.exitPrice}c</td>
      <td>
        <div className={pnlClass} style={{ fontWeight: 700 }}>
          {hasActual ? '' : '~'}{formatPnl(actualPnl)}
          {trade.needsManualReconciliation && (
            <span style={{ color: '#ef4444', fontSize: 10, marginLeft: 4 }} title="Kalshi never returned fills — needs manual PnL fix">UNVERIFIED</span>
          )}
        </div>
        {pnlPerContract !== null && (
          <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>{formatPnl(pnlPerContract)}/ct</div>
        )}
        {hasActual && trade.estimatedPnlCents != null && trade.estimatedPnlCents !== actualPnl && (
          <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>est {formatPnl(trade.estimatedPnlCents)}</div>
        )}
      </td>
      <td>{trade.exitType}{trade.cancelRaceFill ? ' ⚡' : ''}</td>
      <td>{Math.round(trade.holdTimeMs / 1000)}s</td>
      <td>{trade.repriceCount}</td>
    </tr>
  );
}

function SessionDetail({ session }: { session: SessionSummary }) {
  const s = session.stats;
  const tb = s.temperatureBreakdown;
  const totalContracts = session.trades.reduce((sum, t) => sum + (t.contracts ?? 1), 0);
  const pnlPerContract = totalContracts > 0 ? Math.round(s.netPnlCents / totalContracts * 10) / 10 : 0;

  return (
    <div className="session-detail">
      <div className="session-stats-grid">
        <div className="stat-box">
          <div className="stat-label">Net P&L</div>
          <div className={`stat-value big ${s.netPnlCents >= 0 ? 'pnl-positive' : 'pnl-negative'}`}>
            {formatPnl(s.netPnlCents)}
          </div>
          <div className="stat-sub">{formatPnl(pnlPerContract)}/ct</div>
        </div>
        <div className="stat-box">
          <div className="stat-label">Trades / Contracts</div>
          <div className="stat-value">{s.totalTrades}t / {totalContracts}ct</div>
          <div className="stat-sub">{s.wins}W / {s.losses}L / {s.breakeven}BE</div>
        </div>
        <div className="stat-box">
          <div className="stat-label">Win Rate</div>
          <div className="stat-value">{(s.winRate * 100).toFixed(0)}%</div>
        </div>
        <div className="stat-box">
          <div className="stat-label">Avg Win / Loss</div>
          <div className="stat-value pnl-positive">{formatPnl(Math.round(s.avgWinCents))}</div>
          <div className="stat-sub pnl-negative">{formatPnl(Math.round(s.avgLossCents))}</div>
        </div>
        <div className="stat-box">
          <div className="stat-label">Avg Hold</div>
          <div className="stat-value">{Math.round(s.avgHoldTimeMs / 1000)}s</div>
        </div>
        <div className="stat-box">
          <div className="stat-label">Best / Worst</div>
          <div className="stat-value pnl-positive">{formatPnl(s.bestTradeCents)}</div>
          <div className="stat-sub pnl-negative">{formatPnl(s.worstTradeCents)}</div>
        </div>
      </div>

      <div className="breakdown-row">
        {(() => {
          const sportBreakdown = getSportBreakdown(session.trades);
          if (sportBreakdown.length === 0) return null;
          return (
            <div className="sport-breakdown">
              <h4>Sport Breakdown</h4>
              <div className="temp-bars">
                {sportBreakdown.map(s => (
                  <div key={s.sport} className="temp-bar-row">
                    <span className="temp-dot" style={{ background: sportColor(s.sport) }} />
                    <span className="temp-name">{s.sport}</span>
                    <span className="temp-stat">{s.trades} trades</span>
                    <span className={`temp-stat ${s.pnl >= 0 ? 'pnl-positive' : 'pnl-negative'}`}>
                      {formatPnl(s.pnl)}
                    </span>
                    <span className="temp-stat">{s.wins}W / {s.losses}L</span>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}
      </div>

      {session.trades.some(t => t.needsManualReconciliation) && (
        <div className="abandoned-section" style={{ borderColor: '#ef4444' }}>
          <h4 style={{ color: '#ef4444' }}>Unverified Trades</h4>
          <div style={{ fontSize: 12, color: '#ef4444' }}>
            {session.trades.filter(t => t.needsManualReconciliation).length} trade(s) could not be reconciled with Kalshi — PnL is estimated, not verified.
          </div>
        </div>
      )}

      {session.abandonedPositions.length > 0 && (
        <div className="abandoned-section">
          <h4>Abandoned Positions</h4>
          {session.abandonedPositions.map((p, i) => (
            <div key={i} className="abandoned-row">
              {shortMarket(p.market)} — {p.side.toUpperCase()} @ {p.entryPrice}c ({p.state})
            </div>
          ))}
        </div>
      )}

      {session.trades.length > 0 && (
        <div className="trades-section">
          <h4>Trades</h4>
          <table className="trades-table">
            <thead>
              <tr>
                <th>Market</th>
                <th>Sport</th>
                <th>Side</th>
                <th style={{ textAlign: 'center' }}>Qty</th>
                <th>Entry</th>
                <th>Exit</th>
                <th>P&L</th>
                <th>Type</th>
                <th>Hold</th>
                <th>Reprices</th>
              </tr>
            </thead>
            <tbody>
              {session.trades.map((t, i) => <TradeRow key={i} trade={t} />)}
            </tbody>
          </table>
        </div>
      )}

      {session.startingBalanceCents > 0 && session.endingBalanceCents !== null && (
        <div className="balance-reconciliation">
          Balance: {session.startingBalanceCents}c → {session.endingBalanceCents}c
          (Kalshi: {formatPnl(session.endingBalanceCents - session.startingBalanceCents)},
          Internal: {formatPnl(s.netPnlCents)})
          {Math.abs((session.endingBalanceCents - session.startingBalanceCents) - s.netPnlCents) > 2 && (
            <span className="drift-warning"> drift!</span>
          )}
        </div>
      )}
    </div>
  );
}

export function SessionsView() {
  const [dataset, setDataset] = useState<'v5' | 'v4' | 'v3' | 'v2' | 'v1' | 'all'>('v5');
  const apiUrl = dataset === 'all' ? '/api/sessions/history' : `/api/sessions/history?dataset=${dataset}`;
  const { data, error, meta } = usePolling<SessionSummary[]>(apiUrl, 30000);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  if (error) return <div className="error">Failed to load sessions: {error}</div>;
  if (!data) return <div className="loading">Loading sessions...</div>;

  const sessions = data.filter(s => s.stats.totalTrades > 0 || s.abandonedPositions.length > 0);
  const totalContracts = sessions.reduce((s, x) => s + x.trades.reduce((s2, t) => s2 + (t.contracts ?? 1), 0), 0);

  return (
    <div className="sessions-view">
      <SourceBanner meta={meta} />
      <div className="sessions-header">
        <h2>Session History</h2>
        <div className="dataset-toggle">
          <button className={dataset === 'v5' ? 'active' : ''} onClick={() => setDataset('v5')}>v5</button>
          <button className={dataset === 'v4' ? 'active' : ''} onClick={() => setDataset('v4')}>v4</button>
          <button className={dataset === 'v3' ? 'active' : ''} onClick={() => setDataset('v3')}>v3</button>
          <button className={dataset === 'v2' ? 'active' : ''} onClick={() => setDataset('v2')}>v2</button>
          <button className={dataset === 'v1' ? 'active' : ''} onClick={() => setDataset('v1')}>v1</button>
          <button className={dataset === 'all' ? 'active' : ''} onClick={() => setDataset('all')}>All</button>
        </div>
      </div>

      <div className="sessions-summary">
        <span>{sessions.length} sessions</span>
        <span>{sessions.reduce((s, x) => s + x.stats.totalTrades, 0)} trades ({totalContracts} contracts)</span>
        <span className={sessions.reduce((s, x) => s + x.stats.netPnlCents, 0) >= 0 ? 'pnl-positive' : 'pnl-negative'}>
          {formatPnl(sessions.reduce((s, x) => s + x.stats.netPnlCents, 0))} {dataset === 'all' ? 'all-time' : dataset}
        </span>
      </div>

      <div className="sessions-list">
        {sessions.map(session => (
          <div key={session.sessionId} className="session-row">
            <div
              className="session-header"
              onClick={() => setExpandedId(expandedId === session.sessionId ? null : session.sessionId)}
            >
              <span className="session-date">{formatTime(session.startedAt)}</span>
              <span className="session-duration">{formatDuration(session.durationMs)}</span>
              <span className="session-trades">
                {session.stats.totalTrades}t ({session.stats.wins}W/{session.stats.losses}L)
              </span>
              <span className={`session-pnl ${(() => {
                const bal = session.endingBalanceCents != null ? session.endingBalanceCents - session.startingBalanceCents : session.stats.netPnlCents;
                return bal >= 0 ? 'pnl-positive' : 'pnl-negative';
              })()}`}>
                {formatPnl(session.endingBalanceCents != null ? session.endingBalanceCents - session.startingBalanceCents : session.stats.netPnlCents)}
              </span>
              <span className="session-wr">{(session.stats.winRate * 100).toFixed(0)}%</span>
              {(() => {
                const wagered = session.trades.reduce((s, t) => s + t.entryPrice * (t.contracts ?? 1), 0);
                const factor = wagered > 0 ? (wagered + session.stats.netPnlCents) / wagered : 0;
                return (
                  <>
                    <span className="session-wagered">
                      ${(wagered / 100).toFixed(2)}w
                    </span>
                    <span className={`session-factor ${factor >= 1 ? 'pnl-positive' : 'pnl-negative'}`}>
                      {factor.toFixed(2)}x
                    </span>
                  </>
                );
              })()}
              <span className="session-balance">
                ${(session.startingBalanceCents / 100).toFixed(2)}
                {session.endingBalanceCents !== null && ` → $${(session.endingBalanceCents / 100).toFixed(2)}`}
              </span>
              <span className="session-est" style={{ color: 'var(--text-muted)', fontSize: 11 }}>
                rec {formatPnl(session.stats.netPnlCents)}
              </span>
              <span className="expand-icon">{expandedId === session.sessionId ? '▼' : '▶'}</span>
            </div>
            {expandedId === session.sessionId && <SessionDetail session={session} />}
          </div>
        ))}
      </div>
    </div>
  );
}
