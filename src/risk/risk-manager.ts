import { watch } from 'node:fs';
import { existsSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Cents, MarketTicker } from '../api/types.js';
import { cents } from '../api/types.js';
import type { RiskLimits } from '../config.js';
import type pino from 'pino';

const DAILY_PNL_FILE = 'daily_pnl.json';

interface DailyPnlState {
  date: string;
  pnlCents: number;
  trades: number;
  lastUpdated: string;
}

function loadDailyPnl(dir: string, logger: pino.Logger): DailyPnlState | null {
  const filePath = join(dir, DAILY_PNL_FILE);
  try {
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as DailyPnlState;
    logger.info({ date: raw.date, pnlCents: raw.pnlCents, trades: raw.trades }, 'Loaded persistent daily P&L');
    return raw;
  } catch (e) {
    logger.warn({ err: e }, 'Failed to load daily P&L file — starting fresh');
    return null;
  }
}

function saveDailyPnl(dir: string, state: DailyPnlState): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, DAILY_PNL_FILE), JSON.stringify(state, null, 2) + '\n');
}

export interface EntryCheck {
  allowed: boolean;
  reason?: string;
}

export class RiskManager {
  private readonly limits: RiskLimits;
  private readonly logger: pino.Logger;
  private readonly sessionDir: string;

  private killed = false;
  private dailyRealizedPnlCents: Cents = cents(0);
  private dailyResetDate: string;
  private dailyTradeCount = 0;
  private activeSessionCount = 0;
  private deployedCapitalCents: Cents = cents(0);
  private sessionCapitalPerMarket = new Map<string, Cents>();
  private watcher: ReturnType<typeof watch> | null = null;
  private insufficientBalancePausedUntil = 0;
  private startingBalanceCents: Cents = cents(0);
  private lastKnownBalanceCents: Cents = cents(0);
  private lastBalanceUpdateMs = 0;

  constructor(limits: RiskLimits, logger: pino.Logger, sessionDir = 'sessions') {
    this.limits = limits;
    this.logger = logger.child({ component: 'risk-manager' });
    this.sessionDir = sessionDir;
    this.dailyResetDate = this.tradingDate();

    const saved = loadDailyPnl(this.sessionDir, this.logger);
    if (saved && saved.date === this.dailyResetDate) {
      this.dailyRealizedPnlCents = cents(saved.pnlCents);
      this.dailyTradeCount = saved.trades;
      this.logger.info({ pnlCents: saved.pnlCents, trades: saved.trades }, 'Restored daily P&L from file');
    }

    if (limits.killSwitch) {
      this.activateKillSwitch('Configured with killSwitch=true');
    }
  }

  setupKillSwitch(): void {
    const handler = (signal: string) => {
      this.activateKillSwitch(`Received ${signal}`);
    };

    process.on('SIGINT', () => handler('SIGINT'));
    process.on('SIGTERM', () => handler('SIGTERM'));

    try {
      this.watcher = watch('.', (_, filename) => {
        if (filename === 'kill.lock' && existsSync('kill.lock')) {
          this.activateKillSwitch('kill.lock file detected');
        }
      });
    } catch {
      this.logger.warn('Could not set up kill.lock file watcher');
    }
  }

  /** Can a new session be created? Checks session count + kill switch + daily loss. */
  canCreateSession(): EntryCheck {
    this.maybeResetDaily();

    if (this.killed) {
      return { allowed: false, reason: 'Kill switch activated' };
    }

    if (this.activeSessionCount >= this.limits.maxActiveSessions) {
      return { allowed: false, reason: `Max active sessions (${this.limits.maxActiveSessions}) reached` };
    }

    if (this.dailyRealizedPnlCents <= -this.limits.dailyLossLimitCents) {
      return { allowed: false, reason: `Daily loss limit reached (${this.dailyRealizedPnlCents}c)` };
    }

    const balancePnl = this.getBalancePnl();
    const adjustedBalancePnl = balancePnl + this.deployedCapitalCents;
    if (this.lastBalanceUpdateMs > 0 && adjustedBalancePnl <= -this.limits.dailyLossLimitCents) {
      return { allowed: false, reason: `Daily loss limit reached (balance PnL: ${adjustedBalancePnl}c)` };
    }

    return { allowed: true };
  }

