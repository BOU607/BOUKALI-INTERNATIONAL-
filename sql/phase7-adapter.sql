-- Simulated remote payments for 127.0.0.1:5437/miaha_phase7_adapter.
-- This database is not included in a miaha_phase7 backup, so restoring an older
-- ledger cannot mint a second remote object for the same operation.

CREATE SCHEMA IF NOT EXISTS adapter;

CREATE TABLE IF NOT EXISTS adapter.remote (
  op_key text PRIMARY KEY,
  remote_id text NOT NULL UNIQUE,
  amount_minor integer NOT NULL CHECK (amount_minor >= 0 AND amount_minor <= 100000000),
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  order_id text,
  body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION adapter.reject_remote_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'simulated remote payments are immutable';
END $$;

DROP TRIGGER IF EXISTS remote_append_only ON adapter.remote;
CREATE TRIGGER remote_append_only
  BEFORE UPDATE OR DELETE ON adapter.remote
  FOR EACH ROW EXECUTE FUNCTION adapter.reject_remote_change();

REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON DATABASE miaha_phase7_adapter FROM PUBLIC;
GRANT CONNECT ON DATABASE miaha_phase7_adapter TO miaha_phase7_app, miaha_phase7_reader;
GRANT USAGE ON SCHEMA adapter TO miaha_phase7_app, miaha_phase7_reader;
GRANT SELECT, INSERT ON adapter.remote TO miaha_phase7_app;
GRANT SELECT ON adapter.remote TO miaha_phase7_reader;
