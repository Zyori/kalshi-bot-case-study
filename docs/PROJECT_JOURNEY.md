# Kalshi Bot: The Full Journey

**From brainstorm to a real event-driven systems case study.**

This document is an engineering journal for the project: what was built, what failed, what improved, and what the codebase taught about live asynchronous systems.

It is intentionally kept as a portfolio case study rather than a claim of production-grade trading safety. The most useful lessons here are around API integration, event-driven state management, failure recovery, reconciliation, and operational tooling.

---

## The Numbers (as of March 30, 2026)

- **168 commits** across 17 days
- **1,366 trades** across 80 sessions
- **83.2% win rate** — but net -$15.87 (the asymmetry problem)
- **$50 starting capital**, peaked around $67, currently rebuilding
- **5 major version pivots** (V0 → V1 → V2 → V3 → V4)
- **2,343-line monolith** decomposed into 13 files in the final refactor

---

## Part 1: The Idea (March 13)

### The Thesis
Kalshi's live sports prediction markets have a structural inefficiency: retail users panic-sell into wide bid-ask spreads during volatile game moments (key plays, commercial breaks, momentum shifts). A bot that buys at the bid and sells at the ask captures the spread — not predicting outcomes, profiting from volatility.

### Why This Time Would Be Different
There was a previous attempt in Python. It failed for six specific reasons:
1. Didn't know when orders filled (no WebSocket)
2. Slow to list exit after fill (directional risk window)
3. Ghost shares — sold contracts it didn't own
4. Didn't reprice exits aggressively
5. Kept scanning for new entries instead of closing existing positions
6. Entered trades in the final seconds before resolution

The new architecture made these failures structurally impossible through an XState v5 state machine: `SCANNING → ENTRY_PENDING → EXIT_PENDING → CLOSED`. WebSocket events drive transitions. You can't sell from SCANNING. You can't scan from EXIT_PENDING.

### Key Early Decisions
- **TypeScript over Python**: Node's event loop handles concurrent WebSocket streams better. Types prevent ghost-share bugs.
- **XState v5**: Sequential event processing as the primary defense against race conditions. Correctness over simplicity for financial code.
- **Maker-only orders**: Kalshi taker fees destroy the edge at small scale. All orders as limit orders.
- **$50 starting capital, 1-contract trades**: Prove the concept before scaling.

---

## Part 2: The Scaffold (March 14)

One day. 22 commits. The entire bot from zero to first trade.

### What Got Built
- Branded types (`Cents`, `Contracts`, `MarketTicker`) — type-level protection against unit confusion
- Zod schemas for WebSocket messages — runtime validation at the API boundary
- Local orderbook with spread calculation
- REST client with RSA-PSS authentication
- WebSocket client with automatic reconnection
- Priority token-bucket rate limiter (emergency exits get priority over new entries)
- Resolution guard with exit urgency scaling
- Risk manager with kill switch
- XState v5 position state machine + orchestrator with fill buffer
- Side selector (buy the cheaper side)
- Entry scanner with 3-condition signal (spread width, book depth, price range)
- Exit manager with ladder pricing and emergency exit
- Trade journal with P&L tracking

### The First Contact with Production
The last 5 commits of the day were all fixes from hitting the real API:
- Auth schema didn't match production format
- Sequence tracking broke on real WebSocket streams
- Unknown message types the docs didn't mention
- Staleness checks too aggressive for real market tempo
- Single-sided orderbooks (one side has no bids) needed handling
- Combo and parlay markets needed filtering out

**The gap between "works locally" and "works in production" was 5 commits in 3 hours.**

---

## Part 3: First Blood — Stop-Loss Hell (March 15)

The bot's first real trading day. 106 trades, +$0.74. The win rate was 81% but the day was dominated by one problem: **what to do when a trade goes wrong.**

### The Stop-Loss Iteration (6 different approaches in one day)

1. **No stop-loss** → bot held losers until resolution, -100% on each
2. **Taker execution stop-loss** → exits immediately but pays taker fees that eat the edge
3. **Absolute cents stop-loss (8¢ max loss, 6¢ fast crash)** → too tight, stopped out of winners
4. **Percentage-based (25% of entry)** → better but wrong at high prices
5. **Scaled percentage (25% at 40¢, 35% at 85¢)** → acknowledged that high-price trades have less room
6. **Tightened to 32% at high end** → where we eventually settled for V1

### Other Day 1 Lessons
- **Startup recovery**: bot crashed and came back with no idea what positions it held. Had to build position recovery from the REST API.
- **Graceful shutdown (SIGUSR1)**: needed a way to stop the bot without abandoning open positions
- **Event-level stop-loss cooldowns**: after losing on an event, don't re-enter that same event
- **Exit repricing**: first version of bid-aware ladder-up/staleness detection
- **Illiquidity guard**: don't dump into thin books — check depth before stop-loss execution