  registerSession(): void {
    this.activeSessionCount++;
    this.logger.info({ activeSessionCount: this.activeSessionCount }, 'Session registered');
  }

  unregisterSession(): void {
    this.activeSessionCount = Math.max(0, this.activeSessionCount - 1);
    this.logger.info({ activeSessionCount: this.activeSessionCount }, 'Session unregistered');
  }

  /** Can a session place a buy order? Checks capital limits. */
  canBuy(market: MarketTicker, costCents: Cents): EntryCheck {
    this.maybeResetDaily();

    if (this.killed) {
      return { allowed: false, reason: 'Kill switch activated' };
    }

    if (Date.now() < this.insufficientBalancePausedUntil) {
      return { allowed: false, reason: 'Paused after insufficient balance' };
    }
    this.insufficientBalancePausedUntil = 0;

    if (this.dailyRealizedPnlCents <= -this.limits.dailyLossLimitCents) {
      return { allowed: false, reason: `Daily loss limit reached (${this.dailyRealizedPnlCents}c)` };
    }

    const projectedCapital = this.deployedCapitalCents + costCents;
    if (projectedCapital > this.limits.maxCapitalDeployed) {
      return { allowed: false, reason: `Would exceed max capital deployed ($${(this.limits.maxCapitalDeployed / 100).toFixed(2)})` };
    }

    const marketCap = this.sessionCapitalPerMarket.get(market) ?? cents(0);
    if (marketCap + costCents > this.limits.maxCapitalPerMarketCents) {
      return { allowed: false, reason: `Would exceed per-market cap ($${(this.limits.maxCapitalPerMarketCents / 100).toFixed(2)})` };
    }

    return { allowed: true };
  }

  pauseForInsufficientBalance(): void {
    const pauseMs = 30_000;
    this.insufficientBalancePausedUntil = Date.now() + pauseMs;
    this.logger.warn({ pauseMs }, 'Pausing new entries due to insufficient balance');
  }

  confirmBuy(market: MarketTicker, costCents: Cents): void {
    this.deployedCapitalCents = cents(this.deployedCapitalCents + costCents);
    const prev = this.sessionCapitalPerMarket.get(market) ?? cents(0);
    this.sessionCapitalPerMarket.set(market, cents(prev + costCents));
    this.logger.debug({ market, costCents, deployedCapital: this.deployedCapitalCents }, 'Buy confirmed');
  }

  /** Force open capital for a market to match exchange truth. Does not change realized P&L. */
  syncMarketCapital(market: MarketTicker, openCostCents: Cents): void {
    const prev = this.sessionCapitalPerMarket.get(market) ?? cents(0);
    const delta = openCostCents - prev;
    this.deployedCapitalCents = cents(Math.max(0, this.deployedCapitalCents + delta));

    if (openCostCents <= 0) {
      this.sessionCapitalPerMarket.delete(market);
    } else {
      this.sessionCapitalPerMarket.set(market, openCostCents);
    }

    this.logger.warn({ market, previousOpenCostCents: prev, openCostCents, deployedCapital: this.deployedCapitalCents }, 'Synchronized market capital to exchange position');
  }

