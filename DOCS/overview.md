# TicketForge — Project Overview

> Working name. Rename anytime; nothing in the docs depends on it.

## 1. What this project is

TicketForge is an **event ticketing and booking platform** (think a small BookMyShow / Eventbrite).
Organizers create events with seat maps, attendees browse and book seats, pay online, and receive
tickets. An AI assistant helps attendees discover events and manage bookings in plain language.

The product is real enough to be useful, but the product is **not the main point**.

## 2. Motto — why this project exists

> **"Build it by hand, understand it deeply, explain it confidently."**

After a long stretch of feature-level work on one system (search), the everyday backend
fundamentals (auth, caching, concurrency, queues, transactions, security) get rusty. Building
features on top of an existing platform hides these mechanics. This project brings them back by
**building each one from scratch, in production style**.

The goals, in priority order:

1. **Relearn and revise** core backend development concepts by implementing them by hand.
2. **Practice production thinking**: every feature built with scale, failure and security in mind,
   even if the deployed version runs on a single small server.
3. **Interview readiness**: for every concept, be able to explain *what I built, why, the
   alternatives I tried, the tradeoffs, and how it would scale* — backed by real code, tests and
   load-test numbers.
4. **Consistent public work**: small, meaningful, daily commits with tests and written learnings.

## 3. Ground rules

| Rule | Meaning |
|---|---|
| **No black boxes for core concepts** | No Firebase/Clerk/Supabase auth, no hosted checkout pages, no "magic" ORMs hiding SQL. Libraries for primitives are fine (bcrypt, jose, pg, ioredis, BullMQ, Zod). |
| **Production-style, small-scale deploy** | Code is written as if for 1M daily users (stateless, idempotent, observable). Deployment is one small VPS for the app tier plus managed free-tier data services (Neon, Upstash, S3). The gap is covered in the scaling docs. |
| **Measure, don't guess** | Every performance claim has a k6 load test or `EXPLAIN ANALYZE` behind it. |
| **Try alternatives** | For key problems (e.g. double booking), implement 2–3 approaches, benchmark, document the winner. |
| **Write it down** | Each concept gets a short note in `docs/learnings/` — problem, approach, tradeoffs, interview answer. |
| **Tests are part of done** | No feature is done without unit + integration tests. |

## 4. Concept coverage map

Every concept below must be implemented in code, tested, and documented.

| Area | Concepts | Where in the product |
|---|---|---|
| Authentication | Password hashing (bcrypt/argon2), JWT access + refresh tokens, refresh rotation and reuse detection, logout/revocation, OAuth 2.0 (Google) by hand, email verification, password reset | Signup, login, sessions |
| Authorization | RBAC (attendee / organizer / admin), resource ownership checks | Organizer can edit only own events |
| API design | REST conventions, validation (Zod), consistent error format, cursor pagination, filtering/sorting, versioning, OpenAPI docs | All endpoints |
| Database | Schema design, normalization, indexes, migrations, `EXPLAIN ANALYZE`, N+1 fixes, constraints as safety nets, partitioning (designed) | Events, seats, bookings |
| Transactions | ACID, isolation levels, multi-step atomic writes | Hold → order → payment |
| Concurrency | Race conditions, pessimistic locking (`SELECT … FOR UPDATE`), optimistic locking (version column), Redis distributed lock / atomic holds | Last-seat booking |
| Idempotency | Idempotency keys, safe retries, exactly-once *effects* | Payments, booking creation |
| Caching | Cache-aside, TTLs, invalidation, stampede protection, HTTP caching / ETags, CDN (designed) | Event listings, event pages |
| Rate limiting | Token bucket / sliding window in Redis, per-user and per-IP limits | Login, booking, AI chat |
| Async processing | Queues (BullMQ), retries with backoff, dead-letter queue, outbox pattern | Emails, PDF tickets, hold expiry |
| Scheduled jobs | Cron, distributed-safe scheduling (only one runner) | Reminders, cleanup |
| Webhooks | Signature verification, duplicates, out-of-order events | Razorpay/Stripe test mode |
| Real-time | WebSockets, pub/sub fan-out across instances | Live seat map |
| File handling | Presigned S3 uploads, image processing job | Event posters |
| Search | Postgres full-text search, filters | Event discovery |
| Security | OWASP basics: injection, XSS, CSRF, CORS, security headers, secrets management, audit logs | Everywhere |
| Observability | Structured logs, request IDs, metrics (Prometheus), tracing (OpenTelemetry), health checks | Everywhere |
| Reliability | Graceful shutdown, timeouts, retries, circuit breaker, backups | Everywhere |
| Testing | Unit, integration (real Postgres/Redis in Docker), contract, load (k6), concurrency tests | CI |
| DevOps | Docker, docker-compose, GitHub Actions CI/CD, environment config, migrations in deploy | Deploy |
| AI engineering | LLM tool calling, auth-scoped tools, structured output, streaming, prompt-injection defense, cost/latency limits, evals | AI assistant |

