# TicketForge — High-Level Design (HLD)

Covers the system's building blocks, how they talk, where data lives, the key flows, and how the
design scales and fails. Low-level details (schemas, keys, algorithms) are in `05-lld.md`.

Diagrams use Mermaid (rendered by GitHub).

---

## 1. System context

```mermaid
flowchart LR
  A[Attendee] -->|HTTPS / WSS| TF[TicketForge]
  O[Organizer] -->|HTTPS| TF
  AD[Admin] -->|HTTPS| TF
  TF -->|create order, refund| PG[Payment gateway<br/>Razorpay/Stripe test]
  PG -->|webhooks| TF
  TF -->|send| EM[Email provider<br/>SMTP / Mailpit locally]
  TF -->|tool calling, embeddings| LLM[LLM API]
  TF -->|OAuth 2.0| G[Google]
  TF -->|objects| S3[AWS S3<br/>RustFS locally]
```

---

## 2. Architecture style

**Modular monolith + background workers + WebSocket gateway.**

- One deployable API, internally split into modules with strict boundaries.
- Workers run all async work (emails, PDFs, image resize, expiry, outbox relay, refunds).
- A separate WebSocket gateway, so long-lived connections scale independently of request/response traffic.

**Why not microservices?** One developer, one database, and strong consistency needed for booking.
Microservices would add network failures and distributed transactions without benefit at this
stage. Module boundaries are drawn so any module can be extracted later (ADR-001).

---

## 3. Components

```mermaid
flowchart TB
  subgraph Edge
    CDN[CDN - design only]
    LB[Nginx / Caddy<br/>TLS, LB, static]
  end
  subgraph App["Stateless app tier"]
    API1[API instance]
    API2[API instance]
    WS[WS gateway]
  end
  subgraph Async["Async tier"]
    W1[Worker: notifications]
    W2[Worker: booking/expiry]
    W3[Worker: payments/outbox]
    CRON[Scheduler - repeatable jobs]
  end
  subgraph Data
    PGDB[(PostgreSQL<br/>source of truth)]
    RD[(Redis<br/>cache, holds, locks,<br/>queues, pub/sub, rate limits)]
    OBJ[(S3 / RustFS)]
  end
  CDN --> LB --> API1 & API2
  LB --> WS
  API1 & API2 --> PGDB
  API1 & API2 --> RD
  WS <--> RD
  W1 & W2 & W3 & CRON --> PGDB
  W1 & W2 & W3 & CRON --> RD
  W1 --> OBJ
  API1 & API2 -. presigned URLs .-> OBJ
```

| Component | Responsibility | Scales by |
|---|---|---|
| **Nginx/Caddy** | TLS, load balancing, request size limits, static files | Managed LB later |
| **API** | HTTP endpoints, validation, auth, business logic, writes to DB + outbox | Horizontal (stateless) |
| **WS gateway** | Authenticated WebSocket connections, seat-map and waiting-room updates | Horizontal (Redis pub/sub) |
| **Workers** | Queue consumers, one pool per queue family | Horizontal, per queue |
| **Scheduler** | Cron-like repeatable jobs (reminders, sweeper, reconciliation) | Runs once via BullMQ/locks |
| **PostgreSQL** | Source of truth: users, events, seats, orders, payments, outbox, audit | Vertical → replicas → partition → shard |
| **Redis** | Cache, seat holds, rate limits, idempotency, queues, pub/sub, waiting room | Replica + Sentinel → Cluster |
| **S3/RustFS** | Posters, ticket PDFs, CSV exports | Managed, effectively unlimited |

---

## 4. Module boundaries (inside the API)