  /** Apply realized P&L drift discovered during exchange-ledger reconciliation. */
  syncRealizedPnlDelta(market: MarketTicker, pnlDeltaCents: Cents, tradeDelta = 0): void {
    if (pnlDeltaCents === 0 && tradeDelta === 0) return;

    this.dailyRealizedPnlCents = cents(this.dailyRealizedPnlCents + pnlDeltaCents);
    this.dailyTradeCount = Math.max(0, this.dailyTradeCount + tradeDelta);

    saveDailyPnl(this.sessionDir, {
      date: this.dailyResetDate,
      pnlCents: this.dailyRealizedPnlCents,
      trades: this.dailyTradeCount,
      lastUpdated: new Date().toISOString(),
    });

    this.logger.warn({ market, pnlDeltaCents, tradeDelta, dailyPnl: this.dailyRealizedPnlCents, dailyTrades: this.dailyTradeCount }, 'Synchronized realized P&L to exchange ledger');
  }

  recordSell(market: MarketTicker, releasedCostCents: Cents, pnlCents: Cents): void {
    this.deployedCapitalCents = cents(Math.max(0, this.deployedCapitalCents - releasedCostCents));
    const prev = this.sessionCapitalPerMarket.get(market) ?? cents(0);
    const updated = cents(Math.max(0, prev - releasedCostCents));
    if (updated <= 0) {
      this.sessionCapitalPerMarket.delete(market);
    } else {
      this.sessionCapitalPerMarket.set(market, updated);
    }

    this.dailyRealizedPnlCents = cents(this.dailyRealizedPnlCents + pnlCents);
    this.dailyTradeCount++;

    saveDailyPnl(this.sessionDir, {
      date: this.dailyResetDate,
      pnlCents: this.dailyRealizedPnlCents,
      trades: this.dailyTradeCount,
      lastUpdated: new Date().toISOString(),
    });

    this.logger.debug({ market, releasedCostCents, pnlCents, dailyPnl: this.dailyRealizedPnlCents }, 'Sell recorded');
  }

  isKilled(): boolean {
    return this.killed;
  }

  getDailyPnl(): Cents {
    return this.dailyRealizedPnlCents;
  }

  getDailyTradeCount(): number {
    return this.dailyTradeCount;
  }

  getActiveSessionCount(): number {
    return this.activeSessionCount;
  }

  getDeployedCapital(): Cents {
    return this.deployedCapitalCents;
  }

  setStartingBalance(balanceCents: Cents): void {
    this.startingBalanceCents = balanceCents;
    this.lastKnownBalanceCents = balanceCents;
    this.lastBalanceUpdateMs = Date.now();
  }

  updateBalance(balanceCents: Cents): void {
    this.lastKnownBalanceCents = balanceCents;
    this.lastBalanceUpdateMs = Date.now();
  }

  getBalancePnl(): Cents {
    return cents(this.lastKnownBalanceCents - this.startingBalanceCents);
  }

  getLastKnownBalance(): Cents {
    return this.lastKnownBalanceCents;
  }

  getStartingBalance(): Cents {
    return this.startingBalanceCents;
  }

  private activateKillSwitch(reason: string): void {
    if (this.killed) return;
    this.killed = true;
    this.logger.fatal({ reason }, 'KILL SWITCH ACTIVATED');

    try {
      writeFileSync('kill.ack', `Kill switch activated: ${reason}\nTimestamp: ${new Date().toISOString()}\n`);
    } catch {
      this.logger.error('Failed to write kill.ack');
    }
  }

  private maybeResetDaily(): void {
    const today = this.tradingDate();
    if (today !== this.dailyResetDate) {
      this.logger.info({ previousPnl: this.dailyRealizedPnlCents, trades: this.dailyTradeCount, date: this.dailyResetDate }, 'Daily P&L reset');
      this.dailyRealizedPnlCents = cents(0);
      this.dailyTradeCount = 0;
      this.dailyResetDate = today;
      saveDailyPnl(this.sessionDir, { date: today, pnlCents: 0, trades: 0, lastUpdated: new Date().toISOString() });
    }
  }

  private tradingDate(): string {
    const now = new Date();
    const cutoff = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    cutoff.setHours(cutoff.getHours() - 8);
    return cutoff.toISOString().slice(0, 10);
  }

  destroy(): void {
    this.watcher?.close();
  }
}
