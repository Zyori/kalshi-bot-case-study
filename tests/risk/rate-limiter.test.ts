import { describe, it, expect } from 'vitest';
import { PriorityRateLimiter, Priority } from '../../src/risk/rate-limiter.js';

describe('PriorityRateLimiter', () => {
  it('allows requests within budget', () => {
    const limiter = new PriorityRateLimiter(10, undefined, 1000);
    expect(limiter.tryAcquire(Priority.NEW_ENTRY, 1000)).toBe(true);
  });

  it('blocks low-priority when tokens are reserved for high-priority', () => {
    const limiter = new PriorityRateLimiter(4, undefined, 1000);
    // reserved above NEW_ENTRY = emergency(2) + exit_reprice(4) + cancel(2) = 8 > 4
    expect(limiter.tryAcquire(Priority.NEW_ENTRY, 1000)).toBe(false);
    // But emergency works fine (0 reserved above)
    expect(limiter.tryAcquire(Priority.EMERGENCY_EXIT, 1000)).toBe(true);
  });

  it('refills tokens over time', () => {
    const limiter = new PriorityRateLimiter(10, undefined, 1000);
    for (let i = 0; i < 10; i++) {
      limiter.tryAcquire(Priority.EMERGENCY_EXIT, 1000);
    }
    expect(limiter.tryAcquire(Priority.EMERGENCY_EXIT, 1000)).toBe(false);

    // After 1 second, should have 10 tokens back
    expect(limiter.tryAcquire(Priority.EMERGENCY_EXIT, 2000)).toBe(true);
  });

  it('emergency can use all tokens', () => {
    const limiter = new PriorityRateLimiter(10, undefined, 1000);
    let count = 0;
    while (limiter.tryAcquire(Priority.EMERGENCY_EXIT, 1000)) {
      count++;
      if (count > 20) break;
    }
    expect(count).toBe(10);
  });

  it('batch cancel costs 0.2 per cancel', () => {
    const limiter = new PriorityRateLimiter(10, undefined, 1000);
    expect(limiter.tryAcquireBatchCancel(5, Priority.CANCEL_STALE, 1000)).toBe(true);
    expect(limiter.getAvailableTokens()).toBe(9);
  });

  it('batch cancel fails when insufficient tokens', () => {
    const limiter = new PriorityRateLimiter(1, undefined, 1000);
    expect(limiter.tryAcquireBatchCancel(50, Priority.CANCEL_STALE, 1000)).toBe(false);
  });

  it('exit reprice has more capacity than new entry', () => {
    let exitCount = 0;
    const limiterA = new PriorityRateLimiter(10, undefined, 1000);
    while (limiterA.tryAcquire(Priority.EXIT_REPRICE, 1000)) {
      exitCount++;
      if (exitCount > 20) break;
    }

    let entryCount = 0;
    const limiterB = new PriorityRateLimiter(10, undefined, 1000);
    while (limiterB.tryAcquire(Priority.NEW_ENTRY, 1000)) {
      entryCount++;
      if (entryCount > 20) break;
    }

    expect(exitCount).toBeGreaterThan(entryCount);
  });

  it('partially refills proportional to elapsed time', () => {
    const limiter = new PriorityRateLimiter(10, undefined, 0);
    // Drain all
    for (let i = 0; i < 10; i++) {
      limiter.tryAcquire(Priority.EMERGENCY_EXIT, 0);
    }
    // After 500ms, should have ~5 tokens
    expect(limiter.getAvailableTokens()).toBe(0);
    limiter.tryAcquire(Priority.EMERGENCY_EXIT, 500); // triggers refill
    // 500ms * 10/1000 = 5 tokens refilled, minus 1 for the acquire attempt (if it succeeded)
    // Actually tryAcquire returns true (5 tokens, 0 reserved above emergency), so 5-1=4
    expect(limiter.getAvailableTokens()).toBe(4);
  });
});