---

## Part 4: The Dashboard & Temperature System (March 16)

### Temperature Classification
The exit manager was one-size-fits-all. Every position got the same treatment regardless of whether the market was moving in our favor or collapsing. Built a temperature system:

- **Hot**: bid rising fast → raise exit price aggressively
- **Warm**: bid stable/slightly up → normal ladder behavior
- **Cool**: bid flat → hold but lower exit expectations
- **Cold**: bid declining → start accepting worse prices
- **Freezing**: (added later in V3) bid in freefall → emergency exit path

### The Live Dashboard
Express API backend + Vite/React frontend. Showed:
- Live positions with entry price, current bid, temperature, hold time
- Trade ledger with P&L
- Graceful shutdown button

**Why a dashboard mattered**: when you're running a bot that trades real money, "check the logs" isn't fast enough. You need to see what's happening now and intervene in seconds, not minutes.

### Day 2 Results
75 trades, -$0.38. Win rate 84% but losses were bigger than wins. The asymmetry problem was becoming clear: **83% win rate means nothing if your average loss is 5x your average win.**

---

## Part 5: Multi-Contract & Strategy Tuning (March 17)

### Scaling to Multiple Contracts
Instead of 1 contract per trade, the bot could now scale 1-5 contracts based on signal strength and book depth. Required touching every order path — entry, exit, stop-loss, partial fills, P&L tracking, dashboard display.

### The Fill Buffer Key Collision Bug
Two fills arriving on the same tick would collide in the XState fill buffer. Only one would process. **In production, this meant silently losing track of fills.** Fixed by adding sequence numbers to buffer keys.

### Strategy Improvements
- Entry range tightened to 47-91¢ (avoid extreme prices where resolution risk is high)
- "Lukewarm" temperature tier added between warm and cool
- Bot-managed series filter — only recover positions on markets we know we trade
- Halftime detection — don't enter during halftime when books are stale

**Day 3 results**: 97 trades, +$2.61. Best day yet. Multi-contract amplified winners.

---

## Part 6: ESPN Integration & The Data Problem (March 18-19)

### The ESPN Game Clock
The bot was making entries based purely on orderbook dynamics — no awareness of what was actually happening in the game. This led to:
- Entering during the final 2 minutes (resolution imminent, price nearly certain)
- Entering during halftime (stale books, no real action)
- Entering NCAAB small-school games (thin liquidity, bot was often the only one trading)

**Solution**: ESPN's public scoreboard API provides real-time game state — period, clock, score. The bot now checks:
- Is the game actually live? (not pre-game, halftime, or ended)
- Is there enough time remaining? (sport-specific minimum)
- Is the game score competitive? (blowouts have no spread to capture)

### The NCAAB Lesson
NCAAB (college basketball) was consistently negative. Small schools had markets with 3-4 contracts of depth. The bot would enter and be the *only* trader — no one to sell to. Disabled, then re-enabled with a market count filter (skip events with <8 markets as a proxy for school size/liquidity).

### The Spread Disable/Enable Saga
- March 18: Disabled NCAAB spreads (consistent losers)
- March 19: Re-analyzed, disabled all NCAAB
- March 19: Re-enabled with filters
- March 21: Re-enabled spreads with tighter thresholds
- Eventually: per-sport strategies made this cleaner

### Day 4-5 Results
- March 18: 83 trades, -$0.88 (ESPN integration was mid-deploy, some trades leaked through)
- March 19: 134 trades, **-$6.02** — worst day. High volume + bad entries on thin books

**March 19 was the wake-up call.** 134 trades, 78.4% win rate, but -$6.02. The bot was trading too much on bad setups. Wins were tiny (+1-2¢), losses were large (-20-40¢).

---

## Part 7: The V2 Data Collection Phase (March 20-22)

### Pivoting to Data-Driven
After March 19, the approach shifted from "tune parameters by feel" to "collect rich data, then decide." Every trade started capturing:
- Full orderbook snapshot at entry and exit
- ESPN game context (period, clock, score, team matchup)
- Scanner diagnostics (why this entry passed filters)
- Stop-loss detail (what triggered it, at what price)
- Hold snapshots every N seconds (how the market evolved during the hold)

### Key V2 Discoveries
- **Cancel race fills**: when the bot cancels an entry order but a fill arrives at the same millisecond, it ends up in a position it didn't intend to hold. Tagged these in data — they had significantly worse outcomes.
- **Exit reprice oscillation**: the ladder-up and reprice-down paths could fight each other, repeatedly amending the order up then back down.
- **Ghost positions from reprice races**: canceling an exit to relist could create a window where a fill arrives, then the relist creates a second exit order. Built detection into startup recovery.
- **Offline fill reconciliation**: if the bot was offline when a fill happened, it needed to query Kalshi's fills API on startup and reconcile.

