# Tomato Live

Backend for a food-delivery product: order placement with idempotency, signed payment webhooks, a PostgreSQL-backed dispatch worker that offers orders to riders, live order tracking over Server-Sent Events with ETA, and a deterministic grounded support agent.

No Redis, message broker, or LLM is used. PostgreSQL (with PostGIS) is the single source of truth for state, jobs, and realtime wakeups.

## Features

- **Auth** – scrypt password hashing (off the event loop), JWT access tokens with `jti`/`ver` checked against the database on every protected request, rotating refresh tokens with family reuse detection, and instant session invalidation on logout or password change.
- **Orders** – server-priced orders in integer paise, idempotent creation, strict lifecycle state machine, cancellation with refund state, full audit trail in `order_events`.
- **Payments** – HMAC-SHA256 webhook verification over the raw body, timestamp tolerance, deduplicated event ids, amount checks, and late-payment refund handling.
- **Dispatch** – durable job queue using `SELECT ... FOR UPDATE SKIP LOCKED`, nearest-online-rider offers with PostGIS distance, 30 second offer TTL, automatic reassignment, rider capacity accounting, and an offline sweep for silent riders.
- **Tracking** – SSE stream with a first `snapshot` event (order, rider, ETA), `status` events replayed through `Last-Event-ID`, and `location` events pushed on every rider ping. Realtime delivery uses Postgres `LISTEN/NOTIFY` with a polling fallback.
- **Support** – deterministic tool-calling agent that looks up the caller's order, payment, rider location, ETA, timeline and delay classification before answering. It never invents facts and never exposes another customer's order.
- **Ops** – admin-only delay dashboard, surge/demand view and an audit endpoint that verifies dispatch invariants.
- **Docs** – OpenAPI + Swagger UI at `/docs`, a practical endpoint guide with a curl walkthrough in [`docs/API.md`](docs/API.md), notes on choices and trade-offs in [`docs/DESIGN.md`](docs/DESIGN.md), and the system design/data model in [`ARCHITECTURE.md`](ARCHITECTURE.md).
- **Tests & simulation** – unit tests, integration tests against a real PostGIS database, and a self-contained simulator that drives the complete flow with concurrent workers (validated at 300 orders / 100 riders).

## Feature status

| Area | Status | Verification |
| --- | --- | --- |
| Auth, refresh rotation, logout, password change | Working | Unit + integration + security tests |
| Order lifecycle, server pricing, idempotency | Working | Integration tests + simulator |
| Payment webhook signature, replay/amount checks | Working | Integration tests |
| Dispatch, capacity, offers, expiry, offline sweep | Working | Integration/concurrency tests + 300-order simulator run |
| Realtime tracking over SSE + ETA + resume | Working | Integration tests + simulator |
| Grounded AI support agent | Working | Integration tests + simulator |
| Ops delay/surge/audit endpoints | Working | Integration tests + simulator audit |
| Eval actor hook | Working (enabled with `ENABLE_EVAL=true`) | Simulator |
| Docs, Docker, CI, security hardening | Working | CI green, local build/lint/typecheck/audit |

