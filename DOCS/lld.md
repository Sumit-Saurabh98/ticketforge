# TicketForge — Low-Level Design (LLD)

Concrete design: code structure, database schema, Redis keys, queues, API contracts, and the key
algorithms. This is the reference while coding. Read `04-hld.md` first.

---

## 1. Code structure

### 1.1 Layering (inside each module)

```
route (HTTP)  →  service (business logic, authz, transactions)  →  repository (SQL)
     │                    │
  Zod schemas        emits outbox events, calls other modules' services
```

- **Routes:** parse/validate input, call one service function, map the result to HTTP. No business logic.
- **Services:** all rules, authorization, transactions. Reused by REST routes **and** AI tools.
- **Repositories:** SQL only, accept a transaction handle (`db` or `trx`).

### 1.2 Folder layout

```
apps/api/src/
├── app.ts                    # Fastify instance, plugins
├── server.ts                 # start + graceful shutdown
├── config.ts                 # Zod-validated env
├── plugins/
│   ├── auth.ts               # JWT verify → request.user
│   ├── rate-limit.ts         # token bucket (Lua)
│   ├── idempotency.ts
│   ├── request-context.ts    # requestId, logger child
│   └── error-handler.ts
├── modules/
│   ├── auth/      { routes.ts, service.ts, repo.ts, schemas.ts, tokens.ts, oauth.ts }
│   ├── events/    { routes.ts, service.ts, repo.ts, schemas.ts, cache.ts, state.ts }
│   ├── booking/   { routes.ts, service.ts, repo.ts, schemas.ts, state.ts,
│   │                strategies/{pessimistic.ts, optimistic.ts, redis.ts} }
│   ├── payments/  { routes.ts, service.ts, repo.ts, webhook.ts, gateway/razorpay.ts }
│   ├── admin/     { ... }
│   └── ai/        { routes.ts, assistant.ts, nl-search.ts, tools.ts, prompts.ts, budget.ts }
└── lib/
    ├── db.ts                 # Kysely: writeDb, readDb
    ├── redis.ts
    ├── outbox.ts             # writeOutbox(trx, event)
    ├── cache.ts              # getOrSet with single-flight
    ├── errors.ts
    └── circuit-breaker.ts

apps/worker/src/
├── index.ts                  # registers processors per QUEUE_GROUPS env
├── outbox-relay.ts
├── processors/  { email.ts, ticket.ts, image.ts, hold-expire.ts, refund.ts, reminder.ts, sweeper.ts }
apps/ws-gateway/src/          # ws server, auth, subscriptions, redis subscriber
```

---

## 2. Database schema (PostgreSQL 16)

Conventions: `uuid` primary keys (UUIDv7, time-ordered for index locality), money in **integer
paise**, all timestamps `timestamptz`, `created_at/updated_at` on every table.

### 2.1 Auth

```sql
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE users (
  id                 uuid PRIMARY KEY,
  email              citext NOT NULL UNIQUE,
  password_hash      text,                       -- null for OAuth-only users
  name               text NOT NULL,
  phone              text,
  email_verified_at  timestamptz,
  status             text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_roles (
  user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role     text NOT NULL CHECK (role IN ('attendee','organizer','admin')),
  PRIMARY KEY (user_id, role)
);

CREATE TABLE oauth_accounts (
  provider          text NOT NULL,              -- 'google'
  provider_user_id  text NOT NULL,
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, provider_user_id)
);

CREATE TABLE refresh_tokens (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id     uuid NOT NULL,                  -- all rotations of one login
  token_hash    text NOT NULL UNIQUE,           -- sha256(token)
  replaced_by   uuid REFERENCES refresh_tokens(id),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  user_agent    text,
  ip            inet,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz
);
CREATE INDEX ON refresh_tokens (user_id) WHERE revoked_at IS NULL;
CREATE INDEX ON refresh_tokens (family_id);

CREATE TABLE email_tokens (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose     text NOT NULL CHECK (purpose IN ('VERIFY_EMAIL','RESET_PASSWORD')),
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
```

### 2.2 Events and seats

