export enum Priority {
  EMERGENCY_EXIT = 0,  // highest
  EXIT_REPRICE = 1,
  CANCEL_STALE = 2,
  NEW_ENTRY = 3,       // lowest
}

interface TierConfig {
  reservedPerSec: number;
}

const DEFAULT_TIERS: Record<Priority, TierConfig> = {
  [Priority.EMERGENCY_EXIT]: { reservedPerSec: 2 },
  [Priority.EXIT_REPRICE]: { reservedPerSec: 4 },
  [Priority.CANCEL_STALE]: { reservedPerSec: 2 },
  [Priority.NEW_ENTRY]: { reservedPerSec: 2 },
};

export class PriorityRateLimiter {
  private tokens: number;
  private readonly maxTokens: number;
  private readonly refillRate: number; // tokens per ms
  private lastRefillMs: number;
  private readonly tiers: Record<Priority, TierConfig>;

  constructor(
    maxWritesPerSec: number = 10,
    tiers: Record<Priority, TierConfig> = DEFAULT_TIERS,
    initialTimeMs?: number,
  ) {
    this.maxTokens = maxWritesPerSec;
    this.tokens = maxWritesPerSec;
    this.refillRate = maxWritesPerSec / 1000;
    this.lastRefillMs = initialTimeMs ?? Date.now();
    this.tiers = tiers;
  }

  /**
   * Try to acquire a token at the given priority.
   * Returns true if acquired, false if rate limited.
   *
   * Higher-priority tiers can use tokens from lower-priority reserves.
   * Lower-priority tiers can only use their own allocation plus any surplus.
   */
  tryAcquire(priority: Priority, nowMs: number = Date.now()): boolean {
    this.refill(nowMs);

    if (this.tokens < 1) return false;

    // Calculate tokens reserved for higher-priority tiers
    const reservedAbove = this.getReservedAbove(priority);
    const available = this.tokens - reservedAbove;

    if (available < 1) return false;

    this.tokens -= 1;
    return true;
  }

  /** Tokens reserved for tiers with higher priority (lower number) than the given tier */
  private getReservedAbove(priority: Priority): number {
    let reserved = 0;
    for (const [p, config] of Object.entries(this.tiers)) {
      const pNum = Number(p) as Priority;
      if (pNum < priority) {
        reserved += config.reservedPerSec;
      }
    }
    return reserved;
  }

  private refill(nowMs: number): void {
    const elapsed = nowMs - this.lastRefillMs;
    if (elapsed <= 0) return;

    this.tokens = Math.min(this.maxTokens, this.tokens + elapsed * this.refillRate);
    this.lastRefillMs = nowMs;
  }

  getAvailableTokens(): number {
    return Math.floor(this.tokens);
  }
}