| Module | Owns tables | Exposes (internal service API) |
|---|---|---|
| `auth` | users, user_roles, refresh_tokens, email_tokens, oauth_accounts | `getCurrentUser`, `requireRole` |
| `events` | venues, events, ticket_tiers, seats (definition) | `getEvent`, `searchEvents`, `getSeatMap` |
| `booking` | orders, order_items, seat status | `createHold`, `releaseHold`, `confirmOrder`, `cancelOrder` |
| `payments` | payments, refunds, webhook_events | `createPayment`, `handleWebhook`, `refund` |
| `notifications` | tickets (+ templates) | consumes outbox events |
| `admin` | audit_logs, organizer_applications | admin operations |
| `ai` | ai_usage | `assistantChat`, `nlSearch` (calls other modules' services) |

Rules:
- A module touches **only its own tables** in write paths. Cross-module needs go through the other module's service functions.
- Cross-module side effects go through **outbox events** (`order.paid`, `order.expired`, `event.cancelled`, …).
- The `ai` module has **no repository of its own for domain data**; it only calls other services as the current user.

---

## 5. Data ownership: what lives where

| Data | Store | Why |
|---|---|---|
| Users, events, orders, payments | Postgres | Durable, relational, transactional |
| Seat status (truth) | Postgres (`order_items` partial unique index) | Final guard against double booking |
| Seat holds (fast path) | Redis keys with TTL | Absorb flash-sale contention; auto-expire |
| Seat-map snapshot | Redis hash | Fast reads for thousands of viewers |
| Sessions | Postgres (refresh tokens, hashed) + stateless JWT | Revocable + cheap per-request auth |
| Cache | Redis | Low latency |
| Rate limits, idempotency (short-term) | Redis | Atomic counters, TTL |
| Queues | Redis (BullMQ) | Retries, delays, DLQ |
| Files | S3/RustFS | Cheap, CDN-friendly |
| Logs / metrics / traces | Loki/stdout, Prometheus, Tempo/Jaeger | Observability |

**Rule:** Redis can lose data without breaking correctness. Everything that matters is in Postgres;
Redis is a performance layer. (See failure modes.)

---

## 6. Communication patterns

| From → To | Style | Why |
|---|---|---|
| Client → API | Sync REST (JSON) | Simple, cacheable |
| Client ↔ WS gateway | WebSocket | Live seat updates |
| API → Workers | Async via outbox → BullMQ | Decouples side effects from transactions |
| Gateway → API | Async webhooks | The gateway's choice; must be idempotent |
| API/Workers → WS gateway | Redis pub/sub | Fan-out to every gateway instance |
| AI assistant → Client | SSE stream | Token streaming, simpler than WS for one-way |

Delivery guarantees: outbox → queue is **at-least-once**, so every consumer is **idempotent**.

---

## 7. Key flows

### 7.1 Hold seats (Strategy C, flash-sale path)

```mermaid
sequenceDiagram
  participant C as Client
  participant API
  participant R as Redis
  participant DB as Postgres
  participant Q as Queue
  C->>API: POST /v1/events/:id/holds (Idempotency-Key, seatIds)
  API->>R: idempotency check (SET NX)
  API->>R: rate limit + waiting-room token check
  API->>R: Lua: all seats free? then SET all with TTL 10m
  alt some seat taken
    R-->>API: taken seat ids
    API-->>C: 409 SEAT_UNAVAILABLE
  else all held
    API->>DB: BEGIN; insert order + order_items; update seats; insert outbox; COMMIT
    alt DB unique violation (safety net)
      API->>R: release keys (compare-and-delete)
      API-->>C: 409 SEAT_UNAVAILABLE
    else ok
      API->>Q: delayed job hold.expire (10m)
      API-->>C: 201 {orderId, expiresAt, amount}
    end
  end
```

### 7.2 Payment confirmation via webhook

```mermaid
sequenceDiagram
  participant PG as Gateway
  participant API
  participant DB as Postgres
  participant RL as Outbox relay
  participant W as Workers
  PG->>API: POST /v1/webhooks/razorpay (signed)
  API->>API: verify HMAC + timestamp
  API->>DB: BEGIN; insert webhook_events (dedupe)
  alt duplicate
    API-->>PG: 200 (no-op)
  else new
    API->>DB: lock order; if PENDING & items still HELD → PAID, BOOKED; insert outbox(order.paid)
    API->>DB: else → insert outbox(refund.required)
    API->>DB: COMMIT
    API-->>PG: 200
  end
  RL->>DB: poll outbox (SKIP LOCKED)
  RL->>W: enqueue ticket.generate, email.send, seat.update
```

### 7.3 Hold expiry
1. Delayed job `hold.expire(orderId)` fires after 10 min.
2. In a transaction: if order still `PENDING_PAYMENT` → `EXPIRED`, items `RELEASED`, seats `AVAILABLE`, outbox `seat.update`.
3. Redis hold keys deleted only if they still hold this `orderId` (compare-and-delete).
4. **Sweeper** cron every minute catches anything the delayed job missed (e.g. Redis restart).

### 7.4 Waiting room (high-demand events)
1. Client hits `POST /v1/events/:id/queue` → added to a Redis sorted set (score = arrival time) → gets position.
2. An admitter job pops N users/second (configurable) and issues a signed **admission token** (15 min).
3. Position/admission is pushed over WebSocket.
4. The hold endpoint rejects requests without a valid admission token for that event.

### 7.5 AI assistant
1. Client sends a message over `POST /v1/ai/chat` (SSE response).
2. `ai` module calls the LLM with a system prompt + whitelisted tool schemas.
3. On a tool call, the module executes the tool **through the normal service layer with the user's identity** (same authz as REST).
4. Destructive tools (`cancelBooking`) return a *pending action*; the UI must confirm via a normal REST call.
5. Results stream back; tokens counted against the user's daily budget.

### 7.6 Authentication
- Login → access JWT (15 min, in memory on client) + refresh token (httpOnly cookie, rotated on every use).
- Every API request verifies the JWT locally (no DB hit). Revocation is handled by short JWT life + refresh-token revocation.
- Suspending a user revokes all refresh tokens; access tokens die within 15 min (or immediately via a small Redis denylist of `userId → revokedAt`).

---

## 8. Caching layers

```
Browser cache (ETag) → CDN (public GETs) → Redis (app cache) → Postgres
```

| Layer | Caches | Invalidation |
|---|---|---|
| Browser | Event pages (ETag) | Revalidation |
| CDN (design) | Public event list/detail, posters | Short TTL (60 s), purge on update |
| Redis | Event detail, list pages, seat-map snapshot, NL-search results | Versioned keys, event-driven updates |

---

## 9. Deployment topology

### Stage 0 — actual deployment (1 VPS app tier + managed data tier)

```
VPS (2 vCPU / 4 GB) — stateless, rebuildable from Git + env
└── docker compose
    ├── caddy (TLS, LB)
    ├── api ×2
    ├── ws-gateway ×1
    ├── worker ×1 (all queues)
    └── prometheus + grafana (lightweight)
          │ TLS over the internet, same cloud region
          ▼
Managed (free plans)
    ├── Neon Postgres   — pooled URL for the app, direct URL for migrations; built-in PITR
    ├── Upstash Redis   — rediss:// via ioredis (cache, holds, rate limits, pub/sub, BullMQ)
    └── AWS S3          — posters, ticket PDFs (private bucket, presigned URLs)

Local dev / CI: docker compose with postgres, redis, rustfs (S3), mailpit (same code, different env)
```

### Stage 2 — design target (1M DAU + flash sales)

```
                Cloud LB + CDN + WAF
                        │
       ┌────────────────┼────────────────┐
  API ASG (10–20)  WS gateway (4+)   Waiting-room admitter
       │                │
  ┌────┴─────┬──────────┴──────┬───────────────┐
  PgBouncer  Redis (primary +  Worker pools:   S3 + CDN
     │        replicas,        notif / booking /
  Postgres    Sentinel or      payments / media
  primary +   Cluster)
  2–3 replicas
  (orders partitioned by month)
```

Full numbers and Stage 1/3 are in `02-non-functional-requirements.md` §4.

---

## 10. Failure modes

| Failure | Impact | Mitigation |
|---|---|---|
| Redis down | No cache, no fast holds, no queues | Reads go to DB with stricter rate limits; booking falls back to Strategy A (DB locks); outbox keeps events in Postgres until Redis returns |
| Redis loses hold keys (restart) | Seat could look free in Redis | Postgres partial unique index rejects the second hold; sweeper reconciles |
| Postgres primary down | Writes fail | Stage 0: restore from backup. Stage 2: promote replica (RTO ≤ 15 min) |
| Worker crash mid-job | Job incomplete | BullMQ re-delivers stalled jobs; jobs are idempotent |
| Duplicate / out-of-order webhook | Double apply | `webhook_events` dedupe + state-machine checks |
| Payment after hold expiry | Paid but no seat | Auto-refund (FR-PAY-5) |
| Payment gateway slow/down | Checkout fails | Timeout + circuit breaker; hold stays valid; user can retry |
| LLM down / slow | AI features fail | Circuit breaker; fallback to keyword search; assistant shows fallback |
| Thundering herd at sale start | Overload | Waiting room, rate limits, CDN-cached pages, seat-map snapshot |
| Bad deploy | Errors | Health checks, rollback to previous image, expand–contract migrations |
| Neon cold start (scale-to-zero) | First query after idle takes extra time | Pool connect timeout sized for it; readiness check retries; acceptable for a demo |
| Free-tier quota exhausted (Upstash commands, Neon compute) | Redis/DB calls rejected | Metrics on command usage; tuned BullMQ polling; same degradation path as "Redis down" |
| Network latency VPS ↔ managed services | Every query costs a round trip | Same region; batch queries; cache; avoid N+1 |

---

## 11. Security architecture (summary)

- **Edge:** TLS, HSTS, request size limits, (WAF at Stage 2).
- **Identity:** JWT access + rotating refresh tokens; OAuth with PKCE.
- **Authorization:** in the service layer (role + ownership), shared by REST and AI tools.
- **Data:** parameterized SQL, Zod validation, hashed tokens, PII kept out of logs.
- **Integrations:** webhook HMAC verification, outbound timeouts.
- **AI:** whitelisted tools, user-scoped execution, confirmation for destructive actions, untrusted text handling.

---

## 12. Architecture decision records

| ADR | Decision |
|---|---|
| 001 | Modular monolith + workers instead of microservices |
| 002 | Kysely + raw SQL instead of a heavy ORM |
| 003 | Seat hold strategy: Redis atomic hold + Postgres unique index as guard (confirm after Week 7 benchmark) |
| 004 | Outbox pattern for all side effects |
| 005 | JWT access + opaque rotating refresh tokens |
| 006 | BullMQ on Redis instead of Kafka/SQS (Stage 0–2) |
| 007 | Postgres full-text search instead of OpenSearch (until latency says otherwise) |
| 008 | SSE for AI streaming, WebSocket for seat updates |
| 009 | Managed free-tier data services (Neon, Upstash, S3) for Stage 0; Docker equivalents locally and in CI |