```sql
CREATE TABLE venues (
  id uuid PRIMARY KEY, name text NOT NULL, city text NOT NULL, address text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE events (
  id                    uuid PRIMARY KEY,
  organizer_id          uuid NOT NULL REFERENCES users(id),
  venue_id              uuid NOT NULL REFERENCES venues(id),
  title                 text NOT NULL,
  description           text NOT NULL DEFAULT '',
  category              text NOT NULL,
  city                  text NOT NULL,                 -- denormalized for filtering
  starts_at             timestamptz NOT NULL,
  ends_at               timestamptz NOT NULL,
  timezone              text NOT NULL,
  status                text NOT NULL DEFAULT 'DRAFT'
                        CHECK (status IN ('DRAFT','PUBLISHED','SALES_CLOSED','COMPLETED','CANCELLED')),
  sale_starts_at        timestamptz,
  max_tickets_per_user  int NOT NULL DEFAULT 6,
  waiting_room_enabled  boolean NOT NULL DEFAULT false,
  poster_key            text,
  min_price_paise       int,                           -- denormalized for price filter/sort
  popularity            int NOT NULL DEFAULT 0,
  version               int NOT NULL DEFAULT 1,        -- cache key versioning
  search_vector         tsvector GENERATED ALWAYS AS (
                          setweight(to_tsvector('english', title), 'A') ||
                          setweight(to_tsvector('english', description), 'B')) STORED,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
-- Listing: WHERE status='PUBLISHED' AND city=? ORDER BY starts_at, id  (keyset)
CREATE INDEX events_list_idx   ON events (city, starts_at, id) WHERE status = 'PUBLISHED';
CREATE INDEX events_cat_idx    ON events (category, starts_at, id) WHERE status = 'PUBLISHED';
CREATE INDEX events_org_idx    ON events (organizer_id);
CREATE INDEX events_search_idx ON events USING gin (search_vector);

CREATE TABLE ticket_tiers (
  id           uuid PRIMARY KEY,
  event_id     uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name         text NOT NULL,
  price_paise  int  NOT NULL CHECK (price_paise >= 0),
  currency     char(3) NOT NULL DEFAULT 'INR'
);
CREATE INDEX ON ticket_tiers (event_id);

CREATE TABLE seats (
  id          uuid PRIMARY KEY,
  event_id    uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  tier_id     uuid NOT NULL REFERENCES ticket_tiers(id),
  section     text NOT NULL,
  row_label   text NOT NULL,
  seat_number int  NOT NULL,
  status      text NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE','HELD','BOOKED')),
  version     int  NOT NULL DEFAULT 0,            -- for optimistic locking (Strategy B)
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, section, row_label, seat_number)
);
CREATE INDEX seats_event_status_idx ON seats (event_id, status);
```

### 2.3 Orders and the double-booking guard

```sql
CREATE TABLE orders (
  id               uuid PRIMARY KEY,
  user_id          uuid NOT NULL REFERENCES users(id),
  event_id         uuid NOT NULL REFERENCES events(id),
  status           text NOT NULL CHECK (status IN
                     ('PENDING_PAYMENT','PAID','FAILED','EXPIRED','CANCELLED','REFUNDED')),
  amount_paise     int  NOT NULL,
  currency         char(3) NOT NULL DEFAULT 'INR',
  hold_expires_at  timestamptz NOT NULL,
  version          int NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
-- FR-BOOK-7: one active hold per user per event
CREATE UNIQUE INDEX orders_one_active_hold
  ON orders (user_id, event_id) WHERE status = 'PENDING_PAYMENT';
CREATE INDEX orders_user_idx    ON orders (user_id, created_at DESC);
CREATE INDEX orders_expiry_idx  ON orders (hold_expires_at) WHERE status = 'PENDING_PAYMENT';
-- Stage 2: PARTITION BY RANGE (created_at), monthly.

CREATE TABLE order_items (
  id           uuid PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id),
  event_id     uuid NOT NULL,
  seat_id      uuid NOT NULL REFERENCES seats(id),
  tier_id      uuid NOT NULL,
  price_paise  int  NOT NULL,
  status       text NOT NULL CHECK (status IN ('HELD','BOOKED','RELEASED','CANCELLED')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
-- ★ Invariant I-1: a seat can be in at most ONE active item, whatever the app code does.
CREATE UNIQUE INDEX order_items_one_active_per_seat
  ON order_items (seat_id) WHERE status IN ('HELD','BOOKED');
CREATE INDEX ON order_items (order_id);
```

### 2.4 Payments, webhooks, idempotency, outbox, audit

