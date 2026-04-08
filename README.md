# Kalshi Bot

An event-driven TypeScript trading system and monitoring dashboard built around the Kalshi sports markets API.

This repository is being kept as a portfolio case study, not as a recommendation to run live trading strategies. The strongest value here is the engineering work: authenticated REST integration, WebSocket stream handling, local order book state, recovery/reconciliation flows, risk controls, and a React operator dashboard.

## Status

- Archived as a public engineering case study
- Safe default configuration should use `demo` credentials only
- Not production-ready for unattended live trading
- Useful as a reference project for API clients, event-driven state machines, reconciliation, and operational dashboards

## What This Project Demonstrates

- Building authenticated API clients against a real third-party financial-style API
- Consuming and validating real-time WebSocket streams
- Maintaining local market state from snapshots plus deltas
- Coordinating asynchronous order/session state with explicit risk limits
- Recovering bot state from external source-of-truth APIs after disconnects or restarts
- Building an internal operator console plus a sanitized public-facing dashboard
- Using TypeScript, runtime validation, tests, and structured logs to harden a fast-moving system

## Architecture

Core backend modules:

- [src/api](src/api) for REST, WebSocket, schema validation, and dashboard API routes
- [src/bot](src/bot) for startup, market discovery, routing, registry, and scanner orchestration
- [src/session](src/session) for per-market session state and lifecycle management
- [src/risk](src/risk) for capital limits, kill switch behavior, and rate limiting
- [src/logging](src/logging) for session tracking, reconciliation, and summary generation
- [dashboard/src](dashboard/src) for the React operator/public dashboard

Data flow at a high level:

1. REST discovery loads active markets and account state.
2. WebSocket subscriptions stream order book updates, fills, and user order events.
3. The scanner evaluates market conditions and creates per-market sessions.
4. Sessions track local state, orders, fills, exits, and invariant events.
5. Reconciliation and recovery logic compare local state against Kalshi as source of truth.
6. The Express dashboard API and React frontend expose live, offline, and historical views.

## Tech Stack

- TypeScript / Node.js
- Express
- React + Vite
- WebSocket (`ws`)
- Zod for runtime schema validation
- Pino for structured logging
- Vitest for targeted regression coverage

## Running Locally

This repo is best treated as a local development/demo project.

### 1. Install dependencies

```bash
npm install
cd dashboard && npm install
```

### 2. Create a safe environment file

Copy `.env.example` to `.env` and use demo credentials:

```bash
cp .env.example .env
```

### 3. Build the dashboard

```bash
cd dashboard
npm run build
```

### 4. Start the backend and dashboard

From the repo root:

```bash
./start.sh
```

Or run pieces independently:

```bash
npm run build
npm start
```

```bash
cd dashboard
npm run build
npm run serve
```

## Dashboard Modes

- Internal operator dashboard: live system health, sessions, invariants, reconciliation, and diagnostics
- Public dashboard view: sanitized performance/status surface intended for portfolio/demo use
- Offline mode: historical session summaries and cached snapshots still render when the bot backend is down

## Important Caveat

One of the clearest lessons from this project is that correct mechanics matter more than strategy ideas. The repo includes extensive work on startup recovery, invariant logging, position reconciliation, and single-instance control precisely because asynchronous market systems fail in subtle ways.

The project surfaced real issues around:

- race conditions between cancel/replace and fills
- exposure-limit enforcement under concurrency
- late fill attribution
- recovery versus live-state correctness
- observability gaps between "the bot is running" and "the bot is safe"

That makes it a strong engineering case study, even though it is not something I would currently describe as safe for live unattended deployment.

## Recommended Reading

- [docs/PROJECT_JOURNEY.md](docs/PROJECT_JOURNEY.md) for the full build journal and strategy evolution
- [docs/PORTFOLIO_SUMMARY.md](docs/PORTFOLIO_SUMMARY.md) for resume/interview positioning
- [docs/smoke-test-runbook.md](docs/smoke-test-runbook.md) for an example of operational readiness checks

## Resume-Friendly Summary

Built a TypeScript/Node.js event-driven trading system with authenticated REST and WebSocket integrations, per-market state management, recovery/reconciliation against an external source of truth, and a React dashboard for live operations and historical analysis. Focused on reliability, risk controls, observability, and fast iteration with AI-assisted development workflows.
