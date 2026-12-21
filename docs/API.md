# API guide

Interactive OpenAPI docs are served by the running app:

- Swagger UI: `http://localhost:3000/docs`
- OpenAPI JSON: `http://localhost:3000/docs/json`

This page is a practical companion with a complete walkthrough and the rules that are easy to miss.

## Conventions

- Base URL: `http://localhost:3000` in development.
- Authentication: `Authorization: Bearer <jwt>`. Only the SSE tracking stream also accepts `?token=<jwt>` because browser `EventSource` cannot set headers.
- Request/response bodies are JSON. Send `Content-Type: application/json` with JSON bodies.
- Money is always an integer in minor units (paise for INR); never send rupees as decimals. Totals are computed server-side.
- Timestamps are ISO-8601 UTC strings.
- IDs are UUID strings.
- Errors:

```json
{
  "error": {
    "code": "INVALID_TRANSITION",
    "message": "Cannot move order from READY to ACCEPTED",
    "details": { "current": "READY", "target": "ACCEPTED", "allowed": ["PICKED_UP", "CANCELLED"] },
    "request_id": "…"
  }
}
```

Common statuses: `400` validation or bad webhook amount, `401` missing/invalid token or signature, `403` wrong role/ownership, `404` unknown resource (or eval routes disabled), `409` state/idempotency/capacity conflicts, `415` non-JSON body, `429` rate limited, `500` unexpected error.

## Endpoint summary

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| `GET` | `/` | public | Redirects to `/docs` |
| `GET` | `/healthz` | public | Liveness + DB check; `503` if DB is unreachable |
| `GET` | `/api/health` | public | Minimal `{ "ok": true }` |
| `POST` | `/api/auth/register` | public | Customer, restaurant or rider; returns access + refresh tokens |
| `POST` | `/api/auth/login` | public | Returns access + refresh tokens |
| `POST` | `/api/auth/refresh` | refresh token | Rotate refresh token (reuse detection revokes the family) |
| `POST` | `/api/auth/logout` | authenticated | Revoke all sessions for the user |
| `GET` | `/api/auth/me` | authenticated | User + role profile |
| `POST` | `/api/auth/password` | authenticated | Change password; invalidates existing tokens |
| `GET` | `/api/restaurants` | public | List restaurants |
| `GET` | `/api/restaurants/:id/menu` | public | Restaurant + menu |
| `POST` | `/api/orders` | customer | Requires `Idempotency-Key` |
| `GET` | `/api/orders/:id` | customer owner, owning restaurant, assigned rider, admin | Detail + rider + ETA |
| `POST` | `/api/orders/:id/status` | role-dependent | Advance or cancel |
| `GET` | `/api/orders/:id/track` | same as order detail | SSE stream; supports `Last-Event-ID` |
| `POST` | `/api/riders/:id/location` | rider self or admin | Location ping, brings rider online |
| `GET` | `/api/riders/:id/offers` | rider self or admin | Pending, non-expired offers |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | rider self | Atomic accept, idempotent retry |
| `POST` | `/api/payments/webhook` | signature | Provider payment events |
| `POST` | `/api/support/ask` | customer or admin | Grounded support answer |
| `GET` | `/api/ops/delays` | admin | Delay classification report |
| `GET` | `/api/ops/surge` | admin | Demand/supply by pickup cell |
| `GET` | `/api/ops/audit` | admin | Dispatch invariant violations |
| `POST` | `/api/eval/actors` | public when `ENABLE_EVAL=true` | Test actors near a point |

### Auth

Register body:

```json
{
  "role": "customer",
  "name": "Asha",
  "email": "asha@example.com",
  "password": "correct-horse-battery",
  "lat": 12.9716,
  "lng": 77.5946,
  "address": "12 MG Road"
}
```

- `role` is `customer`, `restaurant` or `rider`. Restaurants may pass `restaurant_name`; riders may pass `capacity` (default 2) and `phone`. Customers default to Bengaluru coordinates if `lat`/`lng` are omitted.
- Registration and login return:

```json
{
  "token": "eyJ…",
  "token_type": "Bearer",
  "expires_in": 86400,
  "refresh_token": "opaque-random-token",
  "refresh_expires_in": 2592000,
  "user": { "id": "…", "role": "customer", "actor_id": "…", "name": "Asha", "email": "asha@example.com" }
}
```

Use `user.actor_id` as the customer/restaurant/rider profile id in URLs.