```sql
CREATE TABLE payments (
  id                  uuid PRIMARY KEY,
  order_id            uuid NOT NULL REFERENCES orders(id),
  gateway             text NOT NULL,                -- 'razorpay'
  gateway_order_id    text NOT NULL UNIQUE,
  gateway_payment_id  text,
  status              text NOT NULL CHECK (status IN ('CREATED','CAPTURED','FAILED','REFUNDED')),
  amount_paise        int NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gateway, gateway_payment_id)              -- Invariant I-2
);

CREATE TABLE refunds (
  id uuid PRIMARY KEY, payment_id uuid NOT NULL REFERENCES payments(id),
  gateway_refund_id text UNIQUE, amount_paise int NOT NULL, reason text NOT NULL,
  status text NOT NULL CHECK (status IN ('REQUESTED','PROCESSED','FAILED')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE webhook_events (                        -- Invariant I-4
  gateway       text NOT NULL,
  event_id      text NOT NULL,
  event_type    text NOT NULL,
  payload       jsonb NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  PRIMARY KEY (gateway, event_id)
);

CREATE TABLE idempotency_keys (
  user_id        uuid NOT NULL,
  key            text NOT NULL,
  request_hash   text NOT NULL,                     -- sha256(method+path+body)
  status         text NOT NULL CHECK (status IN ('PROCESSING','COMPLETED')),
  response_code  int,
  response_body  jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  PRIMARY KEY (user_id, key)
);

CREATE TABLE outbox (
  id             bigserial PRIMARY KEY,
  aggregate_type text NOT NULL,                     -- 'order', 'event'
  aggregate_id   uuid NOT NULL,
  event_type     text NOT NULL,                     -- 'order.paid', 'seat.updated' …
  payload        jsonb NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz
);
CREATE INDEX outbox_unpublished ON outbox (id) WHERE published_at IS NULL;

CREATE TABLE tickets (
  id             uuid PRIMARY KEY,
  order_item_id  uuid NOT NULL UNIQUE REFERENCES order_items(id),
  pdf_key        text,
  checked_in_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_logs (
  id bigserial PRIMARY KEY, actor_id uuid, action text NOT NULL,
  target_type text NOT NULL, target_id text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}', ip inet,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_logs (target_type, target_id);

CREATE TABLE ai_usage (
  user_id uuid NOT NULL, day date NOT NULL,
  tokens_in int NOT NULL DEFAULT 0, tokens_out int NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
```

### 2.5 Entity relationships

```
users 1─* user_roles        users 1─* refresh_tokens      users 1─* orders
events 1─* ticket_tiers 1─* seats                         events 1─* orders
orders 1─* order_items *─1 seats                          orders 1─* payments 1─* refunds
order_items 1─1 tickets
```

---

## 3. State machines (code-enforced)

```ts
// booking/state.ts
const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING_PAYMENT: ['PAID', 'FAILED', 'EXPIRED'],
  PAID:            ['CANCELLED'],
  CANCELLED:       ['REFUNDED'],
  FAILED: [], EXPIRED: [], REFUNDED: [],
};

export function assertTransition(from: OrderStatus, to: OrderStatus) {
  if (!ORDER_TRANSITIONS[from].includes(to)) {
    throw new ConflictError('INVALID_STATE_TRANSITION', `${from} → ${to}`);
  }
}
```

Every status update also uses a guarded SQL update, so concurrent writers cannot both "win":

```sql
UPDATE orders SET status = 'EXPIRED', version = version + 1, updated_at = now()
WHERE id = $1 AND status = 'PENDING_PAYMENT'
RETURNING id;            -- 0 rows → someone else already moved it; do nothing
```

---

## 4. Redis key design

All keys carry a prefix and a TTL unless noted. `{eventId}` in braces is a **hash tag**, so all keys
for one event land on the same Redis Cluster slot (needed for multi-key Lua scripts).

