import { z } from 'zod';
import { cents, contracts } from './api/types.js';
import type { Cents, Contracts } from './api/types.js';

const envSchema = z.object({
  KALSHI_KEY_ID: z.string().min(1, 'KALSHI_KEY_ID is required'),
  KALSHI_KEY_PATH: z.string().min(1, 'KALSHI_KEY_PATH is required'),
  KALSHI_ENVIRONMENT: z.enum(['demo', 'production']).default('demo'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
});

const API_URLS = {
  demo: {
    rest: 'https://demo-api.kalshi.co/trade-api/v2',
    ws: 'wss://demo-api.kalshi.co/trade-api/ws/v2',
  },
  production: {
    rest: 'https://api.elections.kalshi.com/trade-api/v2',
    ws: 'wss://api.elections.kalshi.com/trade-api/ws/v2',
  },
} as const;

export interface RiskLimits {
  maxActiveSessions: number;
  positionSize: Contracts;
  dailyLossLimitCents: Cents;
  maxCapitalDeployed: Cents;
  minTimeToResolutionMs: number;
  killSwitch: boolean;
  maxContractsPerMarket: Contracts;
  maxCapitalPerMarketCents: Cents;
}

export interface TimingConfig {
  entryTimeoutMs: number;
  heartbeatTimeoutMs: number;
  marketPollIntervalMs: number;
  spreadPersistenceSnapshots: number;
  minSpreadPercent: number;
  maxSpreadPercent: number;
  minDepth: number;
  minExitDepth: number;
  minSubstantialDepth: number;
  minEntryPrice: Cents;
  maxEntryPrice: Cents;
  sessionRepriceIntervalMs: number;
  sessionEntryFloorCents: number;
  sessionSubstantialDepth: number;
}

export interface Config {
  kalshiKeyId: string;
  kalshiKeyPath: string;
  environment: 'demo' | 'production';
  restUrl: string;
  wsUrl: string;
  logLevel: string;
  nodeEnv: string;
  risk: RiskLimits;
  timing: TimingConfig;
}

const DEFAULT_RISK: RiskLimits = {
  maxActiveSessions: 8,
  positionSize: contracts(3),
  dailyLossLimitCents: cents(1000),     // $10.00
  maxCapitalDeployed: cents(2500),       // $25.00
  minTimeToResolutionMs: 300_000,        // 5 minutes
  killSwitch: false,
  maxContractsPerMarket: contracts(3),   // start conservative, bump to 6 after validation
  maxCapitalPerMarketCents: cents(800),  // $8.00 max per market
};

const DEFAULT_TIMING: TimingConfig = {
  entryTimeoutMs: 60_000,
  heartbeatTimeoutMs: 60_000,
  marketPollIntervalMs: 60_000,
  spreadPersistenceSnapshots: 3,
  minDepth: 200,
  minExitDepth: 100,
  minSubstantialDepth: 20,
  minSpreadPercent: 8,
  maxSpreadPercent: 15,
  minEntryPrice: cents(76),
  maxEntryPrice: cents(91),
  sessionRepriceIntervalMs: 2_000,
  sessionEntryFloorCents: 2,
  sessionSubstantialDepth: 50,
};

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = envSchema.parse(env);

  if (parsed.KALSHI_ENVIRONMENT === 'production') {
    console.warn('⚠ PRODUCTION MODE - Trading with real money');
  }

  const urls = API_URLS[parsed.KALSHI_ENVIRONMENT];

  return {
    kalshiKeyId: parsed.KALSHI_KEY_ID,
    kalshiKeyPath: parsed.KALSHI_KEY_PATH,
    environment: parsed.KALSHI_ENVIRONMENT,
    restUrl: urls.rest,
    wsUrl: urls.ws,
    logLevel: parsed.LOG_LEVEL,
    nodeEnv: parsed.NODE_ENV,
    risk: { ...DEFAULT_RISK },
    timing: { ...DEFAULT_TIMING },
  };
}
