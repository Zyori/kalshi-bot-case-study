import { mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hostname } from 'node:os';

export interface InstanceLockInfo {
  pid: number;
  startedAt: string;
  hostname: string;
  cwd: string;
}

export interface InstanceLockDeps {
  isProcessAlive?: (pid: number) => boolean;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readInstanceLock(path: string): InstanceLockInfo | null {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as InstanceLockInfo;
  } catch {
    return null;
  }
}

export function acquireInstanceLock(path: string, deps: InstanceLockDeps = {}): InstanceLockInfo {
  const checkAlive = deps.isProcessAlive ?? isProcessAlive;
  mkdirSync(dirname(path), { recursive: true });

  const info: InstanceLockInfo = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    hostname: hostname(),
    cwd: process.cwd(),
  };

  try {
    const fd = openSync(path, 'wx');
    writeFileSync(fd, JSON.stringify(info, null, 2) + '\n');
    return info;
  } catch (err: any) {
    if (err?.code !== 'EEXIST') {
      throw err;
    }
  }

  const existing = readInstanceLock(path);
  if (existing && existing.pid > 0 && checkAlive(existing.pid)) {
    throw new Error(
      `Another bot instance is already running (pid=${existing.pid}, host=${existing.hostname}, startedAt=${existing.startedAt})`,
    );
  }

  rmSync(path, { force: true });
  const fd = openSync(path, 'wx');
  writeFileSync(fd, JSON.stringify(info, null, 2) + '\n');
  return info;
}

export function releaseInstanceLock(path: string): void {
  rmSync(path, { force: true });
}