| Key | Type | TTL | Purpose |
|---|---|---|---|
| `hold:{eventId}:{seatId}` | string = orderId | 600 s | Seat hold (Strategy C) |
| `seatmap:{eventId}` | hash seatId → status | none (rebuilt on miss) | Seat-map snapshot |
| `seatmap:{eventId}:seq` | int | none | Sequence number for WS deltas |
| `cache:event:{id}:v{version}` | string (JSON) | 300 s ± 10% | Event detail |
| `cache:events:list:v{listVer}:{hash(query)}` | string | 60 s ± 10% | List/search page |
| `cache:events:listVer` | int | none | Bumped on any publish/update |
| `lock:sf:{cacheKey}` | string | 5 s | Single-flight rebuild lock |
| `rl:{scope}:{id}` | hash {tokens, ts} | 2× window | Token bucket |
| `authfail:{email}` | int | 1 h | Login failure counter |
| `idem:{userId}:{key}` | string (JSON) | 24 h | Fast idempotency path |
| `wr:{eventId}:queue` | zset userId → arrival ts | event end | Waiting room |
| `wr:{eventId}:admitted` | set | 15 min | Admitted users |
| `revoked:user:{userId}` | string = ts | 15 min | Instant access-token revocation |
| `ai:budget:{userId}:{yyyymmdd}` | int | 24 h | Daily token spend |
| `cache:nlsearch:{hash}` | string | 600 s | NL → filters cache |
| channel `seat-updates:{eventId}` | pub/sub | — | WS fan-out |

---

## 5. Key algorithms

### 5.1 Seat hold — Strategy C (Redis Lua, all-or-nothing)

```lua
-- KEYS = hold keys for each seat; ARGV[1] = orderId, ARGV[2] = ttlMs
local taken = {}
for i, k in ipairs(KEYS) do
  if redis.call('EXISTS', k) == 1 then table.insert(taken, k) end
end
if #taken > 0 then return taken end          -- nothing written: all-or-nothing
for i, k in ipairs(KEYS) do
  redis.call('SET', k, ARGV[1], 'PX', ARGV[2])
end
return {}
```

```ts
// booking/strategies/redis.ts (simplified)
async hold(userId, eventId, seatIds): Promise<Order> {
  const sorted = [...seatIds].sort();
  const orderId = uuidv7();
  const keys = sorted.map(s => `hold:{${eventId}}:${s}`);
  const taken = await redis.evalsha(HOLD_SHA, keys.length, ...keys, orderId, HOLD_TTL_MS);
  if (taken.length) throw new SeatUnavailableError(taken.map(keyToSeatId));

  try {
    return await writeDb.transaction().execute(async trx => {
      const seats = await seatRepo.getAvailable(trx, eventId, sorted);   // prices from DB (I-3)
      if (seats.length !== sorted.length) throw new SeatUnavailableError(...);
      const order = await orderRepo.insert(trx, { id: orderId, userId, eventId, amount: sum(seats) });
      await orderItemRepo.insertMany(trx, orderId, seats, 'HELD');      // unique index = guard (I-1)
      await seatRepo.setStatus(trx, sorted, 'HELD');
      await writeOutbox(trx, 'seat.updated', { eventId, seatIds: sorted, status: 'HELD' });
      return order;
    });
  } catch (err) {
    await redis.evalsha(RELEASE_SHA, keys.length, ...keys, orderId);     // compensate
    throw mapUniqueViolation(err);                                      // 23505 → 409
  }
}
```

Compare-and-delete release (only remove holds that still belong to this order):

```lua
for i, k in ipairs(KEYS) do
  if redis.call('GET', k) == ARGV[1] then redis.call('DEL', k) end
end
return 1
```

### 5.2 Strategy A (pessimistic) and B (optimistic)

```sql
-- A: inside a transaction; sorted ids prevent deadlocks
SELECT id, tier_id, status FROM seats
WHERE event_id = $1 AND id = ANY($2::uuid[])
ORDER BY id
FOR UPDATE;
-- then check all AVAILABLE → insert order/items → update seats

-- B: no locks; each seat updated with version check
UPDATE seats SET status = 'HELD', version = version + 1, updated_at = now()
WHERE id = $1 AND status = 'AVAILABLE' AND version = $2;
-- rowCount = 0 → conflict → rollback the whole transaction, retry up to 3× with jitter
```

All three implement:

```ts
interface SeatHoldStrategy {
  hold(userId: string, eventId: string, seatIds: string[]): Promise<Order>;
  release(orderId: string): Promise<void>;
}
// chosen by env SEAT_HOLD_STRATEGY = pessimistic | optimistic | redis
// automatic fallback to 'pessimistic' when Redis circuit is open
```

### 5.3 Idempotency middleware

