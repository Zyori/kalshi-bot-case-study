import type { SportEntryFilter } from './sport-filter.js';
import type { GameStatus, Sport } from '../../api/espn-game-clock.js';

/**
 * MLB entry filter:
 * - Block small spreads (<=2): V3 data shows 76% WR but -345c on spread=2
 * - Require score diff >= 5: V4 data — diff 0-4 is -1197c/45t/10SL, diff 5+ is +244c/22t/0SL
 *   The cliff is sharp and consistent across all innings, market types, and entry prices.
 */
export class MlbSportFilter implements SportEntryFilter {
  checkTicker(ticker: string, _eventMarketCount: number): string | null {
    if (ticker.startsWith('KXMLBSPREAD')) {
      const m = ticker.match(/[A-Z]+(\d+)$/);
      if (m && parseInt(m[1], 10) <= 2) return 'mlb_small_spread';
    }
    return null;
  }

  checkEntry(_ticker: string, status: GameStatus, _estimateProgress: (sport: Sport, period: number, clock: string, state: string, detail: string) => number, _side?: 'yes' | 'no'): string | null {
    // Require blowout — score diff >= 5
    // V4: diff 0-4 = -1197c on 45 trades (10 stop-losses), diff 5+ = +244c on 22 trades (0 SL)
    if (status.homeScore !== null && status.awayScore !== null) {
      const diff = Math.abs(status.homeScore - status.awayScore);
      if (diff < 5) return 'mlb_low_score_diff';
    }
    return null;
  }

  getPositionSize(): number { return 1; }
}
