import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { KalshiWsClient } from '../../src/api/kalshi-ws.js';
import { cents } from '../../src/api/types.js';
import type { Config } from '../../src/config.js';
import pino from 'pino';
import { writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyPath = join(tmpdir(), 'test-kalshi-ws-key.pem');
writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));

const testConfig: Config = {
  kalshiKeyId: 'test-key',
  kalshiKeyPath: keyPath,
  environment: 'demo',
  restUrl: 'https://demo-api.kalshi.co/trade-api/v2',
  wsUrl: 'wss://demo-api.kalshi.co/trade-api/ws/v2',
  logLevel: 'silent',
  nodeEnv: 'test',
  risk: {
    maxOpenPositions: 1,
    maxPositionsPerMarket: 1,
    dailyLossLimitCents: cents(500),
    maxCapitalDeployed: cents(5000),
    minTimeToResolutionMs: 120000,
    killSwitch: false,
  },
  timing: {
    entryTimeoutMs: 30000,
    repriceThrottleMs: 2000,
    ladderIntervalMs: 10000,
    ladderAcceleratedIntervalMs: 5000,
    accelerationThresholdMs: 120000,
    emergencyFloorMs: 60000,
    emergencyTakerMs: 30000,
    emergencyMarketMs: 10000,
    stalenessTimeoutMs: 10000,
    heartbeatTimeoutMs: 30000,
    marketPollIntervalMs: 30000,
    spreadPersistenceSnapshots: 3,
    minSpreadPercent: 5,
  },
};

const logger = pino({ level: 'silent' });

describe('KalshiWsClient', () => {
  let client: KalshiWsClient;

  beforeEach(() => {
    client = new KalshiWsClient(testConfig, logger);
  });

  afterEach(() => {
    client.close();
  });

  it('constructs without error', () => {
    expect(client).toBeDefined();
  });

  it('starts not connected', () => {
    expect(client.isConnected()).toBe(false);
  });

  it('stores subscriptions for replay', () => {
    client.subscribe('orderbook_delta', ['MKT-1', 'MKT-2']);
    client.subscribe('fill', ['MKT-1']);

    // After close, subscriptions should have been stored
    // We can't directly inspect private state, but we verify it doesn't throw
    expect(() => client.subscribe('user_orders', ['MKT-3'])).not.toThrow();
  });

  it('returns empty stale markets initially', () => {
    expect(client.getStaleMarkets()).toEqual([]);
  });

  it('handles close without error when not connected', () => {
    expect(() => client.close()).not.toThrow();
  });

  it('unsubscribe does not throw when not connected', () => {
    expect(() => client.unsubscribe('orderbook_delta', ['MKT-1'])).not.toThrow();
  });
});