Access tokens are short-lived JWTs carrying `jti` and `ver`; protected routes also verify the user, role, actor profile and `token_version` in the database, so a role change, logout or password change invalidates existing tokens immediately. Refresh tokens are rotated on every use:

```http
POST /api/auth/refresh
Content-Type: application/json

{ "refresh_token": "<opaque-token>" }
```

The response has the same shape as login (a new access token and a new refresh token). Reusing an already rotated/revoked refresh token returns `401 REFRESH_TOKEN_REUSED` and revokes the whole token family, forcing a fresh login.

`POST /api/auth/logout` (bearer token) revokes all refresh tokens for the user and increments `token_version`, returning `{ "ok": true }`. `POST /api/auth/password` with `{ "current_password": "…", "new_password": "…" }` does the same after changing the password; all existing access and refresh tokens must be replaced by logging in again.

### Restaurants

`GET /api/restaurants` returns `{ "restaurants": [ … ] }`.

`GET /api/restaurants/:id/menu` returns:

```json
{
  "restaurant": { "id": "…", "name": "…", "lat": 12.97, "lng": 77.59, "address": "…", "prep_time_seconds": 600 },
  "items": [
    { "id": "…", "name": "Paneer Butter Masala", "description": "…", "price": 24000, "price_minor": 24000, "category": "Mains", "is_available": true }
  ]
}
```

### Orders

Create:

```http
POST /api/orders
Authorization: Bearer <customer-jwt>
Idempotency-Key: 1c7b2c8e-2f3a-4a6d-9d4e-1f0c9a8b7c6d
Content-Type: application/json
```

```json
{
  "restaurant_id": "<restaurant-profile-id>",
  "items": [
    { "menu_item_id": "<menu-item-id>", "quantity": 2 },
    { "name": "Extra raita", "price": 4000, "quantity": 1 }
  ],
  "dropoff": { "lat": 12.972, "lng": 77.595, "address": "Reception" }
}
```

Response `201`:

```json
{
  "id": "<order-uuid>",
  "status": "PLACED",
  "payment_status": "PENDING",
  "currency": "INR",
  "subtotal": 52000,
  "delivery_fee": 2000,
  "total": 54000
}
```

Rules:

- Menu item prices come from the database, even if the request includes a `price`. Custom items must include `name` and integer `price`; quantity is `1..50`; at most 50 line items.
- `dropoff` falls back to the customer's saved location. Aliases accepted: `restaurantId`, `delivery`, `dropoff_lat`/`dropoff_lng`, and `id` for `menu_item_id`.
- Replaying the same key + same body returns the original order (`201`) with `idempotent-replayed: true`. Reusing the key with a different body returns `409 IDEMPOTENCY_CONFLICT`. Keys are scoped per customer.
- Missing key: `400 IDEMPOTENCY_KEY_REQUIRED`.

Status changes:

```json
POST /api/orders/<order-id>/status
Authorization: Bearer <role-jwt>
Content-Type: application/json

{ "status": "ACCEPTED" }
```

Optional `reason` is stored for cancellations. Allowed moves:

| Move | Allowed roles | Extra requirement |
| --- | --- | --- |
| `PLACED → ACCEPTED` | restaurant, admin | `payment_status` must be `PAID` (`409 PAYMENT_REQUIRED` otherwise) |
| `ACCEPTED → READY` | restaurant, admin | Enqueues dispatch |
| `READY → PICKED_UP` | assigned rider, admin | Rider must own the assignment |
| `PICKED_UP → DELIVERED` | assigned rider, admin | Releases active capacity |
| any → `CANCELLED` (from `PLACED`/`ACCEPTED`) | customer | Paid orders become `REFUND_PENDING` |
| any → `CANCELLED` (from `PLACED`/`ACCEPTED`/`READY`) | restaurant | Cancels offers, frees capacity, removes jobs |
| any → `CANCELLED` (from `PLACED`/`ACCEPTED`/`READY`/`PICKED_UP`) | admin | Same cleanup |

Attempting a move that is not in the table returns `409 INVALID_TRANSITION` with the current/target/allowed values in `error.details`.

Order detail (`GET /api/orders/:id`) includes items, restaurant, dropoff, `rider_id`, `rider` (profile + last location + online flag when assigned), `eta` and convenience `eta_seconds`/`eta_at`, lifecycle timestamps (`accepted_at`, `ready_at`, `picked_up_at`, `delivered_at`, `cancelled_at`), `events_resume_after`, and `promised_at`.

