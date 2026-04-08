import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildAggregateSummary,
  buildOfflineLiveResponse,
  buildOfflineStrategyResponse,
  cacheApiResponse,
  fetchEspnScheduleDirect,
  readCachedApiResponse,
  readSessionEntries,
  readSessionSummaries,
} from './offline-api';

const SESSIONS_DIR = resolve(__dirname, '..', 'sessions');
const BOT_API = 'http://localhost:3456';

/** Proxy a request to the bot API, preserving method and body */
async function proxyToBot(req: IncomingMessage): Promise<any | null> {
  try {
    const method = req.method ?? 'GET';
    const fetchOpts: RequestInit = {
      method,
      signal: AbortSignal.timeout(3000),
      headers: { 'Content-Type': 'application/json' },
    };

    // Forward request body for POST/PATCH/PUT
    if (method !== 'GET' && method !== 'HEAD') {
      const body = await new Promise<string>((resolve) => {
        let data = '';
        req.on('data', (chunk: Buffer) => { data += chunk.toString(); });
        req.on('end', () => resolve(data));
      });
      if (body) fetchOpts.body = body;
    }

    const resp = await fetch(`${BOT_API}${req.url}`, fetchOpts);
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'api-proxy',
      configureServer(server) {
        // Proxy ALL /api/* requests to the bot, preserving method + body.
        // Only fall back to disk for GET requests when bot is offline.
        server.middlewares.use(async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
          if (!req.url?.startsWith('/api/')) return next();

          const sendJson = (data: any, status = 200, source = 'live', note?: string) => {
            res.writeHead(status, {
              'Content-Type': 'application/json',
              'X-Dashboard-Source': source,
              'X-Dashboard-Checked-At': new Date().toISOString(),
              ...(note ? { 'X-Dashboard-Note': note } : {}),
            });
            res.end(JSON.stringify(data));
          };

          const url = new URL(req.url!, 'http://localhost');
          const datasetFilter = url.searchParams.get('dataset') ?? undefined;

          // Proxy to bot (preserves POST/PATCH/etc.)
          const botData = await proxyToBot(req);
          if (botData !== null) {
            if (req.method === 'GET') {
              cacheApiResponse(SESSIONS_DIR, url.pathname, botData);
            }
            sendJson(botData, 200, 'live');
            return;
          }

          // Non-GET requests can't fall back to disk — bot must be running
          if (req.method !== 'GET') {
            sendJson({ ok: false, error: 'Bot is offline — cannot perform this action' }, 503, 'offline', 'Bot is offline');
            return;
          }

          // Bot offline — handle GET requests from disk
          if (url.pathname === '/api/sessions' || url.pathname === '/api/sessions/history') {
            sendJson(readSessionSummaries(SESSIONS_DIR, datasetFilter), 200, 'disk', 'Loaded from session summaries on disk');
          } else if (url.pathname === '/api/sessions/:id/trades') {
            sendJson([], 200, 'disk', 'No trade entries found');
          } else if (/^\/api\/sessions\/[^/]+\/trades$/.test(url.pathname)) {
            const sessionId = decodeURIComponent(url.pathname.split('/')[3] ?? '');
            sendJson(readSessionEntries(SESSIONS_DIR, sessionId, 'trade'), 200, 'disk', 'Loaded from session ledger on disk');
          } else if (/^\/api\/sessions\/[^/]+\/events$/.test(url.pathname)) {
            const sessionId = decodeURIComponent(url.pathname.split('/')[3] ?? '');
            sendJson(readSessionEntries(SESSIONS_DIR, sessionId, 'invariant'), 200, 'disk', 'Loaded from session ledger on disk');
          } else if (url.pathname === '/api/config') {
            const cached = readCachedApiResponse<Record<string, unknown>>(SESSIONS_DIR, '/api/config');
            if (cached) {
              sendJson({ ...cached, _cached: true }, 200, 'cache', 'Showing last cached config snapshot');
            } else {
              sendJson({ offline: true, message: 'Bot offline, no cached config' }, 200, 'offline', 'No cached config snapshot found');
            }
          } else if (url.pathname === '/api/preflight') {
            const cached = readCachedApiResponse(SESSIONS_DIR, '/api/preflight');
            if (cached) {
              sendJson(cached, 200, 'cache', 'Showing last startup preflight snapshot');
            } else {
              sendJson(buildOfflineLiveResponse(SESSIONS_DIR).preflight, 200, 'offline', 'No cached startup preflight found');
            }
          } else if (url.pathname === '/api/strategy') {
            sendJson(buildOfflineStrategyResponse(SESSIONS_DIR), 200, 'cache', 'Showing cached strategy/config snapshot');
          } else if (url.pathname === '/api/live') {
            sendJson(buildOfflineLiveResponse(SESSIONS_DIR), 200, 'cache', 'Showing cached operator snapshot');
          } else if (url.pathname === '/api/trades') {
            const cachedTrades = readCachedApiResponse(SESSIONS_DIR, '/api/trades');
            sendJson(cachedTrades ?? [], 200, cachedTrades ? 'cache' : 'offline', cachedTrades ? 'Showing cached trade ledger snapshot' : 'No cached live trade ledger found');
          } else if (url.pathname === '/api/session-summary') {
            sendJson(buildAggregateSummary(readSessionSummaries(SESSIONS_DIR, datasetFilter)), 200, 'disk', 'Loaded from session summaries on disk');
          } else if (url.pathname === '/api/espn') {
            try {
              sendJson(await fetchEspnScheduleDirect(SESSIONS_DIR), 200, 'direct', 'Loaded directly from ESPN because the bot is offline');
            } catch {
              sendJson({ offline: true, message: 'Could not fetch ESPN schedule' }, 200, 'offline', 'Could not reach ESPN or load cached schedule');
            }
          } else {
            sendJson({ offline: true, message: 'Bot is not running' }, 200, 'offline', 'Bot is offline and no disk fallback exists for this endpoint');
          }
        });
      },
    },
  ],
  server: {
    port: 5173,
  },
  build: {
    outDir: 'dist',
  },
});
