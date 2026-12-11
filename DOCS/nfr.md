# TicketForge — Non-Functional Requirements

Describes **how well** the system must work: traffic, capacity, concurrency, scalability,
performance, reliability, security, and observability.

**Important framing:** we deploy on a single small VPS (Stage 0), but the **code is written for the
target scale** (Stage 2) and the path to it is documented here. Every scaling claim below should be
backed by either a load test on Stage 0 or a clearly stated back-of-the-envelope calculation.

---

## 1. Design target and traffic model

### 1.1 Target scale (what we design for)

| Metric | Value |
|---|---|
| Registered users | 10 million |
| Daily active users (DAU) | 1 million |
| Published events at any time | 50,000 |
| New events per year | 100,000 |
| Average seats per event | 2,000 |
| Bookings per day (normal) | ~50,000 (5% of DAU book) |
| Biggest flash sale | 50,000 seats, 500,000 users arriving within 5 minutes |

### 1.2 Normal-day traffic (back-of-the-envelope)

```
Requests per DAU per day       ≈ 20  (browse, search, event page, seat map)
Total requests/day             = 1M × 20            = 20M
Average RPS                    = 20M / 86,400       ≈ 230 RPS
Peak RPS (evening, 3× avg)     ≈ 700 RPS
Read : write ratio             ≈ 100 : 1
Write RPS at peak              ≈ 7 RPS (holds, orders, payments)
```

Normal traffic is **easy**. A few stateless API instances plus Postgres with caching handle it.

### 1.3 Flash-sale traffic (the hard case)

Scenario: a major concert, 50,000 seats, sale opens at 12:00, 500,000 users arrive in the first 5 minutes.

```
Users in first minute (spiky)  ≈ 300,000
Requests per user in that min  ≈ 10 (refresh, seat map, hold attempts)
Peak RPS                       = 300,000 × 10 / 60  ≈ 50,000 RPS
Hold attempts/sec (peak)       ≈ 5,000 – 10,000
Successful holds needed        = 50,000 seats / ~4 seats per order ≈ 12,500 orders
Time to sell out               ≈ 5–10 minutes
```

The bottleneck is **not** total RPS (a CDN and cache absorb reads). It is **write contention on the
same small set of rows** (seats of one event). That is why we have:
- a **virtual waiting room** to cap admissions (e.g. 2,000 users/sec into booking),
- **atomic holds in Redis**, with Postgres constraints as the final safety net,
- **cached seat-map snapshots** plus WebSocket deltas instead of every client polling the DB.

### 1.4 Storage estimates (per year)

| Data | Calculation | Size |
|---|---|---|
| Users | 10M × 1 KB | ~10 GB |
| Events | 100k × 5 KB | ~0.5 GB |
| Seats | 100k events × 2,000 seats × 100 B | ~20 GB |
| Orders + bookings | 50k/day × 365 × 1 KB | ~18 GB |
| Audit logs / outbox / idempotency | rough | ~10 GB |
| Posters (S3) | 100k × 3 sizes × 300 KB | ~90 GB |
| **Postgres total** | | **~60 GB/year**, fits one primary for years |

Conclusion: **data volume is not the scaling problem; contention and spikes are.**

---

## 2. Performance (SLOs)

Measured at the API, excluding client network.

| Operation | p50 | p95 | p99 |
|---|---|---|---|
| Event list / search (cached) | 20 ms | 100 ms | 200 ms |
| Event detail / seat map (cached) | 20 ms | 80 ms | 150 ms |
| Create hold | 50 ms | 200 ms | 400 ms |
| Login | 150 ms | 300 ms | 500 ms (bcrypt is intentionally slow) |
| Webhook processing | 50 ms | 200 ms | 500 ms |
| AI assistant first token | 800 ms | 2 s | 4 s |
| Seat update reaches watchers (WebSocket) | 200 ms | 1 s | 2 s |

Other targets:
- Cache hit ratio on event list/detail ≥ **90%**.
- No endpoint does unbounded work: all lists paginated (max page size 100), all queries indexed (verified with `EXPLAIN ANALYZE`).

---

## 3. Concurrency and consistency

### 3.1 Core invariants (must never break)

| # | Invariant | Enforcement (defense in depth) |
|---|---|---|
| I-1 | A seat is never booked by two orders | Redis atomic hold **and** Postgres partial unique index on `(seat_id)` where status in (HELD, BOOKED) |
| I-2 | A user is never charged twice for the same order | Idempotency keys + unique `(gateway, gateway_payment_id)` |
| I-3 | Order amount always equals server-computed price | Price computed and stored server-side at hold time |
| I-4 | A webhook is applied at most once | Unique `webhook_events(event_id)` table, processed in a transaction |
| I-5 | Expired holds are always released | Delayed job + periodic sweeper (belt and braces) |

