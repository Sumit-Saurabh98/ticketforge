# ADR-001: Modular monolith + background workers (not microservices)

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
TicketForge is built and run by one developer, on one small VPS, with a target of
~200–300 RPS normally and a 5,000-seat flash sale at peak. It has clear domains
(auth, events, booking, payments, notifications, AI), and some work must not run
inside an HTTP request (emails, PDF tickets, image resizing, hold expiry, refunds).

## Decision
One deployable API (`apps/api`) organised into modules (`modules/<domain>/` with
routes → service → repo), plus a separate worker process (`apps/worker`) that runs
background jobs from a Redis-backed queue (BullMQ). Both share one Postgres database
and the `packages/db` migrations. Modules talk to each other through function calls
on their service layer, never by reading another module's tables directly.

## Alternatives considered
- **Microservices** (separate booking, payment, notification services): independent
  scaling and deploys, but adds network calls, distributed transactions, service
  discovery, and N× the CI/deploy/monitoring work. Solves team-scaling problems we
  don't have.
- **Monolith with everything in-process** (no worker): simplest, but slow or failing
  jobs (email, PDF) would block requests and die with the API process on deploy.

## Consequences
- ✅ One codebase, one deploy, transactions across domains (order + payment + outbox)
  stay simple local Postgres transactions.
- ✅ API and worker scale independently (run 2 API + 1 worker).
- ⚠️ Module boundaries are enforced by convention, not by the network — needs discipline.
- ⚠️ One bad deploy affects every domain at once.
- 🔁 If a module later needs independent scaling, its clean boundary makes it the
  first candidate to extract into a service.
