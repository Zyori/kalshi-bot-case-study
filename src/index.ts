import { loadConfig } from './config.js';
import { getLogger } from './logging/logger.js';
import { KalshiRestClient } from './api/kalshi-rest.js';
import { KalshiWsClient } from './api/kalshi-ws.js';
import { RiskManager } from './risk/risk-manager.js';
import { PriorityRateLimiter } from './risk/rate-limiter.js';
import { SessionTracker } from './logging/session-tracker.js';
import { EspnGameClock } from './api/espn-game-clock.js';
import { MarketRegistry } from './bot/market-registry.js';
import { Scanner } from './bot/scanner.js';
import { Startup } from './bot/startup.js';
import { SessionManager } from './session/session-manager.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createServer } from 'node:net';
import { acquireInstanceLock, releaseInstanceLock } from './bot/instance-lock.js';

// --- Singleton Guard: crash immediately if another instance is running ---
const SINGLETON_PORT = 3456;
const INSTANCE_LOCK_PATH = 'sessions/bot.instance.lock';
await new Promise<void>((resolve, reject) => {
  const probe = createServer();
  probe.once('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`FATAL: Port ${SINGLETON_PORT} already in use. Another bot instance is running. Exiting.`);
      process.exit(99);
    }
    reject(err);
  });
  probe.listen(SINGLETON_PORT, () => {
    probe.close(() => resolve());
  });
});

const instanceLock = acquireInstanceLock(INSTANCE_LOCK_PATH);

const releaseLockAndExit = (code: number): never => {
  releaseInstanceLock(INSTANCE_LOCK_PATH);
  process.exit(code);
};

process.on('exit', () => {
  releaseInstanceLock(INSTANCE_LOCK_PATH);
});

// --- Bootstrap ---

const config = loadConfig();
const logger = getLogger(config.logLevel, config.nodeEnv);

logger.info({ environment: config.environment }, 'Starting Kalshi Bot');
logger.info({ pid: instanceLock.pid, lockPath: INSTANCE_LOCK_PATH }, 'Instance lock acquired');

const rest = new KalshiRestClient(config, logger);
const ws = new KalshiWsClient(config, logger);
const riskManager = new RiskManager(config.risk, logger);
const espnClock = new EspnGameClock(logger, 15_000);
const rateLimiter = new PriorityRateLimiter();
const sessionTracker = new SessionTracker();
const registry = new MarketRegistry();

riskManager.setupKillSwitch();

const sessionManager = new SessionManager({
  config, logger, rest, riskManager, rateLimiter, registry, sessionTracker,
});

let startupRef: Startup | null = null;

const scanner = new Scanner({
  config, logger, sessionManager, riskManager, espnClock, rest, registry, sessionTracker,
  isShuttingDown: () => startupRef?.isShuttingDown() ?? false,
});

const startup = new Startup({
  config, logger, sessionManager, riskManager, rest, ws, registry, scanner, sessionTracker, espnClock,
});
startupRef = startup;

startup.setupSignalHandlers();

// --- Event Loop Monitoring ---

const eld = monitorEventLoopDelay({ resolution: 20 });
eld.enable();

setInterval(() => {
  const p99 = eld.percentile(99) / 1e6;
  if (p99 > 50) {
    logger.warn({ p99Ms: p99.toFixed(2) }, 'Event loop delay exceeds 50ms');
  }
  eld.reset();
}, 30_000);

// --- Run ---

startup.startup().catch((err: Error) => {
  logger.fatal({ err }, 'Fatal startup error');
  releaseLockAndExit(1);
});
