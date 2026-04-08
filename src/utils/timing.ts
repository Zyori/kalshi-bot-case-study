import { performance } from 'node:perf_hooks';

/** Monotonic clock for latency measurement (not affected by wall-clock adjustments) */
export function monotonicMs(): number {
  return performance.now();
}

/** Unix timestamp in milliseconds (for API signatures and logging) */
export function nowMs(): number {
  return Date.now();
}

/** Format milliseconds as human-readable duration */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${seconds}s`;
}

/** Measure async operation latency */
export async function measureLatency<T>(fn: () => Promise<T>): Promise<{ result: T; latencyMs: number }> {
  const start = monotonicMs();
  const result = await fn();
  return { result, latencyMs: monotonicMs() - start };
}
