# Interview Walkthrough

## One-Minute Version

This project is a TypeScript/Node.js event-driven system built around a real external trading API. The interesting part is not the trading idea itself. It is the engineering: authenticated REST and WebSocket integration, local order book state, session lifecycle management, reconciliation against an external source of truth, and a React dashboard for live monitoring and historical analysis.

## Problem Framing

I wanted to build a system that could react to live market events in near real time. That created a set of engineering problems that show up in many domains:

- consuming external APIs reliably
- handling asynchronous event streams
- maintaining local state that can drift from reality
- recovering after restarts or missed events
- surfacing enough telemetry to debug failures quickly

## Architecture Summary

- REST client for authenticated account/market discovery and source-of-truth recovery
- WebSocket client for live order book, fill, and account events
- scanner and registry for market discovery and eligibility
- per-market sessions for stateful trade lifecycle management
- risk manager for caps, kill-switch logic, and deployed capital tracking
- reconciliation and recovery utilities for startup and audit correction
- Express dashboard API plus React frontend for operator and public views

## Hard Parts

### Real-time state management

The system has to merge market discovery, WebSocket deltas, REST snapshots, and local session state. That means you need to think carefully about ordering, stale state, and what happens when events arrive late.

### Recovery and reconciliation

An external API is the source of truth. Local state is only an approximation. So I built flows to recover positions and reconcile trade/accounting data after disconnects, missed events, or restarts.

### Operational visibility

It’s not enough for a real-time app to "be running." You need invariant logging, startup checks, and dashboard visibility so you can tell whether it is healthy, correcting itself, or drifting.

## Lessons Learned

- In asynchronous systems, correctness and observability matter more than feature count
- Hard invariants must be enforced at the final execution boundary, not only earlier in the flow
- WebSockets are not enough by themselves; you still need reconciliation paths from REST/source-of-truth APIs
- AI-assisted development speeds up iteration, but it does not replace careful validation of high-risk paths

## Good Closing Line

The project was valuable because it forced me to work through real-world systems concerns: API integration, concurrency, recovery, debugging, and making a live system understandable to an operator.
