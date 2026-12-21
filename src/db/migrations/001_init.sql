CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name text NOT NULL,
  email text NOT NULL,
  phone text,
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower_uidx ON users (lower(email));

CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  address text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  address text,
  prep_time_seconds integer NOT NULL DEFAULT 600 CHECK (prep_time_seconds BETWEEN 0 AND 7200),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text,
  price_minor integer NOT NULL CHECK (price_minor > 0),
  category text,
  is_available boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX menu_items_restaurant_idx ON menu_items (restaurant_id);

CREATE TABLE riders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  phone text,
  capacity integer NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 20),
  status text NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('ONLINE', 'OFFLINE')),
  last_seen_at timestamptz,
  active_count integer NOT NULL DEFAULT 0,
  reserved_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT riders_capacity_counts_chk CHECK (
    active_count >= 0 AND reserved_count >= 0 AND active_count + reserved_count <= capacity
  )
);
CREATE INDEX riders_online_seen_idx ON riders (status, last_seen_at) WHERE status = 'ONLINE';

CREATE TABLE rider_locations (
  rider_id uuid PRIMARY KEY REFERENCES riders(id) ON DELETE CASCADE,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  geog geography(Point, 4326) NOT NULL,
  accuracy_m real,
  heading real,
  speed_mps real,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rider_locations_geog_gist ON rider_locations USING gist (geog);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING', 'PAID', 'REFUND_PENDING', 'REFUNDED')),
  subtotal_minor integer NOT NULL CHECK (subtotal_minor >= 0),
  delivery_fee_minor integer NOT NULL DEFAULT 0 CHECK (delivery_fee_minor >= 0),
  total_minor integer NOT NULL CHECK (total_minor >= 0),
  currency text NOT NULL DEFAULT 'INR',
  dropoff_lat double precision NOT NULL,
  dropoff_lng double precision NOT NULL,
  dropoff_address text,
  rider_id uuid REFERENCES riders(id),
  assigned_at timestamptz,
  accepted_at timestamptz,
  ready_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id),
  cancel_reason text,
  promised_at timestamptz,
  dispatch_round integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_customer_created_idx ON orders (customer_id, created_at DESC);
CREATE INDEX orders_restaurant_created_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_ready_idx ON orders (ready_at) WHERE status = 'READY';
CREATE INDEX orders_rider_active_idx ON orders (rider_id) WHERE rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP');
CREATE INDEX orders_active_idx ON orders (created_at DESC) WHERE status NOT IN ('DELIVERED', 'CANCELLED');

CREATE TABLE order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id uuid REFERENCES menu_items(id),
  name text NOT NULL,
  unit_price_minor integer NOT NULL CHECK (unit_price_minor > 0),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 50),
  line_total_minor integer NOT NULL CHECK (line_total_minor > 0),
  is_custom boolean NOT NULL DEFAULT false
);
CREATE INDEX order_items_order_idx ON order_items (order_id);

CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'CANCELLED')),
  expires_at timestamptz NOT NULL,
  responded_at timestamptz,
  distance_meters double precision,
  surge_multiplier numeric(4, 2) NOT NULL DEFAULT 1.00,
  dispatch_round integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX offers_one_pending_per_order_uidx ON offers (order_id) WHERE status = 'PENDING';
CREATE INDEX offers_pending_expiry_idx ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX offers_rider_pending_idx ON offers (rider_id, created_at DESC) WHERE status = 'PENDING';
CREATE INDEX offers_order_history_idx ON offers (order_id, dispatch_round, rider_id, status);

CREATE TABLE assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES riders(id),
  offer_id uuid NOT NULL UNIQUE REFERENCES offers(id),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED')),
  assigned_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  cancelled_at timestamptz
);
CREATE UNIQUE INDEX assignments_one_active_per_order_uidx ON assignments (order_id) WHERE status = 'ACTIVE';
CREATE INDEX assignments_rider_active_idx ON assignments (rider_id) WHERE status = 'ACTIVE';

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id),
  amount_minor integer NOT NULL CHECK (amount_minor >= 0),
  currency text NOT NULL DEFAULT 'INR',
  status text NOT NULL CHECK (status IN ('PAID', 'REFUND_PENDING', 'REFUNDED')),
  provider_event_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payment_events (
  event_id text PRIMARY KEY,
  type text NOT NULL,
  order_id uuid NOT NULL,
  amount_minor integer NOT NULL,
  payload_hash text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE TABLE order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_id_idx ON order_events (order_id, id);

CREATE TABLE jobs (
  id bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('DISPATCH', 'EXPIRE_OFFER')),
  dedupe_key text NOT NULL,
  order_id uuid,
  offer_id uuid,
  priority integer NOT NULL DEFAULT 100,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RUNNING')),
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX jobs_active_dedupe_uidx ON jobs (dedupe_key) WHERE status IN ('PENDING', 'RUNNING');
CREATE INDEX jobs_claim_idx ON jobs (status, available_at);

CREATE TABLE idempotency_keys (
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  key text NOT NULL,
  request_hash text NOT NULL,
  response_status integer NOT NULL,
  response_body jsonb NOT NULL,
  order_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);

CREATE TABLE delay_classifications (
  order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  is_late boolean NOT NULL,
  reason text NOT NULL,
  minutes_late double precision NOT NULL DEFAULT 0,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  classified_at timestamptz NOT NULL DEFAULT now()
);