Known limits are listed in [ARCHITECTURE.md](ARCHITECTURE.md#trade-offs-and-limitations): in-process rate limiter/SSE cap, no frontend, simple nearest-rider dispatch, and refunds modelled as state rather than provider execution.

## Tech stack

Node.js 24 (ESM, TypeScript), Fastify 5, TypeBox, `postgres.js`, PostgreSQL 14+ with PostGIS, Vitest, ESLint.

## Quick start

Requirements: Node.js 22+ and a reachable PostgreSQL instance with PostGIS.

The defaults in `.env.example` expect Postgres on `127.0.0.1:54329` with user `postgres` and databases `tomato` / `tomato_test`. The easiest way to get that locally is Docker Compose:

```bash
docker compose up -d db
```

Then:

```bash
npm install
cp .env.example .env
npm run migrate
npm run seed:admin
npm run dev
```

- API: `http://localhost:3000`
- Swagger UI: `http://localhost:3000/docs` (OpenAPI JSON at `/docs/json`)
- Detailed endpoint guide + curl walkthrough: [`docs/API.md`](docs/API.md)
- Design notes and limitations: [`docs/DESIGN.md`](docs/DESIGN.md)
- Architecture, data model and trade-offs: [`ARCHITECTURE.md`](ARCHITECTURE.md)
- Health/readiness: `http://localhost:3000/healthz`

### Test logins

- **Admin**: run `npm run seed:admin`. Defaults (override with `ADMIN_EMAIL` / `ADMIN_PASSWORD`): `admin@tomato.local` / `tomato-admin-123`. Change these before any public deployment.
- **Customer / restaurant / rider**: register through `POST /api/auth/register`, or create disposable actors for the demo/evaluator with `POST /api/eval/actors` (`ENABLE_EVAL=true`).
- **Webhook secret** (provided test/deployment secret): `whsec_aiopen_r2_test` via `PAYMENT_WEBHOOK_SECRET`.

Using the bundled Compose database, set these in `.env`:

```dotenv
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54329/tomato
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54329/tomato_test
```

The Compose database init script creates both `tomato` and `tomato_test`. Without Compose, create a PostGIS-enabled database yourself and point `DATABASE_URL` / `TEST_DATABASE_URL` at it.

### Run with Docker

```bash
docker compose up --build
```

The app container runs migrations on startup (`RUN_MIGRATIONS=true`). Production requires `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET` to be set. Seed the admin in the running container with:

```bash
docker compose run --rm app node dist/scripts/seed-admin.js
```

### Deploy a public live link

The included `Dockerfile` runs the API on `PORT` (default `3000`) and applies migrations on startup. For a hosted hackathon demo:

1. Create a managed PostgreSQL 14+ database with **PostGIS** enabled and copy its `DATABASE_URL`.
2. Deploy this repo as a Docker web service and set:
   - `NODE_ENV=production`
   - `DATABASE_URL=<postgres URL>`
   - `RUN_MIGRATIONS=true`
   - `JWT_SECRET=<long random secret>`
   - `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
   - `ENABLE_EVAL=true` **for the hackathon evaluation deployment** so the evaluator simulator can call `POST /api/eval/actors` (keep it `false` for real production)
   - `ADMIN_EMAIL`, `ADMIN_PASSWORD` (run `npm run seed:admin` or container equivalent once)
3. Verify `GET /healthz`, `/docs`, and `POST /api/eval/actors` from an incognito window.
4. Keep the service/database running through the evaluation period; free tiers that sleep can fail cold-start checks unless kept warm.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the API with `tsx watch` |
| `npm run build` | Compile to `dist/` and copy SQL migrations |
| `npm start` | Run the compiled server (`dist/server.js`) |
| `npm run typecheck` | TypeScript check without emitting |
| `npm run lint` | ESLint over `src`, `test`, `scripts` |
| `npm run migrate` | Apply pending migrations |
| `npm run seed:admin` | Create/update the admin account from `ADMIN_*` env vars |
| `npm test` | Unit tests |
| `npm run test:integration` | Integration tests (sequential, needs a test database) |
| `npm run test:all` | Unit + integration tests |
| `npm run simulate` | Run the end-to-end simulator against an embedded server/worker |

Integration tests truncate tables in the database configured by `TEST_DATABASE_URL`, never `DATABASE_URL`. Run the simulator only against a disposable or local development database.

## Configuration

All configuration is environment-based; see `.env.example` for defaults.

| Variable | Default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` disables eval routes by default and requires explicit secrets |
| `PORT`, `HOST` | `3000`, `0.0.0.0` | HTTP listener |
| `DATABASE_URL` | `postgres://postgres@127.0.0.1:54329/tomato` | App database (PostGIS required) |
| `TEST_DATABASE_URL` | test DB URL | Used only by integration tests |
| `RUN_MIGRATIONS` | `true` | Apply migrations during server startup |
| `JWT_SECRET` | dev default | Required in production |
| `JWT_TTL_SECONDS` | `86400` | Access-token lifetime (seconds) |
| `REFRESH_TTL_SECONDS` | `2592000` | Refresh-token lifetime (30 days, seconds) |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-*` headers; enable only behind a proxy you control |
| `CORS_ORIGINS` | dev: reflect any; prod: none | Comma-separated browser origins allowed by CORS; `*` allows any (not for production) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` in non-prod | Must be `whsec_aiopen_r2_test` for deployments using the provided webhook secret |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Allowed clock skew for `X-Signature` timestamps |
| `WORKER_ENABLED` | `true` | Run dispatch jobs inside this process |
| `WORKER_POLL_MS`, `WORKER_BATCH_SIZE` | `100`, `10` | Worker polling cadence and batch size |
| `OFFER_TTL_MS` | `30000` | Offer expiry before reassignment |
| `OFFER_RADIUS_METERS` | `5000` | Maximum pickup-to-rider search radius |
| `OFFLINE_AFTER_SECONDS` | `60` | A rider silent longer than this is not dispatchable |
| `DISPATCH_RETRY_MS` | `1000` | Delay before retrying when no rider is available |
| `DELIVERY_FEE_MINOR` | `2000` | Flat delivery fee in paise |
| `ETA_SPEED_MPS`, `ETA_ROAD_FACTOR`, `ETA_PICKUP_BUFFER_SECONDS` | `5.5`, `1.3`, `120` | ETA model inputs |
| `ENABLE_EVAL` | `true` outside production | Enables `POST /api/eval/actors`; must be `false`/unset in production |
| `RATE_LIMIT_ENABLED` | `true` outside test | In-process per-actor/IP rate limits |
| `SURGE_ENABLED` | `true` | Surge multiplier reported by ops and included in offers |
| `LOG_LEVEL` | `info` (`silent` in test) | Pino log level |

## API overview

All JSON error responses use the shape below; request and response schemas are documented in `/docs`.

```json
{
  "error": {
    "code": "INVALID_TRANSITION",
    "message": "Cannot move order from READY to ACCEPTED",
    "request_id": "…"
  }
}
```

Interactive schemas live in Swagger at `/docs`; [`docs/API.md`](docs/API.md) has request/response examples, error codes, and a complete curl walkthrough. Base summary:

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `POST /api/auth/register` | none | Register a customer, restaurant or rider; returns access + refresh tokens |
| `POST /api/auth/login` | none | Log in; returns access + refresh tokens |
| `POST /api/auth/refresh` | refresh token | Rotate a refresh token; old token reuse revokes the session family |
| `POST /api/auth/logout` | any | Revoke the current session (increments token version and revokes refresh tokens) |
| `GET /api/auth/me` | any | Authenticated user and role profile |
| `POST /api/auth/password` | any | Change password; invalidates existing access and refresh tokens |
| `GET /api/restaurants` | none | List restaurants |
| `GET /api/restaurants/:id/menu` | none | Menu for a restaurant |
| `POST /api/orders` | customer | Place an order (requires `Idempotency-Key`) |
| `GET /api/orders/:id` | owner / restaurant / assigned rider / admin | Order detail, rider info, ETA |
| `POST /api/orders/:id/status` | role-dependent | Advance or cancel an order |
| `GET /api/orders/:id/track` | owner / restaurant / assigned rider / admin | SSE tracking stream (`?token=` allowed) |
| `POST /api/riders/:id/location` | rider (self) or admin | Ingest a rider location ping |
| `GET /api/riders/:id/offers` | rider (self) or admin | Pending offers for a rider |
| `POST /api/riders/:id/offers/:offerId/accept` | rider (self) | Atomically accept an offer |
| `POST /api/payments/webhook` | `X-Signature` | Signed payment provider webhook |
| `POST /api/support/ask` | customer or admin | Grounded support answer for an order |
| `GET /api/ops/delays` | admin | Classify delays for recent/active orders |
| `GET /api/ops/surge` | admin | Waiting demand and free capacity by pickup cell |
| `GET /api/ops/audit` | admin | Check dispatch invariants |
| `POST /api/eval/actors` | none, `ENABLE_EVAL=true` | Create online riders, restaurants and customers near a point |
| `GET /healthz` | none | Liveness + database readiness |

### Order lifecycle

```
PLACED ──(restaurant/admin, paid)──> ACCEPTED ──(restaurant/admin)──> READY
READY ──(assigned rider/admin)──> PICKED_UP ──(assigned rider/admin)──> DELIVERED

CANCELLED:
  customer    from PLACED, ACCEPTED
  restaurant  from PLACED, ACCEPTED, READY
  admin       from PLACED, ACCEPTED, READY, PICKED_UP
```

- `ACCEPTED` requires `payment_status = PAID`.
- Paid cancellations set `payment_status` and the payment row to `REFUND_PENDING`.
- Cancelling a `READY` order cancels pending offers, releases reserved/active rider capacity and removes pending dispatch jobs.
- Assigning a rider is a sub-state of `READY` (`rider_id` + an `assignments` row); it does not add a status.

### Placing an order

```http
POST /api/orders
Authorization: Bearer <customer-jwt>
Idempotency-Key: 8f2c1e0a-…
Content-Type: application/json

{
  "restaurant_id": "<uuid>",
  "items": [{ "menu_item_id": "<uuid>", "quantity": 2 }],
  "dropoff": { "lat": 12.9716, "lng": 77.5946, "address": "Front desk" }
}
```

- The response contains `id`, `status`, `payment_status`, and `total` (integer paise). Prices always come from the database, never from the request.
- Custom items (`{ "name": "Off-menu thali", "price": 15000, "quantity": 1 }`) and aliases such as `restaurantId`, `delivery`, `dropoff_lat`/`dropoff_lng` are accepted as documented in `/docs`.
- Replaying the same key and body returns the original order with `idempotent-replayed: true`. The same key with a different body returns `409 IDEMPOTENCY_CONFLICT`. Keys are scoped per customer.
- `dropoff` is optional and defaults to the customer's saved address.

### Payment webhook

```http
POST /api/payments/webhook
X-Signature: t=<unix seconds>,v1=<hex hmac-sha256>
Content-Type: application/json

{ "id": "evt_…", "type": "payment.succeeded", "data": { "order_id": "<uuid>", "amount": 46000 } }
```

The signature is `HMAC_SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw body>")` in hex. The raw bytes are signed, so do not re-serialize the body when verifying. Timestamps outside `WEBHOOK_TOLERANCE_SECONDS` are rejected, forged or wrong-secret signatures return `401`, an amount mismatch returns `400` without consuming the event id, and duplicate deliveries return `200` with `duplicate: true`. A late `payment.succeeded` for a cancelled order is recorded and opens a refund instead of reviving the order. The provided test/deployment secret is `whsec_aiopen_r2_test`.

### Dispatch

- A `READY` order enqueues a dispatch job. The worker runs on `WORKER_POLL_MS` and is also woken immediately on new work and rider pings.
- Candidate riders are `ONLINE`, have a recent location (`OFFLINE_AFTER_SECONDS`), are within `OFFER_RADIUS_METERS` of the pickup point, and have free capacity (`active_count + reserved_count < capacity`). The nearest rider wins.
- An offer reserves one capacity slot for `OFFER_TTL_MS` (30 s). An order has at most one pending offer and never two active assignments. Expired offers release the slot and reassign to the next rider; expiry is enforced both by a job and at accept time.
- A rider silent for more than 60 s is treated as offline immediately in candidate selection and swept to `OFFLINE` by the worker; their pending offers are reassigned.
- Accepting atomically converts the reservation into an `ACTIVE` assignment and sets `orders.rider_id`. Retrying an accepted offer is idempotent.
- Delivery completion releases active capacity and wakes waiting orders.

### Live tracking (SSE)

```http
GET /api/orders/:id/track
Authorization: Bearer <token>          # or ?token=<jwt> for EventSource
Last-Event-ID: 42                      # optional resume cursor
Accept: text/event-stream
```

Events:

- `snapshot` – full order detail, rider, current location and ETA. Its `id` is the resume cursor (`events_resume_after`) the server has already included.
- `status` – persisted lifecycle transition (`status_changed` payload with `from`, `to`, `status`, `rider_id` when relevant). Event ids are `order_events.id`, so reconnecting with `Last-Event-ID` replays only missed status events.
- `location` – rider coordinates and recomputed ETA (`eta_seconds`, `eta_at`, `distance_meters`, staleness) on every `POST /api/riders/:id/location` that affects the order.
- `: ping` comments are sent periodically as heartbeats.

### Support agent

```http
POST /api/support/ask
Authorization: Bearer <customer-jwt>
Content-Type: application/json

{ "question": "Why is my order late?", "order_id": "<optional uuid>" }
```

The agent is deterministic code, not an LLM. It classifies the question as `location` or `delay`, resolves the caller's order (explicit `order_id`, a UUID in the question, or the latest order on the customer's account), then calls tools for order detail, payment, ETA, rider location, timeline and delay classification. The response includes the answer text, `intent`, `grounded: true`, `order_id`, `status`, `delay`, the `facts` used and `tools_called`. If the order does not exist or belongs to someone else, it refuses to guess and returns `order_found: false` or a generic not-found answer. Delay reasons are `ON_TIME`, `PAYMENT_PENDING`, `RESTAURANT_NOT_ACCEPTED`, `RESTAURANT_PREP_SLOW`, `AWAITING_RIDER_RESPONSE`, `NO_RIDER_AVAILABLE`, `PICKUP_DELAY`, `RIDER_EN_ROUTE_SLOW`, `LATE_DELIVERY`, `CANCELLED` and `INSUFFICIENT_DATA` (see `src/modules/support/delay.ts`).

