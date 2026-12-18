-- Refunds. A payment can be refunded in parts, up to what was paid.

-- The provider's own id for the charge. Flutterwave refunds are addressed by it.
ALTER TABLE payments ADD COLUMN provider_transaction_id text;

CREATE TABLE refunds (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id          uuid NOT NULL REFERENCES payments (id),
  amount_minor        bigint NOT NULL CHECK (amount_minor > 0),
  -- pending:   accepted, the provider has not finished it
  -- succeeded: the provider has processed it; posted to the ledger
  -- failed:    the provider refused or could not complete it
  -- unknown:   we cannot tell whether the provider acted. Needs a person.
  status              text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'succeeded', 'failed', 'unknown')),
  provider_refund_id  text,
  failure_reason      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX refunds_payment_idx ON refunds (payment_id);
CREATE INDEX refunds_open_idx ON refunds (created_at) WHERE status = 'pending';

ALTER TABLE ledger_transactions ADD COLUMN refund_id uuid REFERENCES refunds (id);
