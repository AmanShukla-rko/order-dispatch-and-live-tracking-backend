# Architecture

Tomato Live is a PostgreSQL-backed food-delivery backend. PostgreSQL with PostGIS is the only stateful dependency: it stores data, runs the durable job queue, and delivers realtime wakeups through `LISTEN/NOTIFY`. The API process runs a small worker loop and an SSE hub alongside Fastify.

## System diagram

```mermaid
flowchart LR
  subgraph Clients
    C[Customer app / API client]
    R[Restaurant app / API client]
    D[Rider app / API client]
    A[Admin / Ops]
    P[Payment provider webhook]
  end

  subgraph API["Fastify API (Node.js / TypeScript)"]
    Auth[Auth + sessions]
    Orders[Orders + state machine]
    Pay[Payments webhook]
    Riders[Riders / offers / location]
    Support[Grounded support agent]
    Ops[Ops + eval]
    Hub[SSE OrderHub]
  end

  subgraph Worker["WorkerRunner"]
    JobLoop[Job loop + offline sweep]
  end

  DB[(PostgreSQL + PostGIS)]
  Notify((LISTEN / NOTIFY))

  C -->|REST + SSE| Auth
  C --> Orders
  C --> Riders
  C --> Support
  R --> Orders
  D --> Riders
  D --> Orders
  A --> Ops
  P -->|X-Signature raw body| Pay

  Auth --> DB
  Orders --> DB
  Pay --> DB
  Riders --> DB
  Support --> DB
  Ops --> DB
  JobLoop --> DB
  DB --> Notify
  Notify --> Hub
  Hub -->|snapshot / status / location| C
  Orders -->|pg_notify dispatch_jobs| JobLoop
  Riders -->|pg_notify dispatch_jobs| JobLoop
```

Key runtime paths:

1. **Auth**: clients register/login through `/api/auth/*` and receive a short-lived JWT access token plus an opaque rotating refresh token. Protected requests validate the JWT and re-check role, actor id and `token_version` in Postgres.
2. **Ordering**: a customer creates an order with `Idempotency-Key`. Prices are looked up from the menu, items and totals are snapshotted, and replaying the same key/body returns the original order.
3. **Payments**: the provider signs the raw request body with HMAC-SHA256. The webhook verifies signature and timestamp, deduplicates event ids, checks the amount, and marks the payment `PAID` or records a late-payment refund.
4. **Dispatch**: when a paid order reaches `READY`, the API writes a dispatch job. The worker claims due jobs with `FOR UPDATE SKIP LOCKED`, finds the nearest eligible online rider with capacity, reserves one capacity slot, and sends a time-limited offer.
5. **Acceptance**: a rider accepts an offer atomically. The offer becomes an `ACTIVE` assignment, the order gets `rider_id`, and capacity counters stay consistent in the same transaction.
6. **Tracking**: rider location pings update `rider_locations`, recompute ETA, emit realtime changes through Postgres `LISTEN/NOTIFY`, and are pushed to SSE subscribers. Reconnecting with `Last-Event-ID` replays missed `order_events`.
7. **Support**: the deterministic support agent asks only the caller's order-scoped tools (order detail, payment, ETA, rider location, timeline, delay classifier) and answers from returned facts.

## Data model

```mermaid
erDiagram
  USERS ||--o| CUSTOMERS : has
  USERS ||--o| RESTAURANTS : has
  USERS ||--o| RIDERS : has
  USERS ||--o{ REFRESH_TOKENS : owns
  RESTAURANTS ||--o{ MENU_ITEMS : offers
  CUSTOMERS ||--o{ ORDERS : places
  RESTAURANTS ||--o{ ORDERS : receives
  RIDERS ||--o{ ORDERS : delivers
  ORDERS ||--o{ ORDER_ITEMS : contains
  ORDERS ||--o{ OFFERS : dispatches
  RIDERS ||--o{ OFFERS : receives
  ORDERS ||--o{ ASSIGNMENTS : has
  RIDERS ||--o{ ASSIGNMENTS : fulfills
  ORDERS ||--o| PAYMENTS : paid_by
  ORDERS ||--o{ PAYMENT_EVENTS : records
  ORDERS ||--o{ ORDER_EVENTS : audits
  RIDERS ||--|| RIDER_LOCATIONS : located_at
  ORDERS ||--o{ DELAY_CLASSIFICATIONS : classified
  JOBS }o--|| ORDERS : processes
  IDEMPOTENCY_KEYS }o--|| USERS : scopes
```

### Tables and purpose