### Eval hook

Enabled only when `ENABLE_EVAL=true` (404 otherwise; disabled by default in production):

```http
POST /api/eval/actors
Content-Type: application/json

{
  "riders": 4,
  "restaurants": 2,
  "customers": 3,
  "near": { "lat": 12.9716, "lng": 77.5946 },
  "rider_capacity": 2
}
```

Response:

```json
{
  "riders": [{ "id": "…", "token": "…", "capacity": 2 }],
  "restaurants": [{ "id": "…", "token": "…" }],
  "customers": [{ "id": "…", "token": "…" }]
}
```

Riders start `ONLINE` at the supplied location with a seeded location row; restaurants get the default menu; customers get a dropoff near `near`. Tokens are normal JWTs accepted by all role-protected routes. The hook is for tests and the simulator — do not enable it in production.

## Architecture

```
src/
  app.ts                 Fastify factory, plugins, Swagger, error handling, health
  server.ts              Process entrypoint: migrations, worker, hub, shutdown
  config.ts              Environment parsing and defaults
  db/
    pool.ts              postgres.js client + Db/Tx/Queryable types
    migrate.ts           Advisory-locked migration runner
    migrations/001_init.sql
    migrations/002_security_hardening.sql
  lib/                   Errors, auth (JWT/scrypt/session checks), geo, ETA model, webhook signatures, hashing, rate limits
  modules/
    auth/                Registration, login, refresh rotation, logout, profile, password
    restaurants/         Discovery, menus, default menu seed
    orders/              Pricing/idempotency, state machine, detail + ETA, routes, SSE
    dispatch/            Candidate selection, offers, accept, location ingest, expiry/offline sweeps
    payments/            Raw-body webhook verification and payment processing
    support/             Grounded deterministic agent + delay classifier
    ops/                 Delays, surge, invariant audit
    eval/                Eval actor factory
  realtime/hub.ts        SSE subscriber registry, Postgres LISTEN/NOTIFY + polling fallback
  workers/
    queue.ts             Transactional job enqueue/wake helpers
    runner.ts            Worker loop + offline sweep timer
  scripts/               migrate, seed-admin, simulator
```

