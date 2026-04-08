# Smoke Test Runbook

Use this before and during a monitored live test.

## Before Start

1. Start the bot and wait for the dashboard API to come up.
2. Check `http://localhost:3456/api/preflight`.
3. Confirm:
   - `assessment.mechanicallyReady` is `true`
   - `status.openBotOrdersRemainingAfterCleanup` is `0`
   - `status.balanceOk`, `status.openOrdersFetchOk`, and `status.positionsFetchOk` are all `true`
4. If `assessment.cleanStart` is `false`, read `assessment.advisories` and know why.
   Recovery is acceptable for a monitored test.
   Unexplained remaining bot orders are not.

## During Test

Watch `http://localhost:3456/api/live`.

Key fields:
- `summary.invariantStats.maxEffectiveExposure`
- `summary.invariantStats.exposureCapBreaches`
- `summary.invariantStats.positionSyncCorrections`
- `summary.invariantStats.ledgerSyncCorrections`
- `summary.invariantStats.staleOrdersCleared`
- `summary.totalContractsHeld`
- `summary.deployedCapitalCents`
- `sessions`

Expected behavior for a healthy tiny-size smoke test:
- `exposureCapBreaches` stays `0`
- `staleOrdersCleared` stays `0` or very low
- `positionSyncCorrections` and `ledgerSyncCorrections` stay `0` or are rare and explainable
- `maxEffectiveExposure` never exceeds the configured cap for the test
- active session holdings match what you expect from fills

If something looks wrong:
1. Pause new risk if needed.
2. Capture `/api/live`.
3. Capture `/api/preflight`.
4. Capture the current session file in `sessions/*.jsonl`.
5. If needed, inspect `http://localhost:3456/api/sessions/:id/events` for invariant events.

## After Test

1. Read the session summary.
2. Check the `Runtime invariants` section.
3. Confirm:
   - no unexplained cap breaches
   - no unexplained stale-order clears
   - no unexplained sync corrections
4. If a mechanical event happened, use the session JSONL `type: "invariant"` entries as the source timeline.

## Suggested Tiny-Size Test Standard

- Keep size minimal.
- Prefer one sport and one narrow market slice.
- Do not tune strategy parameters during the same test used to judge mechanics.
- Treat any invariant event as a mechanics investigation first, not a strategy result.