## 5. Tech stack

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript (Node.js 24) | Primary strength; strict mode on |
| API | Fastify | Fast, schema-first, good plugin model |
| Database | PostgreSQL — **Neon** (managed, serverless) in prod; Docker Postgres locally, same major version | Transactions, locking, full-text search |
| DB access | `pg` (node-postgres, over TCP) + a light query builder (Kysely) | Write real SQL, stay type-safe |
| Cache / locks / rate limit | Redis — **Upstash** in prod over TCP/TLS (`rediss://`) with `ioredis`; Docker Redis locally | Atomic ops, Lua, TTLs, pub/sub |
| Queue | BullMQ (on Redis, separate `REDIS_QUEUE_URL`) | Retries, delays, DLQ, repeatable jobs |
| Real-time | `ws` + Redis pub/sub | Fan-out across gateway instances |
| Object storage | **AWS S3** in prod; RustFS (S3-compatible) locally (MinIO stopped publishing free Docker images in 2025) | Presigned uploads |
| Email | Mailpit locally; an SMTP provider's free tier in prod | Verification, tickets |
| Payments | Razorpay **test mode** | Real webhook flow, no real money |
| AI | OpenAI API (tool calling + embeddings) | Assistant and NL search |
| Frontend | Next.js (minimal) | Demo UI only |
| Observability | Pino, Prometheus, Grafana, OpenTelemetry | Industry standard |
| Testing | Vitest, Testcontainers, k6 | Real dependencies in tests |
| Infra | Docker, docker-compose, GitHub Actions, 1 VPS (app tier only) | Cheap, realistic |

**Why managed data services?** The app tier (API, WS gateway, workers) is stateless and lives on the VPS. The stateful tier (Postgres, Redis, files) lives on managed services, so a VPS crash loses no data, and we practise the real production setup: app servers talking to databases over the network, with TLS, connection limits and latency. Locally and in CI everything runs in Docker, so tests and benchmarks never depend on (or burn) free-tier quotas. Switching between the two is **env vars only**. See ADR-009.

## 6. High-level architecture

```
                ┌───────────────┐
  Browser ────► │  CDN (design) │──── static assets, posters
                └──────┬────────┘
                       │
                ┌──────▼────────┐
                │ Load balancer │  (Nginx)
                └──────┬────────┘
          ┌────────────┼────────────┐
     ┌────▼────┐  ┌────▼────┐  ┌────▼─────┐
     │ API #1  │  │ API #2  │  │ WS gate- │   stateless; scale horizontally
     └────┬────┘  └────┬────┘  │ way      │
          │            │       └────┬─────┘
          ├────────────┴────────────┤
     ┌────▼─────┐   ┌──────────┐   ┌▼──────────┐
     │ Postgres │   │  Redis   │   │  Workers  │ emails, PDFs, hold expiry,
     │  (Neon)  │   │(Upstash) │◄──┤  (BullMQ) │ webhooks, image resize
     └──────────┘   │ cache,   │   └─────┬─────┘
                    │ locks,   │         │
                    │ queues,  │    ┌────▼────┐   ┌──────────┐
                    │ pub/sub  │    │ AWS S3  │   │ LLM API  │
                    └──────────┘    └─────────┘   └──────────┘
   ── VPS (docker compose): LB, API, WS, workers ──   ── managed services: data ──
```

Full scaling path (single VPS → millions of users) is in `02-non-functional-requirements.md`.

## 7. Repository structure (planned)

```
ticketforge/
├── apps/
│   ├── api/            # Fastify HTTP API
│   ├── worker/         # BullMQ consumers + cron
│   ├── ws-gateway/     # WebSocket server
│   └── web/            # Next.js frontend (minimal)
├── packages/
│   ├── db/             # migrations, query layer
│   ├── shared/         # types, Zod schemas, errors
│   └── ai/             # LLM client, tools, prompts, evals
├── infra/
│   ├── docker-compose.yml
│   ├── nginx/
│   └── k6/             # load-test scripts
├── docs/
│   ├── 00-overview.md
│   ├── 01-functional-requirements.md
│   ├── 02-non-functional-requirements.md
│   ├── adr/            # architecture decision records
│   └── learnings/      # one note per concept
└── .github/workflows/
```

## 8. Definition of done (per feature)

- [ ] Implemented by hand (no black-box service for the core concept)
- [ ] Input validated, errors in the standard format
- [ ] Unit + integration tests passing in CI
- [ ] Logs and metrics added
- [ ] Security considered (authz, rate limit, injection)
- [ ] Learning note written in `docs/learnings/` with an "interview answer" section
- [ ] For performance-sensitive features: load-test result recorded

## 9. Non-goals

- Not a real business; no real payments, no real customers.
- Not a pixel-perfect frontend; UI exists only to demo backend flows.
- Not deployed on large infrastructure. Large-scale design is **documented and code-ready**, not paid for.
- Not a microservices showcase for its own sake. It is a modular monolith plus workers, with clear
  seams to split later (documented in the NFR doc).

## 10. Documents

| Doc | Purpose |
|---|---|
| `00-overview.md` | This file: what, why, rules, concept map |
| `01-functional-requirements.md` | What the system does: actors, features, flows, acceptance criteria |
| `02-non-functional-requirements.md` | How well it does it: traffic, capacity, concurrency, scalability, security, reliability |
| Weekly plan (next) | Build order and weekly milestones |
