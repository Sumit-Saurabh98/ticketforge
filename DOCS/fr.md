# TicketForge — Functional Requirements

Describes **what** the system does. Each requirement has an ID (`FR-<MODULE>-<n>`) so it can be
referenced from issues, PRs, and tests. Priority: **P0** = must have, **P1** = should have,
**P2** = nice to have.

---

## 1. Actors

| Actor | Description |
|---|---|
| **Guest** | Not logged in. Can browse and search events. |
| **Attendee** | Registered user. Books seats, pays, manages bookings, uses the AI assistant. |
| **Organizer** | Registered user with organizer role. Creates and manages own events, sees sales. |
| **Admin** | Platform operator. Manages users, approves events, views audit logs. |
| **System** | Workers, cron jobs, payment gateway webhooks, LLM. |

---

## 2. Authentication & accounts (`AUTH`)

| ID | Requirement | Priority |
|---|---|---|
| FR-AUTH-1 | User can sign up with email + password. Password must be at least 8 characters and is checked against a common-password list. | P0 |
| FR-AUTH-2 | On signup, a verification email is sent. Unverified users can browse but cannot book. Link expires in 24h. | P0 |
| FR-AUTH-3 | User can log in with email + password and receives a short-lived **access token** (15 min) and a long-lived **refresh token** (7 days, httpOnly cookie). | P0 |
| FR-AUTH-4 | Refresh endpoint issues a new access token **and rotates** the refresh token. Reuse of an old refresh token revokes the whole token family (theft detection). | P0 |
| FR-AUTH-5 | User can log out (current device) and log out of all devices. | P0 |
| FR-AUTH-6 | User can sign in with Google (OAuth 2.0 Authorization Code + PKCE, implemented by hand). Accounts with the same verified email are linked. | P1 |
| FR-AUTH-7 | Forgot password: one-time reset link, valid 30 min, single use. All sessions are revoked after reset. | P0 |
| FR-AUTH-8 | Account lockout / backoff after repeated failed logins (see rate limits in NFR). | P0 |
| FR-AUTH-9 | User can view active sessions (device, IP, last used) and revoke any of them. | P2 |
| FR-AUTH-10 | User can update profile (name, phone) and change password (requires current password). | P1 |

**Acceptance (FR-AUTH-4):** Given a refresh token R1 is used once to get R2, when R1 is used again,
then the request fails with 401 and R2 is also revoked.

---

## 3. Authorization (`AUTHZ`)

| ID | Requirement | Priority |
|---|---|---|
| FR-AUTHZ-1 | Roles: `attendee` (default), `organizer`, `admin`. A user can have several roles. | P0 |
| FR-AUTHZ-2 | Users apply to become organizers; an admin approves. | P1 |
| FR-AUTHZ-3 | Organizers can create/edit/cancel **only their own** events (ownership check on every write). | P0 |
| FR-AUTHZ-4 | Attendees can view/cancel **only their own** bookings. | P0 |
| FR-AUTHZ-5 | Admin endpoints are under `/admin/*` and require the `admin` role. | P0 |
| FR-AUTHZ-6 | Authorization failures return 403 (or 404 where revealing existence is a leak) and are logged. | P0 |

---

## 4. Events (`EVT`)

| ID | Requirement | Priority |
|---|---|---|
| FR-EVT-1 | Organizer creates an event: title, description, category, venue, city, start/end time, timezone, poster, ticket tiers. | P0 |
| FR-EVT-2 | Event lifecycle: `DRAFT → PUBLISHED → SALES_CLOSED → COMPLETED`, or `CANCELLED` from any state before COMPLETED. | P0 |
| FR-EVT-3 | Organizer defines a **seat map**: sections → rows → seats, each seat linked to a ticket tier (price). General-admission events have a capacity instead of seats. | P0 |
| FR-EVT-4 | Organizer can set a **sale start time**. Booking is rejected before it. (This creates the "flash sale" scenario.) | P0 |
| FR-EVT-5 | Organizer uploads a poster via a presigned URL. The system creates thumbnail/medium/large versions asynchronously. | P1 |
| FR-EVT-6 | Edits to a published event are restricted (cannot change seat map once any seat is sold). | P0 |
| FR-EVT-7 | Cancelling an event triggers refunds for all paid bookings and notifies attendees. | P1 |
| FR-EVT-8 | Organizer can write the description with AI help (see AI module). | P2 |

