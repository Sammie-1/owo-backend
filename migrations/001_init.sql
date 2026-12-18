-- Owo schema.
-- Money is always an integer count of minor units (kobo for NGN). No floats.

CREATE TABLE accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  -- Which side increases the balance: assets and expenses are debit-normal,
  -- liabilities and revenue are credit-normal.
  type        text NOT NULL CHECK (type IN ('asset', 'liability', 'revenue', 'expense')),
  currency    char(3) NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Our reference, sent to the provider and echoed back in webhooks.
  reference           text NOT NULL UNIQUE,
  provider            text NOT NULL CHECK (provider IN ('paystack', 'flutterwave')),
  amount_minor        bigint NOT NULL CHECK (amount_minor > 0),
  currency            char(3) NOT NULL,
  customer_email      text NOT NULL,
  status              text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'succeeded', 'failed')),
  checkout_url        text,
  fee_minor           bigint CHECK (fee_minor >= 0),
  failure_reason      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_transactions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL,
  -- One ledger transaction per business event: a second post with the same
  -- key is rejected by the database, whatever the application believes.
  dedupe_key  text NOT NULL UNIQUE,
  payment_id  uuid REFERENCES payments (id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_entries (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id  uuid NOT NULL REFERENCES ledger_transactions (id),
  account_id      uuid NOT NULL REFERENCES accounts (id),
  direction       text NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount_minor    bigint NOT NULL CHECK (amount_minor > 0)
);

CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id);
CREATE INDEX ledger_entries_transaction_idx ON ledger_entries (transaction_id);

-- The ledger is append-only. Corrections are new, reversing transactions.
CREATE FUNCTION forbid_ledger_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger rows are immutable (% on %)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER ledger_entries_immutable
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_ledger_change();

CREATE TRIGGER ledger_transactions_immutable
  BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION forbid_ledger_change();

-- Double entry, enforced by the database at commit: within one transaction,
-- total debits must equal total credits, and there must be at least two entries.
CREATE FUNCTION assert_transaction_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  debits  numeric;
  credits numeric;
  entries integer;
BEGIN
  SELECT
    coalesce(sum(amount_minor) FILTER (WHERE direction = 'debit'), 0),
    coalesce(sum(amount_minor) FILTER (WHERE direction = 'credit'), 0),
    count(*)
  INTO debits, credits, entries
  FROM ledger_entries
  WHERE transaction_id = NEW.transaction_id;

  IF entries < 2 OR debits <> credits THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced: debits %, credits %',
      NEW.transaction_id, debits, credits
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_transaction_balanced();

CREATE TABLE idempotency_keys (
  key            text PRIMARY KEY,
  -- Hash of the request the key was first used with. A different request
  -- under the same key is a client bug and is refused.
  request_hash   text NOT NULL,
  state          text NOT NULL DEFAULT 'in_progress'
                 CHECK (state IN ('in_progress', 'done')),
  response_code  integer,
  response_body  jsonb,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE webhook_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider      text NOT NULL,
  -- The provider's own identifier for the event, so a redelivery is recognised.
  event_id      text NOT NULL,
  payload       jsonb NOT NULL,
  outcome       text NOT NULL DEFAULT 'received',
  received_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, event_id)
);

-- Chart of accounts for NGN.
INSERT INTO accounts (code, name, type, currency) VALUES
  ('clearing:paystack',    'Funds held at Paystack awaiting settlement',    'asset',     'NGN'),
  ('clearing:flutterwave', 'Funds held at Flutterwave awaiting settlement', 'asset',     'NGN'),
  ('merchant:payable',     'Owed to the merchant',                          'liability', 'NGN'),
  ('fees:provider',        'Provider processing fees',                      'expense',   'NGN');