Design notes:

- **Money** is stored and returned in integer paise (minor units); currency is `INR`.
- **Concurrency** relies on row locks and transactions: order transitions lock the order row, offer acceptance locks the offer/order/rider rows, dispatch claims jobs with `SKIP LOCKED`, and rider counters (`active_count`, `reserved_count`) are updated in the same transaction as offers/assignments.
- **Jobs** live in the `jobs` table with dedupe keys, attempt counts, `run_after`/`locked_until`; expired locks are reclaimable. `pg_notify` wakes the realtime hub, and the dispatch worker is woken by route/service hooks and polls as a safety net.
- **SSE** writes are per-subscriber; the hub listens on the `order_track` channel and falls back to polling `order_events`/assignment changes if the listener is unavailable. In multi-instance deployments every instance attached to the same database receives notifications.
- **Audit** (`GET /api/ops/audit`) reports duplicate active assignments, duplicate pending offers, rider counter mismatches, over-capacity riders and stale running jobs.

## Testing

```bash
npm test                 # 20 unit tests
npm run test:integration # integration suites (real Postgres/PostGIS)
npm run test:all         # 69 tests total
```

Integration suites cover auth and order lifecycle/idempotency, payment webhook verification and refunds, dispatch offers/capacity/expiry/offline/concurrency, SSE tracking/resume, support agent grounding, ops endpoints, and security regressions (refresh rotation/reuse, logout/password invalidation, token-claim mismatch, security headers/CORS, input bounds). They run sequentially (`--no-file-parallelism`) because each suite resets the test database.

