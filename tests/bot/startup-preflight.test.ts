import { describe, it, expect } from 'vitest';
import {
  assessStartupPreflight,
  createStartupPreflightStatus,
} from '../../src/bot/startup-preflight.js';

describe('startup preflight assessment', () => {
  it('marks a clean startup as mechanically ready and clean', () => {
    const status = createStartupPreflightStatus();
    status.checkedAt = '2026-04-06T12:00:00.000Z';
    status.balanceOk = true;
    status.balanceCents = 10000;
    status.openOrdersFetchOk = true;
    status.positionsFetchOk = true;
    status.openBotOrdersRemainingAfterCleanup = 0;

    const assessment = assessStartupPreflight(status);

    expect(assessment.mechanicallyReady).toBe(true);
    expect(assessment.cleanStart).toBe(true);
    expect(assessment.issues).toEqual([]);
    expect(assessment.advisories).toEqual([]);
  });

  it('flags cleanup failures as issues and recoveries as advisories', () => {
    const status = createStartupPreflightStatus();
    status.balanceOk = false;
    status.openOrdersFetchOk = true;
    status.positionsFetchOk = true;
    status.botOpenOrdersAtBoot = 2;
    status.botPositionsAtBoot = 1;
    status.openBotOrdersRemainingAfterCleanup = 1;
    status.recoveredPositions = 1;
    status.shutdownStateFound = true;
    status.shutdownSessionsFound = 1;
    status.shutdownTradesRecovered = 2;

    const assessment = assessStartupPreflight(status);

    expect(assessment.mechanicallyReady).toBe(false);
    expect(assessment.cleanStart).toBe(false);
    expect(assessment.issues).toContain('Balance check failed at startup');
    expect(assessment.issues).toContain('Bot open orders remain after startup cleanup (1)');
    expect(assessment.advisories).toContain('Startup found 2 bot open orders');
    expect(assessment.advisories).toContain('Startup found 1 bot positions');
    expect(assessment.advisories).toContain('Startup recovered 1 positions into sessions');
    expect(assessment.advisories).toContain('Startup consumed shutdown state with 1 saved sessions');
    expect(assessment.advisories).toContain('Startup replayed 2 offline shutdown trades');
  });
});
