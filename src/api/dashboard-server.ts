import express from 'express';
import cors from 'cors';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RiskManager } from '../risk/risk-manager.js';
import type { SessionTracker } from '../logging/session-tracker.js';
import { recomputeSummaryStats, getCanonicalTradeNetPnl } from '../logging/session-tracker.js';
import type { OrderBookState } from '../state/order-book.js';
import type { Config } from '../config.js';
import type { KalshiRestClient } from './kalshi-rest.js';
import type { EspnGameClock } from './espn-game-clock.js';
import { MIN_GAME_PROGRESS, MAX_GAME_PROGRESS } from './espn-game-clock.js';
import { BOT_SERIES_PREFIXES } from './kalshi-rest.js';
import type { SessionManager } from '../session/session-manager.js';
import {
  SESSION_BUY_FILL_ACCUM_MS,
  SESSION_CANCEL_GRACE_MS,
  SESSION_WIND_DOWN_HYSTERESIS_TICKS,
} from '../session/market-session.js';
import { BOOK_QUIET_MS, DEFAULT_SCANNER_CONFIG } from '../strategy/entry-scanner.js';
import type { StartupPreflightAssessment, StartupPreflightStatus } from '../bot/startup-preflight.js';

interface DashboardDeps {
  riskManager: RiskManager;
  sessionTracker: SessionTracker;
  orderBooks: Map<string, OrderBookState>;
  config: Config;
  startedAt: Date;
  rest: KalshiRestClient;
  espnClock: EspnGameClock;
  getScannerDiagnostics: () => { totalBooks: number; liveEligible: number; espnUnmatched: number; unmatchedTickers: Array<{ ticker: string; sport: string; teamStr: string; ageMinutes: number }>; withBids: number; twoSided: number; noTracker: number; noRejectReason: number; activeSessions: number; rejectReasons: Record<string, number> };
  onGracefulShutdown: () => void;
  isShuttingDown: () => boolean;
  sessionManager: SessionManager;
  getStartupPreflight: () => { status: StartupPreflightStatus; assessment: StartupPreflightAssessment };
}