### 3.2 Double-booking: approaches to implement and compare

All three are implemented behind a `SeatHoldStrategy` interface and benchmarked with the same k6 script.

| Strategy | How | Pros | Cons |
|---|---|---|---|
| **A. Pessimistic lock** | `BEGIN; SELECT … FROM seats WHERE id = ANY($1) ORDER BY id FOR UPDATE; …` | Simple, strongly consistent | Lock waits under contention, DB becomes the bottleneck |
| **B. Optimistic lock** | `UPDATE seats SET status='HELD', version=version+1 WHERE id=$1 AND status='AVAILABLE' AND version=$2` | No lock waits | Many retries/failures on hot seats |
| **C. Redis atomic hold** | Lua script: check all seats free → `SET` all with TTL in one atomic step; then persist to Postgres | Very fast, handles flash-sale contention | Two systems to keep consistent; needs reconciliation |

**Expected outcome to verify:** A for low traffic, C for flash sales, with the Postgres unique index
always present as the final guard. Record the actual numbers in `docs/learnings/double-booking.md`.

Rules:
- Always lock/acquire seats in **sorted id order** to prevent deadlocks.
- Transaction isolation: `READ COMMITTED` by default; document any place needing `REPEATABLE READ` or `SERIALIZABLE` and why.
- Every write path that can be retried by a client requires an `Idempotency-Key` (stored 24h with the response).

### 3.3 Consistency model

| Data | Consistency | Why |
|---|---|---|
| Seat status, orders, payments | **Strong** (Postgres primary) | Money and inventory |
| Event listings, search results | **Eventual**, ≤ 60 s stale | Read-heavy, staleness harmless |
| Seat map shown in UI | Eventual, ≤ 2 s | Final check happens at hold time anyway |
| Organizer sales dashboard | Eventual, ≤ 1 min | Can read from replica / aggregates |

### 3.4 Side effects: outbox pattern

Emails, ticket PDFs and WebSocket events are never sent inside a DB transaction. The transaction
writes an `outbox` row; a relay publishes it to the queue. This guarantees: **if the order is
committed, the email is eventually sent; if it rolled back, nothing is sent.**

---

## 4. Scalability

### 4.1 Code rules that make scaling possible (apply from day 1)

| Rule | Why it matters later |
|---|---|
| API is **stateless** (no in-memory sessions, no local files) | Add instances behind a load balancer |
| All config via env vars (pool sizes, TTLs, rate limits, feature flags) | Tune per environment without code changes |
| Background work only in workers, never in request path | Scale API and workers independently |
| WebSocket fan-out via Redis pub/sub | Any number of gateway instances |
| Cron jobs use a distributed lock / BullMQ repeatable jobs | Safe with many worker instances |
| Reads that can be stale go through a `readDb` handle | Point it at a replica later with zero code change |
| Every table that grows unbounded has a partitioning key decided (`created_at` / `event_id`) | Partition or shard when needed |
| Module boundaries (auth, events, booking, payments, notifications, ai) with no cross-module DB joins in write paths | Extract into services if ever needed |
| Waiting room behind a feature flag | Turn on per event |

### 4.2 Scaling stages

