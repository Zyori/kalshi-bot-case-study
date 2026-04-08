import type { SportEntryFilter } from './sport-filter.js';
import type { GameStatus, Sport } from '../../api/espn-game-clock.js';

/**
 * NHL entry filter — V4 data-driven rules (241 trades analyzed):
 *
 * 1. Block ±1 spread (single-goal swings cause massive price drops) — ticker level
 * 2. YES side only — NO is catastrophic at every window:
 *      YES: +168c on 119 trades (+1.4c/trade)
 *      NO:  -797c on 122 trades (-6.5c/trade)
 *    Within 65-89%: YES = +348c/71t (+4.9c/trade), NO = -388c/50t
 *    Even "freezing YES" is profitable (+8.1c/trade, n=25)
 *
 * Progress window (0.65-0.89) is handled by espn-game-clock.ts MIN/MAX_GAME_PROGRESS.
 *
 * Note: We no longer need the diff<2 early-game gate — the progress floor
 * at 0.65 already blocks early entries, and the YES-only filter handles the rest.
 */
export class NhlSportFilter implements SportEntryFilter {
  checkTicker(ticker: string, _eventMarketCount: number): string | null {
    if (ticker.startsWith('KXNHLSPREAD')) {
      const m = ticker.match(/[A-Z]+(\d+)$/);
      if (m && parseInt(m[1], 10) === 1) return 'nhl_1_spread';
    }
    return null;
  }

  checkEntry(_ticker: string, _status: GameStatus, _estimateProgress: (sport: Sport, period: number, clock: string, state: string, detail: string) => number, side?: 'yes' | 'no'): string | null {
    // YES-only: block all NO entries
    if (side === 'no') return 'nhl_no_side_blocked';
    return null;
  }
}
