// Standalone mock API for previewing the dashboard without the bot running
import express from 'express';
import cors from 'cors';

const app = express();
app.use(cors());

const startedAt = Date.now();

app.get('/api/live', (_req, res) => {
  res.json({
    uptime: Date.now() - startedAt,
    dailyPnlCents: 14,
    openPositions: 3,
    killed: false,
    totalBooks: 47,
    positions: [
      {
        slotId: 0,
        state: 'exiting',
        market: 'KXNBA-26MAR16-DAL-CLE',
        side: 'yes',
        entryPrice: 72,
        exitPrice: 97,
        temperature: 'hot',
        currentBid: 94,
        currentAsk: 97,
        bidDepth: 12,
        askDepth: 8,
        unrealizedPnl: 22,
        holdTimeMs: 847_000,
        repriceCount: 0,
        stopLossInFlight: false,
      },
      {
        slotId: 1,
        state: 'exiting',
        market: 'KXNHL-26MAR16-STL-WPG',
        side: 'no',
        entryPrice: 56,
        exitPrice: 59,
        temperature: 'cool',
        currentBid: 57,
        currentAsk: 60,
        bidDepth: 6,
        askDepth: 4,
        unrealizedPnl: 1,
        holdTimeMs: 23_000,
        repriceCount: 2,
        stopLossInFlight: false,
      },
      {
        slotId: 2,
        state: 'exiting',
        market: 'KXNBA-26MAR16-UTA-SAC',
        side: 'yes',
        entryPrice: 81,
        exitPrice: 91,
        temperature: 'warm',
        currentBid: 78,
        currentAsk: 82,
        bidDepth: 3,
        askDepth: 2,
        unrealizedPnl: -3,
        holdTimeMs: 312_000,
        repriceCount: 1,
        stopLossInFlight: true,
      },
    ],
  });
});

