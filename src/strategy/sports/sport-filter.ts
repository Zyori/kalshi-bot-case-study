import type { GameStatus, Sport } from '../../api/espn-game-clock.js';

/**
 * Per-sport entry filter interface.
 * Each sport defines ticker-level and game-state-level entry gates.
 */
export interface SportEntryFilter {
  /**
   * Ticker-level check (synchronous, no ESPN data needed).
   * Returns null if OK, or a reject reason string.
   */
  checkTicker(ticker: string, eventMarketCount: number): string | null;

  /**
   * Game-state check (requires ESPN status, only called when state === 'in').
   * Returns null if OK, or a reject reason string.
   * @param side — the side the bot wants to buy ('yes' or 'no')
   */
  checkEntry(ticker: string, status: GameStatus, estimateProgress: (sport: Sport, period: number, clock: string, state: string, detail: string) => number, side?: 'yes' | 'no'): string | null;

  /**
   * Per-sport position size override. Returns null to use global default.
   */
  getPositionSize?(): number | null;
}

import { NbaSportFilter } from './nba.js';
import { NhlSportFilter } from './nhl.js';
import { MlbSportFilter } from './mlb.js';
import { NcaabSportFilter } from './ncaab.js';

const sportFilters: Record<string, SportEntryFilter> = {
  nba: new NbaSportFilter(),
  nhl: new NhlSportFilter(),
  mlb: new MlbSportFilter(),
  ncaamb: new NcaabSportFilter(),
};

/** Get sport filter for a ticker prefix, or null if no sport-specific rules. */
export function getSportFilter(sport: string): SportEntryFilter | null {
  return sportFilters[sport] ?? null;
}
