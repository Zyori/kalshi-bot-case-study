import type { SportEntryFilter } from './sport-filter.js';
import type { GameStatus, Sport } from '../../api/espn-game-clock.js';

/**
 * NCAAB entry filter:
 * - Small-school filter: skip if event has fewer than 8 markets (proxy for liquidity)
 * - Note: ncaamb prefix handles both KXNCAAMB and KXNCAABB
 */
const MIN_NCAAB_EVENT_MARKETS = 8;

export class NcaabSportFilter implements SportEntryFilter {
  checkTicker(ticker: string, eventMarketCount: number): string | null {
    if (ticker.startsWith('KXNCAAMB') || ticker.startsWith('KXNCAABB')) {
      if (eventMarketCount < MIN_NCAAB_EVENT_MARKETS) return 'ncaab_small_school';
    }
    return null;
  }

  checkEntry(_ticker: string, _status: GameStatus, _estimateProgress: (sport: Sport, period: number, clock: string, state: string, detail: string) => number, _side?: 'yes' | 'no'): string | null {
    return null; // no score filter beyond what exists at ticker level
  }
}