app.get('/api/sessions', (_req, res) => {
  res.json([
    {
      sessionId: '20260316_143022',
      startedAt: '2026-03-16T14:30:22.000Z',
      endedAt: '2026-03-16T16:45:10.000Z',
      durationMs: 8_088_000,
      startingBalanceCents: 5000,
      endingBalanceCents: 5014,
      trades: [
        { market: 'KXNBA-26MAR16-DAL-CLE-241', side: 'yes', entryPrice: 61, exitPrice: 64, exitType: 'maker', temperature: 'cool', netPnlCents: 3, enteredAt: '2026-03-16T14:35:00Z', closedAt: '2026-03-16T14:35:42Z', holdTimeMs: 42_000, repriceCount: 1 },
        { market: 'KXNBA-26MAR16-DAL-CLE-235', side: 'yes', entryPrice: 81, exitPrice: 84, exitType: 'maker', temperature: 'warm', netPnlCents: 3, enteredAt: '2026-03-16T14:40:00Z', closedAt: '2026-03-16T14:41:15Z', holdTimeMs: 75_000, repriceCount: 0 },
        { market: 'KXNHL-26MAR16-STL-WPG', side: 'no', entryPrice: 56, exitPrice: 53, exitType: 'taker', temperature: 'cool', netPnlCents: -4, enteredAt: '2026-03-16T15:10:00Z', closedAt: '2026-03-16T15:10:18Z', holdTimeMs: 18_000, repriceCount: 0 },
        { market: 'KXNBA-26MAR16-UTA-SAC', side: 'yes', entryPrice: 72, exitPrice: 97, exitType: 'maker', temperature: 'hot', netPnlCents: 25, enteredAt: '2026-03-16T15:30:00Z', closedAt: '2026-03-16T15:44:20Z', holdTimeMs: 860_000, repriceCount: 0 },
        { market: 'KXATPCHALLENGERMATCH-26MAR16VANTOB-VAN', side: 'yes', entryPrice: 52, exitPrice: 26, exitType: 'taker', temperature: 'cool', netPnlCents: -25, enteredAt: '2026-03-16T16:00:00Z', closedAt: '2026-03-16T16:02:30Z', holdTimeMs: 150_000, repriceCount: 0 },
        { market: 'KXNBA-26MAR16-DAL-CLE-243', side: 'no', entryPrice: 68, exitPrice: 71, exitType: 'maker', temperature: 'cool', netPnlCents: 3, enteredAt: '2026-03-16T16:20:00Z', closedAt: '2026-03-16T16:20:35Z', holdTimeMs: 35_000, repriceCount: 2 },
      ],
      abandonedPositions: [
        { market: 'KXNHL-26MAR16-BOS-MTL', side: 'yes', entryPrice: 75, currentExitPrice: 78, state: 'exiting', enteredAt: '2026-03-16T16:40:00Z' },
      ],
      stats: {
        totalTrades: 6,
        wins: 4,
        losses: 2,
        breakeven: 0,
        winRate: 0.667,
        grossPnlCents: 8,
        totalFeesCents: 3,
        netPnlCents: 5,
        avgHoldTimeMs: 196_667,
        avgWinCents: 8.5,
        avgLossCents: -14.5,
        bestTradeCents: 25,
        worstTradeCents: -25,
        marketsTraded: ['KXNBA-26MAR16-DAL-CLE-241', 'KXNBA-26MAR16-DAL-CLE-235', 'KXNHL-26MAR16-STL-WPG', 'KXNBA-26MAR16-UTA-SAC'],
        temperatureBreakdown: {
          hot: { trades: 1, pnlCents: 25, avgHoldTimeMs: 860_000 },
          warm: { trades: 1, pnlCents: 3, avgHoldTimeMs: 75_000 },
          cool: { trades: 4, pnlCents: -23, avgHoldTimeMs: 61_250 },
          cold: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        },
      },
    },
    {
      sessionId: '20260315_190000',
      startedAt: '2026-03-15T19:00:00.000Z',
      endedAt: '2026-03-15T22:30:00.000Z',
      durationMs: 12_600_000,
      startingBalanceCents: 4950,
      endingBalanceCents: 5000,
      trades: [
        { market: 'KXNBA-25MAR15-LAL-GSW', side: 'yes', entryPrice: 65, exitPrice: 68, exitType: 'maker', temperature: 'cool', netPnlCents: 3, enteredAt: '2026-03-15T19:15:00Z', closedAt: '2026-03-15T19:15:28Z', holdTimeMs: 28_000, repriceCount: 1 },
        { market: 'KXNBA-25MAR15-LAL-GSW', side: 'no', entryPrice: 58, exitPrice: 61, exitType: 'maker', temperature: 'cool', netPnlCents: 3, enteredAt: '2026-03-15T19:45:00Z', closedAt: '2026-03-15T19:45:50Z', holdTimeMs: 50_000, repriceCount: 0 },
        { market: 'KXNHL-25MAR15-NYR-PIT', side: 'yes', entryPrice: 77, exitPrice: 91, exitType: 'maker', temperature: 'warm', netPnlCents: 14, enteredAt: '2026-03-15T20:30:00Z', closedAt: '2026-03-15T20:38:00Z', holdTimeMs: 480_000, repriceCount: 0 },
        { market: 'KXNBA-25MAR15-BOS-MIA', side: 'yes', entryPrice: 70, exitPrice: 73, exitType: 'maker', temperature: 'cool', netPnlCents: 3, enteredAt: '2026-03-15T21:00:00Z', closedAt: '2026-03-15T21:00:22Z', holdTimeMs: 22_000, repriceCount: 0 },
        { market: 'KXNBA-25MAR15-BOS-MIA', side: 'yes', entryPrice: 82, exitPrice: 97, exitType: 'maker', temperature: 'hot', netPnlCents: 15, enteredAt: '2026-03-15T21:50:00Z', closedAt: '2026-03-15T22:05:00Z', holdTimeMs: 900_000, repriceCount: 0 },
        { market: 'KXNHL-25MAR15-NYR-PIT', side: 'no', entryPrice: 55, exitPrice: 58, exitType: 'maker', temperature: 'cool', netPnlCents: 3, enteredAt: '2026-03-15T22:10:00Z', closedAt: '2026-03-15T22:10:40Z', holdTimeMs: 40_000, repriceCount: 1 },
      ],
      abandonedPositions: [],
      stats: {
        totalTrades: 6,
        wins: 6,
        losses: 0,
        breakeven: 0,
        winRate: 1.0,
        grossPnlCents: 44,
        totalFeesCents: 3,
        netPnlCents: 41,
        avgHoldTimeMs: 253_333,
        avgWinCents: 6.8,
        avgLossCents: 0,
        bestTradeCents: 15,
        worstTradeCents: 3,
        marketsTraded: ['KXNBA-25MAR15-LAL-GSW', 'KXNHL-25MAR15-NYR-PIT', 'KXNBA-25MAR15-BOS-MIA'],
        temperatureBreakdown: {
          hot: { trades: 1, pnlCents: 15, avgHoldTimeMs: 900_000 },
          warm: { trades: 1, pnlCents: 14, avgHoldTimeMs: 480_000 },
          cool: { trades: 4, pnlCents: 12, avgHoldTimeMs: 35_000 },
          cold: { trades: 0, pnlCents: 0, avgHoldTimeMs: 0 },
        },
      },
    },
  ]);
});

app.get('/api/sessions/:id/trades', (_req, res) => {
  res.json([]);
});

app.get('/api/config', (_req, res) => {
  res.json({ risk: {}, timing: {}, environment: 'demo' });
});

app.listen(3456, () => {
  console.log('Mock API running on http://localhost:3456');
});