---

## 5. Discovery & search (`DISC`)

| ID | Requirement | Priority |
|---|---|---|
| FR-DISC-1 | List published events with filters: city, category, date range, price range. | P0 |
| FR-DISC-2 | Sort by date, popularity, price. | P0 |
| FR-DISC-3 | Cursor-based pagination (no offset pagination on large lists). | P0 |
| FR-DISC-4 | Keyword search over title, description, venue (Postgres full-text search). | P0 |
| FR-DISC-5 | Event detail page shows info, tiers, and seat availability summary per tier. | P0 |
| FR-DISC-6 | Natural-language search: "comedy shows in Bengaluru this weekend under ₹500" → structured filters (AI). | P1 |

---

## 6. Booking (`BOOK`) — the core

### 6.1 Seat state machine

```
AVAILABLE ──hold──► HELD ──payment success──► BOOKED ──cancel──► AVAILABLE*
              ▲       │
              └───────┘ hold expired (10 min) or user releases
* only if cancellation policy allows and the event has not started
```

### 6.2 Order state machine

```
PENDING_PAYMENT ──► PAID ──► CANCELLED ──► REFUNDED
       │
       ├──► FAILED   (payment failed; seats released)
       └──► EXPIRED  (hold timed out; seats released)
```

### 6.3 Requirements

| ID | Requirement | Priority |
|---|---|---|
| FR-BOOK-1 | Attendee selects 1–6 seats (configurable per event) and requests a **hold**. | P0 |
| FR-BOOK-2 | A hold is **all-or-nothing**: if any selected seat is not available, no seat is held, and the response lists the unavailable seats. | P0 |
| FR-BOOK-3 | Held seats are reserved for **10 minutes**. The UI shows a countdown. | P0 |
| FR-BOOK-4 | **A seat can never be sold twice** under any concurrency. (Core invariant; see NFR.) | P0 |
| FR-BOOK-5 | Creating a hold/order requires an `Idempotency-Key` header. Repeating the same request with the same key returns the original result and does not create a duplicate. | P0 |
| FR-BOOK-6 | Expired holds are released automatically (delayed job + periodic sweeper as a safety net). | P0 |
| FR-BOOK-7 | A user can have at most one active hold per event. | P0 |
| FR-BOOK-8 | User can release a hold early. | P1 |
| FR-BOOK-9 | User can cancel a paid booking up to 24h before the event (policy configurable per event); triggers a refund. | P1 |
| FR-BOOK-10 | Max tickets per user per event (e.g. 6), enforced across all their orders. | P1 |
| FR-BOOK-11 | **Virtual waiting room** for high-demand events: when enabled, users get a queue position and are admitted at a controlled rate. | P1 |

**Acceptance (FR-BOOK-4):** Given a seat is AVAILABLE, when 500 concurrent requests try to hold it,
then exactly 1 succeeds and 499 receive `409 SEAT_UNAVAILABLE`. Verified by an automated concurrency
test and a k6 scenario.

---

## 7. Payments (`PAY`)

| ID | Requirement | Priority |
|---|---|---|
| FR-PAY-1 | From a hold, the user creates a payment intent with the gateway (test mode). Amount is computed **server-side** from tier prices, never trusted from the client. | P0 |
| FR-PAY-2 | The gateway confirms via **webhook**. The webhook signature is verified; unsigned or invalid requests are rejected. | P0 |
| FR-PAY-3 | Webhooks are processed idempotently (duplicate deliveries have no extra effect) and tolerate out-of-order delivery. | P0 |
| FR-PAY-4 | On success: order → PAID, seats → BOOKED, ticket generation job is queued. All in one transaction (plus outbox). | P0 |
| FR-PAY-5 | If payment succeeds **after** the hold expired and a seat was resold, the order is auto-refunded and the user is notified. | P0 |
| FR-PAY-6 | On failure: order → FAILED, seats released. | P0 |
| FR-PAY-7 | Refunds go through the gateway API; the refund status is tracked from webhooks. | P1 |
| FR-PAY-8 | A reconciliation job compares local orders with gateway records daily and flags mismatches. | P2 |

---

## 8. Tickets & notifications (`NOTIF`)