The database URL for tests comes from `TEST_DATABASE_URL` (fallback `postgres://postgres@127.0.0.1:54329/tomato_test`; `.env` is loaded if present). Vitest sets `NODE_ENV=test`, disables rate limits and the background worker, enables eval routes and silences logs.

### Simulator

`npm run simulate` starts the app and dispatch worker in-process on a random port, then:

1. creates riders/restaurants/customers through `POST /api/eval/actors`,
2. places 12 orders concurrently (some replayed with the same `Idempotency-Key`),
3. sends signed payment webhooks, accepts and readies every order,
4. waits for dispatch offers and accepts them with the correct riders,
5. opens an SSE stream for one order and simulates locations plus `PICKED_UP → DELIVERED` for all orders,
6. asks the support agent location and delay questions,
7. checks `GET /api/ops/audit` for invariant violations and prints a summary.

Useful environment overrides: `SIM_ORDERS` (1–500, default 12) and `SIM_RIDERS` (2–500, optional; rider capacity is derived automatically to fit the load). For a stress run matching the scale target:

```bash
SIM_ORDERS=300 SIM_RIDERS=100 npm run simulate
```

A 300-order / 100-rider run has been verified with all 300 orders delivered and `audit.ok = true`. It requires `ENABLE_EVAL=true` (the default outside production) and uses `DATABASE_URL`, so run it against a disposable/local database.

