/**
 * ESPN Game Clock — polls ESPN's free scoreboard API to get real game status.
 * Kalshi's closeTime/expirationTime don't reflect actual game end,
 * so we use ESPN as the source of truth for game clock data.
 *
 * Matching strategy (in order):
 * 1. Exact split match — try all 2-5 char splits of the Kalshi team string
 * 2. Substring fuzzy match — check if any ESPN team abbreviation appears as a
 *    substring of the Kalshi team string (handles NCAAB's 350+ teams)
 * 3. Cache — successful ticker→game mappings are remembered for the session
 */

import { Logger } from 'pino';

export type Sport = 'nba' | 'nhl' | 'ncaamb' | 'mlb' | 'soccer.ucl' | 'soccer.epl' | 'soccer.mls' | 'soccer.friendly';

export interface GameStatus {
  state: 'pre' | 'in' | 'post';  // scheduled, in-progress, final
  clock: string;                   // "4:32" display clock
  period: number;                  // quarter/period number
  detail: string;                  // "4th 4:32" human-readable
  secondsRemaining: number | null; // estimated seconds left in game (null if unknown)
  homeTeam: string;
  awayTeam: string;
  homeScore: number;
  awayScore: number;
}

const ESPN_ENDPOINTS: Record<Sport, string> = {
  nba: 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard',
  nhl: 'https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard',
  ncaamb: 'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard',
  mlb: 'https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/scoreboard',
  'soccer.ucl': 'https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.champions/scoreboard',
  'soccer.epl': 'https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard',
  'soccer.mls': 'https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/scoreboard',
  'soccer.friendly': 'https://site.api.espn.com/apis/site/v2/sports/soccer/fifa.friendly/scoreboard',
};

/** ESPN odds endpoints — returns opening and current total lines from DraftKings */
const ESPN_ODDS_ENDPOINTS: Partial<Record<Sport, string>> = {
  nba: 'https://site.web.api.espn.com/apis/v3/sports/basketball/nba/odds',
  nhl: 'https://site.web.api.espn.com/apis/v3/sports/hockey/nhl/odds',
  mlb: 'https://site.web.api.espn.com/apis/v3/sports/baseball/mlb/odds',
};

// ESPN abbreviation → Kalshi abbreviation (only where they differ)
const ESPN_TO_KALSHI_BASE: Record<string, string> = {
  // NBA
  'GS': 'GSW',
  'UTAH': 'UTA',
  'NO': 'NOP',
  'NY': 'NYK',
  'SA': 'SAS',
  'WSH': 'WAS',
  // NHL (non-conflicting)
  'VGK': 'VGK',
  'SJ': 'SJS',
  'NJ': 'NJD',
  'CBJ': 'CBJ',
};

// Sport-specific overrides for abbreviations that differ across sports
const ESPN_TO_KALSHI_SPORT: Partial<Record<Sport, Record<string, string>>> = {
  nhl: { 'TB': 'TBL', 'LA': 'LAK' },
  mlb: { 'TB': 'TBR', 'KC': 'KCR', 'SF': 'SFG', 'SD': 'SDP', 'CWS': 'CHW', 'WSH': 'WAS' },
};

// Kalshi abbreviation → ESPN abbreviation for soccer teams.
// Soccer uses totally different abbreviations between Kalshi and ESPN.
// This is checked as a fallback when substring matching fails.
const KALSHI_TO_ESPN_SOCCER: Record<string, string> = {
  // EPL
  'BRI': 'BHA',   // Brighton
  'LFC': 'LIV',   // Liverpool
  'MNC': 'MCI',   // Man City (ESPN sometimes uses MNC too, but alias to be safe)
  'MNU': 'MUN',   // Man United
  'AVL': 'AVL',   // Aston Villa
  'WHU': 'WHU',   // West Ham
  'NEW': 'NEW',   // Newcastle
  'WOL': 'WOL',   // Wolves
  'NFO': 'NOT',   // Nottingham Forest
  'LEI': 'LEI',   // Leicester
  'SOU': 'SOU',   // Southampton
  'IPS': 'IPS',   // Ipswich
  'EVE': 'EVE',   // Everton
  'FUL': 'FUL',   // Fulham
  'CHE': 'CHE',   // Chelsea
  'TOT': 'TOT',   // Tottenham
  'ARS': 'ARS',   // Arsenal
  'BUR': 'BUR',   // Burnley / Bournemouth
  'CRY': 'CRY',   // Crystal Palace
  'BRE': 'BRE',   // Brentford
  'LEE': 'LEE',   // Leeds
  // UCL / general
  'BAR': 'BAR',   // Barcelona
  'RMA': 'RMA',   // Real Madrid
  'BAY': 'BAY',   // Bayern Munich
  'PSG': 'PSG',   // PSG
  'JUV': 'JUV',   // Juventus
  'INT': 'INT',   // Inter Milan
  'ATM': 'ATM',   // Atletico Madrid
  'DOR': 'DOR',   // Dortmund
};

