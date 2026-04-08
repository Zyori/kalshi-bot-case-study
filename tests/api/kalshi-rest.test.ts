import { describe, it, expect, vi, beforeEach } from 'vitest';
import { KalshiRestClient } from '../../src/api/kalshi-rest.js';
import { cents, contracts, marketTicker, clientOrderId } from '../../src/api/types.js';
import type { Config } from '../../src/config.js';
import pino from 'pino';
import { writeFileSync, unlinkSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Generate a test RSA key pair
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyPath = join(tmpdir(), 'test-kalshi-key.pem');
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

describe('KalshiRestClient', () => {
  let client: KalshiRestClient;

  beforeEach(() => {
    client = new KalshiRestClient(testConfig, logger);
    vi.restoreAllMocks();
  });

  it('constructs without error', () => {
    expect(client).toBeDefined();
  });

  it('handles network error on placeOrder', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Connection refused'));

    const result = await client.placeOrder({
      marketTicker: marketTicker('TEST-MKT'),
      side: 'yes',
      action: 'buy',
      yesPrice: cents(30),
      count: contracts(1),
      clientOrderId: clientOrderId('test-uuid'),
      postOnly: true,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NETWORK_ERROR');
    }
  });

  it('handles rate limit (429)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('Rate limited', {
        status: 429,
        headers: { 'Retry-After': '2' },
      }),
    );

    const result = await client.placeOrder({
      marketTicker: marketTicker('TEST-MKT'),
      side: 'yes',
      action: 'buy',
      yesPrice: cents(30),
      count: contracts(1),
      clientOrderId: clientOrderId('test-uuid'),
      postOnly: true,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('RATE_LIMITED');
      if (result.error.code === 'RATE_LIMITED') {
        expect(result.error.retryAfterMs).toBe(2000);
      }
    }
  });

  it('handles post_only rejection', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('Order rejected: post_only would cross spread', { status: 400 }),
    );

    const result = await client.placeOrder({
      marketTicker: marketTicker('TEST-MKT'),
      side: 'yes',
      action: 'buy',
      yesPrice: cents(55),
      count: contracts(1),
      clientOrderId: clientOrderId('test-uuid'),
      postOnly: true,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('POST_ONLY_REJECTED');
    }
  });

  it('handles successful order placement', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          order: {
            order_id: 'ord-123',
            client_order_id: 'client-123',
            status: 'resting',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const result = await client.placeOrder({
      marketTicker: marketTicker('TEST-MKT'),
      side: 'yes',
      action: 'buy',
      yesPrice: cents(30),
      count: contracts(1),
      clientOrderId: clientOrderId('client-123'),
      postOnly: true,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.orderId).toBe('ord-123');
      expect(result.value.status).toBe('resting');
    }
  });

  it('handles getBalance', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ balance: 5000 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await client.getBalance();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.balanceCents).toBe(5000);
    }
  });
});
