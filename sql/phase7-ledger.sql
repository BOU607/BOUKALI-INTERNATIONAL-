-- Isolated Phase 7 ledger. Apply only to 127.0.0.1:5437/miaha_phase7.
-- Legacy MarketplaceOrder, Transaction, and Payout are intentionally absent.

CREATE SCHEMA IF NOT EXISTS ledger;

CREATE TABLE ledger.seller (
  id text PRIMARY KEY,
  email text NOT NULL,
  status text NOT NULL CHECK (status IN ('approved', 'suspended')),
  connected_account_id text NOT NULL
);

CREATE TABLE ledger.product (
  id text PRIMARY KEY,
  name text NOT NULL,
  unit_minor integer NOT NULL CHECK (unit_minor >= 0),
  stock integer NOT NULL CHECK (stock >= 0),
  seller_id text NOT NULL REFERENCES ledger.seller (id) ON DELETE RESTRICT,
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  fulfillment text NOT NULL CHECK (fulfillment IN ('physical', 'digital'))
);

CREATE TABLE ledger."order" (
  id text PRIMARY KEY,
  email text NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  subtotal_minor integer NOT NULL CHECK (subtotal_minor >= 0),
  buyer_fee_minor integer NOT NULL CHECK (buyer_fee_minor >= 0),
  seller_fee_minor integer NOT NULL CHECK (seller_fee_minor >= 0),
  shipping_minor integer NOT NULL CHECK (shipping_minor = 0),
  total_minor integer NOT NULL CHECK (total_minor = subtotal_minor + buyer_fee_minor + shipping_minor),
  payment text NOT NULL CHECK (payment IN ('unpaid', 'pending', 'captured', 'failed', 'partially_refunded', 'refunded', 'captured_unfulfillable')),
  dispute text NOT NULL CHECK (dispute IN ('none', 'open', 'won', 'lost')),
  refunded_minor integer NOT NULL CHECK (refunded_minor >= 0 AND refunded_minor <= total_minor),
  obligation_minor integer NOT NULL CHECK (obligation_minor >= 0),
  payment_intent_id text UNIQUE,
  charge_id text,
  customer_name text,
  customer_address text,
  exceptions jsonb NOT NULL DEFAULT '[]'::jsonb,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger.order_item (
  id uuid PRIMARY KEY,
  order_id text NOT NULL REFERENCES ledger."order" (id) ON DELETE RESTRICT,
  product_id text NOT NULL,
  seller_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 1),
  unit_minor integer NOT NULL CHECK (unit_minor >= 0),
  name text NOT NULL,
  UNIQUE (order_id, product_id)
);

CREATE TABLE ledger.seller_line (
  order_id text NOT NULL REFERENCES ledger."order" (id) ON DELETE RESTRICT,
  seller_id text NOT NULL,
  connected_account_id text NOT NULL,
  gross_minor integer NOT NULL CHECK (gross_minor >= 0),
  fee_minor integer NOT NULL CHECK (fee_minor >= 0),
  shipping_minor integer NOT NULL CHECK (shipping_minor = 0),
  allocation_minor integer NOT NULL CHECK (allocation_minor = gross_minor - fee_minor AND allocation_minor >= 0),
  fulfillment text NOT NULL CHECK (fulfillment IN ('unfulfilled', 'shipped', 'receipt_confirmed')),
  transferred_minor integer NOT NULL CHECK (transferred_minor >= 0 AND transferred_minor <= allocation_minor),
  reversed_minor integer NOT NULL CHECK (reversed_minor >= 0 AND reversed_minor <= transferred_minor),
  transfer_status text NOT NULL CHECK (transfer_status IN ('none', 'pending', 'succeeded', 'reversal_pending', 'partially_reversed', 'reversed', 'reversal_failed')),
  transfer_id text UNIQUE,
  charge_id text,
  PRIMARY KEY (order_id, seller_id)
);

CREATE TABLE ledger.reservation (
  id uuid PRIMARY KEY,
  order_id text NOT NULL REFERENCES ledger."order" (id) ON DELETE RESTRICT,
  product_id text NOT NULL REFERENCES ledger.product (id) ON DELETE RESTRICT,
  quantity integer NOT NULL CHECK (quantity >= 1),
  state text NOT NULL CHECK (state IN ('held', 'committed', 'released')),
  expires_at timestamptz NOT NULL
);