```
on request with Idempotency-Key K for user U:
  h = sha256(method + path + canonical(body))
  row = INSERT INTO idempotency_keys (U, K, h, 'PROCESSING', expires=now+24h)
        ON CONFLICT DO NOTHING RETURNING *
  if inserted:
      run handler
      UPDATE row SET status='COMPLETED', response_code, response_body
      (if handler throws a 5xx → DELETE row so the client can retry)
  else existing = SELECT row
      if existing.request_hash != h      → 422 IDEMPOTENCY_KEY_REUSED
      if existing.status == 'PROCESSING' → 409 REQUEST_IN_PROGRESS (Retry-After: 1)
      else                               → replay stored response_code + body
```

Redis `idem:*` sits in front as a fast path; Postgres is the source of truth for payment routes.

### 5.4 Token bucket rate limiter (Lua)

```lua
-- KEYS[1] = rl:{scope}:{id}; ARGV = capacity, refillPerSec, nowMs, cost
local cap, rate, now, cost = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(b[1]) or cap
local ts = tonumber(b[2]) or now
tokens = math.min(cap, tokens + (now - ts) / 1000 * rate)
local allowed = 0
if tokens >= cost then tokens = tokens - cost; allowed = 1 end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(cap / rate * 1000) * 2)
return { allowed, math.floor(tokens), math.ceil((cost - tokens) / rate * 1000) }
-- → allowed?, remaining, retryAfterMs
```

Use Redis server time (`TIME`) or a single clock source, so multiple API instances do not disagree.

### 5.5 Refresh token rotation with reuse detection

```
POST /v1/auth/refresh (cookie rt)
  hash = sha256(rt)
  BEGIN
  tok = SELECT * FROM refresh_tokens WHERE token_hash = hash FOR UPDATE
  if !tok or tok.expires_at < now          → 401
  if tok.revoked_at IS NOT NULL:            -- reuse of an old token = likely theft
      UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = tok.family_id AND revoked_at IS NULL
      audit('refresh_reuse_detected'); COMMIT; → 401
  new = INSERT refresh_tokens (family_id = tok.family_id, ...)
  UPDATE refresh_tokens SET revoked_at = now(), replaced_by = new.id, last_used_at = now() WHERE id = tok.id
  COMMIT
  → new access JWT + Set-Cookie new rt
```

Grace window: allow the *immediately previous* token for ~10 s (parallel tabs) before treating it as reuse.

### 5.6 Cache-aside with single-flight

```ts
async function getOrSet<T>(key: string, ttlSec: number, load: () => Promise<T>): Promise<T> {
  const hit = await redis.get(key);
  if (hit) return JSON.parse(hit);

  const lockKey = `lock:sf:${key}`;
  const gotLock = await redis.set(lockKey, '1', 'PX', 5000, 'NX');
  if (!gotLock) {                         // someone else is rebuilding
    await sleep(50);
    const again = await redis.get(key);
    if (again) return JSON.parse(again);
    return load();                        // give up waiting; protect latency
  }
  try {
    const value = await load();
    const jitter = Math.floor(ttlSec * (0.9 + Math.random() * 0.2));
    await redis.set(key, JSON.stringify(value), 'EX', jitter);
    return value;
  } finally {
    await redis.del(lockKey);
  }
}
```

### 5.7 Outbox relay

```sql
-- runs in a loop every 200 ms (several relays can run in parallel safely)
BEGIN;
SELECT id, event_type, payload FROM outbox
WHERE published_at IS NULL
ORDER BY id
LIMIT 100
FOR UPDATE SKIP LOCKED;
-- for each row: queue.add(event_type, payload, { jobId: `outbox-${id}` })   ← jobId dedupes
UPDATE outbox SET published_at = now() WHERE id = ANY($ids);
COMMIT;
```

At-least-once: if the relay crashes after enqueue but before commit, the row is re-sent; BullMQ's
`jobId` and idempotent consumers absorb the duplicate. Published rows older than 7 days are deleted by cron.

### 5.8 Webhook handler

```
POST /v1/webhooks/razorpay   (raw body kept for HMAC)
  verify HMAC-SHA256(rawBody, secret) == header signature   else 400
  verify event timestamp within 5 min                         else 400
  BEGIN
    INSERT INTO webhook_events (...) ON CONFLICT DO NOTHING
    if no row inserted → COMMIT; return 200                   -- duplicate
    switch event.type:
      'payment.captured':
         order = SELECT ... FROM orders WHERE id = ? FOR UPDATE
         if order.status == 'PENDING_PAYMENT' and items still HELD by this order:
            order → PAID; items → BOOKED; seats → BOOKED; payment → CAPTURED
            outbox('order.paid')
         elif order.status == 'PAID': no-op                    -- out-of-order / repeat
         else: payment → CAPTURED; outbox('refund.required')  -- late payment (FR-PAY-5)
      'payment.failed':  if PENDING_PAYMENT → FAILED; release items; outbox('seat.updated')
      'refund.processed': refund → PROCESSED; order → REFUNDED
    UPDATE webhook_events SET processed_at = now()
  COMMIT
  return 200   (gateway retries on non-2xx, so only fail on real errors)
```