### Payments webhook

The provider sends:

```http
POST /api/payments/webhook
X-Signature: t=1730000000,v1=<64-char hex hmac>
Content-Type: application/json

{ "id": "evt_123", "type": "payment.succeeded", "data": { "order_id": "<order-uuid>", "amount": 54000 } }
```

- Canonical signed string: `<t>.<exact raw request body>` (UTF-8 bytes).
- `v1 = hex(HMAC_SHA256(PAYMENT_WEBHOOK_SECRET, signed string))`. `PAYMENT_WEBHOOK_SECRET` must be `whsec_aiopen_r2_test` for the hosted/deployment webhook. `X-Signature` may contain multiple `v1` values; any matching one is accepted.
- Timestamp must be within `WEBHOOK_TOLERANCE_SECONDS` (default 300). Missing/malformed/forged signatures return `401`; stale timestamps return `401 STALE_WEBHOOK`.
- The event id is recorded once. Duplicate delivery returns `200` with `duplicate: true`. Reusing an event id with a different payload returns `409 EVENT_ID_CONFLICT`.
- `payment.succeeded` with a mismatched amount returns `400 AMOUNT_MISMATCH` and does NOT consume the event id. A valid amount marks the order `PAID` and creates the payment row. Other event types are recorded and acknowledged with `processed: false`.
- If payment arrives for an already cancelled order, it is recorded as `REFUND_PENDING` and the order is not revived. Cancelling a paid order also sets the payment to `REFUND_PENDING`.

Signing example with Node (no dependencies):

```js
import { createHmac } from 'node:crypto';

const secret = 'whsec_aiopen_r2_test';
const rawBody = JSON.stringify({
  id: `evt_${Date.now()}`,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount: total },
});
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');

await fetch('http://localhost:3000/api/payments/webhook', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${v1}` },
  body: rawBody,
});
```

### Rider offers and location

`GET /api/riders/:id/offers` returns `{ "offers": [ { "offer_id": "…", "order_id": "…", "expires_at": "…", "pickup": {…}, "dropoff": {…}, "distance_meters": 420, "items": […], "total": 54000, "surge_multiplier": 1 } ] }`.

`POST /api/riders/:id/offers/:offerId/accept` requires no body and returns the accepted order detail plus `offer_id` and `order_id`. Possible conflicts:

- `409 OFFER_EXPIRED` – TTL passed (checked even if the expiry worker has not run yet); the order is reassigned.
- `409 OFFER_NOT_ACTIVE` – already accepted/expired/cancelled; retrying an already accepted offer by the same rider is idempotent and succeeds.
- `409 ORDER_NOT_AVAILABLE` – order is no longer waiting for a rider.
- `409 CAPACITY_EXCEEDED` / `409 RIDER_OFFLINE` – defensive checks.

`POST /api/riders/:id/location`:

```json
{ "lat": 12.9725, "lng": 77.5951, "accuracy_m": 8, "heading": 90, "speed_mps": 5 }
```

`accuracy` and `speed` are accepted aliases. The ping:

- updates `rider_locations`, sets `last_seen_at`, and brings a silent/offline rider back `ONLINE` (and wakes waiting orders);
- pushes a `location` SSE event with recomputed ETA to trackers of the rider's active orders;
- rate limit: 120 pings/minute per rider.

Riders silent for more than 60 s are excluded from dispatch immediately (DB clock) and swept offline by the worker; their pending offers are reassigned.

### Tracking stream (SSE)

```bash
curl -N "http://localhost:3000/api/orders/<order-id>/track?token=<jwt>"
```

The stream starts with `event: snapshot` and `id: <cursor>`, where the cursor equals `snapshot.events_resume_after`. Subsequent frames:

```text
id: 42
event: status
data: {"event":"status_changed","from":"READY","to":"PICKED_UP","status":"PICKED_UP","rider_id":"…","order_id":"…"}

event: location
data: {"event":"location","order_id":"…","rider_id":"…","status":"PICKED_UP","lat":12.9725,"lng":77.5951,"eta_seconds":312,"eta_at":"…","distance_meters":1830,"rider_online":true,"stale":false}