CREATE TABLE ledger.operation (
  op_key text PRIMARY KEY,
  kind text NOT NULL,
  state text NOT NULL CHECK (state IN ('reserved', 'submitted', 'succeeded_remote', 'committed', 'ambiguous', 'failed_definite')),
  remote_id text,
  order_id text REFERENCES ledger."order" (id) ON DELETE RESTRICT,
  reversal_applied boolean NOT NULL DEFAULT false,
  refund_applied boolean NOT NULL DEFAULT false,
  amount_minor integer CHECK (amount_minor IS NULL OR amount_minor >= 0),
  currency text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger.remote_object (
  op_key text PRIMARY KEY REFERENCES ledger.operation (op_key) ON DELETE RESTRICT,
  remote_id text NOT NULL UNIQUE,
  amount_minor integer NOT NULL CHECK (amount_minor >= 0),
  currency text NOT NULL,
  order_id text,
  body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger.payment_event (
  event_id text PRIMARY KEY,
  state text NOT NULL CHECK (state IN ('received', 'processing', 'retryable', 'completed')),
  lease_owner text,
  lease_generation bigint NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
  lease_expires_at timestamptz
);

CREATE TABLE ledger.transfer (
  id uuid PRIMARY KEY,
  op_key text NOT NULL UNIQUE REFERENCES ledger.operation (op_key) ON DELETE RESTRICT,
  order_id text NOT NULL,
  seller_id text NOT NULL,
  amount_minor integer NOT NULL CHECK (amount_minor >= 1),
  currency text NOT NULL,
  destination text NOT NULL,
  remote_id text UNIQUE,
  FOREIGN KEY (order_id, seller_id) REFERENCES ledger.seller_line (order_id, seller_id) ON DELETE RESTRICT
);

CREATE TABLE ledger.refund (
  id uuid PRIMARY KEY,
  op_key text NOT NULL UNIQUE REFERENCES ledger.operation (op_key) ON DELETE RESTRICT,
  order_id text NOT NULL REFERENCES ledger."order" (id) ON DELETE RESTRICT,
  seller_id text NOT NULL,
  amount_minor integer NOT NULL CHECK (amount_minor >= 1),
  currency text NOT NULL,
  destination text NOT NULL,
  reversal_remote_id text UNIQUE,
  refund_remote_id text UNIQUE
);

CREATE TABLE ledger.dispute (
  order_id text PRIMARY KEY REFERENCES ledger."order" (id) ON DELETE RESTRICT,
  state text NOT NULL CHECK (state IN ('none', 'open', 'won', 'lost'))
);

CREATE UNIQUE INDEX dispute_one_open ON ledger.dispute (order_id) WHERE state = 'open';

CREATE TABLE ledger.obligation (
  id uuid PRIMARY KEY,
  order_id text NOT NULL REFERENCES ledger."order" (id) ON DELETE RESTRICT,
  kind text NOT NULL,
  amount_minor integer NOT NULL CHECK (amount_minor >= 1),
  currency text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger.audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id text NOT NULL REFERENCES ledger."order" (id) ON DELETE RESTRICT,
  action text NOT NULL,
  amount_minor integer NOT NULL,
  currency text NOT NULL,
  destination text NOT NULL,
  result text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger.mailbox_code (
  digest text PRIMARY KEY,
  email text NOT NULL,
  purpose text NOT NULL,
  order_id text NOT NULL,
  seller_id text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL
);

CREATE UNIQUE INDEX mailbox_one_active_code ON ledger.mailbox_code (purpose, order_id, seller_id);

CREATE TABLE ledger.attempt (
  bucket text PRIMARY KEY,
  count integer NOT NULL CHECK (count >= 0),
  expires_at timestamptz NOT NULL
);

CREATE TABLE ledger.verified_email (
  email text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);

CREATE TABLE ledger.mail_message (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text NOT NULL,
  purpose text NOT NULL,
  code text NOT NULL,
  order_id text NOT NULL,
  seller_id text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION ledger.reject_amount_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'order' THEN
    IF NEW.subtotal_minor IS DISTINCT FROM OLD.subtotal_minor
      OR NEW.buyer_fee_minor IS DISTINCT FROM OLD.buyer_fee_minor
      OR NEW.seller_fee_minor IS DISTINCT FROM OLD.seller_fee_minor
      OR NEW.shipping_minor IS DISTINCT FROM OLD.shipping_minor
      OR NEW.total_minor IS DISTINCT FROM OLD.total_minor
      OR NEW.currency IS DISTINCT FROM OLD.currency
      OR NEW.email IS DISTINCT FROM OLD.email THEN
      RAISE EXCEPTION 'order financial snapshot is immutable';
    END IF;
  ELSIF TG_TABLE_NAME = 'operation' THEN
    IF OLD.state = 'committed' AND (
      NEW.state IS DISTINCT FROM OLD.state
      OR NEW.remote_id IS DISTINCT FROM OLD.remote_id
      OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
      OR NEW.currency IS DISTINCT FROM OLD.currency
    ) THEN
      RAISE EXCEPTION 'committed operation is immutable';
    END IF;
  ELSIF TG_TABLE_NAME = 'remote_object' THEN
    IF current_user <> 'miaha_phase7_migrator' THEN
      RAISE EXCEPTION 'remote objects are immutable';
    END IF;
  ELSIF TG_TABLE_NAME = 'transfer' OR TG_TABLE_NAME = 'refund' THEN
    IF NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
      OR NEW.currency IS DISTINCT FROM OLD.currency
      OR NEW.destination IS DISTINCT FROM OLD.destination
      OR NEW.order_id IS DISTINCT FROM OLD.order_id THEN
      RAISE EXCEPTION 'financial movement snapshot is immutable';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER order_snapshot_immutable
  BEFORE UPDATE ON ledger."order"
  FOR EACH ROW EXECUTE FUNCTION ledger.reject_amount_change();

CREATE TRIGGER operation_snapshot_immutable
  BEFORE UPDATE ON ledger.operation
  FOR EACH ROW EXECUTE FUNCTION ledger.reject_amount_change();

CREATE TRIGGER remote_snapshot_immutable
  BEFORE UPDATE ON ledger.remote_object
  FOR EACH ROW EXECUTE FUNCTION ledger.reject_amount_change();

CREATE TRIGGER transfer_snapshot_immutable
  BEFORE UPDATE ON ledger.transfer
  FOR EACH ROW EXECUTE FUNCTION ledger.reject_amount_change();

CREATE TRIGGER refund_snapshot_immutable
  BEFORE UPDATE ON ledger.refund
  FOR EACH ROW EXECUTE FUNCTION ledger.reject_amount_change();

CREATE OR REPLACE FUNCTION ledger.reject_audit_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit records are append-only';
END $$;

DROP TRIGGER IF EXISTS audit_append_only ON ledger.audit;
CREATE TRIGGER audit_append_only
  BEFORE UPDATE OR DELETE ON ledger.audit
  FOR EACH ROW EXECUTE FUNCTION ledger.reject_audit_change();

REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA ledger TO miaha_phase7_app, miaha_phase7_reader;
GRANT CONNECT ON DATABASE miaha_phase7 TO miaha_phase7_app, miaha_phase7_reader;

GRANT SELECT, INSERT, UPDATE ON
  ledger.seller, ledger.product, ledger."order", ledger.seller_line, ledger.reservation,
  ledger.operation, ledger.payment_event, ledger.mailbox_code, ledger.attempt, ledger.verified_email
TO miaha_phase7_app;

GRANT SELECT, INSERT ON
  ledger.order_item, ledger.remote_object, ledger.transfer, ledger.refund,
  ledger.dispute, ledger.obligation, ledger.audit, ledger.mail_message
TO miaha_phase7_app;

GRANT UPDATE ON ledger.transfer, ledger.refund, ledger.dispute TO miaha_phase7_app;
GRANT DELETE ON ledger.mailbox_code, ledger.attempt, ledger.verified_email TO miaha_phase7_app;
REVOKE ALL ON DATABASE miaha_phase7 FROM PUBLIC;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ledger TO miaha_phase7_app;

GRANT SELECT ON ALL TABLES IN SCHEMA ledger TO miaha_phase7_reader;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA ledger TO miaha_phase7_reader;

ALTER DEFAULT PRIVILEGES IN SCHEMA ledger REVOKE ALL ON TABLES FROM PUBLIC;