### 5.9 Waiting room admitter

```
every 1 s (single runner via repeatable job):
  for each event with waiting_room_enabled and sale active:
     n = config.admitPerSecond (e.g. 200 at Stage 0, 2,000 at Stage 2)
     users = ZPOPMIN wr:{eventId}:queue n
     for u in users:
        token = sign({ sub: u, eventId, typ: 'admission' }, exp = 15 min)
        SADD wr:{eventId}:admitted u
        publish ws message { type: 'admitted', token } to user u
     publish positions update (every 5 s, not every second, to save bandwidth)
```

Position for a user = `ZRANK wr:{eventId}:queue userId`.

### 5.10 QR ticket token

```
payload = base64url({ t: ticketId, e: eventId, s: seatLabel, iat })
sig     = Ed25519.sign(privateKey, payload)
qr      = payload + '.' + base64url(sig)
-- venue app verifies with the public key offline; check-in endpoint marks checked_in_at once:
UPDATE tickets SET checked_in_at = now() WHERE id = $1 AND checked_in_at IS NULL RETURNING id;
```

---

## 6. Queues and jobs (BullMQ)

| Queue | Job | Producer | Retries | Notes |
|---|---|---|---|---|
| `notifications` | `email.send` | outbox relay | 5, exp backoff 30 s→ | Template + data; DLQ on failure |
| `tickets` | `ticket.generate` | `order.paid` | 5 | PDF → S3 → email job |
| `media` | `image.resize` | upload confirm | 3 | sharp, 3 sizes |
| `booking` | `hold.expire` | hold creation (delay 10 m) | 5 | Idempotent guarded update |
| `booking` | `sweeper` | repeatable every 60 s | — | Expire overdue `PENDING_PAYMENT` orders |
| `payments` | `refund.process` | `refund.required`, event cancel | 8 | Calls gateway refund API |
| `realtime` | `seat.publish` | `seat.updated` | 2 | Updates `seatmap:` hash + pub/sub |
| `scheduled` | `reminder.24h` | repeatable hourly | 3 | Finds events starting in 24–25 h |
| `scheduled` | `waitingroom.admit` | repeatable 1 s | — | §5.9 |
| `scheduled` | `outbox.cleanup`, `idempotency.cleanup` | daily | 3 | Housekeeping |

Workers choose which queues to consume via `QUEUE_GROUPS=notifications,tickets` so pools scale separately.
Every processor is idempotent (checks current state before acting, uses unique constraints).

---

## 7. API contracts

Base path `/v1`. JSON. Auth via `Authorization: Bearer <access JWT>`.

### 7.1 Endpoint list

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/auth/signup` | — | rate limited |
| POST | `/auth/verify-email` | — | `{ token }` |
| POST | `/auth/login` | — | sets refresh cookie |
| POST | `/auth/refresh` | cookie | rotates |
| POST | `/auth/logout` · `/auth/logout-all` | user | |
| POST | `/auth/forgot-password` · `/auth/reset-password` | — | |
| GET | `/auth/google/start` · `/auth/google/callback` | — | PKCE |
| GET | `/me` · PATCH `/me` | user | |
| GET | `/me/sessions` · DELETE `/me/sessions/:id` | user | |
| GET | `/events` | — | filters, cursor, cached |
| GET | `/events/search?q=` | — | FTS |
| GET | `/events/:id` | — | ETag |
| GET | `/events/:id/seat-map` | — | snapshot |
| POST | `/organizer/events` | organizer | |
| PATCH | `/organizer/events/:id` | owner | |
| POST | `/organizer/events/:id/publish` · `/cancel` | owner | |
| POST | `/organizer/events/:id/seats` | owner | bulk seat map |
| POST | `/organizer/events/:id/poster-upload-url` | owner | presigned |
| GET | `/organizer/events/:id/sales` | owner | |
| POST | `/events/:id/queue` | user | waiting room |
| POST | `/events/:id/holds` | verified user | **Idempotency-Key required** |
| DELETE | `/orders/:id/hold` | owner | release early |
| POST | `/orders/:id/payment` | owner | **Idempotency-Key**; returns gateway order |
| GET | `/orders` · `/orders/:id` | owner | |
| POST | `/orders/:id/cancel` | owner | **Idempotency-Key** |
| POST | `/webhooks/razorpay` | HMAC | |
| POST | `/tickets/check-in` | organizer | QR token |
| POST | `/ai/chat` | user | SSE |
| POST | `/ai/search` | — | NL search |
| POST | `/ai/actions/:id/confirm` | user | confirm pending AI action |
| GET/POST | `/admin/...` | admin | users, organizers, DLQ, audit |
| GET | `/health/live` · `/health/ready` · `/metrics` | internal | |

### 7.2 Example: create hold

```http
POST /v1/events/0193…/holds
Authorization: Bearer eyJ…
Idempotency-Key: 6f1c2b7e-…
X-Admission-Token: eyJ…          (only when waiting room enabled)

