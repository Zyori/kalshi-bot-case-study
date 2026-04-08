import type { SportEntryFilter } from './sport-filter.js';
import type { GameStatus, Sport } from '../../api/espn-game-clock.js';

/**
 * NBA entry filter — V4 data-driven rules (374 trades analyzed):
 *
 * 1. Block large spreads (>=10 pts) — handled at ticker level
 * 2. Block 6-10 point differential games (32% SR, -$8.61 on 31 trades)
 * 3. Drop freezing temperature trades — handled by caller (temperature check
 *    in scanner happens before sport filter, but we can't access it here;
 *    this is enforced via the progress window + the general freezing check)
 *
 * Progress window (0.70-0.89) is handled by espn-game-clock.ts MIN/MAX_GAME_PROGRESS.
 *
 * Data summary (within 70-89% window):
 *   YES: +1.3c/trade (n=101) — marginal
 *   NO:  +7.5c/trade (n=84)  — strong
 *   Combined: +4.1c/trade (n=185) — both sides viable, don't restrict
 */
export class NbaSportFilter implements SportEntryFilter {
  checkTicker(ticker: string, _eventMarketCount: number): string | null {
    if (ticker.includes('SPREAD')) {
      const m = ticker.match(/[A-Z]+(\d+)$/);
      if (m && parseInt(m[1], 10) >= 10) return 'nba_large_spread';
    }
    return null;
  }

  checkEntry(_ticker: string, status: GameStatus, _estimateProgress: (sport: Sport, period: number, clock: string, state: string, detail: string) => number, _side?: 'yes' | 'no'): string | null {
    const scoreDiff = Math.abs(status.homeScore - status.awayScore);
    if (scoreDiff >= 6 && scoreDiff <= 10) return 'nba_6_10pt_diff';
    return null;
  }
}