#### Stage 0 — What we actually deploy (learning environment)
- **App tier:** 1 VPS (2 vCPU, 4 GB RAM), docker-compose: Caddy (TLS + LB), API ×2, WS gateway ×1, worker ×1, Prometheus + Grafana. The VPS is **stateless**: it can be rebuilt from Git and env vars.
- **Data tier (managed, free plans):**
  - **Neon Postgres.** App uses the **pooled** connection string (Neon's built-in PgBouncer, transaction mode); migrations use the **direct** string. Same region as the VPS. Scale-to-zero means the first query after idle is slower (cold start); the readiness check and pool must tolerate it.
  - **Upstash Redis** over TCP/TLS (`rediss://`, `ioredis`) — not the REST client, because BullMQ, pub/sub and blocking commands need a persistent connection. Cache/locks/holds use `REDIS_URL`; queues use `REDIS_QUEUE_URL` (same instance at first, separable later).
  - **AWS S3** for posters, ticket PDFs and exports (presigned URLs; bucket private).
- **Local dev + CI:** the same code against Docker Postgres, Redis, RustFS and Mailpit (Testcontainers in CI). Only env vars differ.
- **Expected capacity (to verify with k6):** ~200–300 RPS mixed traffic (cached reads), ~1,000 concurrent users, a flash sale of ~5,000 seats with **zero oversells**. Every DB/Redis call now crosses the network (~1–5 ms in the same region), so per-request latency is higher than an all-on-one-box setup; caching and fewer round trips matter more.
- **Where load tests run:** full-size benchmarks (strategy A/B/C, 5,000-VU flash sale, soak) run against the **local Docker stack**, so results measure our code and are not capped by free-tier limits. Against the deployed stack we run a **scaled-down** smoke/flash-sale test that fits within the free quotas, and record both sets of numbers with the hardware used.
- **Free-tier limits to watch (record current values in ADR-009):** Neon storage and compute hours; Upstash monthly command quota, max connections, request size; S3 free-tier storage/requests. BullMQ workers poll Redis continuously, so queue settings (`drainDelay`, `stalledInterval`) are tuned to keep Upstash command usage low.
- **Cost:** VPS ~₹500–1,000/month; data tier ~₹0 on free plans (S3 a few rupees at most).

#### Stage 1 — ~100k DAU (~25 RPS avg, ~100 RPS peak)
- Managed Postgres (primary + 1 read replica), managed Redis.
- 2–4 API instances behind a load balancer, 2 workers.
- CDN for static assets and posters; HTTP caching on public event endpoints.
- PgBouncer for connection pooling.
- Backups: daily snapshot + WAL archiving (point-in-time recovery).

#### Stage 2 — ~1M DAU + flash sales (the design target)
- API autoscaled: 10–20 instances (each ~500–1,000 RPS for cached reads).
- **Virtual waiting room** on for hot events: queue in Redis sorted set, admit N users/sec, signed admission token.
- **Redis seat holds (strategy C)**; Redis with replica + Sentinel (or a managed cluster).
- Separate worker pools per queue (emails, PDFs, webhooks) so one backlog cannot starve another.
- Separate WebSocket gateway fleet (e.g. 4 nodes × 50k connections).
- Postgres: bigger primary + 2–3 read replicas; `orders`/`bookings` partitioned by month.
- Search moved to OpenSearch if Postgres full-text search latency degrades.
- Rough DB math: writes at flash-sale peak ≈ 2,000 holds/s admitted → ~4,000–6,000 simple TPS on Postgres, which a well-tuned single primary can handle **because Redis absorbs contention first**.

#### Stage 3 — 10M+ DAU / multi-region (documented only)
- Shard booking data by `event_id` (an event's seats always live on one shard, so no cross-shard transactions).
- Kafka instead of Redis queues for the outbox/event stream.
- Multi-region read replicas + CDN; writes for an event go to its home region.
- Dedicated inventory service extracted from the monolith.

### 4.3 How to answer "how many users can this handle?"
1. Show the Stage 0 k6 result (measured RPS, p95, zero oversells).
2. Point out the API is stateless, so throughput scales roughly linearly with instances until the DB limit.
3. Explain the real limit is seat contention, and how the waiting room + Redis holds handle it.
4. Walk through Stages 1 → 3 with the numbers above.

---

## 5. Caching strategy

| What | Where | Pattern | TTL | Invalidation |
|---|---|---|---|---|
| Event list pages | Redis + CDN | Cache-aside | 60 s | On event publish/update, bump a version key |
| Event detail | Redis + CDN (`ETag`) | Cache-aside | 5 min | On event update |
| Seat-map snapshot | Redis | Write-through on seat change | 2 s / event-driven | Seat state change |
| User session / token blacklist | Redis | Direct | Token lifetime | Logout / revoke |
| Idempotency responses | Redis (+ Postgres for payments) | Direct | 24 h | Expiry |
| AI NL-search results | Redis | Cache-aside, key = normalized query | 10 min | Expiry |

Stampede protection: **single-flight lock** (one request rebuilds, others wait or get stale value) +
**TTL jitter** (±10%) so keys do not expire together.

Never cached: anything with payment status, hold ownership, or personal data across users.

---

## 6. Rate limiting and abuse protection

Implemented by hand in Redis (token bucket via Lua). Limits are config-driven.

| Endpoint / scope | Limit |
|---|---|
| Login, per IP | 10 / min |
| Login, per account | 5 failures → exponential backoff (1, 2, 4… min) |
| Signup, per IP | 5 / hour |
| Password reset, per email | 3 / hour |
| Create hold, per user | 10 / min |
| General API, per user | 300 / min |
| General API, per IP (guests) | 100 / min |
| AI assistant, per user | 20 messages / hour, daily token budget |

Responses include `RateLimit-*` headers and `Retry-After` on 429.
Bot protection on flash sales: waiting room + per-user hold limit + max tickets per user.

---

## 7. Availability and reliability

| Target | Stage 0 (reality) | Stage 2 (design) |
|---|---|---|
| Availability | 99% (single VPS) | 99.9% (~43 min downtime/month) |
| RPO (max data loss) | Neon point-in-time restore window (plan-dependent) + weekly `pg_dump` to S3 | ≤ 5 min (WAL archiving) |
| RTO (time to recover) | 1 h (Neon branch restore, or redeploy VPS from Git) | ≤ 15 min (replica promotion) |

Reliability requirements:
- **Timeouts on every outbound call:** DB 5 s statement timeout, Redis 1 s, payment gateway 10 s, LLM 30 s.
- **Retries** only for idempotent operations, with exponential backoff + jitter, max 3.
- **Circuit breaker** around the payment gateway and the LLM API.
- **Graceful degradation:** Redis down → reads fall back to DB at a reduced rate limit and booking uses strategy A; LLM down → AI features show a fallback.
- **Graceful shutdown:** on SIGTERM, stop accepting requests, finish in-flight work (max 30 s), close pools.
- **Queues:** jobs retry with backoff (5 attempts), then go to a dead-letter queue visible to admins.
- **Health checks:** `/health/live` (process up) and `/health/ready` (DB + Redis reachable).
- **Backups:** restore tested at least once and documented.

---

## 8. Security

| Area | Requirement |
|---|---|
| Passwords | bcrypt (cost 12) or argon2id; never logged |
| Tokens | Access JWT 15 min, signed (EdDSA/RS256), with `kid` for key rotation. Refresh token opaque, stored **hashed**, httpOnly + Secure + SameSite cookie |
| Transport | HTTPS only, HSTS |
| Headers | CSP, X-Content-Type-Options, frame-ancestors, Referrer-Policy (helmet) |
| CORS | Allow-list of origins, no `*` with credentials |
| CSRF | SameSite cookies + CSRF token on cookie-authenticated state-changing routes |
| Injection | Parameterized queries only; Zod validation on every input |
| Authorization | Checked in the service layer, not only in routes; ownership checks on every resource |
| Secrets | Env vars / secret manager, never committed; `.env.example` only |
| File uploads | Presigned URLs, content-type and size limits (5 MB), images re-encoded by worker |
| Webhooks | Signature verification + timestamp tolerance (5 min) against replay |
| PII | Emails/phones not in logs; data-deletion endpoint for users |
| Audit | Sensitive actions written to an append-only audit log |
| Dependencies | `npm audit` / Dependabot in CI |
| AI | Tools enforce user permissions; system prompt never trusted for authorization; user/event text treated as untrusted (prompt-injection defense); destructive actions require UI confirmation; output validated with Zod |

---

## 9. Observability

- **Logs:** structured JSON (Pino) with `requestId`, `userId`, route, latency, status. No PII.
- **Metrics (Prometheus):** request rate/errors/duration per route (RED), DB pool usage, cache hit ratio, queue depth and age, holds created/expired, oversell counter (**must always be 0**), LLM latency/tokens/cost.
- **Tracing (OpenTelemetry):** API → DB → Redis → queue → worker spans with a shared trace id.
- **Dashboards (Grafana):** traffic overview, booking funnel, queues, AI usage.
- **Alerts (designed):** p95 latency > SLO for 5 min, error rate > 1%, DLQ not empty, queue age > 1 min, oversell counter > 0.

---

## 10. AI-specific non-functional requirements

| Concern | Requirement |
|---|---|
| Latency | Stream responses; first token p95 ≤ 2 s |
| Cost | Per-user daily token budget; cache NL-search results; cheaper model for classification/extraction |
| Reliability | 30 s timeout, 1 retry, circuit breaker, non-AI fallback |
| Safety | LLM can only call whitelisted tools; tools run as the requesting user; destructive actions need confirmation |
| Quality | Eval set in CI (tool-choice accuracy ≥ 90% on test prompts) |
| Privacy | Only the minimum user data needed is sent to the LLM; no payment data |

---

## 11. Maintainability and quality

- TypeScript strict mode, ESLint, Prettier, enforced in CI.
- Test coverage ≥ 80% on `booking`, `payments`, `auth` modules.
- Concurrency test: 500 parallel holds on one seat → exactly 1 success (runs in CI).
- Database migrations are forward-only and run automatically on deploy; risky changes follow expand → migrate → contract.
- Every significant design choice gets an ADR in `docs/adr/`.
- OpenAPI spec generated from route schemas.

---

## 12. Load-testing plan (k6)

| Scenario | Shape | Pass criteria |
|---|---|---|
| Normal browse | Ramp to 300 RPS, 10 min, 95% reads | p95 within SLO, error rate < 0.1% |
| Flash sale | 5,000 virtual users hit one event's holds at sale start | **Zero oversells**, p95 hold < 500 ms, all seats sold or held |
| Soak | 100 RPS for 2 h | No memory growth, no connection leaks |
| Spike | 0 → 1,000 RPS in 10 s | Rate limiter and waiting room engage, no crash |
| Chaos-lite | Kill Redis mid-test | Graceful degradation, no oversells, recovery after restart |

Results (RPS, p50/p95/p99, errors, oversells) are recorded in `docs/learnings/load-tests.md` with
the hardware used. **These numbers are your interview answers.**