{ "seatIds": ["0193…a1", "0193…a2"] }
```

`201 Created`
```json
{
  "orderId": "0193…f0",
  "status": "PENDING_PAYMENT",
  "seats": [{ "id": "0193…a1", "label": "A-12", "tier": "Gold", "pricePaise": 150000 }],
  "amountPaise": 300000,
  "currency": "INR",
  "holdExpiresAt": "2027-01-10T12:10:00Z"
}
```

`409 Conflict`
```json
{
  "error": {
    "code": "SEAT_UNAVAILABLE",
    "message": "Some seats are no longer available.",
    "details": { "unavailableSeatIds": ["0193…a2"] },
    "requestId": "req_01J…"
  }
}
```

### 7.3 Pagination

```
GET /v1/events?city=Bengaluru&category=comedy&limit=20&cursor=eyJzIjoiMjAyNy0wMS0xMFQxOD…
→ { "data": [...], "nextCursor": "…" | null }
cursor = base64url({ startsAt, id }) → WHERE (starts_at, id) > ($startsAt, $id)
```

### 7.4 Error format and codes

```json
{ "error": { "code": "STRING_CODE", "message": "human readable", "details": {}, "requestId": "…" } }
```

| HTTP | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Zod failure (`details.fields`) |
| 401 | `UNAUTHENTICATED`, `TOKEN_EXPIRED` | Missing/invalid token |
| 403 | `FORBIDDEN`, `EMAIL_NOT_VERIFIED`, `ADMISSION_REQUIRED` | Authz failures |
| 404 | `NOT_FOUND` | Missing, or hidden for authz |
| 409 | `SEAT_UNAVAILABLE`, `ACTIVE_HOLD_EXISTS`, `INVALID_STATE_TRANSITION`, `REQUEST_IN_PROGRESS` | Conflicts |
| 410 | `HOLD_EXPIRED` | Paying an expired hold |
| 422 | `IDEMPOTENCY_KEY_REUSED`, `TICKET_LIMIT_EXCEEDED`, `SALE_NOT_STARTED` | Business rules |
| 429 | `RATE_LIMITED` | With `Retry-After` |
| 503 | `DEPENDENCY_UNAVAILABLE` | Circuit open |

---

## 8. WebSocket protocol (ws-gateway)

Connect: `wss://…/ws?token=<access JWT>` (verified on connect; closed when token expires unless refreshed via a `reauth` message).

```jsonc
// client → server
{ "type": "subscribe", "eventId": "0193…" }
{ "type": "unsubscribe", "eventId": "0193…" }
{ "type": "reauth", "token": "eyJ…" }

// server → client
{ "type": "snapshot", "eventId": "…", "seq": 1042, "seats": { "id1": "A", "id2": "H" } }   // A/H/B
{ "type": "delta",    "eventId": "…", "seq": 1043, "changes": [{ "id": "id1", "s": "H" }] }
{ "type": "queue",    "eventId": "…", "position": 1834 }
{ "type": "admitted", "eventId": "…", "token": "eyJ…" }
```

Gap handling: if the client receives `seq` ≠ last + 1, it re-subscribes and gets a fresh snapshot.
Each gateway subscribes to Redis `seat-updates:{eventId}` only for events that have local subscribers.
Back-pressure: drop slow clients whose send buffer exceeds 1 MB (they reconnect and re-snapshot).

