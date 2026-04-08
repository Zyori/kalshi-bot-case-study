import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type DashboardSource = 'live' | 'cache' | 'disk' | 'direct' | 'offline';

export interface ResponseMeta {
  source: DashboardSource;
  note?: string;
}

const CACHE_FILE_BY_PATH: Record<string, string> = {
  '/api/live': 'last_live.json',
  '/api/trades': 'last_trades.json',
  '/api/config': 'last_config.json',
  '/api/preflight': 'last_startup_check.json',
  '/api/strategy': 'last_strategy.json',
};

const ESPN_SPORTS = [
  { key: 'nba', url: 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard' },
  { key: 'nhl', url: 'https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard' },
  { key: 'mlb', url: 'https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/scoreboard' },
  { key: 'ncaamb', url: 'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard' },
  { key: 'soccer.mls', url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/scoreboard' },
  { key: 'soccer.epl', url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard' },
  { key: 'soccer.ucl', url: 'https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.champions/scoreboard' },
];
const ESPN_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const espnScheduleCacheByDir = new Map<string, { fetchedAt: number; games: any[] } | null>();

function readJsonFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function writeJsonFile(filePath: string, data: unknown): void {
  try {
    writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
  } catch {
    /* best effort */
  }
}

function getCacheFileForPath(sessionsDir: string, pathname: string): string | null {
  const file = CACHE_FILE_BY_PATH[pathname];
  return file ? join(sessionsDir, file) : null;
}

export function cacheApiResponse(sessionsDir: string, pathname: string, data: unknown): void {
  const cacheFile = getCacheFileForPath(sessionsDir, pathname);
  if (!cacheFile) return;
  writeJsonFile(cacheFile, data);
}

export function readCachedApiResponse<T>(sessionsDir: string, pathname: string): T | null {
  const cacheFile = getCacheFileForPath(sessionsDir, pathname);
  return cacheFile ? readJsonFile<T>(cacheFile) : null;
}

export function readSessionSummaries(sessionsDir: string, datasetFilter?: string): any[] {
  try {
    let sessions = readdirSync(sessionsDir)
      .filter((file) => file.endsWith('_summary.json'))
      .sort()
      .reverse()
      .map((file) => readJsonFile<any>(join(sessionsDir, file)))
      .filter(Boolean);

    if (datasetFilter) {
      sessions = sessions.filter((session: any) => session.dataset === datasetFilter);
    }

    return sessions;
  } catch {
    return [];
  }
}

export function readSessionEntries(sessionsDir: string, sessionId: string, type?: string): any[] {
  try {
    const file = join(sessionsDir, `${sessionId}.jsonl`);
    const raw = readFileSync(file, 'utf-8').trim();
    if (!raw) return [];
    return raw
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((entry) => (type ? entry.type === type : true));
  } catch {
    return [];
  }
}

function inferSportFromMarket(market: string): string {
  if (market.startsWith('KXNBA')) return 'NBA';
  if (market.startsWith('KXNHL')) return 'NHL';
  if (market.startsWith('KXNCAAMB')) return 'NCAAB';
  if (market.startsWith('KXMLB')) return 'MLB';
  if (market.includes('INTLFRIENDLY')) return 'FIFA';
  if (market.includes('SOC') || market.includes('MLS') || market.includes('EPL') || market.includes('UCL') || market.includes('PREMIER')) {
    return 'Soccer';
  }
  return 'Other';
}

function ratioOrNull(numerator: number, denominator: number): number | null {
  if (denominator === 0) return numerator > 0 ? null : null;
  return numerator / denominator;
}

function emptyInvariantStats() {
  return {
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
}

function emptyPreflight() {
  return {
    status: {
      checkedAt: null,
      balanceOk: false,
      balanceCents: null,
      openOrdersFetchOk: false,
      positionsFetchOk: false,
      botOpenOrdersAtBoot: 0,
      botPositionsAtBoot: 0,
      staleOrdersCanceled: 0,
      openBotOrdersRemainingAfterCleanup: null,
      recoveredPositions: 0,
      shutdownStateFound: false,
      shutdownSessionsFound: 0,
      shutdownTradesRecovered: 0,
    },
    assessment: {
      mechanicallyReady: false,
      cleanStart: false,
      issues: ['No startup preflight snapshot cached yet.'],
      advisories: [],
    },
  };
}

export function buildAggregateSummary(sessions: any[]): any {
  const allTrades = sessions.flatMap((session: any) => session.trades ?? []);
  const totalTrades = allTrades.length;
  const wins = allTrades.filter((trade: any) => trade.netPnlCents > 0);
  const losses = allTrades.filter((trade: any) => trade.netPnlCents < 0);
  const netPnlCents = allTrades.reduce((sum: number, trade: any) => sum + trade.netPnlCents, 0);
  const grossProfitCents = wins.reduce((sum: number, trade: any) => sum + trade.netPnlCents, 0);
  const grossLossAbsCents = Math.abs(losses.reduce((sum: number, trade: any) => sum + trade.netPnlCents, 0));

  const sportMap = new Map<string, { trades: number; pnl: number; wins: number; losses: number; grossProfit: number; grossLossAbs: number }>();
  for (const trade of allTrades) {
    const sport = inferSportFromMarket(trade.market as string);
    const entry = sportMap.get(sport) ?? { trades: 0, pnl: 0, wins: 0, losses: 0, grossProfit: 0, grossLossAbs: 0 };
    entry.trades++;
    entry.pnl += trade.netPnlCents;
    if (trade.netPnlCents > 0) entry.wins++;
    if (trade.netPnlCents < 0) entry.losses++;
    if (trade.netPnlCents > 0) entry.grossProfit += trade.netPnlCents;
    if (trade.netPnlCents < 0) entry.grossLossAbs += Math.abs(trade.netPnlCents);
    sportMap.set(sport, entry);
  }

  const exitTypeMap = new Map<string, { trades: number; pnl: number }>();
  for (const trade of allTrades) {
    const entry = exitTypeMap.get(trade.exitType) ?? { trades: 0, pnl: 0 };
    entry.trades++;
    entry.pnl += trade.netPnlCents;
    exitTypeMap.set(trade.exitType, entry);
  }

  const dailyPnl = new Map<string, number>();
  const dailyStartingBalance = new Map<string, { startedAt: string; balance: number }>();
  for (const session of sessions) {
    const day = session.startedAt?.slice(0, 10) ?? 'unknown';
    dailyPnl.set(day, (dailyPnl.get(day) ?? 0) + (session.stats?.netPnlCents ?? 0));
    if ((session.startingBalanceCents ?? 0) > 0) {
      const existing = dailyStartingBalance.get(day);
      if (!existing || session.startedAt < existing.startedAt) {
        dailyStartingBalance.set(day, { startedAt: session.startedAt, balance: session.startingBalanceCents });
      }
    }
  }

  const dailyReturnsPct = new Map<string, number | null>();
  for (const [day, pnl] of dailyPnl.entries()) {
    const base = dailyStartingBalance.get(day)?.balance ?? null;
    dailyReturnsPct.set(day, base && base > 0 ? pnl / base : null);
  }

  const invariantTotals = sessions.reduce((totals: any, session: any) => {
    const stats = session.stats?.invariantStats;
    if (!stats) return totals;
    totals.totalEvents += stats.totalEvents ?? 0;
    totals.exposureCapBreaches += stats.exposureCapBreaches ?? 0;
    totals.positionSyncCorrections += stats.positionSyncCorrections ?? 0;
    totals.ledgerSyncCorrections += stats.ledgerSyncCorrections ?? 0;
    totals.ghostSharesDetected += stats.ghostSharesDetected ?? 0;
    totals.oversellDetections += stats.oversellDetections ?? 0;
    totals.staleOrdersCleared += stats.staleOrdersCleared ?? 0;
    totals.maxEffectiveExposure = Math.max(totals.maxEffectiveExposure, stats.maxEffectiveExposure ?? 0);
    totals.maxContractsHeld = Math.max(totals.maxContractsHeld, stats.maxContractsHeld ?? 0);
    totals.maxListedContracts = Math.max(totals.maxListedContracts, stats.maxListedContracts ?? 0);
    return totals;
  }, emptyInvariantStats());

  const recentDay = [...dailyPnl.keys()].sort().at(-1);
  const recentDayPnl = recentDay ? dailyPnl.get(recentDay) ?? 0 : 0;
  const recentDayBase = recentDay ? dailyStartingBalance.get(recentDay)?.balance ?? null : null;
  const recentDayTrades = recentDay
    ? sessions
        .filter((session: any) => session.startedAt?.slice(0, 10) === recentDay)
        .reduce((sum: number, session: any) => sum + (session.stats?.totalTrades ?? 0), 0)
    : 0;
  const oldestSessionWithBalance = [...sessions]
    .filter((session: any) => (session.startingBalanceCents ?? 0) > 0)
    .sort((a: any, b: any) => String(a.startedAt).localeCompare(String(b.startedAt)))[0];
  const allTimeBase = oldestSessionWithBalance?.startingBalanceCents ?? null;
  const profitableDays = [...dailyPnl.values()].filter((pnl) => pnl > 0).length;
  const totalTradingDays = dailyPnl.size;

  const sportBreakdown = Object.fromEntries(
    [...sportMap.entries()].map(([sport, data]) => [
      sport,
      {
        trades: data.trades,
        pnl: data.pnl,
        wins: data.wins,
        losses: data.losses,
        winRate: data.trades > 0 ? data.wins / data.trades : 0,
        tradeShare: totalTrades > 0 ? data.trades / totalTrades : 0,
        profitFactor: ratioOrNull(data.grossProfit, data.grossLossAbs),
      },
    ]),
  );

  return {
    totalSessions: sessions.length,
    totalTrades,
    winCount: wins.length,
    lossCount: losses.length,
    winRate: totalTrades > 0 ? wins.length / totalTrades : 0,
    netPnlCents,
    avgWinCents: wins.length > 0 ? wins.reduce((sum: number, trade: any) => sum + trade.netPnlCents, 0) / wins.length : 0,
    avgLossCents: losses.length > 0 ? losses.reduce((sum: number, trade: any) => sum + trade.netPnlCents, 0) / losses.length : 0,
    avgHoldTimeMs: totalTrades > 0 ? allTrades.reduce((sum: number, trade: any) => sum + (trade.holdTimeMs ?? 0), 0) / totalTrades : 0,
    sportBreakdown,
    exitTypeBreakdown: Object.fromEntries(exitTypeMap),
    dailyPnl: Object.fromEntries([...dailyPnl.entries()].sort()),
    dailyReturnsPct: Object.fromEntries([...dailyReturnsPct.entries()].sort()),
    worstTrades: [...allTrades].sort((a: any, b: any) => a.netPnlCents - b.netPnlCents).slice(0, 10),
    bestTrades: [...allTrades].sort((a: any, b: any) => b.netPnlCents - a.netPnlCents).slice(0, 10),
    publicStats: {
      allTimeReturnPct: allTimeBase && allTimeBase > 0 ? netPnlCents / allTimeBase : null,
      currentDayReturnPct: recentDayBase && recentDayBase > 0 ? recentDayPnl / recentDayBase : null,
      profitFactor: ratioOrNull(grossProfitCents, grossLossAbsCents),
      avgWinLossRatio: wins.length > 0 && losses.length > 0 ? Math.abs(
        (wins.reduce((sum: number, trade: any) => sum + trade.netPnlCents, 0) / wins.length)
        / (losses.reduce((sum: number, trade: any) => sum + trade.netPnlCents, 0) / losses.length),
      ) : null,
      profitableDayRate: totalTradingDays > 0 ? profitableDays / totalTradingDays : null,
      totalTradingDays,
      profitableDays,
    },
    currentSession: recentDay
      ? {
          trades: recentDayTrades,
          netPnlCents: recentDayPnl,
          dailyPnlCents: recentDayPnl,
        }
      : null,
    invariantTotals,
  };
}

export function buildOfflineLiveResponse(sessionsDir: string): any {
  const cachedLive = readCachedApiResponse<any>(sessionsDir, '/api/live');
  if (cachedLive) {
    return { ...cachedLive, offline: true, cached: true };
  }

  const cachedConfig = readCachedApiResponse<any>(sessionsDir, '/api/config');
  const cachedPreflight = readCachedApiResponse<any>(sessionsDir, '/api/preflight') ?? emptyPreflight();
  const sessions = readSessionSummaries(sessionsDir);
  const aggregate = buildAggregateSummary(sessions);

  return {
    offline: true,
    cached: true,
    sessions: [],
    summary: {
      activeSessions: 0,
      totalSessionPnlCents: 0,
      totalContractsHeld: 0,
      dailyPnlCents: aggregate.currentSession?.dailyPnlCents ?? 0,
      dailyTradeCount: aggregate.currentSession?.trades ?? 0,
      deployedCapitalCents: 0,
      balanceCents: 0,
      startingBalanceCents: 0,
      killSwitch: cachedConfig?.risk?.killSwitch ?? false,
      isShuttingDown: false,
      invariantStats: aggregate.invariantTotals,
    },
    preflight: cachedPreflight,
    scanner: {
      totalBooks: 0,
      liveEligible: 0,
      espnUnmatched: 0,
      activeSessions: 0,
      rejectReasons: {},
    },
    uptimeMs: 0,
  };
}

export function buildOfflineStrategyResponse(sessionsDir: string): any {
  const cachedStrategy = readCachedApiResponse<any>(sessionsDir, '/api/strategy');
  if (cachedStrategy) {
    return { ...cachedStrategy, _cached: true };
  }

  const cachedConfig = readCachedApiResponse<any>(sessionsDir, '/api/config');
  return {
    environment: cachedConfig?.environment ?? 'offline',
    killSwitch: cachedConfig?.risk?.killSwitch ?? false,
    risk: cachedConfig?.risk ?? {},
    session: cachedConfig?.timing ?? {},
    entry: {},
    directional: {},
    sports: {},
    infrastructure: {
      note: 'No cached full strategy snapshot yet. Showing last known config only.',
    },
    _cached: true,
  };
}

export async function fetchEspnScheduleDirect(sessionsDir: string): Promise<{ schedule: any[]; source: 'direct'; fetchedAt: number }> {
  let cache = espnScheduleCacheByDir.get(sessionsDir) ?? null;
  if (!cache) {
    cache = readJsonFile<{ fetchedAt: number; games: any[] }>(join(sessionsDir, 'espn_schedule_cache.json'));
    espnScheduleCacheByDir.set(sessionsDir, cache);
  }

  const isStale = !cache || Date.now() - cache.fetchedAt > ESPN_CACHE_TTL_MS;
  if (!isStale && cache) {
    return { schedule: cache.games, source: 'direct', fetchedAt: cache.fetchedAt };
  }

  const now = new Date();
  const todayStr = now.getFullYear().toString()
    + (now.getMonth() + 1).toString().padStart(2, '0')
    + now.getDate().toString().padStart(2, '0');

  const games: any[] = [];
  await Promise.all(ESPN_SPORTS.map(async ({ key, url }) => {
    try {
      const response = await fetch(`${url}?dates=${todayStr}`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) return;
      const data = await response.json() as any;
      for (const event of data.events ?? []) {
        const competition = event.competitions?.[0];
        if (!competition) continue;
        const status = competition.status;
        const competitors = competition.competitors ?? [];
        const home = competitors.find((competitor: any) => competitor.homeAway === 'home');
        const away = competitors.find((competitor: any) => competitor.homeAway === 'away');
        if (!home || !away) continue;
        games.push({
          sport: key,
          homeTeam: home.team.abbreviation,
          awayTeam: away.team.abbreviation,
          homeName: home.team.shortDisplayName ?? home.team.displayName,
          awayName: away.team.shortDisplayName ?? away.team.displayName,
          state: status?.type?.state ?? 'pre',
          detail: status?.type?.shortDetail ?? status?.type?.detail ?? '',
          clock: status?.displayClock ?? '0:00',
          period: status?.period ?? 0,
          homeScore: parseInt(home.score ?? '0', 10),
          awayScore: parseInt(away.score ?? '0', 10),
          startTime: event.date ?? '',
        });
      }
    } catch {
      /* skip sport on error */
    }
  }));

  cache = { fetchedAt: Date.now(), games };
  espnScheduleCacheByDir.set(sessionsDir, cache);
  writeJsonFile(join(sessionsDir, 'espn_schedule_cache.json'), cache);
  return { schedule: games, source: 'direct', fetchedAt: cache.fetchedAt };
}