: ping
```

- `status` frames carry `order_events.id` as `id`; reconnect with `Last-Event-ID` to replay only events after that id (the snapshot already includes the current state and sets the cursor).
- `location` frames are ephemeral (no `id`) and sent on each relevant rider ping. ETA uses haversine distance × road factor / speed, plus a pickup buffer while heading to the restaurant; stale locations are flagged.
- Access is checked before the stream starts. Query token is accepted for browser `EventSource`; query tokens are redacted from request logs. Each process caps concurrent tracking subscribers and returns `503 TRACKING_CAPACITY` when full.
- Heartbeat comments (`: ping`) keep proxies from closing idle connections.

### Support

`POST /api/support/ask` body: `{ "question": "…", "order_id": "<optional>" }`.

Response:

```json
{
  "answer": "It was delivered at 2026-12-21T09:46:05.798Z.",
  "intent": "location",
  "grounded": true,
  "order_id": "…",
  "status": "DELIVERED",
  "delay": null,
  "facts": { "order_found": true, "status": "DELIVERED", "payment_status": "PAID", "rider_id": "…", "rider_location": { … }, "eta_seconds": 0, "promised_at": "…" },
  "tools_called": ["get_order", "get_payment", "get_eta", "get_rider_location"]
}
```

- `intent` is `location` or `delay` (keywords like "late", "delay", "taking so long" select `delay`).
- The order is taken from `order_id`, a UUID inside the question, or the customer's most recent order. Customers only see their own orders; an unknown/foreign order returns a refusal with `facts.order_found: false`.
- Delay answers include a `delay` object with `is_late`, `reason`, `minutes_late`, `summary`, `promised_at`, `evaluated_at` and `evidence`, and persist the classification.
- Rate limit: 120 questions/minute per user. Empty questions return `400`.

### Ops (admin)

All require an admin JWT (`npm run seed:admin` creates one).

- `GET /api/ops/delays?window_minutes=180` – evaluates recent/active orders, stores classifications, returns `totals` and per-order rows.
- `GET /api/ops/surge` – pickup cells (0.01° buckets) with waiting orders, free rider slots and multiplier. Surge only affects offer priority/display, never an existing order total.
- `GET /api/ops/audit` – returns `{ "ok": true, "violations": [] }` or lists duplicate active assignments, duplicate pending offers, rider counter mismatches, over-capacity riders and stale running jobs.

### Eval hook

Only when `ENABLE_EVAL=true`; otherwise `404`.

```http
POST /api/eval/actors
Content-Type: application/json

{ "riders": 2, "restaurants": 1, "customers": 2, "near": { "lat": 12.9716, "lng": 77.5946 }, "rider_capacity": 2 }
```

Returns `{ riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }`. Riders start ONLINE with seeded locations; restaurants get the default menu; customers get a dropoff near `near`.

## End-to-end curl walkthrough

Requires `curl`, `jq`, and a running server (`npm run dev`). `ENABLE_EVAL` must be true (default in development).

```bash
BASE=http://localhost:3000

# 1. Create test actors
ACTORS=$(curl -s -X POST "$BASE/api/eval/actors" -H 'content-type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}')
RID=$(echo "$ACTORS" | jq -r '.riders[0].id'); RTOKEN=$(echo "$ACTORS" | jq -r '.riders[0].token')
REST=$(echo "$ACTORS" | jq -r '.restaurants[0].id'); RESTOKEN=$(echo "$ACTORS" | jq -r '.restaurants[0].token')
CUST=$(echo "$ACTORS" | jq -r '.customers[0].id'); CTOKEN=$(echo "$ACTORS" | jq -r '.customers[0].token')

# 2. Pick a menu item and place an order
ITEM=$(curl -s "$BASE/api/restaurants/$REST/menu" | jq -r '.items[0].id')
ORDER=$(curl -s -X POST "$BASE/api/orders" -H "authorization: Bearer $CTOKEN" \
  -H 'content-type: application/json' -H "idempotency-key: demo-$(date +%s)" \
  -d "{\"restaurant_id\":\"$REST\",\"items\":[{\"menu_item_id\":\"$ITEM\",\"quantity\":1}]}")
OID=$(echo "$ORDER" | jq -r '.id'); TOTAL=$(echo "$ORDER" | jq -r '.total')