---

## 9. AI module

### 9.1 Tools

| Tool | Input (Zod) | Calls | Notes |
|---|---|---|---|
| `searchEvents` | `{ q?, city?, category?, dateFrom?, dateTo?, maxPricePaise? }` | `events.searchEvents` | read-only |
| `getEvent` | `{ eventId }` | `events.getEvent` | read-only |
| `listMyBookings` | `{ status?, upcomingOnly? }` | `booking.listOrders(user)` | scoped to caller |
| `cancelBooking` | `{ orderId }` | **creates pending action only** | needs UI confirm |

```ts
type ToolContext = { user: AuthUser; requestId: string };   // injected by server, never from the model
```

The model never supplies `userId`. Tool results are passed back as data. Event descriptions and other
user-generated text are wrapped as untrusted content in the prompt.

### 9.2 Assistant loop

```
messages = [system, ...history(last 10), user]
for step in 1..5:                                   # hard cap on tool rounds
   resp = llm.chat(messages, tools, timeout=30s)    # streamed to client via SSE
   if resp.toolCalls is empty: break
   for call in resp.toolCalls:
       args = schema[call.name].parse(call.args)    # reject invalid args
       result = tools[call.name](args, ctx)         # same authz as REST
       messages.push(toolResult(call.id, result))
record tokens → ai_usage, ai:budget
```

### 9.3 NL search
LLM with structured output → `SearchFilters` (Zod). Invalid output → retry once → fall back to FTS
with the raw query. Cache by normalized query for 10 minutes.

---

## 10. Configuration (env)

```bash
NODE_ENV=production
PORT=3000
DATABASE_URL=…            # Neon POOLED url (…-pooler…), sslmode=require; app traffic
DATABASE_DIRECT_URL=…     # Neon DIRECT url; migrations only (DDL, session features)
DATABASE_READ_URL=…       DB_POOL_MAX=10           # keep small: Neon/PgBouncer limits
REDIS_URL=rediss://…      # Upstash TCP/TLS: cache, holds, locks, rate limits, pub/sub
REDIS_QUEUE_URL=rediss://… # BullMQ; same instance at first, can be split later
JWT_PRIVATE_KEY=…         JWT_KID=k1               ACCESS_TTL_SEC=900   REFRESH_TTL_DAYS=7
SEAT_HOLD_STRATEGY=redis  HOLD_TTL_SEC=600         MAX_SEATS_PER_HOLD=6
WAITING_ROOM_ADMIT_PER_SEC=200
RATE_LIMIT_LOGIN_PER_MIN=10   RATE_LIMIT_API_PER_MIN=300
QUEUE_GROUPS=notifications,tickets,booking,payments,realtime,scheduled,media
RAZORPAY_KEY_ID=…         RAZORPAY_KEY_SECRET=…    RAZORPAY_WEBHOOK_SECRET=…
S3_REGION=…               S3_BUCKET=ticketforge    S3_ENDPOINT=   # empty → AWS; http://localhost:9000 → RustFS
S3_ACCESS_KEY_ID=…        S3_SECRET_ACCESS_KEY=…   S3_FORCE_PATH_STYLE=false      # true for RustFS
LLM_API_KEY=…             LLM_MODEL=…              AI_DAILY_TOKEN_BUDGET=50000
OTEL_EXPORTER_OTLP_ENDPOINT=…
```

All validated at startup with Zod; the process exits on invalid config.

---

## 11. Testing map

| Area | Test type | Key cases |
|---|---|---|
| Auth | Integration | rotation, reuse detection, expired/tampered JWT, lockout |
| Authz | Integration | cross-organizer edit → 403, cross-user order → 404 |
| Booking | **Concurrency** | 500 parallel holds on 1 seat → 1 success; overlapping multi-seat holds; deadlock-free |
| Idempotency | Integration | same key twice → same response; different body → 422; in-flight → 409 |
| Webhooks | Integration | bad signature, duplicate, out-of-order, late payment → refund |
| Outbox | Integration | crash between enqueue and commit → no lost/duplicate effects |
| Cache | Integration | invalidation on update, stampede → one DB query |
| Rate limit | Integration | burst → 429 + `Retry-After` |
| AI | Eval suite | correct tool selection; injection attempt cannot cancel |
| Load | k6 | scenarios in NFR §12 |
