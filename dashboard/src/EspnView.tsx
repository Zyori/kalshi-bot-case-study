import { usePolling } from './hooks';
import { SourceBanner } from './SourceBanner';
import { shortMarket } from './utils';

// --- Types for bot-online mode (proxied through bot API) ---
interface MatchedGame {
  sport: string;
  homeTeam: string;
  awayTeam: string;
  state: 'pre' | 'in' | 'post';
  detail: string;
  homeScore: number;
  awayScore: number;
  clock: string;
  period: number;
  tickers: string[];
}

interface UnmatchedGame {
  sport: string;
  teamStr: string;
  ageMinutes: number;
  tickers: string[];
}

interface BotEspnData {
  matchedGames: MatchedGame[];
  unmatchedGames: UnmatchedGame[];
  totalMatched: number;
  totalUnmatched: number;
}

// --- Types for direct ESPN schedule (bot offline) ---
interface ScheduleGame {
  sport: string;
  homeTeam: string;
  awayTeam: string;
  homeName: string;
  awayName: string;
  state: string;
  detail: string;
  clock: string;
  period: number;
  homeScore: number;
  awayScore: number;
  startTime: string;
}

interface DirectEspnData {
  schedule: ScheduleGame[];
  source: 'direct';
  fetchedAt: number;
}

type EspnData = BotEspnData | DirectEspnData;

function isBotData(data: EspnData): data is BotEspnData {
  return 'matchedGames' in data;
}

function isDirectData(data: EspnData): data is DirectEspnData {
  return 'schedule' in data;
}

/** Estimate game progress 0-1, matching server-side logic */
function estimateProgress(sport: string, period: number, clock: string): number {
  const clockParts = clock.split(':').map(Number);
  const clockSec = (clockParts[0] ?? 0) * 60 + (clockParts[1] ?? 0);

  if (sport === 'nba') {
    const elapsedInPeriod = 720 - clockSec;
    return ((period - 1) * 720 + elapsedInPeriod) / 2880;
  }
  if (sport === 'ncaamb') {
    const elapsedInPeriod = 1200 - clockSec;
    return ((period - 1) * 1200 + elapsedInPeriod) / 2400;
  }
  if (sport === 'nhl') {
    const elapsedInPeriod = 1200 - clockSec;
    return ((period - 1) * 1200 + elapsedInPeriod) / 3600;
  }
  if (sport === 'mlb') {
    return (period - 1) / 9;
  }
  if (sport.startsWith('soccer')) {
    return clockSec / 5400;
  }
  return 0.5;
}

const MIN_PROGRESS: Record<string, number> = {
  nba: 0.70,
  ncaamb: 0.25,
  nhl: 0.65,
  mlb: 0.50,
  'soccer.ucl': 0.25,
  'soccer.epl': 0.25,
  'soccer.mls': 0.25,
  'soccer.friendly': 0.25,
};

const MAX_PROGRESS: Record<string, number> = { nba: 0.89 };
const BLACKOUT_ZONES: Record<string, Array<[number, number]>> = {};

function isEligible(sport: string, state: string, period: number, clock: string): boolean {
  if (state !== 'in') return false;
  const progress = estimateProgress(sport, period, clock);
  const threshold = MIN_PROGRESS[sport] ?? 0.10;
  if (progress < threshold) return false;
  const max = MAX_PROGRESS[sport];
  if (max !== undefined && progress > max) return false;
  const zones = BLACKOUT_ZONES[sport];
  if (zones) {
    for (const [lo, hi] of zones) {
      if (progress >= lo && progress < hi) return false;
    }
  }
  return true;
}

function stateLabel(state: string): string {
  switch (state) {
    case 'pre': return 'Pre-game';
    case 'in': return 'LIVE';
    case 'post': return 'Final';
    default: return state;
  }
}

function stateColor(state: string): string {
  switch (state) {
    case 'pre': return '#3b82f6';
    case 'in': return '#22c55e';
    case 'post': return '#6b7280';
    default: return '#71717a';
  }
}

function sportLabel(sport: string): string {
  switch (sport) {
    case 'nba': return 'NBA';
    case 'nhl': return 'NHL';
    case 'ncaamb': return 'NCAAB';
    case 'mlb': return 'MLB';
    case 'soccer.ucl': return 'UCL';
    case 'soccer.epl': return 'EPL';
    case 'soccer.mls': return 'MLS';
    case 'soccer.friendly': return 'FIFA';
    default: return sport.toUpperCase();
  }
}