# 3. Send a signed payment webhook
node --input-type=module -e '
  import { createHmac } from "node:crypto";
  const [orderId, amount] = process.argv.slice(1);
  const raw = JSON.stringify({ id: `evt_${Date.now()}`, type: "payment.succeeded", data: { order_id: orderId, amount: Number(amount) } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", "whsec_aiopen_r2_test").update(`${t}.${raw}`).digest("hex");
  const res = await fetch("http://localhost:3000/api/payments/webhook", { method: "POST", headers: { "content-type": "application/json", "x-signature": `t=${t},v1=${v1}` }, body: raw });
  console.log(await res.text());
' "$OID" "$TOTAL"

# 4. Restaurant accepts and marks ready
curl -s -X POST "$BASE/api/orders/$OID/status" -H "authorization: Bearer $RESTOKEN" -H 'content-type: application/json' -d '{"status":"ACCEPTED"}' >/dev/null
curl -s -X POST "$BASE/api/orders/$OID/status" -H "authorization: Bearer $RESTOKEN" -H 'content-type: application/json' -d '{"status":"READY"}' >/dev/null

# 5. Wait for a dispatch offer and accept it (worker runs inside the API process)
sleep 1
OFFER=$(curl -s "$BASE/api/riders/$RID/offers" -H "authorization: Bearer $RTOKEN" | jq -r '.offers[0].offer_id')
curl -s -X POST "$BASE/api/riders/$RID/offers/$OFFER/accept" -H "authorization: Bearer $RTOKEN" >/dev/null

# 6. Track over SSE while moving the rider
(curl -sN "$BASE/api/orders/$OID/track?token=$CTOKEN" &) 
curl -s -X POST "$BASE/api/riders/$RID/location" -H "authorization: Bearer $RTOKEN" \
  -H 'content-type: application/json' -d '{"lat":12.9718,"lng":77.5948}'
curl -s -X POST "$BASE/api/orders/$OID/status" -H "authorization: Bearer $RTOKEN" -H 'content-type: application/json' -d '{"status":"PICKED_UP"}'
curl -s -X POST "$BASE/api/orders/$OID/status" -H "authorization: Bearer $RTOKEN" -H 'content-type: application/json' -d '{"status":"DELIVERED"}'

# 7. Ask support
curl -s -X POST "$BASE/api/support/ask" -H "authorization: Bearer $CTOKEN" \
  -H 'content-type: application/json' -d "{\"question\":\"Where is my order?\",\"order_id\":\"$OID\"}"
```

On Windows, run the same flow with Git Bash/WSL, or simply use `npm run simulate`, which performs this full scenario with concurrent orders and verifies the dispatch audit.

## Error code reference

| Code | Typical status | Meaning |
| --- | --- | --- |
| `VALIDATION_ERROR` | 400 | Schema/field problem (bad coordinates, quantity, empty question, etc.) |
| `IDEMPOTENCY_KEY_REQUIRED` | 400 | Missing/oversized `Idempotency-Key` header |
| `IDEMPOTENCY_CONFLICT` | 409 | Same key reused with a different body |
| `AMOUNT_MISMATCH` | 400 | Webhook amount differs from order total |
| `INVALID_SIGNATURE`, `STALE_WEBHOOK` | 401 | Webhook signature/timestamp rejected |
| `EVENT_ID_CONFLICT` | 409 | Webhook event id reused with a different payload |
| `UNAUTHENTICATED`, `INVALID_TOKEN`, `INVALID_CREDENTIALS` | 401 | Missing/expired/bad credentials or stale session claims |
| `INVALID_REFRESH_TOKEN`, `REFRESH_TOKEN_EXPIRED`, `REFRESH_TOKEN_REUSED` | 401 | Refresh token unknown, expired, rotated or revoked |
| `PROFILE_MISSING` | 401 | Authenticated user has no matching role profile |
| `FORBIDDEN` | 403 | Wrong role or resource ownership |
| `NOT_FOUND`, `RESTAURANT_NOT_FOUND`, `ORDER_NOT_FOUND` | 404 | Resource does not exist |
| `TRACKING_CAPACITY` | 503 | Tracking subscriber limit reached for this process |
| `INVALID_TRANSITION`, `PAYMENT_REQUIRED`, `ORDER_NOT_ASSIGNED` | 409 | Illegal lifecycle move |
| `OFFER_EXPIRED`, `OFFER_NOT_ACTIVE`, `ORDER_NOT_AVAILABLE`, `CAPACITY_EXCEEDED`, `RIDER_OFFLINE` | 409 | Offer/assignment conflicts |
| `RATE_LIMITED` | 429 | Includes `Retry-After` and `details.retry_after_seconds` |
| `INTERNAL_ERROR` | 500 | Unexpected server error |