function espnToKalshi(espnAbbr: string, sport: Sport): string {
  return ESPN_TO_KALSHI_SPORT[sport]?.[espnAbbr] ?? ESPN_TO_KALSHI_BASE[espnAbbr] ?? espnAbbr;
}

/** Detect if MLB game is in bottom half of inning from ESPN detail string */
function isBottomHalf(detail: string): boolean {
  return /\bBot\b/i.test(detail) || /\bBottom\b/i.test(detail);
}

/** Estimate total seconds remaining in a game based on sport, period, and clock */
function estimateSecondsRemaining(sport: Sport, period: number, displayClock: string, state: string, detail = ''): number | null {
  if (state === 'post') return 0;
  if (state === 'pre') return null;

  const clockSeconds = parseClockToSeconds(displayClock);
  if (clockSeconds === null) return null;

  if (sport === 'nba' || sport === 'ncaamb') {
    if (sport === 'nba') {
      const totalQuarters = 4;
      const quarterSeconds = 12 * 60;
      const remainingQuarters = Math.max(0, totalQuarters - period);
      return clockSeconds + remainingQuarters * quarterSeconds;
    } else {
      const totalHalves = 2;
      const halfSeconds = 20 * 60;
      const remainingHalves = Math.max(0, totalHalves - period);
      return clockSeconds + remainingHalves * halfSeconds;
    }
  } else if (sport === 'nhl') {
    const totalPeriods = 3;
    const periodSeconds = 20 * 60;
    const remainingPeriods = Math.max(0, totalPeriods - period);
    return clockSeconds + remainingPeriods * periodSeconds;
  } else if (sport === 'mlb') {
    const totalHalfInnings = 18;
    const halfInning = (period - 1) * 2 + (isBottomHalf(detail) ? 1 : 0);
    const halfInningsRemaining = Math.max(0, totalHalfInnings - halfInning - 1);
    const avgHalfInningSeconds = 20 * 60; // ~20 min per half-inning
    return halfInningsRemaining * avgHalfInningSeconds + (10 * 60);
  } else if (sport.startsWith('soccer')) {
    const totalGameSeconds = 90 * 60;
    return Math.max(0, totalGameSeconds - clockSeconds);
  }

  return null;
}

