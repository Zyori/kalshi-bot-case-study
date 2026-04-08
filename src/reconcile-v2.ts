/**
 * V2 PnL Reconciliation Script
 *
 * Standalone script that reconciles all V2 session trades against Kalshi's actual fill data.
 * Usage: npx tsx src/reconcile-v2.ts
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { getLogger } from './logging/logger.js';
import { KalshiRestClient } from './api/kalshi-rest.js';
import { reconcileTradeWithKalshi } from './utils/kalshi-reconcile.js';
import { getCanonicalTradeNetPnl, getEstimatedTradeNetPnl } from './logging/session-tracker.js';

const config = loadConfig();
const logger = getLogger('warn');
const rest = new KalshiRestClient(config, logger);

interface TradeRecord {
  market: string;
  eventTicker?: string | null;
  sport: string;
  side: 'yes' | 'no';
  entryPrice: number;
  exitPrice: number;
  exitType: string;
  temperature: string;
  netPnlCents: number;
  contracts: number;
  enteredAt: string;
  closedAt: string;
  holdTimeMs: number;
  estimatedPnlCents?: number;
  kalshiPnlCents?: number;
  kalshiFeesCents?: number;
  kalshiContracts?: number;
}

interface SessionSummary {
  sessionId: string;
  dataset?: string;
  trades: TradeRecord[];
}

const RATE_LIMIT_MS = 200;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const WRITE_MODE = process.argv.includes('--write');

async function main() {
  if (WRITE_MODE) console.log('*** WRITE MODE — will update session summary files ***\n');

  // Step 1: Load V2 sessions
  const sessionDir = 'sessions';
  const files = readdirSync(sessionDir)
    .filter(f => f.endsWith('_summary.json'))
    .sort();

  const v2Sessions: Array<SessionSummary & { _filename: string }> = [];
  for (const f of files) {
    try {
      const data: SessionSummary = JSON.parse(readFileSync(join(sessionDir, f), 'utf-8'));
      if (data.dataset === 'v2') v2Sessions.push({ ...data, _filename: f });
    } catch { /* skip corrupt files */ }
  }

  if (v2Sessions.length === 0) {
    console.log('No V2 sessions found.');
    return;
  }

  // Step 2: Flatten trades and collect unique markets
  // Keep references to original trade objects so we can mutate + write back
  const allTrades: Array<{ trade: TradeRecord; sessionId: string; session: SessionSummary & { _filename: string } }> = [];
  for (const session of v2Sessions) {
    for (const trade of session.trades) {
      allTrades.push({ trade, sessionId: session.sessionId, session });
    }
  }

  const uniqueMarkets = [...new Set(allTrades.map(t => t.trade.market))];
  console.log(`Found ${allTrades.length} trades across ${v2Sessions.length} V2 sessions (${uniqueMarkets.length} unique markets)\n`);

  // Step 3: Reconcile each trade with Kalshi
  let totalEstimated = 0;
  let totalActual = 0;
  let totalDrift = 0;
  let reconciledCount = 0;
  let unreconciledCount = 0;
  let abandonedCount = 0;
  const modifiedSessions = new Set<string>();

  const rows: string[] = [];

  for (const { trade, sessionId, session } of allTrades) {
    const estimatedPnl = getEstimatedTradeNetPnl(trade as any);
    const actualPnl = getCanonicalTradeNetPnl(trade as any);
    totalEstimated += estimatedPnl;

    // If already reconciled in the session file, use that
    if (trade.kalshiPnlCents != null) {
      totalActual += trade.kalshiPnlCents;
      totalDrift += trade.kalshiPnlCents - estimatedPnl;
      reconciledCount++;
      rows.push(formatRow(sessionId, trade.market, trade.side, trade.contracts, estimatedPnl, trade.kalshiPnlCents, trade.kalshiPnlCents - estimatedPnl));
      continue;
    }

    // Check for abandoned positions (exitPrice === 0 or exitType missing)
    if (trade.exitPrice === 0 || !trade.closedAt) {
      abandonedCount++;
      totalActual += actualPnl; // Use estimate as-is for abandoned
      rows.push(formatRow(sessionId, trade.market, trade.side, trade.contracts, estimatedPnl, null, null, 'ABANDONED'));
      continue;
    }

    // Fetch from Kalshi
    await sleep(RATE_LIMIT_MS);
    const result = await reconcileTradeWithKalshi(rest, trade.market, trade.side, trade.enteredAt, trade.closedAt, logger);

    if (result) {
      const drift = result.kalshiPnlCents - estimatedPnl;
      totalActual += result.kalshiPnlCents;
      totalDrift += drift;
      reconciledCount++;
      rows.push(formatRow(sessionId, trade.market, trade.side, trade.contracts, estimatedPnl, result.kalshiPnlCents, drift));

      // Write back to trade object (mutates the session's trade array)
      if (WRITE_MODE) {
        trade.estimatedPnlCents = estimatedPnl;
        trade.kalshiPnlCents = result.kalshiPnlCents;
        trade.kalshiFeesCents = result.kalshiFeesCents;
        trade.kalshiContracts = result.kalshiContracts;
        modifiedSessions.add(session._filename);
      }
    } else {
      unreconciledCount++;
      totalActual += actualPnl; // Use estimate as fallback
      rows.push(formatRow(sessionId, trade.market, trade.side, trade.contracts, estimatedPnl, null, null, 'NO_FILLS'));
    }
  }

  // Write modified sessions back to disk
  if (WRITE_MODE && modifiedSessions.size > 0) {
    for (const filename of modifiedSessions) {
      const session = v2Sessions.find(s => s._filename === filename);
      if (!session) continue;
      const { _filename, ...data } = session;
      writeFileSync(join(sessionDir, filename), JSON.stringify(data, null, 2) + '\n');
      console.log(`Updated: ${filename}`);
    }
  }

  // Step 4: Print table
  const header = padRight('Session', 24) + padRight('Market', 42) + padRight('Side', 6) + padRight('Qty', 5) + padRight('Est PnL', 10) + padRight('Kalshi PnL', 12) + padRight('Drift', 8) + 'Status';
  console.log(header);
  console.log('-'.repeat(header.length));
  for (const row of rows) {
    console.log(row);
  }

  // Step 5: Print summary
  console.log('\n' + '='.repeat(60));
  console.log(`Total trades:       ${allTrades.length}`);
  console.log(`Reconciled:         ${reconciledCount}`);
  console.log(`Unreconciled:       ${unreconciledCount}`);
  console.log(`Abandoned:          ${abandonedCount}`);
  console.log(`Est. total PnL:     ${formatCents(totalEstimated)}`);
  console.log(`Kalshi total PnL:   ${formatCents(totalActual)}`);
  console.log(`Total drift:        ${formatCents(totalDrift)}`);
  console.log('='.repeat(60));
}

function formatRow(session: string, market: string, side: string, qty: number, estPnl: number, kalshiPnl: number | null, drift: number | null, status?: string): string {
  return padRight(session, 24)
    + padRight(market.slice(0, 40), 42)
    + padRight(side, 6)
    + padRight(String(qty), 5)
    + padRight(formatCents(estPnl), 10)
    + padRight(kalshiPnl != null ? formatCents(kalshiPnl) : '—', 12)
    + padRight(drift != null ? formatCents(drift) : '—', 8)
    + (status ?? (drift === 0 ? 'OK' : drift != null ? 'DRIFT' : ''));
}

function formatCents(c: number): string {
  const sign = c >= 0 ? '+' : '';
  return `${sign}${c}c`;
}

function padRight(s: string, len: number): string {
  return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
