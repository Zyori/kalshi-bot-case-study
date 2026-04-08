import type { OrderBookState } from '../state/order-book.js';
import type { MarketTracker } from '../strategy/entry-scanner.js';
import type { EntryDecisionContext } from '../logging/session-tracker.js';

/**
 * Single owner of all mutable market state.
 * All components read/write through this registry.
 */
export class MarketRegistry {
  readonly orderBooks = new Map<string, OrderBookState>();
  readonly marketTrackers = new Map<string, MarketTracker>();
  readonly marketExpirations = new Map<string, string>();
  readonly marketCloseTimes = new Map<string, string>();
  readonly pendingEntryMarkets = new Set<string>();
  readonly pendingEntryEvents = new Set<string>();
  readonly totalsMarkets = new Set<string>();
  readonly marketToEvent = new Map<string, string>();
  readonly eventMarketCount = new Map<string, number>();
  readonly pendingEntryDecisions = new Map<string, EntryDecisionContext>();

  readonly EVENT_LOSS_COOLDOWN_MS = 7_200_000; // 2h
}
