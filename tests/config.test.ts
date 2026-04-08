import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

const baseEnv = {
  KALSHI_KEY_ID: 'test-key-id',
  KALSHI_KEY_PATH: '/path/to/key.pem',
};

describe('loadConfig', () => {
  it('loads demo config with defaults', () => {
    const config = loadConfig(baseEnv);
    expect(config.environment).toBe('demo');
    expect(config.restUrl).toContain('demo-api');
    expect(config.wsUrl).toContain('demo-api');
    expect(config.risk.maxOpenPositions).toBe(8);
  });

  it('loads production config', () => {
    const config = loadConfig({ ...baseEnv, KALSHI_ENVIRONMENT: 'production' });
    expect(config.environment).toBe('production');
    expect(config.restUrl).toContain('api.elections.kalshi.com');
  });

  it('throws on missing KALSHI_KEY_ID', () => {
    expect(() => loadConfig({ KALSHI_KEY_PATH: '/path' })).toThrow();
  });

  it('throws on missing KALSHI_KEY_PATH', () => {
    expect(() => loadConfig({ KALSHI_KEY_ID: 'id' })).toThrow();
  });

  it('throws on invalid environment', () => {
    expect(() => loadConfig({ ...baseEnv, KALSHI_ENVIRONMENT: 'staging' })).toThrow();
  });

  it('sets default risk limits', () => {
    const config = loadConfig(baseEnv);
    expect(config.risk.dailyLossLimitCents).toBe(500);
    expect(config.risk.maxCapitalDeployed).toBe(1500);
    expect(config.risk.killSwitch).toBe(false);
  });
});