export function startDashboardServer(deps: DashboardDeps, port = 3456): void {
  const app = express();
  app.use(cors());
  app.use(express.json());

  const cacheConfigToDisk = () => {
    try {
      const configData = { risk: deps.config.risk, timing: deps.config.timing, environment: deps.config.environment };
      writeFileSync(join('sessions', 'last_config.json'), JSON.stringify(configData, null, 2) + '\n');
    } catch { /* best effort */ }
  };
  cacheConfigToDisk();

  // --- Live State (sessions-based) ---
  app.get('/api/live', (_req, res) => {
    const sm = deps.sessionManager;
    const snapshots = sm.getAllSnapshots();
    const summary = sm.getSummary();
    const diag = deps.getScannerDiagnostics();
    const preflight = deps.getStartupPreflight();

    res.json({
      sessions: snapshots,
      summary: {
        activeSessions: summary.activeSessions,
        totalSessionPnlCents: summary.totalSessionPnlCents,
        totalContractsHeld: summary.totalContractsHeld,
        dailyPnlCents: deps.riskManager.getDailyPnl(),
        dailyTradeCount: deps.riskManager.getDailyTradeCount(),
        deployedCapitalCents: deps.riskManager.getDeployedCapital(),
        balanceCents: deps.riskManager.getLastKnownBalance(),
        startingBalanceCents: deps.riskManager.getStartingBalance(),
        killSwitch: deps.riskManager.isKilled(),
        isShuttingDown: deps.isShuttingDown(),
        invariantStats: deps.sessionTracker.getCurrentInvariantStats(),
      },
      preflight,
      scanner: {
        totalBooks: diag.totalBooks,
        liveEligible: diag.liveEligible,
        espnUnmatched: diag.espnUnmatched,
        activeSessions: diag.activeSessions,
        rejectReasons: diag.rejectReasons,
      },
      uptimeMs: Date.now() - deps.startedAt.getTime(),
    });
  });

  // --- Current Session Trades ---
  app.get('/api/trades', (_req, res) => {
    res.json(deps.sessionTracker.getTrades());
  });

  // --- Live Sessions (active market sessions) ---
  app.get('/api/sessions/live', (_req, res) => {
    res.json(deps.sessionManager.getAllSnapshots());
  });

  // --- Session Summary ---
  app.get('/api/sessions/summary', (_req, res) => {
    res.json(deps.sessionManager.getSummary());
  });

  // --- Session History (past session summaries from disk) ---
  app.get('/api/sessions/history', (req, res) => {
    try {
      const sessionDir = 'sessions';
      const datasetFilter = req.query.dataset as string | undefined;
      const files = readdirSync(sessionDir)
        .filter(f => f.endsWith('_summary.json'))
        .sort()
        .reverse();

      let sessions = files.map(f => {
        const data = JSON.parse(readFileSync(join(sessionDir, f), 'utf-8'));
        if (data.trades?.length > 0 && data.stats) {
          recomputeSummaryStats(data);
        }
        return data;
      });

      if (datasetFilter) {
        sessions = sessions.filter((s: any) => s.dataset === datasetFilter);
      }

      res.json(sessions);
    } catch {
      res.json([]);
    }
  });

  // --- Individual Session Trades ---
  app.get('/api/sessions/:id/trades', (req, res) => {
    try {
      const file = join('sessions', `${req.params.id}.jsonl`);
      const lines = readFileSync(file, 'utf-8').trim().split('\n');
      const trades = lines.map(l => JSON.parse(l)).filter(t => t.type === 'trade');
      res.json(trades);
    } catch {
      res.json([]);
    }
  });

  app.get('/api/sessions/:id/events', (req, res) => {
    try {
      const file = join('sessions', `${req.params.id}.jsonl`);
      const lines = readFileSync(file, 'utf-8').trim().split('\n');
      const events = lines.map(l => JSON.parse(l)).filter(t => t.type === 'invariant');
      res.json(events);
    } catch {
      res.json([]);
    }
  });

  // --- Config (read-only) ---
  app.get('/api/config', (_req, res) => {
    res.json({
      risk: deps.config.risk,
      timing: deps.config.timing,
      environment: deps.config.environment,
    });
  });

  app.get('/api/preflight', (_req, res) => {
    res.json(deps.getStartupPreflight());
  });

  // --- Full Strategy (every live param, no hardcoded values in the dashboard) ---
  app.get('/api/strategy', (_req, res) => {
    const { risk: r, timing: t, environment } = deps.config;

    // Build sport config from the actual source-of-truth constants
    const sports: Record<string, Record<string, string | number | boolean | null>> = {
      NBA: {
        minProgress: MIN_GAME_PROGRESS.nba,
        maxProgress: MAX_GAME_PROGRESS.nba ?? null,
        gameEndingSeconds: 120,
        scoreFilter: 'Block 6-10pt diff',
        sideFilter: 'both',
        positionSize: r.positionSize,
        markets: 'Game, Spread (<10), Total, Team Total',
        series: BOT_SERIES_PREFIXES.filter(s => s.startsWith('KXNBA')).join(', '),
      },
      NHL: {
        minProgress: MIN_GAME_PROGRESS.nhl,
        maxProgress: MAX_GAME_PROGRESS.nhl ?? null,
        gameEndingSeconds: 120,
        scoreFilter: 'none',
        sideFilter: 'YES only',
        spreadFilter: 'Block ±1 spread',
        positionSize: r.positionSize,
        markets: 'Game, Spread (2+), Total',
        series: BOT_SERIES_PREFIXES.filter(s => s.startsWith('KXNHL')).join(', '),
      },
      MLB: {
        minProgress: MIN_GAME_PROGRESS.mlb,
        maxProgress: MAX_GAME_PROGRESS.mlb ?? null,
        gameEndingSeconds: 120,
        scoreFilter: 'diff >= 5',
        sideFilter: 'both',
        spreadFilter: 'Block ≤2 spread',
        positionSize: 1,
        markets: 'Game, Spread (3+), Total',
        series: BOT_SERIES_PREFIXES.filter(s => s.startsWith('KXMLB')).join(', '),
      },
      NCAAB: {
        minProgress: MIN_GAME_PROGRESS.ncaamb,
        maxProgress: MAX_GAME_PROGRESS.ncaamb ?? null,
        gameEndingSeconds: 120,
        scoreFilter: 'none',
        sideFilter: 'both',
        minSpreadOverride: 7,
        minEventMarkets: 8,
        positionSize: r.positionSize,
        markets: 'Game, Total, Spread',
        series: BOT_SERIES_PREFIXES.filter(s => s.startsWith('KXNCAAMB')).join(', '),
      },
      'Soccer (UCL)': {
        minProgress: MIN_GAME_PROGRESS['soccer.ucl'],
        maxProgress: MAX_GAME_PROGRESS['soccer.ucl'] ?? null,
        gameEndingSeconds: 120,
        scoreFilter: 'none',
        sideFilter: 'both',
        positionSize: r.positionSize,
        series: BOT_SERIES_PREFIXES.filter(s => s.startsWith('KXUCL')).join(', '),
      },
      'Soccer (EPL)': {
        minProgress: MIN_GAME_PROGRESS['soccer.epl'],
        maxProgress: MAX_GAME_PROGRESS['soccer.epl'] ?? null,
        gameEndingSeconds: 120,
        scoreFilter: 'none',
        sideFilter: 'both',
        positionSize: r.positionSize,
        series: BOT_SERIES_PREFIXES.filter(s => s.startsWith('KXPREMIER') || s.startsWith('KXEPL')).join(', '),
      },
      'Soccer (MLS)': {
        minProgress: MIN_GAME_PROGRESS['soccer.mls'],
        maxProgress: MAX_GAME_PROGRESS['soccer.mls'] ?? null,
        gameEndingSeconds: 120,
        scoreFilter: 'none',
        sideFilter: 'both',
        positionSize: r.positionSize,
        series: BOT_SERIES_PREFIXES.filter(s => s.startsWith('KXMLS')).join(', '),
      },
      'Soccer (FIFA Friendly)': {
        minProgress: MIN_GAME_PROGRESS['soccer.friendly'],
        maxProgress: MAX_GAME_PROGRESS['soccer.friendly'] ?? null,
        gameEndingSeconds: 120,
        scoreFilter: 'none',
        sideFilter: 'both',
        positionSize: r.positionSize,
        series: BOT_SERIES_PREFIXES.filter(s => s.startsWith('KXINTLFRIENDLY')).join(', '),
      },
    };

    res.json({
      environment,
      killSwitch: r.killSwitch,

      risk: {
        maxActiveSessions: r.maxActiveSessions,
        positionSize: r.positionSize,
        dailyLossLimitCents: r.dailyLossLimitCents,
        maxCapitalDeployed: r.maxCapitalDeployed,
        minTimeToResolutionMs: r.minTimeToResolutionMs,
        maxContractsPerMarket: r.maxContractsPerMarket,
        maxCapitalPerMarketCents: r.maxCapitalPerMarketCents,
        stopLoss: 'none',
      },

      session: {
        exitFloorCents: t.sessionEntryFloorCents,
        substantialAskDepth: t.sessionSubstantialDepth,
        repriceIntervalMs: t.sessionRepriceIntervalMs,
        windDownPricing: 'progressive (-1c per reprice cycle)',
        hysteresisTicks: SESSION_WIND_DOWN_HYSTERESIS_TICKS,
        ghostAuditInterval: 'every reprice cycle',
        fillAccumulationMs: SESSION_BUY_FILL_ACCUM_MS,
        cancelGraceMs: SESSION_CANCEL_GRACE_MS,
        buyOrderType: 'postOnly (maker only)',
        sellOrderType: 'postOnly default, taker if shouldUseTaker() confirms profitability',
        makerFeeRate: 0.0175,
        takerFeeRate: 0.07,
      },

      entry: {
        minEntryPrice: t.minEntryPrice,
        maxEntryPrice: t.maxEntryPrice,
        minSpreadPercent: t.minSpreadPercent,
        maxSpreadPercent: t.maxSpreadPercent,
        spreadPersistenceSnapshots: t.spreadPersistenceSnapshots,
        minDepth: t.minDepth,
        minExitDepth: t.minExitDepth,
        minSubstantialDepth: t.minSubstantialDepth,
        entryTimeoutMs: t.entryTimeoutMs,
        bookQuietMs: BOOK_QUIET_MS,
        bidDriftToleranceCents: 3,
        startupCooldownMs: DEFAULT_SCANNER_CONFIG.startupCooldownMs,
        totalsBias: 'prefer NO side when bids within 3c',
      },

      directional: {
        priceStabilization: { snapshots: 5, maxConsecutiveDrops: 3, maxNetDecline: 2 },
        bidMomentum: { snapshots: 6, rule: 'ups >= downs AND net >= 0' },
        askStability: { maxDriftCents: 5, window: 'spread persistence window' },
        crashDetection: { dropThresholdCents: 6, lookbackMinutes: 2 },
        downtrendFilter: { netDropCents: 3, downsRatio: 1.5 },
        crashMinData: 20,
      },

      sports,

      infrastructure: {
        marketPollIntervalMs: t.marketPollIntervalMs,
        heartbeatTimeoutMs: t.heartbeatTimeoutMs,
        espnRequired: true,
        gameEndingSeconds: 120,
        totalSeriesSubscribed: BOT_SERIES_PREFIXES.length,
      },
    });
  });

  // --- Session Actions ---
  app.post('/api/sessions/:ticker/close', (req, res) => {
    deps.sessionManager.windDownSession(req.params.ticker);
    res.json({ ok: true, message: `Wind-down initiated for ${req.params.ticker}` });
  });

  app.post('/api/sessions/:ticker/emergency', async (req, res) => {
    await deps.sessionManager.emergencyExitSession(req.params.ticker);
    res.json({ ok: true, message: `Emergency exit triggered for ${req.params.ticker}` });
  });

  // --- Aggregate Analysis ---
  app.get('/api/session-summary', (_req, res) => {
    try {
      const sessionDir = 'sessions';
      const files = readdirSync(sessionDir)
        .filter(f => f.endsWith('_summary.json'))
        .sort()
        .reverse();

      const sessions = files.map(f => {
        try { return JSON.parse(readFileSync(join(sessionDir, f), 'utf-8')); } catch { return null; }
      }).filter(Boolean);

      if (sessions.length === 0) {
        res.json({ error: 'No sessions found' });
        return;
      }

      const allTrades = sessions.flatMap((s: any) => s.trades ?? []).map((t: any) => ({
        ...t,
        netPnlCents: getCanonicalTradeNetPnl(t),
      }));
      const totalSessions = sessions.length;
      const totalTrades = allTrades.length;
      const wins = allTrades.filter((t: any) => t.netPnlCents > 0);
      const losses = allTrades.filter((t: any) => t.netPnlCents < 0);
      const netPnlCents = allTrades.reduce((sum: number, t: any) => sum + t.netPnlCents, 0);
      const grossProfitCents = wins.reduce((sum: number, t: any) => sum + t.netPnlCents, 0);
      const grossLossAbsCents = Math.abs(losses.reduce((sum: number, t: any) => sum + t.netPnlCents, 0));

      const sportMap = new Map<string, { trades: number; pnl: number; wins: number; losses: number; grossProfit: number; grossLossAbs: number }>();
      for (const t of allTrades) {
        const market = t.market as string;
        let sport = 'other';
        if (market.startsWith('KXNBA')) sport = 'NBA';
        else if (market.startsWith('KXNHL')) sport = 'NHL';
        else if (market.startsWith('KXNCAAMB')) sport = 'NCAAB';
        else if (market.startsWith('KXMLB')) sport = 'MLB';
        else if (market.includes('INTLFRIENDLY')) sport = 'FIFA';
        else if (market.includes('SOC') || market.includes('MLS') || market.includes('EPL') || market.includes('UCL') || market.includes('PREMIER')) sport = 'Soccer';

        const entry = sportMap.get(sport) ?? { trades: 0, pnl: 0, wins: 0, losses: 0, grossProfit: 0, grossLossAbs: 0 };
        entry.trades++;
        entry.pnl += t.netPnlCents;
        if (t.netPnlCents > 0) entry.wins++;
        if (t.netPnlCents < 0) entry.losses++;
        if (t.netPnlCents > 0) entry.grossProfit += t.netPnlCents;
        if (t.netPnlCents < 0) entry.grossLossAbs += Math.abs(t.netPnlCents);
        sportMap.set(sport, entry);
      }

      const exitTypeMap = new Map<string, { trades: number; pnl: number }>();
      for (const t of allTrades) {
        const entry = exitTypeMap.get(t.exitType) ?? { trades: 0, pnl: 0 };
        entry.trades++;
        entry.pnl += t.netPnlCents;
        exitTypeMap.set(t.exitType, entry);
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

      const worstTrades = [...allTrades]
        .sort((a: any, b: any) => a.netPnlCents - b.netPnlCents)
        .slice(0, 10)
        .map((t: any) => ({ market: t.market, side: t.side, entryPrice: t.entryPrice, exitPrice: t.exitPrice, netPnlCents: t.netPnlCents, exitType: t.exitType, holdTimeMs: t.holdTimeMs }));

      const bestTrades = [...allTrades]
        .sort((a: any, b: any) => b.netPnlCents - a.netPnlCents)
        .slice(0, 10)
        .map((t: any) => ({ market: t.market, side: t.side, entryPrice: t.entryPrice, exitPrice: t.exitPrice, netPnlCents: t.netPnlCents, exitType: t.exitType, holdTimeMs: t.holdTimeMs }));

      const currentSession = {
        trades: deps.sessionTracker.getTradeCount(),
        netPnlCents: deps.sessionTracker.getNetPnlCents(),
        dailyPnlCents: deps.riskManager.getDailyPnl(),
        invariantStats: deps.sessionTracker.getCurrentInvariantStats(),
      };
      const oldestSessionWithBalance = [...sessions]
        .filter((session: any) => (session.startingBalanceCents ?? 0) > 0)
        .sort((a: any, b: any) => String(a.startedAt).localeCompare(String(b.startedAt)))[0];
      const allTimeBase = oldestSessionWithBalance?.startingBalanceCents ?? null;
      const currentDayKey = [...dailyPnl.keys()].sort().at(-1) ?? null;
      const currentDayBase = currentDayKey ? dailyStartingBalance.get(currentDayKey)?.balance ?? null : null;
      const profitableDays = [...dailyPnl.values()].filter((pnl) => pnl > 0).length;
      const totalTradingDays = dailyPnl.size;

      const invariantTotals = sessions.reduce((acc: any, session: any) => {
        const stats = session.stats?.invariantStats;
        if (!stats) return acc;
        acc.totalEvents += stats.totalEvents ?? 0;
        acc.exposureCapBreaches += stats.exposureCapBreaches ?? 0;
        acc.positionSyncCorrections += stats.positionSyncCorrections ?? 0;
        acc.ledgerSyncCorrections += stats.ledgerSyncCorrections ?? 0;
        acc.ghostSharesDetected += stats.ghostSharesDetected ?? 0;
        acc.oversellDetections += stats.oversellDetections ?? 0;
        acc.staleOrdersCleared += stats.staleOrdersCleared ?? 0;
        acc.maxEffectiveExposure = Math.max(acc.maxEffectiveExposure, stats.maxEffectiveExposure ?? 0);
        acc.maxContractsHeld = Math.max(acc.maxContractsHeld, stats.maxContractsHeld ?? 0);
        acc.maxListedContracts = Math.max(acc.maxListedContracts, stats.maxListedContracts ?? 0);
        return acc;
      }, {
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
      });

      res.json({
        totalSessions,
        totalTrades,
        winCount: wins.length,
        lossCount: losses.length,
        winRate: totalTrades > 0 ? wins.length / totalTrades : 0,
        netPnlCents,
        avgWinCents: wins.length > 0 ? wins.reduce((s: number, t: any) => s + t.netPnlCents, 0) / wins.length : 0,
        avgLossCents: losses.length > 0 ? losses.reduce((s: number, t: any) => s + t.netPnlCents, 0) / losses.length : 0,
        avgHoldTimeMs: totalTrades > 0 ? allTrades.reduce((s: number, t: any) => s + (t.holdTimeMs ?? 0), 0) / totalTrades : 0,
        sportBreakdown: Object.fromEntries(
          [...sportMap.entries()].map(([sport, data]) => [
            sport,
            {
              trades: data.trades,
              pnl: data.pnl,
              wins: data.wins,
              losses: data.losses,
              winRate: data.trades > 0 ? data.wins / data.trades : 0,
              tradeShare: totalTrades > 0 ? data.trades / totalTrades : 0,
              profitFactor: data.grossLossAbs > 0 ? data.grossProfit / data.grossLossAbs : null,
            },
          ]),
        ),
        exitTypeBreakdown: Object.fromEntries(exitTypeMap),
        dailyPnl: Object.fromEntries([...dailyPnl.entries()].sort()),
        dailyReturnsPct: Object.fromEntries([...dailyReturnsPct.entries()].sort()),
        worstTrades,
        bestTrades,
        publicStats: {
          allTimeReturnPct: allTimeBase && allTimeBase > 0 ? netPnlCents / allTimeBase : null,
          currentDayReturnPct: currentDayBase && currentDayBase > 0 ? currentSession.dailyPnlCents / currentDayBase : null,
          profitFactor: grossLossAbsCents > 0 ? grossProfitCents / grossLossAbsCents : null,
          avgWinLossRatio: wins.length > 0 && losses.length > 0 ? Math.abs(
            (wins.reduce((s: number, t: any) => s + t.netPnlCents, 0) / wins.length)
            / (losses.reduce((s: number, t: any) => s + t.netPnlCents, 0) / losses.length),
          ) : null,
          profitableDayRate: totalTradingDays > 0 ? profitableDays / totalTradingDays : null,
          totalTradingDays,
          profitableDays,
        },
        currentSession,
        invariantTotals,
      });
    } catch {
      res.status(500).json({ error: 'Failed to generate summary' });
    }
  });

  // --- ESPN Matching Status ---
  app.get('/api/espn', (_req, res) => {
    const matched = deps.espnClock.getMatchedTickers();
    const unmatched = deps.espnClock.getUnmatchedTickers();

    const gameMap = new Map<string, { sport: string; homeTeam: string; awayTeam: string; state: string; detail: string; homeScore: number; awayScore: number; clock: string; period: number; tickers: string[] }>();
    for (const m of matched) {
      const gameKey = `${m.sport}:${m.homeTeam}-${m.awayTeam}`;
      const existing = gameMap.get(gameKey);
      if (existing) {
        existing.tickers.push(m.ticker);
      } else {
        gameMap.set(gameKey, {
          sport: m.sport,
          homeTeam: m.homeTeam,
          awayTeam: m.awayTeam,
          state: m.state,
          detail: m.detail,
          homeScore: m.homeScore,
          awayScore: m.awayScore,
          clock: m.clock,
          period: m.period,
          tickers: [m.ticker],
        });
      }
    }

    const unmatchedGameMap = new Map<string, { sport: string; teamStr: string; ageMinutes: number; tickers: string[] }>();
    for (const u of unmatched) {
      const key = `${u.sport}:${u.teamStr}`;
      const existing = unmatchedGameMap.get(key);
      if (existing) {
        existing.tickers.push(u.ticker);
      } else {
        unmatchedGameMap.set(key, {
          sport: u.sport,
          teamStr: u.teamStr,
          ageMinutes: u.ageMinutes,
          tickers: [u.ticker],
        });
      }
    }

    res.json({
      matchedGames: [...gameMap.values()].sort((a, b) => a.sport.localeCompare(b.sport) || a.homeTeam.localeCompare(b.homeTeam)),
      unmatchedGames: [...unmatchedGameMap.values()].sort((a, b) => a.sport.localeCompare(b.sport) || a.teamStr.localeCompare(b.teamStr)),
      totalMatched: matched.length,
      totalUnmatched: unmatched.length,
    });
  });

  // --- Graceful Shutdown ---
  app.post('/api/shutdown', (_req, res) => {
    deps.onGracefulShutdown();
    res.json({ ok: true, message: 'Graceful shutdown initiated' });
  });

  // --- Debug ---
  app.get('/api/debug/fills', async (_req, res) => {
    try {
      const result = await deps.rest.getRawFills(5);
      if (!result.ok) {
        res.status(500).json({ error: 'Failed to fetch fills' });
        return;
      }
      res.json(result.value);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.listen(port, () => {
    // Quiet start — logged by caller
  });
}