function sportEmoji(sport: string): string {
  switch (sport) {
    case 'nba': case 'ncaamb': return '\u{1F3C0}';
    case 'nhl': return '\u{1F3D2}';
    case 'mlb': return '\u{26BE}';
    default: return '\u{26BD}';
  }
}

function isStartingSoon(state: string, detail: string): boolean {
  if (state !== 'pre') return false;
  const m = detail.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return false;
  let h = parseInt(m[1]);
  const min = parseInt(m[2]);
  if (m[3].toUpperCase() === 'PM' && h !== 12) h += 12;
  if (m[3].toUpperCase() === 'AM' && h === 12) h = 0;
  const now = new Date();
  const gameTime = new Date();
  gameTime.setHours(h, min, 0, 0);
  const diffMs = gameTime.getTime() - now.getTime();
  return diffMs > 0 && diffMs <= 2 * 60 * 60 * 1000;
}

function parseStartTime(detail: string): number {
  const m = detail.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return 9999;
  let h = parseInt(m[1]);
  const min = parseInt(m[2]);
  if (m[3].toUpperCase() === 'PM' && h !== 12) h += 12;
  if (m[3].toUpperCase() === 'AM' && h === 12) h = 0;
  return h * 60 + min;
}

// ---- Bot-online game row (with ticker info) ----
function MatchedGameRow({ game, eligible }: { game: MatchedGame; eligible: boolean }) {
  const isLive = game.state === 'in';
  const soon = isStartingSoon(game.state, game.detail);
  return (
    <div className={`espn-game-row ${isLive ? 'espn-live' : ''} ${soon ? 'espn-soon' : ''}`}>
      <span className="espn-sport">{sportLabel(game.sport)}</span>
      <span className="espn-teams">
        {game.awayTeam} @ {game.homeTeam}
      </span>
      {game.state !== 'pre' && (
        <span className="espn-score">
          {game.awayScore} - {game.homeScore}
        </span>
      )}
      <span className="espn-status" style={{ color: stateColor(game.state) }}>
        {isLive ? game.detail : game.state === 'pre' ? game.detail.replace(/^.*at /, '') : stateLabel(game.state)}
      </span>
      <span className="espn-ticker-count" title={game.tickers.map(t => shortMarket(t)).join('\n')}>
        {game.tickers.length} mkts
      </span>
      {eligible && <span className="espn-eligible-badge" title="Eligible for trading">&#10003;</span>}
    </div>
  );
}

function UnmatchedGameRow({ game }: { game: UnmatchedGame }) {
  return (
    <div className="espn-game-row espn-unmatched-row">
      <span className="espn-sport">{sportLabel(game.sport)}</span>
      <span className="espn-teams espn-teams-unknown">{game.teamStr}</span>
      <span className="espn-score" />
      <span className="espn-status" style={{ color: '#f59e0b' }}>No match</span>
      <span className="espn-ticker-count" title={game.tickers.map(t => shortMarket(t)).join('\n')}>
        {game.tickers.length} mkts
      </span>
    </div>
  );
}

// ---- Direct schedule game row (bot offline) ----
function ScheduleGameRow({ game }: { game: ScheduleGame }) {
  const isLive = game.state === 'in';
  const soon = isStartingSoon(game.state, game.detail);
  const eligible = isEligible(game.sport, game.state, game.period, game.clock);
  const progress = isLive ? estimateProgress(game.sport, game.period, game.clock) : 0;
  const minProg = MIN_PROGRESS[game.sport] ?? 0.10;

  return (
    <div className={`espn-game-row ${isLive ? 'espn-live' : ''} ${soon ? 'espn-soon' : ''}`}>
      <span className="espn-sport">{sportEmoji(game.sport)} {sportLabel(game.sport)}</span>
      <span className="espn-teams">
        <span className="espn-team-name">{game.awayName}</span>
        {' @ '}
        <span className="espn-team-name">{game.homeName}</span>
      </span>
      {game.state !== 'pre' && (
        <span className="espn-score">
          {game.awayScore} - {game.homeScore}
        </span>
      )}
      <span className="espn-status" style={{ color: stateColor(game.state) }}>
        {isLive ? game.detail : game.state === 'pre' ? game.detail.replace(/^.*at /, '') : stateLabel(game.state)}
      </span>
      {isLive && (
        <span className="espn-progress" title={`Progress: ${(progress * 100).toFixed(0)}% (need ${(minProg * 100).toFixed(0)}%)`}>
          {(progress * 100).toFixed(0)}%
        </span>
      )}
      {eligible && <span className="espn-eligible-badge" title={`Eligible: past ${(minProg * 100).toFixed(0)}% min progress`}>&#10003;</span>}
    </div>
  );
}

// ---- Bot-online view ----
function BotOnlineView({ data }: { data: BotEspnData }) {
  const sortByTime = (a: MatchedGame, b: MatchedGame) => {
    const sportCmp = a.sport.localeCompare(b.sport);
    if (sportCmp !== 0) return sportCmp;
    if (a.state === 'pre' && b.state === 'pre') {
      return parseStartTime(a.detail) - parseStartTime(b.detail);
    }
    if (a.state === 'in' && b.state === 'in') {
      return estimateProgress(b.sport, b.period, b.clock) - estimateProgress(a.sport, a.period, a.clock);
    }
    return 0;
  };

  const liveGames = data.matchedGames.filter(g => g.state === 'in').sort(sortByTime);
  const preGames = data.matchedGames.filter(g => g.state === 'pre').sort(sortByTime);
  const postGames = data.matchedGames.filter(g => g.state === 'post').sort(sortByTime);

  const eligibleGames = liveGames.filter(g => isEligible(g.sport, g.state, g.period, g.clock));
  const eligibleTickers = eligibleGames.reduce((sum, g) => sum + g.tickers.length, 0);

  return (
    <>
      <div className="espn-summary">
        <div className="status-item">
          <span className="label">Matched</span>
          <span className="value">{data.totalMatched} tickers / {data.matchedGames.length} games</span>
        </div>
        <div className="status-item">
          <span className="label">Live</span>
          <span className="value" style={{ color: '#22c55e' }}>{eligibleTickers} tickers / {eligibleGames.length} games</span>
        </div>
        <div className="status-item">
          <span className="label">Unmatched</span>
          <span className="value" style={{ color: data.totalUnmatched > 0 ? '#f59e0b' : 'inherit' }}>
            {data.totalUnmatched} tickers / {data.unmatchedGames.length} games
          </span>
        </div>
      </div>

      {liveGames.length > 0 && (
        <div className="espn-section">
          <h2>Live <span className="section-count" style={{ color: '#22c55e' }}>({liveGames.length})</span></h2>
          <div className="espn-game-list">
            {liveGames.map(g => <MatchedGameRow key={`${g.sport}:${g.homeTeam}-${g.awayTeam}`} game={g} eligible={isEligible(g.sport, g.state, g.period, g.clock)} />)}
          </div>
        </div>
      )}

      {preGames.length > 0 && (
        <div className="espn-section">
          <h2>Upcoming <span className="section-count">({preGames.length})</span></h2>
          <div className="espn-game-list">
            {preGames.map(g => <MatchedGameRow key={`${g.sport}:${g.homeTeam}-${g.awayTeam}`} game={g} eligible={false} />)}
          </div>
        </div>
      )}

      {postGames.length > 0 && (
        <div className="espn-section">
          <h2>Finished <span className="section-count">({postGames.length})</span></h2>
          <div className="espn-game-list">
            {postGames.map(g => <MatchedGameRow key={`${g.sport}:${g.homeTeam}-${g.awayTeam}`} game={g} eligible={false} />)}
          </div>
        </div>
      )}

      {data.unmatchedGames.length > 0 && (
        <div className="espn-section">
          <h2 style={{ color: '#f59e0b' }}>Unmatched <span className="section-count">({data.unmatchedGames.length})</span></h2>
          <p className="espn-help">These Kalshi markets couldn't be matched to an ESPN game. They won't be traded.</p>
          <div className="espn-game-list">
            {data.unmatchedGames.map(g => <UnmatchedGameRow key={`${g.sport}:${g.teamStr}`} game={g} />)}
          </div>
        </div>
      )}
    </>
  );
}

// ---- Direct schedule view (bot offline) ----
function DirectScheduleView({ data }: { data: DirectEspnData }) {
  const games = data.schedule;
  const fetchedAt = new Date(data.fetchedAt);
  const ageMin = Math.round((Date.now() - data.fetchedAt) / 60_000);

  const sortGames = (a: ScheduleGame, b: ScheduleGame) => {
    const sportCmp = a.sport.localeCompare(b.sport);
    if (sportCmp !== 0) return sportCmp;
    if (a.state === 'pre' && b.state === 'pre') {
      return parseStartTime(a.detail) - parseStartTime(b.detail);
    }
    if (a.state === 'in' && b.state === 'in') {
      return estimateProgress(b.sport, b.period, b.clock) - estimateProgress(a.sport, a.period, a.clock);
    }
    return 0;
  };

  const liveGames = games.filter(g => g.state === 'in').sort(sortGames);
  const preGames = games.filter(g => g.state === 'pre').sort(sortGames);
  const postGames = games.filter(g => g.state === 'post').sort(sortGames);

  const eligibleCount = liveGames.filter(g => isEligible(g.sport, g.state, g.period, g.clock)).length;

  // Count by sport
  const sportCounts: Record<string, number> = {};
  for (const g of games) {
    if (g.state !== 'post') {
      sportCounts[g.sport] = (sportCounts[g.sport] ?? 0) + 1;
    }
  }

  return (
    <>
      <div className="espn-summary">
        <div className="status-item">
          <span className="label">Source</span>
          <span className="value">ESPN Direct <span className="param-note">(bot offline)</span></span>
        </div>
        <div className="status-item">
          <span className="label">Updated</span>
          <span className="value">{ageMin < 60 ? `${ageMin}m ago` : fetchedAt.toLocaleTimeString()}</span>
        </div>
        <div className="status-item">
          <span className="label">Today</span>
          <span className="value">
            {Object.entries(sportCounts).map(([s, n]) => `${sportLabel(s)}: ${n}`).join(' / ')}
          </span>
        </div>
        {liveGames.length > 0 && (
          <div className="status-item">
            <span className="label">Live</span>
            <span className="value" style={{ color: '#22c55e' }}>{liveGames.length} games ({eligibleCount} eligible)</span>
          </div>
        )}
      </div>

      {liveGames.length > 0 && (
        <div className="espn-section">
          <h2>Live <span className="section-count" style={{ color: '#22c55e' }}>({liveGames.length})</span></h2>
          <div className="espn-game-list">
            {liveGames.map(g => <ScheduleGameRow key={`${g.sport}:${g.homeTeam}-${g.awayTeam}`} game={g} />)}
          </div>
        </div>
      )}

      {preGames.length > 0 && (
        <div className="espn-section">
          <h2>Upcoming <span className="section-count">({preGames.length})</span></h2>
          <div className="espn-game-list">
            {preGames.map(g => <ScheduleGameRow key={`${g.sport}:${g.homeTeam}-${g.awayTeam}`} game={g} />)}
          </div>
        </div>
      )}

      {postGames.length > 0 && (
        <div className="espn-section">
          <h2>Finished <span className="section-count">({postGames.length})</span></h2>
          <div className="espn-game-list">
            {postGames.map(g => <ScheduleGameRow key={`${g.sport}:${g.homeTeam}-${g.awayTeam}`} game={g} />)}
          </div>
        </div>
      )}

      {games.length === 0 && (
        <div className="espn-section">
          <p className="espn-help">No games scheduled for today across tracked sports.</p>
        </div>
      )}
    </>
  );
}

// ---- Main ESPN view ----
export function EspnView() {
  const { data, error, meta } = usePolling<EspnData>('/api/espn', 30_000);

  if (error) {
    return <div className="offline-banner"><h2>ESPN</h2><p className="error-detail">Cannot load data: {String(error)}</p></div>;
  }
  if (!data) return <div className="loading">Loading ESPN data...</div>;

  return (
    <div className="espn-view">
      <SourceBanner meta={meta} />
      {isBotData(data) && <BotOnlineView data={data} />}
      {isDirectData(data) && <DirectScheduleView data={data} />}
    </div>
  );
}