/** Parse display clock into total seconds. Handles "MM:SS", "M:SS", and soccer formats */
function parseClockToSeconds(displayClock: string): number | null {
  // Soccer formats: "64'", "90+3'", "45'+6'" (ESPN uses this stoppage time format)
  const soccerMatch = displayClock.match(/^(\d+)'?\+(\d+)'?$/) ?? displayClock.match(/^(\d+)'$/);
  if (soccerMatch) {
    const base = parseInt(soccerMatch[1], 10);
    const added = soccerMatch[2] ? parseInt(soccerMatch[2], 10) : 0;
    return (base + added) * 60;
  }
  // Standard MM:SS or M:SS format
  const parts = displayClock.split(':');
  if (parts.length !== 2) return null;
  const minutes = parseInt(parts[0], 10);
  const seconds = parseInt(parts[1], 10);
  if (isNaN(minutes) || isNaN(seconds)) return null;
  return minutes * 60 + seconds;
}

/** Estimate what fraction of the game has been completed (0.0 = not started, 1.0 = finished) */
export function estimateGameProgress(sport: Sport, period: number, displayClock: string, state: string, detail = ''): number {
  if (state === 'post') return 1.0;
  if (state === 'pre') return 0.0;

  const clockSeconds = parseClockToSeconds(displayClock);
  if (clockSeconds === null) return 0.0;

  if (sport === 'nba') {
    const totalSeconds = 4 * 12 * 60;
    const quarterSeconds = 12 * 60;
    const elapsed = (period - 1) * quarterSeconds + (quarterSeconds - clockSeconds);
    return Math.min(1.0, Math.max(0.0, elapsed / totalSeconds));
  } else if (sport === 'ncaamb') {
    const totalSeconds = 2 * 20 * 60;
    const halfSeconds = 20 * 60;
    const elapsed = (period - 1) * halfSeconds + (halfSeconds - clockSeconds);
    return Math.min(1.0, Math.max(0.0, elapsed / totalSeconds));
  } else if (sport === 'nhl') {
    const totalSeconds = 3 * 20 * 60;
    const periodSeconds = 20 * 60;
    const elapsed = (period - 1) * periodSeconds + (periodSeconds - clockSeconds);
    return Math.min(1.0, Math.max(0.0, elapsed / totalSeconds));
  } else if (sport === 'mlb') {
    // Use half-innings for accurate progress: 18 half-innings in a 9-inning game
    // Top 9th = 16/18 = 88.9%, Bot 9th = 17/18 = 94.4%
    const totalHalfInnings = 18;
    const halfInning = (period - 1) * 2 + (isBottomHalf(detail) ? 1 : 0);
    return Math.min(1.0, Math.max(0.0, halfInning / totalHalfInnings));
  } else if (sport.startsWith('soccer')) {
    const totalSeconds = 2 * 45 * 60;
    return Math.min(1.0, Math.max(0.0, clockSeconds / totalSeconds));
  }

  return 0.0;
}

/** Minimum game progress required before we enter, by sport */
export const MIN_GAME_PROGRESS: Record<Sport, number> = {
  nba: 0.70,          // V4 data: 70-89% = +756c/185t (+4.1c/trade), <70% = -1153c/189t. Confound-checked.
  ncaamb: 0.25,       // already profitable at +5.2c/trade, only 53 trades — don't overtune
  nhl: 0.65,          // V4 data: <65% = -442c, 65-89% YES = +348c. Floor stays, YES-only filter added.
  mlb: 0.50,          // top of 5th inning — blowouts (diff>=5) are the only MLB entries, safe by this point
  'soccer.ucl': 0.25,   // skip first ~22min — lines settling, low-scoring sport
  'soccer.epl': 0.25,
  'soccer.mls': 0.25,
  'soccer.friendly': 0.25,
};

/** Maximum game progress — block entries in the final stretch.
 *  Data: >90% progress is 82% WR but -656c net across 94 trades.
 *  Wins avg +17c, losses avg -116c — asymmetric risk near resolution. */
export const MAX_GAME_PROGRESS: Partial<Record<Sport, number>> = {
  nba: 0.89,
  nhl: 0.89,
  // MLB: no late-inning gate — score diff >= 5 filter in MlbSportFilter is the real guard
  // Inning 8-9 at diff>=5 was +96c/6t/0SL; the gate was blocking profitable blowout entries
  ncaamb: 0.89,
};

/** Blackout zones — progress ranges where entries are blocked.
 *  NBA blackout removed: floor is now 0.70, which is above the old 0.50-0.65 zone. */
const BLACKOUT_ZONES: Partial<Record<Sport, Array<[number, number]>>> = {
  // NBA: no longer needed — floor raised to 0.70
};

/** Check if a game progress value falls in a blackout zone or exceeds max progress */
function isProgressBlocked(sport: Sport, progress: number): string | null {
  const maxProgress = MAX_GAME_PROGRESS[sport];
  if (maxProgress !== undefined && progress > maxProgress) {
    return `too_late(${(progress * 100).toFixed(0)}%,max_${(maxProgress * 100).toFixed(0)}%)`;
  }
  const zones = BLACKOUT_ZONES[sport];
  if (zones) {
    for (const [lo, hi] of zones) {
      if (progress >= lo && progress < hi) {
        return `blackout_zone(${(progress * 100).toFixed(0)}%,blocked_${(lo * 100).toFixed(0)}-${(hi * 100).toFixed(0)}%)`;
      }
    }
  }
  return null;
}

export class EspnGameClock {
  private cache = new Map<Sport, { games: Map<string, GameStatus>; fetchedAt: number }>();
  private readonly cacheTtlMs: number;
  private readonly logger: Logger;

  /** Session-level cache: ticker → game key (survives scoreboard refreshes) */
  private tickerMatchCache = new Map<string, string>();

  /** Tickers we've tried and failed to match — avoids re-logging */
  private unmatchedTickers = new Map<string, { sport: Sport; teamStr: string; firstSeen: number }>();

  /** Opening total lines from ESPN odds — keyed by sorted team pair (e.g. "ATL-BOS").
   *  Fetched once per sport per session, cached for the day. */
  private openingTotals = new Map<string, number>();
  private oddsFetchedSports = new Set<Sport>();

  constructor(logger: Logger, cacheTtlMs: number = 15_000) {
    this.logger = logger.child({ component: 'espn-clock' });
    this.cacheTtlMs = cacheTtlMs;
  }

  /**
   * Detect sport from Kalshi ticker.
   * KXNBA... → nba, KXNHL... → nhl, KXNCAAMB... → ncaamb
   */
  static detectSport(ticker: string): Sport | null {
    if (ticker.startsWith('KXNBA')) return 'nba';
    if (ticker.startsWith('KXNHL')) return 'nhl';
    if (ticker.startsWith('KXNCAAMB') || ticker.startsWith('KXNCAABB')) return 'ncaamb';
    if (ticker.startsWith('KXMLB')) return 'mlb';
    if (ticker.startsWith('KXUCL')) return 'soccer.ucl';
    if (ticker.startsWith('KXPREMIERLEAGUE') || ticker.startsWith('KXEPL')) return 'soccer.epl';
    if (ticker.startsWith('KXMLS')) return 'soccer.mls';
    if (ticker.startsWith('KXINTLFRIENDLY')) return 'soccer.friendly';
    if (ticker.startsWith('KXSOCCER')) return 'soccer.ucl'; // generic soccer → try UCL first
    return null;
  }

  /**
   * Extract the team string from a Kalshi ticker (before splitting).
   * e.g. "KXNBATOTAL-26MAR18TORCHI-247" → "TORCHI"
   */
  static extractTeamString(ticker: string): string | null {
    const parts = ticker.split('-');
    if (parts.length < 2) return null;
    const dateTeams = parts[1];
    const match = dateTeams.match(/^\d+[A-Z]{3}\d+(.+)$/);
    return match?.[1] ?? null;
  }

  /**
   * Generate all possible team pair splits from a concatenated string.
   * Returns array of [team1, team2] where each is 2-5 chars.
   */
  static allTeamSplits(pair: string): [string, string][] {
    const splits: [string, string][] = [];
    for (let i = 2; i <= pair.length - 2; i++) {
      const t1 = pair.slice(0, i);
      const t2 = pair.slice(i);
      if (t1.length >= 2 && t1.length <= 5 && t2.length >= 2 && t2.length <= 5) {
        splits.push([t1, t2]);
      }
    }
    return splits;
  }

  /** Parse ESPN scoreboard response events into the games map */
  private parseEvents(events: any[], sport: Sport, games: Map<string, GameStatus>): void {
    for (const event of events) {
      const comp = event.competitions?.[0];
      if (!comp) continue;

      const status = comp.status;
      const state = status?.type?.state as 'pre' | 'in' | 'post';
      const displayClock = status?.displayClock ?? '0:00';
      const period = status?.period ?? 0;

      const competitors = comp.competitors ?? [];
      if (competitors.length < 2) continue;

      const homeComp = competitors.find((c: any) => c.homeAway === 'home');
      const awayComp = competitors.find((c: any) => c.homeAway === 'away');
      if (!homeComp || !awayComp) continue;

      const homeEspn = homeComp.team.abbreviation;
      const awayEspn = awayComp.team.abbreviation;
      const homeKalshi = espnToKalshi(homeEspn, sport);
      const awayKalshi = espnToKalshi(awayEspn, sport);

      const gameStatus: GameStatus = {
        state,
        clock: displayClock,
        period,
        detail: status?.type?.shortDetail ?? status?.type?.detail ?? '',
        secondsRemaining: estimateSecondsRemaining(sport, period, displayClock, state, status?.type?.shortDetail ?? ''),
        homeTeam: homeKalshi,
        awayTeam: awayKalshi,
        homeScore: parseInt(homeComp.score ?? '0', 10),
        awayScore: parseInt(awayComp.score ?? '0', 10),
      };

      // Index by sorted pair key for exact match
      const key = [homeKalshi, awayKalshi].sort().join('-');
      games.set(key, gameStatus);
      // Also index individually for fuzzy/substring matching
      games.set(homeKalshi, gameStatus);
      games.set(awayKalshi, gameStatus);
      // Also index by ESPN abbreviations (before Kalshi conversion)
      // so substring matching can find them
      if (homeEspn !== homeKalshi) games.set(homeEspn, gameStatus);
      if (awayEspn !== awayKalshi) games.set(awayEspn, gameStatus);
    }
  }

  /** Fetch scoreboard for a sport, with caching.
   *  ESPN's default scoreboard often shows yesterday's completed games.
   *  We fetch both the default AND today's date-specific scoreboard to
   *  ensure we see upcoming games that haven't started yet. */
  private async fetchScoreboard(sport: Sport): Promise<Map<string, GameStatus>> {
    const cached = this.cache.get(sport);
    if (cached && Date.now() - cached.fetchedAt < this.cacheTtlMs) {
      return cached.games;
    }

    const games = new Map<string, GameStatus>();
    const endpoint = ESPN_ENDPOINTS[sport];

    // Today's date in YYYYMMDD format for ESPN's dates parameter
    const now = new Date();
    const todayStr = now.getFullYear().toString() +
      (now.getMonth() + 1).toString().padStart(2, '0') +
      now.getDate().toString().padStart(2, '0');

    try {
      // Fetch both default scoreboard and today's date in parallel
      const [defaultResp, todayResp] = await Promise.all([
        fetch(endpoint, { signal: AbortSignal.timeout(5_000) }),
        fetch(`${endpoint}?dates=${todayStr}`, { signal: AbortSignal.timeout(5_000) }),
      ]);

      if (defaultResp.ok) {
        const data = await defaultResp.json() as any;
        this.parseEvents(data.events ?? [], sport, games);
      } else {
        this.logger.warn({ sport, status: defaultResp.status }, 'ESPN API error (default)');
      }

      if (todayResp.ok) {
        const data = await todayResp.json() as any;
        this.parseEvents(data.events ?? [], sport, games);
      } else {
        this.logger.warn({ sport, status: todayResp.status }, 'ESPN API error (today)');
      }

      if (games.size === 0 && cached) {
        return cached.games;
      }

      this.cache.set(sport, { games, fetchedAt: Date.now() });
    } catch (err) {
      this.logger.warn({ err, sport }, 'ESPN fetch failed');
      return cached?.games ?? games;
    }

    return games;
  }

  /**
   * Core matching logic — shared by async and sync paths.
   * Takes a pre-fetched games map and runs the 3-tier matching strategy.
   */
  private matchTicker(ticker: string, sport: Sport, teamStr: string, games: Map<string, GameStatus>): GameStatus | null {
    // 1. Check session cache first
    const cachedKey = this.tickerMatchCache.get(ticker);
    if (cachedKey) {
      const cached = games.get(cachedKey);
      if (cached) return cached;
      // Cache entry stale (game ended / removed from scoreboard), clear it
      this.tickerMatchCache.delete(ticker);
    }

    // 2. Exact split match — try all possible team pair splits
    const splits = EspnGameClock.allTeamSplits(teamStr);
    for (const [t1, t2] of splits) {
      const key = [t1, t2].sort().join('-');
      const byKey = games.get(key);
      if (byKey) {
        this.tickerMatchCache.set(ticker, key);
        this.unmatchedTickers.delete(ticker);
        return byKey;
      }

      // Try individual team lookups
      const g1 = games.get(t1);
      if (g1) {
        this.tickerMatchCache.set(ticker, t1);
        this.unmatchedTickers.delete(ticker);
        return g1;
      }
      const g2 = games.get(t2);
      if (g2) {
        this.tickerMatchCache.set(ticker, t2);
        this.unmatchedTickers.delete(ticker);
        return g2;
      }
    }

    // 3. Substring fuzzy match — check if any ESPN team abbrev appears within
    //    the Kalshi team string. This handles NCAAB where abbreviations are
    //    unpredictable (e.g. teamStr "SHSUUNM" contains ESPN's "SHSU" and "UNM").
    //    Only match abbreviations with 3+ characters to avoid false positives
    //    (e.g. "UK" matching inside "DUKE", "NO" matching inside "CONNOR").
    //    2-char abbreviations must match via exact split (step 2) instead.
    const teamStrUpper = teamStr.toUpperCase();
    let bestMatch: { game: GameStatus; key: string; matchLen: number } | null = null;
    for (const [key, game] of games) {
      if (key.includes('-')) continue;
      if (key.length < 3) continue; // Skip 2-char abbrevs — too many false positives
      if (teamStrUpper.includes(key.toUpperCase())) {
        if (!bestMatch || key.length > bestMatch.matchLen) {
          bestMatch = { game, key, matchLen: key.length };
        }
      }
    }
    if (bestMatch) {
      this.tickerMatchCache.set(ticker, bestMatch.key);
      this.unmatchedTickers.delete(ticker);
      this.logger.debug({ ticker, matchedKey: bestMatch.key, teamStr }, 'Fuzzy ESPN match');
      return bestMatch.game;
    }

    // 4. Soccer alias match — Kalshi uses completely different abbreviations
    //    for soccer teams (e.g. BRI for Brighton vs ESPN's BHA, LFC vs LIV).
    //    Try converting Kalshi abbreviations to ESPN equivalents.
    if (sport.startsWith('soccer')) {
      const splits2 = EspnGameClock.allTeamSplits(teamStr);
      for (const [t1, t2] of splits2) {
        const espn1 = KALSHI_TO_ESPN_SOCCER[t1];
        const espn2 = KALSHI_TO_ESPN_SOCCER[t2];
        if (espn1) {
          const g = games.get(espn1);
          if (g) {
            this.tickerMatchCache.set(ticker, espn1);
            this.unmatchedTickers.delete(ticker);
            this.logger.debug({ ticker, kalshiTeam: t1, espnTeam: espn1, teamStr }, 'Soccer alias ESPN match');
            return g;
          }
        }
        if (espn2) {
          const g = games.get(espn2);
          if (g) {
            this.tickerMatchCache.set(ticker, espn2);
            this.unmatchedTickers.delete(ticker);
            this.logger.debug({ ticker, kalshiTeam: t2, espnTeam: espn2, teamStr }, 'Soccer alias ESPN match');
            return g;
          }
        }
      }
    }

    // 5. No match — track for dashboard visibility
    if (!this.unmatchedTickers.has(ticker)) {
      this.unmatchedTickers.set(ticker, { sport, teamStr, firstSeen: Date.now() });
      this.logger.warn({ ticker, sport, teamStr, availableTeams: [...games.keys()].filter(k => !k.includes('-')).join(',') }, 'No ESPN match found for ticker');
    }

    return null;
  }

  /**
   * Get game status for a Kalshi market ticker (async — fetches from ESPN if cache is cold).
   */
  async getGameStatus(ticker: string): Promise<GameStatus | null> {
    const sport = EspnGameClock.detectSport(ticker);
    if (!sport) return null;

    const teamStr = EspnGameClock.extractTeamString(ticker);
    if (!teamStr) return null;

    const games = await this.fetchScoreboard(sport);
    return this.matchTicker(ticker, sport, teamStr, games);
  }

  /**
   * Synchronous cache-only game status lookup. Returns null if cache is cold or no match.
   * Designed for hot paths like the seller exit loop where async is not viable.
   */
  getGameStatusCached(ticker: string): { sport: Sport; status: GameStatus } | null {
    const sport = EspnGameClock.detectSport(ticker);
    if (!sport) return null;
    const teamStr = EspnGameClock.extractTeamString(ticker);
    if (!teamStr) return null;
    const cached = this.cache.get(sport);
    if (!cached) return null;
    const status = this.matchTicker(ticker, sport, teamStr, cached.games);
    if (!status) return null;
    return { sport, status };
  }

  /**
   * Synchronous pre-filter using cached ESPN data only.
   * Returns a reason string if the market should be skipped, or null if it's potentially scannable.
   *
   * This is designed for the hot path (onOrderBookUpdate) — no network calls, no awaits.
   * Returns null (allow scanning) if cache is empty, so we don't block when ESPN
   * hasn't been fetched yet. The async canEnterGame() in submitEntry() is the final gate.
   */
  isLikelyScannable(ticker: string): string | null {
    const sport = EspnGameClock.detectSport(ticker);
    if (!sport) return 'unknown_sport';

    const teamStr = EspnGameClock.extractTeamString(ticker);
    if (!teamStr) return 'bad_ticker';

    // Use cached scoreboard data only — don't trigger a fetch
    const cached = this.cache.get(sport);
    if (!cached) return null; // No cache yet — allow through, submitEntry will gate

    const games = cached.games;
    if (games.size === 0) return null; // Empty scoreboard — allow through

    const status = this.matchTicker(ticker, sport, teamStr, games);

    if (!status) return 'espn_no_match';
    if (status.state === 'post') return 'espn_game_final';
    if (status.state === 'pre') return 'espn_pre_game';

    // Game is in progress — check minimum progress
    const progress = estimateGameProgress(sport, status.period, status.clock, status.state, status.detail);
    const minProgress = MIN_GAME_PROGRESS[sport];
    if (progress < minProgress) return 'espn_too_early';

    // Check blackout zones and max progress
    const blocked = isProgressBlocked(sport, progress);
    if (blocked) return `espn_${blocked}`;

    // Check time remaining
    if (status.secondsRemaining !== null && status.secondsRemaining < 120) return 'espn_game_ending';

    return null; // Scannable
  }

  /**
   * Check if a game is safe to enter — returns false if game is final or
   * has less than minSecondsRemaining left.
   *
   * When ESPN can't match the ticker (no_espn_match), returns a distinct reason
   * so the caller can apply a fallback policy (e.g. expiration-based window).
   */
  async canEnterGame(ticker: string, minSecondsRemaining: number = 120): Promise<{ allowed: boolean; reason?: string; status?: GameStatus }> {
    const status = await this.getGameStatus(ticker);
    if (!status) {
      return { allowed: false, reason: 'no_espn_match' };
    }

    if (status.state === 'post') {
      return { allowed: false, reason: `game_final(${status.detail})`, status };
    }

    if (status.state === 'pre') {
      return { allowed: false, reason: 'game_not_started', status };
    }

    // Game is in progress — check minimum game progress, blackout zones, max progress
    const sport = EspnGameClock.detectSport(ticker);
    if (sport) {
      const progress = estimateGameProgress(sport, status.period, status.clock, status.state, status.detail);
      const minProgress = MIN_GAME_PROGRESS[sport];
      if (progress < minProgress) {
        return {
          allowed: false,
          reason: `too_early(${(progress * 100).toFixed(0)}%_complete,need_${(minProgress * 100).toFixed(0)}%)`,
          status,
        };
      }
      const blocked = isProgressBlocked(sport, progress);
      if (blocked) {
        return { allowed: false, reason: blocked, status };
      }
    }

    // Check time remaining — block entries when game is ending
    if (status.secondsRemaining !== null && status.secondsRemaining < minSecondsRemaining) {
      return {
        allowed: false,
        reason: `game_ending(${status.secondsRemaining}s_left,${status.detail})`,
        status,
      };
    }

    return { allowed: true, status };
  }

  /**
   * Count how many tickers from a list are ESPN-eligible (game live, past min progress, >2min left).
   * Also counts fallback-eligible (no ESPN match but in expiration window).
   */
  async countLiveEligible(tickers: string[], getExpiration?: (ticker: string) => string | undefined): Promise<{ espnLive: number; fallbackEligible: number }> {
    let espnLive = 0;
    let fallbackEligible = 0;
    for (const ticker of tickers) {
      const result = await this.canEnterGame(ticker, 120);
      if (result.allowed) {
        espnLive++;
      } else if (result.reason === 'no_espn_match' && getExpiration) {
        const exp = getExpiration(ticker);
        if (exp) {
          const hoursUntilExp = (new Date(exp).getTime() - Date.now()) / 3_600_000;
          if (hoursUntilExp >= 2 && hoursUntilExp <= 5) {
            fallbackEligible++;
          }
        }
      }
    }
    return { espnLive, fallbackEligible };
  }

  /** Get list of tickers that failed ESPN matching — for dashboard display */
  getUnmatchedTickers(): Array<{ ticker: string; sport: Sport; teamStr: string; ageMinutes: number }> {
    const now = Date.now();
    return [...this.unmatchedTickers.entries()].map(([ticker, info]) => ({
      ticker,
      sport: info.sport,
      teamStr: info.teamStr,
      ageMinutes: Math.round((now - info.firstSeen) / 60_000),
    }));
  }

  /** Get list of tickers that successfully matched ESPN games — for dashboard display */
  getMatchedTickers(): Array<{ ticker: string; sport: string; matchKey: string; state: string; detail: string; homeTeam: string; awayTeam: string; homeScore: number; awayScore: number; clock: string; period: number }> {
    const results: Array<{ ticker: string; sport: string; matchKey: string; state: string; detail: string; homeTeam: string; awayTeam: string; homeScore: number; awayScore: number; clock: string; period: number }> = [];
    for (const [ticker, matchKey] of this.tickerMatchCache) {
      const sport = EspnGameClock.detectSport(ticker);
      if (!sport) continue;
      const cached = this.cache.get(sport);
      if (!cached) continue;
      const status = cached.games.get(matchKey);
      if (!status) continue;
      results.push({
        ticker,
        sport,
        matchKey,
        state: status.state,
        detail: status.detail,
        homeTeam: status.homeTeam,
        awayTeam: status.awayTeam,
        homeScore: status.homeScore,
        awayScore: status.awayScore,
        clock: status.clock,
        period: status.period,
      });
    }
    return results;
  }

  /** Clear unmatched cache (e.g. when scoreboard refreshes with new games) */
  clearUnmatched(): void {
    this.unmatchedTickers.clear();
  }

  /** Pre-fetch all sport scoreboards to warm the cache */
  async refreshAllSports(): Promise<void> {
    const sports: Sport[] = ['nba', 'nhl', 'ncaamb', 'mlb', 'soccer.ucl', 'soccer.epl', 'soccer.mls', 'soccer.friendly'];
    await Promise.all(sports.map(s => this.fetchScoreboard(s)));
    // Fetch odds once (non-blocking — don't slow down scoreboard refresh)
    this.fetchAllOdds().catch(() => {});
  }

  /** Fetch opening total lines from ESPN odds API for a single sport.
   *  Called once per sport — results cached for the entire session. */
  private async fetchOdds(sport: Sport): Promise<void> {
    if (this.oddsFetchedSports.has(sport)) return;
    const endpoint = ESPN_ODDS_ENDPOINTS[sport];
    if (!endpoint) return;

    try {
      const resp = await fetch(endpoint, { signal: AbortSignal.timeout(10_000) });
      if (!resp.ok) {
        this.logger.warn({ sport, status: resp.status }, 'ESPN odds API error');
        return;
      }
      const data = await resp.json() as any;

      // ESPN v3 odds structure: { lines: [{ events: [...] }] } or { events: [...] }
      const events = data.lines?.[0]?.events ?? data.events ?? [];
      let count = 0;

      for (const event of events) {
        const comp = event.competitions?.[0];
        if (!comp) continue;

        const competitors = comp.competitors ?? [];
        if (competitors.length < 2) continue;

        const homeComp = competitors.find((c: any) => c.homeAway === 'home');
        const awayComp = competitors.find((c: any) => c.homeAway === 'away');
        if (!homeComp || !awayComp) continue;

        const homeKalshi = espnToKalshi(homeComp.team?.abbreviation ?? '', sport);
        const awayKalshi = espnToKalshi(awayComp.team?.abbreviation ?? '', sport);
        const key = [homeKalshi, awayKalshi].sort().join('-');

        // Extract opening total from odds
        const odds = comp.odds?.[0];
        if (!odds?.total?.over?.open?.line) continue;

        const lineStr = odds.total.over.open.line as string; // e.g. "o222.5"
        const openingTotal = parseFloat(lineStr.replace(/^[ou]/i, ''));
        if (isNaN(openingTotal)) continue;

        this.openingTotals.set(key, openingTotal);
        count++;
      }

      this.oddsFetchedSports.add(sport);
      this.logger.info({ sport, games: count }, 'Loaded opening total lines from ESPN odds');
    } catch (err) {
      this.logger.warn({ err, sport }, 'ESPN odds fetch failed');
    }
  }

  /** Fetch odds for all supported sports */
  private async fetchAllOdds(): Promise<void> {
    const sports = Object.keys(ESPN_ODDS_ENDPOINTS) as Sport[];
    await Promise.all(sports.map(s => this.fetchOdds(s)));
  }

  /** Get the pre-game opening total line for a ticker.
   *  Returns null if not available (sport not supported, no odds data, or non-totals market). */
  getOpeningTotal(ticker: string): number | null {
    const sport = EspnGameClock.detectSport(ticker);
    if (!sport) return null;

    const teamStr = EspnGameClock.extractTeamString(ticker);
    if (!teamStr) return null;

    // Try all possible team splits to find the game key
    const splits = EspnGameClock.allTeamSplits(teamStr);
    for (const [t1, t2] of splits) {
      const key = [t1, t2].sort().join('-');
      const total = this.openingTotals.get(key);
      if (total !== undefined) return total;
    }

    // Also try via the ticker match cache (if we already matched this ticker to a game)
    const cachedKey = this.tickerMatchCache.get(ticker);
    if (cachedKey) {
      // cachedKey might be a team abbrev — look up the game to get both teams
      const cached = this.cache.get(sport);
      if (cached) {
        const game = cached.games.get(cachedKey);
        if (game) {
          const key = [game.homeTeam, game.awayTeam].sort().join('-');
          const total = this.openingTotals.get(key);
          if (total !== undefined) return total;
        }
      }
    }

    return null;
  }

  /** Get all cached opening totals — for dashboard display */
  getOpeningTotals(): Map<string, number> {
    return this.openingTotals;
  }
}
