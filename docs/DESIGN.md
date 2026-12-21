# Design notes

A few notes on why things are built this way, what I traded off, and what I would do next with more time.

## Postgres as the queue and the event bus

The brief asked for PostgreSQL + PostGIS without adding Redis or a broker, so the database does all three jobs: storage, job queue, and wakeup channel.

- Dispatch jobs live in `jobs` and are claimed with `FOR UPDATE SKIP LOCKED`, so multiple worker loops (or multiple app instances) can run safely. A `run_after` column handles retries and the 30 second offer expiry. `locked_until` lets a crashed worker's job be reclaimed.
- Route handlers emit `pg_notify('order_track', …)` from inside the transaction that writes the change, so Postgres delivers the notification only if the commit succeeds. The realtime hub listens on that channel, and a polling loop covers the case where `LISTEN` drops. Notifications on `dispatch_jobs` wake the worker, so other instances also react without waiting for the next poll. This keeps SSE updates near-instant without a second service.
- The API process runs one worker loop. It is not a separate binary because the scale here does not justify it; `WorkerRunner` is a separate class, so splitting it out would mostly be a deployment change. If run with `WORKER_ENABLED=false`, another process can run the same worker against the same database.

The cost is that all coordination goes through one database, which is fine for this workload but makes Postgres the scaling bottleneck first.

## Dispatch invariants

The invariants are enforced in transactions and then checked by `GET /api/ops/audit`:

- an order has at most one pending offer and at most one active assignment;
- a rider never has more reserved + active slots than `capacity`;
- `riders.active_count` and `riders.reserved_count` match the actual assignment/offer rows;
- expired offers are handled both by the worker and lazily when a rider tries to accept one, so a late worker tick can never let a stale offer win;
- silence is determined with the database clock (`last_seen_at < clock_timestamp() - 60s`), both when picking candidates and when sweeping offline riders.

Accepting an offer locks the offer, order, and rider rows, turns the reservation into an active assignment, and is idempotent if the same rider retries. Releasing capacity happens in the same transaction as cancellation or delivery, which avoids drift when concurrent requests race.

The main trade-off is intentionally simple assignment: nearest eligible rider by pickup distance, with surge affecting priority. There is no batching of multiple orders per route, nor a re-offer strategy that remembers a rider's earlier decline beyond marking the offer expired. That keeps the behaviour easy to reason about and test.

## Money and idempotency

Orders are priced on the server from menu rows; any client-supplied price on a menu item is ignored. Custom items are allowed, but their price must be a positive integer in paise. Fees and totals stay integers end to end, and the total is snapshotted on the order so later menu changes do not alter existing orders.

`Idempotency-Key` is scoped to the authenticated customer. Requests are hashed and stored inside the same transaction as the order, so a retry after a timeout returns the original order instead of creating a duplicate. The same key with a different body is rejected with 409 rather than silently returning the wrong order.

## Payments

Webhook signatures are verified over the exact raw bytes. Fastify's default JSON parser discards the raw body, so the payments plugin registers an encapsulated parser that keeps a `Buffer` for that route only. Timestamps are bounded to limit replay windows, and event ids are stored in `payment_events` with the payload hash. That gives duplicate delivery handling for free and catches the odd case where an event id is reused with a different body.

Refunds are modelled as states (`REFUND_PENDING`), not as calls to a provider API. A real integration would enqueue a refund job and track provider responses; here the state transition and auditability are what matter.

## SSE tracking and ETA

The tracking stream is plain Server-Sent Events. On connect the server sends a `snapshot` and then streams `status` and `location` frames. Each status frame uses the persisted `order_events.id` as its SSE id and advertises the same value as `events_resume_after` in the snapshot. Reconnecting with `Last-Event-ID` replays only events after that cursor; the snapshot already contains current state, so it never duplicates the history the client already has.

The ETA model is deliberately transparent: haversine distance, a road factor, a fixed rider speed, and a pickup buffer until pickup. It is not a routing engine, but every input is visible and testable, and stale rider locations are flagged rather than hidden. The `location` event is recomputed on each ping so the customer sees ETA move with the rider.

## Support agent

The support agent is deterministic tool-calling code rather than an LLM. That was a deliberate choice after seeing how easy it is for a language model to invent an ETA or leak another order's status.

The flow is: detect intent from simple keyword rules, resolve the order (explicit id, UUID in the question, or the caller's most recent order), call tools for order detail, payment, ETA, rider location, timeline and delay classification, then assemble the answer only from those results. The response exposes `grounded`, `facts`, `tools_called`, and the delay object so the behaviour can be checked in tests. Delay classification is a pure function over lifecycle timestamps plus offer counts, which made it straightforward to unit test.

The limitation is intent coverage: location and delay questions are handled well, but refunds, menu changes, or "can I add items" would need either new intents or a wider tool set.

## Testing approach

- Unit tests cover the pure pieces: state transitions, ETA math, geo helpers, webhook signature parsing, hashing, and delay classification.
- Integration tests run against a real Postgres/PostGIS database and exercise the HTTP routes through `app.inject`, plus the worker's dispatch processing. They reset the test database between tests and run suites sequentially.
- The simulator starts the real app and worker on a random port and drives the whole flow through HTTP: actors, idempotent order creation, signed payments, restaurant status changes, offers/accepts, rider movement, SSE, support, and the ops audit.

If this grew further I would add load tests around concurrent order creation and offer acceptance, and property-based tests for the counter invariants.

## Auth and API hardening

Passwords use scrypt with per-user random salts; hashing and verification run asynchronously so a burst of logins or registrations does not block the HTTP event loop. Stored hash strings are parsed and validated before comparison, and unknown-account logins still perform a dummy verification to reduce timing differences.

Access tokens are short-lived JWTs with `jti` and `ver` claims. Protected routes do not trust token claims alone: `authenticate` reloads the user and role profile from Postgres and compares role, actor id and `token_version`. That database check is deliberate — it makes role changes, account deletion, logout and password changes take effect immediately at the cost of one small indexed lookup per protected request.

Refresh tokens are opaque 256-bit random values stored only as SHA-256 hashes, grouped into rotation families. Each refresh rotates the token inside a row-locked transaction; presenting an already-used token revokes the active tokens in that family, which limits replay after theft. Logout and password change bump `users.token_version` and revoke all refresh tokens for the user.

The API sets baseline security headers on every response, redacts query-string tokens from request logs, bounds validation/rate-limit inputs, and caps in-process rate-limit buckets and SSE subscribers so memory cannot grow without limit. CORS is closed by default in production and configurable through `CORS_ORIGINS`; `TRUST_PROXY` is off unless explicitly enabled behind a known proxy.

## Known limitations / next steps

- No frontend; the UI is Swagger at `/docs` and the JSON API.
- Rate limiting is in-process, so multiple instances would need a shared limiter or edge limits. The limiter and SSE subscriber cap are per process and reset on restart.
- Access-token validation performs one database lookup per protected request; a high-read deployment could cache session data at the cost of slower revocation.
- Refresh-token rows are retained for rotation/reuse detection; an operator should periodically purge old revoked/expired rows if volume grows.
- `ENABLE_EVAL` exposes actor creation; it is disabled by default in production, and the server refuses to start without explicit secrets there.
- Dispatch is single-city/simple radius based; geospatial indexing is PostGIS `geography` with a GiST index, which is fine for the current scale.
- Push notifications, restaurant/rider mobile apps, refund execution, and menu management endpoints were out of scope for the brief.
