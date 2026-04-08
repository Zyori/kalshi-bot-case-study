# Portfolio Summary

Use this repo as a case study in event-driven application engineering, not as a "look at my trading returns" project.

## Short Resume Blurb

Built a TypeScript/Node.js event-driven market operations system that integrated authenticated REST and WebSocket APIs, maintained local order book and session state, implemented recovery/reconciliation against external source-of-truth data, and exposed a React dashboard for live monitoring and historical analysis.

## Longer Portfolio Description

This project started as an experimental market-making bot for live Kalshi sports markets, but the most valuable output was the engineering work behind it: real-time event ingestion, API authentication, state management under concurrency, operational dashboards, and reconciliation after failures. It became a practical exercise in designing software that had to react to live external events, stay observable, and recover from partial failure.

Key themes:

- asynchronous systems design
- WebSocket plus REST hybrid architectures
- runtime validation and typed boundaries
- failure recovery and eventual consistency
- operational tooling and observability
- AI-assisted iteration with structured testing and refactoring

## Suggested Resume Bullets

- Built a TypeScript/Node.js event-driven application integrating authenticated REST and WebSocket APIs, with local order book state, session orchestration, and risk-control workflows.
- Designed reconciliation and recovery paths that rebuilt local state from external source-of-truth APIs after restarts, disconnects, and missed events.
- Developed an Express + React monitoring dashboard with live operator views, offline historical summaries, and sanitized public-facing reporting.

## Interview Talking Points

- Why WebSockets alone were not enough and why recovery from REST mattered
- How snapshot-plus-delta order book state works in practice
- Why single-instance enforcement and kill switches matter in stateful systems
- How invariant logging helps distinguish mechanical failures from business-logic failures
- What changed when moving from "prototype that works" to "system that can be monitored and audited"
- How AI-assisted development helped accelerate iteration, and where human judgment still mattered

## Good Framing For Recruiters

If someone does not care about trading:

"It’s a real-time systems project. The domain happened to be prediction markets, but the core engineering problems were API integration, event-driven architecture, reliability, observability, and dashboard tooling."

## Good Framing For Engineering Interviews

"The most interesting part was not the strategy. It was building a system that had to consume live external events, keep local state consistent, recover from drift, and surface enough telemetry to understand when the machine was wrong."
