import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  acquireInstanceLock,
  readInstanceLock,
  releaseInstanceLock,
} from '../../src/bot/instance-lock.js';

describe('instance lock', () => {
  it('acquires a fresh lock file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kalshi-lock-'));
    const path = join(dir, 'bot.instance.lock');

    const info = acquireInstanceLock(path, { isProcessAlive: () => false });
    const written = readInstanceLock(path);

    expect(info.pid).toBe(process.pid);
    expect(written?.pid).toBe(process.pid);

    releaseInstanceLock(path);
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to acquire when an existing live owner is present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kalshi-lock-'));
    const path = join(dir, 'bot.instance.lock');

    writeFileSync(path, JSON.stringify({
      pid: 99999,
      startedAt: '2026-04-06T00:00:00.000Z',
      hostname: 'test-host',
      cwd: '/tmp/test',
    }) + '\n');

    expect(() => acquireInstanceLock(path, { isProcessAlive: () => true })).toThrow(/already running/);

    rmSync(dir, { recursive: true, force: true });
  });

  it('replaces a stale lock file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kalshi-lock-'));
    const path = join(dir, 'bot.instance.lock');

    writeFileSync(path, JSON.stringify({
      pid: 99999,
      startedAt: '2026-04-06T00:00:00.000Z',
      hostname: 'stale-host',
      cwd: '/tmp/stale',
    }) + '\n');

    acquireInstanceLock(path, { isProcessAlive: () => false });
    const written = JSON.parse(readFileSync(path, 'utf-8'));

    expect(written.pid).toBe(process.pid);
    expect(written.hostname).not.toBe('stale-host');

    releaseInstanceLock(path);
    rmSync(dir, { recursive: true, force: true });
  });
});
