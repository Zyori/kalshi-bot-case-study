/**
 * Standalone dashboard server — serves the built dashboard + sessions API
 * even when the bot is offline. Run: npx tsx dashboard/serve.ts
 *
 * When the bot IS running, it proxies /api/live and /api/trades to the bot.
 * When the bot is offline, those endpoints return graceful "offline" responses
 * while /api/sessions and /api/session-summary still work from disk.
 */

import express from 'express';
import { existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildAggregateSummary,
  buildOfflineLiveResponse,
  buildOfflineStrategyResponse,
  cacheApiResponse,
  fetchEspnScheduleDirect,
  readCachedApiResponse,
  readSessionEntries,
  readSessionSummaries,
} from './offline-api.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = 5173;
const BOT_API = 'http://localhost:3456';
const SESSIONS_DIR = resolve(__dirname, '..', 'sessions');

const app = express();

function sendJson(res: express.Response, data: any, source: string, note?: string, status = 200): void {
  res.setHeader('X-Dashboard-Source', source);
  res.setHeader('X-Dashboard-Checked-At', new Date().toISOString());
  if (note) res.setHeader('X-Dashboard-Note', note);
  res.status(status).json(data);
}

async function proxyToBot(req: express.Request): Promise<{ ok: boolean; data: any | null; status: number }> {
  try {
    const response = await fetch(`${BOT_API}${req.originalUrl}`, { signal: AbortSignal.timeout(2000) });
    if (!response.ok) {
      return { ok: false, data: null, status: response.status };
    }
    return { ok: true, data: await response.json(), status: response.status };
  } catch {
    return { ok: false, data: null, status: 503 };
  }
}

app.get('/api/sessions', (req, res) => {
  const dataset = req.query.dataset as string | undefined;
  sendJson(res, readSessionSummaries(SESSIONS_DIR, dataset), 'disk', 'Loaded from session summaries on disk');
});

app.get('/api/sessions/history', (req, res) => {
  const dataset = req.query.dataset as string | undefined;
  sendJson(res, readSessionSummaries(SESSIONS_DIR, dataset), 'disk', 'Loaded from session summaries on disk');
});

app.get('/api/sessions/:id/trades', (req, res) => {
  sendJson(res, readSessionEntries(SESSIONS_DIR, req.params.id, 'trade'), 'disk', 'Loaded from session ledger on disk');
});

app.get('/api/sessions/:id/events', (req, res) => {
  sendJson(res, readSessionEntries(SESSIONS_DIR, req.params.id, 'invariant'), 'disk', 'Loaded from session ledger on disk');
});

app.get('/api/session-summary', (req, res) => {
  const dataset = req.query.dataset as string | undefined;
  sendJson(res, buildAggregateSummary(readSessionSummaries(SESSIONS_DIR, dataset)), 'disk', 'Loaded from session summaries on disk');
});

app.get('/api/live', async (req, res) => {
  const proxied = await proxyToBot(req);
  if (proxied.ok) {
    cacheApiResponse(SESSIONS_DIR, '/api/live', proxied.data);
    sendJson(res, proxied.data, 'live');
    return;
  }
  sendJson(res, buildOfflineLiveResponse(SESSIONS_DIR), 'cache', 'Showing cached operator snapshot');
});

app.get('/api/trades', async (req, res) => {
  const proxied = await proxyToBot(req);
  if (proxied.ok) {
    cacheApiResponse(SESSIONS_DIR, '/api/trades', proxied.data);
    sendJson(res, proxied.data, 'live');
    return;
  }
  const cachedTrades = readCachedApiResponse<any[]>(SESSIONS_DIR, '/api/trades');
  sendJson(
    res,
    cachedTrades ?? [],
    cachedTrades ? 'cache' : 'offline',
    cachedTrades ? 'Showing cached trade ledger snapshot' : 'No cached live trade ledger found',
  );
});

app.get('/api/config', async (req, res) => {
  const proxied = await proxyToBot(req);
  if (proxied.ok) {
    cacheApiResponse(SESSIONS_DIR, '/api/config', proxied.data);
    sendJson(res, proxied.data, 'live');
    return;
  }
  const cached = readCachedApiResponse<any>(SESSIONS_DIR, '/api/config');
  if (cached) {
    sendJson(res, { ...cached, _cached: true }, 'cache', 'Showing last cached config snapshot');
    return;
  }
  sendJson(res, { offline: true, message: 'Bot is not running and no cached config found' }, 'offline', 'No cached config snapshot found');
});

app.get('/api/preflight', async (req, res) => {
  const proxied = await proxyToBot(req);
  if (proxied.ok) {
    cacheApiResponse(SESSIONS_DIR, '/api/preflight', proxied.data);
    sendJson(res, proxied.data, 'live');
    return;
  }
  const cached = readCachedApiResponse<any>(SESSIONS_DIR, '/api/preflight');
  if (cached) {
    sendJson(res, cached, 'cache', 'Showing last startup preflight snapshot');
    return;
  }
  sendJson(res, buildOfflineLiveResponse(SESSIONS_DIR).preflight, 'offline', 'No cached startup preflight found');
});

app.get('/api/strategy', async (req, res) => {
  const proxied = await proxyToBot(req);
  if (proxied.ok) {
    cacheApiResponse(SESSIONS_DIR, '/api/strategy', proxied.data);
    sendJson(res, proxied.data, 'live');
    return;
  }
  sendJson(res, buildOfflineStrategyResponse(SESSIONS_DIR), 'cache', 'Showing cached strategy/config snapshot');
});

app.get('/api/espn', async (req, res) => {
  const proxied = await proxyToBot(req);
  if (proxied.ok) {
    sendJson(res, proxied.data, 'live');
    return;
  }
  try {
    sendJson(res, await fetchEspnScheduleDirect(SESSIONS_DIR), 'direct', 'Loaded directly from ESPN because the bot is offline');
  } catch {
    sendJson(res, { offline: true, message: 'Could not fetch ESPN schedule' }, 'offline', 'Could not reach ESPN or load cached schedule');
  }
});

// --- Serve built dashboard (fallback to Vite dev redirect) ---

const distDir = resolve(__dirname, 'dist');
if (existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('/{*path}', (_req, res) => {
    res.sendFile(join(distDir, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.send(`
      <html><body style="font-family:monospace;padding:2rem;background:#1a1a2e;color:#e0e0e0">
        <h2>Dashboard not built yet</h2>
        <p>Run <code>cd dashboard && npm run build</code> first, or use <code>npm run dev</code> for development.</p>
        <p>Sessions API is still available at <a href="/api/sessions">/api/sessions</a> and <a href="/api/session-summary">/api/session-summary</a></p>
      </body></html>
    `);
  });
}

app.listen(PORT, () => {
  console.log(`Dashboard server running at http://localhost:${PORT}`);
  console.log(`Sessions dir: ${SESSIONS_DIR}`);
  console.log(`Bot API proxy: ${BOT_API} (will gracefully degrade if offline)`);
});