| ID | Requirement | Priority |
|---|---|---|
| FR-NOTIF-1 | Booking confirmation email with a PDF ticket containing a signed QR code. | P0 |
| FR-NOTIF-2 | QR code contains a signed token (booking id + seat) that can be verified offline at the venue. | P1 |
| FR-NOTIF-3 | Reminder email 24h before the event (cron). | P1 |
| FR-NOTIF-4 | Emails for: verification, password reset, booking confirmed, payment failed, refund issued, event cancelled. | P0 |
| FR-NOTIF-5 | All emails are sent from the worker, never inline in an API request. Failures retry with backoff, then go to a dead-letter queue. | P0 |
| FR-NOTIF-6 | Ticket check-in endpoint for organizers: scan QR → mark seat as checked in (one-time). | P2 |

---

## 9. Real-time (`RT`)

| ID | Requirement | Priority |
|---|---|---|
| FR-RT-1 | Event seat map updates live over WebSocket when seats are held, booked, or released. | P1 |
| FR-RT-2 | Clients that reconnect receive a fresh snapshot (no reliance on missed messages). | P1 |
| FR-RT-3 | Waiting-room users receive live queue-position updates. | P2 |

---

## 10. Organizer dashboard (`ORG`)

| ID | Requirement | Priority |
|---|---|---|
| FR-ORG-1 | Organizer sees per-event sales: seats sold/held/available, revenue, by tier. | P1 |
| FR-ORG-2 | Organizer can export the attendee list as CSV (generated async, download link emailed). | P2 |

---

## 11. Admin (`ADM`)

| ID | Requirement | Priority |
|---|---|---|
| FR-ADM-1 | Admin can list/search users, suspend a user (revokes all sessions). | P1 |
| FR-ADM-2 | Admin approves organizer applications. | P1 |
| FR-ADM-3 | Audit log of sensitive actions (role changes, suspensions, refunds, event cancellations): who, what, when, from where. | P1 |
| FR-ADM-4 | Admin can view the dead-letter queue and retry jobs. | P2 |

---

## 12. AI features (`AI`)

| ID | Requirement | Priority |
|---|---|---|
| FR-AI-1 | **Booking assistant (chat):** logged-in attendee can ask things like "what are my upcoming bookings?", "cancel my booking for Saturday", "find me a standup show next week". | P1 |
| FR-AI-2 | The assistant works through **tools** that call TicketForge's own service layer (`searchEvents`, `listMyBookings`, `cancelBooking`, …). Tools run with **the user's own permissions**; the LLM never gets direct DB access. | P1 |
| FR-AI-3 | Destructive actions (cancel booking) require an explicit confirmation step from the user in the UI before execution. | P1 |
| FR-AI-4 | Responses are streamed to the client. | P1 |
| FR-AI-5 | **Natural-language search** converts a query into validated structured filters (Zod-validated JSON output). | P1 |
| FR-AI-6 | **Description writer** for organizers: generates a draft description from title, category, and bullet points. | P2 |
| FR-AI-7 | If the LLM is down or slow, the product still works: the assistant shows a fallback message, NL search falls back to keyword search. | P1 |
| FR-AI-8 | An eval set (≥30 test prompts with expected tool calls) runs in CI to catch regressions in prompts. | P2 |

---

## 13. Out of scope

- Real money, KYC, GST invoices, payouts to organizers.
- Mobile apps.
- Dynamic pricing, resale marketplace.
- Multi-language UI.

---

## 14. Key end-to-end flows

### Flow A — Book a seat (happy path)
1. Attendee opens event → seat map loaded (cached) + WebSocket subscribed.
2. Selects seats → `POST /v1/events/:id/holds` with `Idempotency-Key`.
3. Server atomically holds seats (10 min TTL), creates order `PENDING_PAYMENT`, queues a delayed expiry job, publishes seat updates.
4. Client creates payment → gateway checkout (test mode).
5. Gateway webhook → verify signature → in one transaction: order `PAID`, seats `BOOKED`, outbox row.
6. Outbox relay → queue `ticket.generate` → worker builds PDF → email sent.

### Flow B — Two users, one last seat
1. A and B both request a hold on seat S at the same instant.
2. Exactly one succeeds (atomic hold); the other gets `409 SEAT_UNAVAILABLE` with alternatives.
3. Seat map updates for everyone watching.

### Flow C — Payment succeeds after hold expired
1. User's hold expires at T+10m; the seat is released and bought by someone else.
2. Late payment success webhook arrives for the first user.
3. System detects the seat is no longer theirs → auto-refund → order `REFUNDED` → apology email.
