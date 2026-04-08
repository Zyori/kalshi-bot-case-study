import { useState } from 'react';
import { usePolling } from './hooks';
import { SourceBanner } from './SourceBanner';
import type { SessionSummary } from './types';

/** Trading day resets at 8am America/New_York. */
function getTradingDay(iso: string): string {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(d);

  const year = Number(parts.find((part) => part.type === 'year')?.value ?? '1970');
  const month = Number(parts.find((part) => part.type === 'month')?.value ?? '01');
  const day = Number(parts.find((part) => part.type === 'day')?.value ?? '01');
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '00');

  if (hour >= 8) {
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  const previous = new Date(Date.UTC(year, month - 1, day));
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}

interface DayData {
  date: string;
  pnl: number;
  trades: number;
  wins: number;
  losses: number;
  sessions: number;
}

function aggregateByDay(sessions: SessionSummary[]): Map<string, DayData> {
  const days = new Map<string, DayData>();
  for (const s of sessions) {
    if (s.stats.totalTrades === 0) continue;
    const day = getTradingDay(s.startedAt);
    const existing = days.get(day) ?? { date: day, pnl: 0, trades: 0, wins: 0, losses: 0, sessions: 0 };
    existing.pnl += s.stats.netPnlCents;
    existing.trades += s.stats.totalTrades;
    existing.wins += s.stats.wins;
    existing.losses += s.stats.losses;
    existing.sessions += 1;
    days.set(day, existing);
  }
  return days;
}

function formatPnl(cents: number): string {
  const sign = cents >= 0 ? '+' : '';
  return `${sign}${cents}c`;
}

function getDaysInMonth(year: number, month: number): number {
  return new Date(year, month + 1, 0).getDate();
}

function getFirstDayOfWeek(year: number, month: number): number {
  return new Date(year, month, 1).getDay(); // 0=Sun
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_HEADERS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function CalendarView() {
  const { data, error, meta } = usePolling<SessionSummary[]>('/api/sessions', 30000);
  const now = new Date();
  const [viewYear, setViewYear] = useState(now.getFullYear());
  const [viewMonth, setViewMonth] = useState(now.getMonth());

  if (error) return <div className="error">Failed to load sessions: {error}</div>;
  if (!data) return <div className="loading">Loading...</div>;

  const days = aggregateByDay(data);
  const daysInMonth = getDaysInMonth(viewYear, viewMonth);
  const firstDay = getFirstDayOfWeek(viewYear, viewMonth);

  // Build calendar grid
  const cells: Array<{ day: number | null; data: DayData | null }> = [];
  for (let i = 0; i < firstDay; i++) cells.push({ day: null, data: null });
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    cells.push({ day: d, data: days.get(dateStr) ?? null });
  }

  // Month totals
  let monthPnl = 0, monthTrades = 0, monthWins = 0, monthLosses = 0, tradingDays = 0, greenDays = 0;
  const monthPrefix = `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}`;
  for (const [date, d] of days) {
    if (date.startsWith(monthPrefix)) {
      monthPnl += d.pnl;
      monthTrades += d.trades;
      monthWins += d.wins;
      monthLosses += d.losses;
      tradingDays++;
      if (d.pnl >= 0) greenDays++;
    }
  }

  // All-time totals
  let allPnl = 0, allTrades = 0;
  for (const d of days.values()) {
    allPnl += d.pnl;
    allTrades += d.trades;
  }

  const prevMonth = () => {
    if (viewMonth === 0) { setViewYear(viewYear - 1); setViewMonth(11); }
    else setViewMonth(viewMonth - 1);
  };
  const nextMonth = () => {
    if (viewMonth === 11) { setViewYear(viewYear + 1); setViewMonth(0); }
    else setViewMonth(viewMonth + 1);
  };

  return (
    <div className="calendar-view">
      <SourceBanner meta={meta} />
      <div className="calendar-nav">
        <button onClick={prevMonth}>&lt;</button>
        <h2>{MONTH_NAMES[viewMonth]} {viewYear}</h2>
        <button onClick={nextMonth}>&gt;</button>
      </div>

      <div className="calendar-summary">
        <span className={monthPnl >= 0 ? 'pnl-positive' : 'pnl-negative'} style={{ fontWeight: 700, fontSize: 16 }}>
          {formatPnl(monthPnl)}
        </span>
        <span>{monthTrades} trades</span>
        <span>{tradingDays} days ({greenDays} green / {tradingDays - greenDays} red)</span>
        <span className={allPnl >= 0 ? 'pnl-positive' : 'pnl-negative'}>
          All-time: {formatPnl(allPnl)} / {allTrades}t
        </span>
      </div>

      <div className="calendar-grid">
        {DAY_HEADERS.map(d => (
          <div key={d} className="calendar-header">{d}</div>
        ))}
        {cells.map((cell, i) => (
          <div
            key={i}
            className={`calendar-cell${!cell.day ? ' empty' : ''}${cell.data ? (cell.data.pnl >= 0 ? ' green' : ' red') : ''}`}
          >
            {cell.day && (
              <>
                <span className="calendar-day-num">{cell.day}</span>
                {cell.data ? (
                  <div className="calendar-day-content">
                    <span className="calendar-pnl">{formatPnl(cell.data.pnl)}</span>
                    <span className="calendar-meta">{cell.data.trades}t ({cell.data.wins}W/{cell.data.losses}L)</span>
                  </div>
                ) : (
                  <div className="calendar-day-content empty-day" />
                )}
              </>
            )}
          </div>
        ))}
      </div>

      <div className="calendar-footnote">
        Trading day = 8am–8am ET (late-night games count as previous day)
        <br />
        PnL = reconciled trade sum, not Kalshi balance delta
      </div>
    </div>
  );
}
