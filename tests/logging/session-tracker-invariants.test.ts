import { describe, it, expect } from 'vitest';
import { SessionTracker } from '../../src/logging/session-tracker.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';

describe('SessionTracker invariant summaries', () => {
  it('rolls invariant events into summary stats and summary text', () => {
    const sessionDir = join(tmpdir(), `kalshi-invariants-${Date.now()}`);
    const tracker = new SessionTracker(sessionDir);

    tracker.recordInvariantEvent({
      kind: 'exposure_peak',
      market: 'MKT',
      side: 'yes',
      state: 'active',
      ts: new Date().toISOString(),
      context: 'buy_fill',
      held: 3,
      pendingBuy: 1,
      listed: 2,
      effectiveExposure: 4,
      limit: 3,
    });
    tracker.recordInvariantEvent({
      kind: 'exposure_cap_breach',
      market: 'MKT',
      side: 'yes',
      state: 'active',
      ts: new Date().toISOString(),
      context: 'position_sync',
      held: 4,
      pendingBuy: 0,
      listed: 2,
      effectiveExposure: 4,
      limit: 3,
    });
    tracker.recordInvariantEvent({
      kind: 'stale_buy_order_cleared',
      market: 'MKT',
      side: 'yes',
      state: 'active',
      ts: new Date().toISOString(),
      context: 'open_order_sync',
      held: 2,
      pendingBuy: 0,
      listed: 1,
      effectiveExposure: 2,
      limit: 3,
    });
    tracker.recordInvariantEvent({
      kind: 'position_sync_correction',
      market: 'MKT',
      side: 'yes',
      state: 'active',
      ts: new Date().toISOString(),
      context: 'position_sync',
      held: 2,
      pendingBuy: 0,
      listed: 1,
      effectiveExposure: 2,
      limit: 3,
      sessionQuantity: 1,
      kalshiQuantity: 2,
      delta: 1,
    });

    const summary = tracker.generateSummary(null, []);
    expect(summary.stats.invariantStats).toEqual({
      totalEvents: 4,
      exposureCapBreaches: 1,
      positionSyncCorrections: 1,
      ledgerSyncCorrections: 0,
      ghostSharesDetected: 0,
      oversellDetections: 0,
      staleOrdersCleared: 1,
      maxEffectiveExposure: 4,
      maxContractsHeld: 4,
      maxListedContracts: 2,
    });

    const text = tracker.formatSummaryText(summary);
    expect(text).toContain('Runtime invariants');
    expect(text).toContain('Exposure cap breaches: 1');
    expect(text).toContain('Peak exposure: 4 effective, 4 held, 2 listed');

    rmSync(sessionDir, { recursive: true, force: true });
  });

  it('exposes current invariant stats without writing a summary file', () => {
    const sessionDir = join(tmpdir(), `kalshi-invariants-${Date.now()}-current`);
    const tracker = new SessionTracker(sessionDir);

    tracker.recordInvariantEvent({
      kind: 'ledger_sync_correction',
      market: 'MKT',
      side: 'yes',
      state: 'active',
      ts: new Date().toISOString(),
      context: 'ledger_sync',
      held: 2,
      pendingBuy: 0,
      listed: 1,
      effectiveExposure: 2,
      limit: 3,
    });

    expect(tracker.getCurrentInvariantStats()).toEqual({
      totalEvents: 1,
      exposureCapBreaches: 0,
      positionSyncCorrections: 0,
      ledgerSyncCorrections: 1,
      ghostSharesDetected: 0,
      oversellDetections: 0,
      staleOrdersCleared: 0,
      maxEffectiveExposure: 2,
      maxContractsHeld: 2,
      maxListedContracts: 1,
    });

    rmSync(sessionDir, { recursive: true, force: true });
  });
});