| Table | Purpose | Important constraints / indexes |
| --- | --- | --- |
| `users` | Login account and role (`customer`, `restaurant`, `rider`, `admin`) | unique index on `lower(email)`; `token_version` invalidates access/refresh sessions |
| `customers`, `restaurants`, `riders` | Role profiles; one profile per non-admin user | `user_id` unique FK; `riders.capacity` 1..20; rider `status` + `last_seen_at` |
| `refresh_tokens` | Opaque rotating refresh sessions | token hash unique; family id; active-user partial index; expiry index |
| `menu_items` | Restaurant menu and prices in paise | `restaurant_id` FK; prices integer |
| `rider_locations` | Latest rider position per rider | `geography(Point,4326)` + GiST index for nearest-rider queries |
| `orders` | Order header, status, payment status, totals, pickup/dropoff, assigned rider | lifecycle status check; active-order, customer, restaurant, ready and rider indexes |
| `order_items` | Snapshot of ordered menu/custom items | `order_id` FK; quantity and price checks |
| `offers` | Time-limited dispatch offers to riders | at most one `PENDING` offer per order (partial unique index); expiry index |
| `assignments` | Active/historical rider assignments | at most one `ACTIVE` assignment per order (partial unique index); `order_id` index |
| `payments` | One payment row per order | amount/status checks; unique order relation |
| `payment_events` | Provider webhook event ledger and payload hashes | event id unique; `order_id` index |
| `order_events` | Append-only order timeline | `(order_id, id)` index; SSE replay cursor |
| `jobs` | Durable dispatch/offer-expiry jobs | dedupe key for active jobs; `(status, available_at)` partial claim index |
| `idempotency_keys` | Request hash + response for `Idempotency-Key` | scoped per customer/key; created index |
| `delay_classifications` | Grounded delay analysis persisted by support/ops | order relation and reason |
| `rider_locations`, `riders` counters | `active_count` / `reserved_count` mirror assignments and pending offers | checked by `/api/ops/audit` |

Money is always an integer in paise (INR minor units). Coordinates are WGS84; pickup/dropoff points are stored as `geography` for distance calculations.

## Concurrency and invariants

- **Row-locked transactions**: order transitions lock the order row; offer acceptance locks offer, order and rider rows; dispatch candidate selection and capacity reservation happen in one transaction.
- **No double assignment**: `offers_one_pending_per_order_uidx` enforces at most one pending offer per order, and `assignments_one_active_per_order_uidx` enforces at most one active assignment.
- **Capacity**: `active_count + reserved_count <= capacity` is kept in the same transaction as offer/assignment changes. `/api/ops/audit` rechecks persisted counters against actual rows.
- **Job claiming**: workers use `SELECT ... FOR UPDATE SKIP LOCKED`, `locked_until` leases, attempt counts and `run_after` for retries/expiry. A crashed worker's expired lock can be reclaimed.
- **Offer expiry**: expiry is enforced both by a job and lazily at accept time, so a late worker tick cannot accept a stale offer.
- **Offline riders**: silence is measured with the database clock (`last_seen_at < clock_timestamp() - OFFLINE_AFTER_SECONDS`), both in candidate selection and the periodic sweep.
- **SSE delivery**: route transactions call `pg_notify` after changes; `LISTEN/NOTIFY` wakes the hub, with a polling fallback if the listener drops. Each SSE connection gets a snapshot plus replayed events after `Last-Event-ID`.

## Security architecture

- **Passwords**: scrypt with random salts, async hashing off the event loop, validated stored-hash format, timing-equalised login for unknown accounts.
- **Access tokens**: HS256 JWT with issuer, audience, expiry, `jti` and `ver`; every protected route checks the database session row for role, actor profile and `token_version`.
- **Refresh tokens**: 256-bit opaque values stored only as SHA-256 hashes. Rotation is single-use; reuse revokes the token family. Logout and password change bump `token_version` and revoke refresh tokens.
- **Webhooks**: timing-safe HMAC-SHA256 over raw request bytes, timestamp tolerance, event dedupe and amount checks.
- **Input/API protection**: TypeBox bounds, consistent error envelope, per-actor/IP rate limits with bounded in-memory buckets, security headers, query-token log redaction, SSE subscriber cap, configurable CORS and `TRUST_PROXY` (off by default).
- **Eval hook**: `/api/eval/actors` is enabled only when `ENABLE_EVAL=true`; it is excluded in production by default and should only be enabled for the hackathon evaluation deployment, never for real production.

## Trade-offs and limitations

- **One database does everything**: using Postgres for storage, job queue and event bus avoids Redis/broker complexity and gives transactional correctness, at the cost of making Postgres the first scaling bottleneck. For larger scale, split workers into separate services and move hot queues/notifications to a dedicated system.
- **In-process rate limiter and SSE hub**: limits and subscriber counts are per process. Multi-instance deployments need shared rate limiting at the edge or a shared store; the SSE hub works across instances via Postgres notifications but each process still has its own subscriber cap.
- **Database check per authenticated request**: enables immediate role/logout/password revocation, at the cost of one indexed lookup per protected request. A high-read deployment could cache session state.
- **Dispatch policy**: nearest eligible rider within a radius with simple surge priority; no route optimization, batching or complex rider preference model.
- **Refresh retention**: old refresh rows are kept for reuse detection and need periodic cleanup in a long-lived deployment.
- **Refunds**: modelled as `REFUND_PENDING`/payment states; real provider refund execution is intentionally out of scope.
- **No frontend**: Swagger UI at `/docs` and the HTTP API are the interface; the simulator/support agent provide an end-to-end demo.
- **Single-city/simple geospatial model**: PostGIS GiST indexing is efficient for current scale; very large coverage would benefit from partitioned/tiled search.

## Testing and verification

- Unit tests cover state transitions, ETA/geo, signature parsing, hashing and delay classification.
- Integration tests run against real PostGIS: auth/session hardening, order idempotency and lifecycle, payment webhook verification/refunds, dispatch concurrency/capacity/expiry/offline, SSE tracking/resume, support grounding, ops endpoints and security regressions.
- The simulator starts the real Fastify app and worker on a random port and drives the full flow over HTTP. It supports stress runs up to 500 orders and 500 riders; a 300-order/100-rider run was verified with zero invariant violations in `/api/ops/audit`.
- CI runs typecheck, lint, the full test suite, production build and simulator on a PostGIS service container.