### Results
- March 20: 85 trades, +$1.88 (tighter filters working)
- March 21: 120 trades, +$2.81
- March 22: 67 trades, -$3.57 (Saturday — different market dynamics, fewer games)

---

## Part 8: Sport-Specific Strategies (March 23-25)

### The Sport Problem
The bot treated all sports the same. But each sport has different game dynamics:

- **NBA**: 48 minutes, continuous scoring. A 10-point lead can evaporate. But a 6-10 point differential mid-game is a bad time to trade spreads (too uncertain).
- **NHL**: Low-scoring. A 2-goal lead in the 3rd period is nearly insurmountable. But a 1-goal lead means nothing.
- **MLB**: 9 innings, discrete scoring. Bases loaded with no outs creates panic that often doesn't materialize.
- **NCAAB**: Wide variance in school quality. Market liquidity varies wildly.

### What Got Built
Per-sport entry filters:
- **NBA**: Block ≥10pt spreads, skip 6-10pt differential games, blackout zone at 50-65% progress
- **NHL**: Require 2+ goal differential OR ≥85% game progress, block ±1 spread markets
- **MLB**: Block small spreads (≤2 runs), require 55% minimum progress
- **NCAAB**: Skip events with <8 markets (small school proxy)

### V3 Launch (March 25-26)
Scaled to **3 contracts per trade, 10 slots, $25 daily cap**. Added:
- Freezing temperature tier for emergency exits
- Weighted P&L (pnl × contracts, not just per-contract)
- Offline settlement reconciliation
- Sport breakdown in session summaries

### Results
- March 25: 22 trades, -$3.36 (V3 scaling amplified losses on a bad night)
- March 26: 146 trades, +$0.90 (high volume, nearly break-even with new strategy)

---

## Part 9: V4 — Profitability or Die (March 26-28)

### The Mandate
After 12 days of trading, the pattern was clear: **83% win rate, negative P&L.** The average loss was ~5x the average win. The bot was excellent at finding winners but terrible at managing losers.

V4 was a single-minded focus: **profitability is the only metric.**

### The V4 Changes
- **Entry range 69-91¢**: higher entry prices = smaller loss on stop-loss (losing 20¢ on a 70¢ entry vs. 40¢ on a 40¢ entry)
- **Minimum depth 200→500→200**: require substantial book depth, not phantom bids
- **Depth-aware pricing**: use "substantial bid" (first level with real depth) instead of raw best bid
- **4-phase exit state machine**: replaced 5 independent reprice paths with a structured progression: `tracking → ladder_up → stuck → cooldown`
- **3 ladder-up cap**: prevent oscillation by limiting how many times the exit can chase a rising bid
- **Max hold time scales with time-to-resolution**: if the market expires in 5 minutes, don't hold for 8 minutes

### The Exit State Machine
This was the most important V4 change. Before, exit management was 5 independent `if` checks that could conflict. The state machine made transitions explicit:

- **Tracking**: bid is moving, following it
- **Ladder_up**: bid improved, raising our exit price to capture more
- **Stuck**: bid stopped moving, we're waiting
- **Cooldown**: we just repriced, wait before repricing again

### QA: 8 Bugs Found Before Deploy
A full QA pass before V4 deploy found 8 bugs including: wrong exit floor calculation, missing depth-aware pricing in 3 code paths, dashboard buttons not calling the right endpoint, and a staleness guard that was too aggressive.

### Results
- March 27: 38 trades, -$6.53 (V4 day 0 — bugs found and fixed mid-session)
- March 28: 142 trades, -$3.83 (parameters still calibrating)
- March 29: 123 trades, -$0.15 (nearly break-even — closest to profitability yet)
- March 30: 30 trades, +$3.65 (first clearly profitable day in the V4 era)

---

## Part 10: The Architectural Refactor (March 30)

### The Problem
`src/index.ts` had grown to **2,343 lines** — 27% of the entire codebase in a single file. It contained the Scanner, Seller, half the Auditor, and 30+ Maps/Sets of shared mutable state. This caused:

- **Repeated bugs**: cleanup code was duplicated in 3 places. Adding a new per-position field meant updating all 3, and forgetting one caused leaks.
- **Impossible to reason about**: a stop-loss change required reading 2,300 lines to find all the places it was referenced.
- **Poor AI context efficiency**: Claude couldn't hold the full file in context, leading to partial reads and missed interactions.
- **Feature addition blocked**: multi-position-per-market, post-trade analysis, and per-sport strategy tuning were all structurally difficult.

### The Solution: 5-Component Architecture
Decomposed into Andrew's component framework:

| Component | Lines | Responsibility |
|-----------|-------|---------------|
| **MarketRegistry** | 69 | Single owner of all mutable state. One `cleanupSlot()` method replaces 3 duplicate cleanup blocks. |
| **Scanner** | 558 | Entry signal evaluation: orderbook analysis, sport filters, ESPN gating, order submission |
| **Seller** | 810 | Exit management: the 2-second loop, temperature, stop-loss, repricing, dashboard actions |
| **Auditor** | 339 | Fill handling: context capture on entry, trade recording on exit, reconciliation |
| **Startup** | 631 | Lifecycle: discovery, recovery, shutdown, signal handlers |

Plus supporting files:
- **PositionState** (66 lines): typed object replacing 30+ Maps/Sets — one object per slot
- **WS Router** (79 lines): WebSocket message dispatch
- **Sport Filters** (4 files): per-sport entry logic, one file each

**Index.ts went from 2,343 lines to 83 lines** — pure bootstrap and wiring.

### The Key Insight: PositionState
Before: 30+ Maps and Sets scattered through a single file. `slotTemperature.get(slotId)` + `stopLossTrackers.get(slotId)` + `exitMutationInFlight.has(slotId)` + 20 more lookups. Add a new field → update 3 cleanup blocks → miss one → memory leak or stale state.

After: `registry.getPositionState(slotId).temperature` — one object, one lookup, one cleanup call.

### Zero Logic Changes
Every line was accounted for with a line-number map. No parameters changed. No behavior changed. The bot compiled, started, discovered 701 markets, and began trading within minutes of the refactor.

---

## Part 11: What We Learned

### The Asymmetry Problem
83% win rate. Negative P&L. This is the defining challenge. Each win captures 1-3¢ of spread. Each loss can be 20-40¢ (or more on a stop-loss). You need roughly a 95% win rate to break even at these magnitudes.

**Approaches tried**:
- Tighter stop-losses → stopped out of winners that recovered
- Wider stop-losses → bigger losses when they hit
- Higher entry prices (V4) → smaller loss magnitude, but fewer opportunities
- Temperature-based exits → helps warm/cool positions, but doesn't solve cold ones
- Sport-specific filters → removes the worst setups, doesn't fix the math

**The unsolved question**: Is spread capture viable, or does the bot need to develop a directional edge? V4's data collection is designed to answer this.

### Bugs That Cost Real Money
1. **Dual instance (March 24)**: `npm start` launched a second bot while the first was still running. Both traded the same markets simultaneously, doubling every position. Led to `start.sh` with PID-based single-instance enforcement.
2. **Cancel race fills**: canceling an entry and getting filled in the same millisecond. The bot held positions it didn't intend to. These had significantly worse P&L.
3. **Fee model mismatch**: `Math.ceil` vs `Math.floor` for fee rounding. Tiny per-trade, but it compounds — and it meant our internal P&L didn't match Kalshi's.
4. **Ghost positions from reprice races**: cancel exit → fill arrives during cancel → relist creates duplicate exit → double-selling.
5. **Multi-trade PnL cross-contamination**: two trades on the same market had their fills mixed up in reconciliation.

### What Worked
- **State machine architecture**: XState v5 prevented entire categories of bugs. Every position has exactly one state at any time.
- **ESPN integration**: game clock gating eliminated the worst entries (final seconds, halftime, ended games).
- **Temperature system**: correctly identifies market momentum and adjusts exit strategy.
- **Real-time dashboard**: instant visibility → faster interventions → smaller losses.
- **Incremental deployment**: never rewrote the trading logic. Every change was additive and testable in production.

### Development Velocity
- Day 1: Brainstorm to fully specified plan
- Day 2: 22 commits, zero to trading in production
- Day 3: First profitable day
- Day 17: 168 commits, 5 major versions, 1,366 trades, comprehensive per-sport strategies, 4-phase exit state machine, full architectural refactor

The entire bot was built with Claude as a pair programmer / co-architect. Every component, every bug fix, every strategy pivot was a conversation. The architectural refactor — decomposing 2,343 lines into 13 files without changing behavior — was designed in plan mode and implemented in a single session.

---

## The Road Ahead

### Immediate (V4 Tuning)
- Collect clean V4 data across all sports
- Analyze stop-loss follow-ups (did the stop-loss call turn out to be right?)
- Tune per-sport parameters based on actual V4 outcomes

### Medium-Term
- ESPN momentum signals (use score changes to predict spread movement)
- Kelly criterion position sizing (bet more on higher-confidence setups)
- Post-trade analysis pipeline (what happened after we exited?)

### Longer-Term
- UFC and Golf markets (new sports, different dynamics)
- Multi-position per market (the architecture now supports it)
- Directional bias based on game context (move beyond pure spread capture)

---

*Built March 13-30, 2026. Still running. Still learning.*