## CI

`.github/workflows/ci.yml` runs on pushes and pull requests: starts a `postgis/postgis:16` service, creates `tomato_test`, then runs typecheck, lint, all tests, build, and the simulator.

## Security notes

- Passwords are hashed with scrypt and random salts (hashing runs off the event loop); stored hashes are validated before comparison and timing is equalised for unknown accounts.
- JWTs are HS256 with issuer/audience/lifetime, `jti` and `ver` claims. Every protected request re-checks the user, role, actor profile and `token_version` in the database, so role/actor changes and logout/password change invalidate tokens immediately. Refresh tokens are opaque, stored only as SHA-256 hashes, rotated on use, and family reuse revokes the session.
- Response hardening headers are set on every request (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, COOP/CORP; HSTS in production). Request logs redact `token`/`access_token` query parameters.
- Webhook verification uses timing-safe HMAC comparison over the raw request bytes, bounds timestamps and payload fields, and rejects stale timestamps.
- Order access checks apply to detail, tracking and support lookups; customers cannot inspect other customers' orders.
- Rate limits are applied in-process per actor/IP for auth, order creation, location ingest, offers/accept, support, discovery, ops and eval, with a bounded number of limiter buckets. SSE subscriptions are capped per process (`503 TRACKING_CAPACITY` when full).
- `ENABLE_EVAL`, `SURGE_ENABLED` and `RATE_LIMIT_ENABLED` are explicit switches; do not enable eval in production. `TRUST_PROXY` defaults to `false`. Production CORS denies cross-origin requests unless `CORS_ORIGINS` is configured; non-production reflects any origin for local/demo convenience.

## AI usage log

- **Tools used**: OpenCode coding assistant for implementation assistance, code/security review, test generation and documentation polish.
- **What it was used for**: reviewing auth/session design, adding hardening tests, dependency/security audit, stress-running the simulator and drafting README/ARCHITECTURE documentation.
- **How changes were verified**: every change was checked locally with `npm run typecheck`, `npm run lint`, `npm run test:all` (69 tests), `npm run build`, `npm run simulate` (including 300 orders / 100 riders), and CI on GitHub Actions.
- **Human ownership**: setup, feature choices, code review and final verification were performed by the author; no AI service is used at runtime (the support agent is deterministic code).

## License

MIT — see [LICENSE](LICENSE).
