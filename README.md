# Owo

A payments backend for Nigerian rails. It takes payments through Paystack and
Flutterwave behind one API and records every kobo in a double-entry ledger.

*Owó* is Yoruba for money.

**Status: early.** The payment flow, webhooks and ledger work and are tested
against a real PostgreSQL and an in-memory stand-in for both providers. It has
not yet been run against either provider's live test mode. See
[What is not built yet](#what-is-not-built-yet).

## What it does

- **Creates a payment** and returns the provider's checkout link.
- **Makes retries safe.** Every create call carries an `Idempotency-Key`. A
  retry gets the first response back instead of a second charge.
- **Handles webhooks defensively.** Signatures are checked on the raw bytes,
  the charge is fetched again from the provider before anything is believed,
  and duplicate or simultaneous deliveries settle a payment exactly once.
- **Recovers from lost webhooks.** A reconciliation sweep asks the provider
  about payments left pending and settles them through the same code path.
- **Refunds, in full or in part.** Never more than was paid, even when
  requests race, and never twice when the provider's answer is lost.
- **Keeps a double-entry ledger.** Each settled payment posts one balanced
  transaction. Balances are derived from entries, never stored.

## The decisions that matter

**Money is integer minor units, held as `bigint`.** No floats anywhere.
Paystack speaks kobo; Flutterwave speaks naira with decimals, so its adapter
converts at the boundary and refuses any amount it cannot represent exactly.

**The database enforces the ledger, not the application.**
- A deferred constraint trigger rejects any transaction whose debits and
  credits differ when it commits.
- Triggers reject every `UPDATE` and `DELETE` on ledger rows. Corrections are
  new, reversing transactions.
- A unique dedupe key per business event means the same payment cannot be
  posted twice, whatever the application believes.

**A webhook is a hint, not proof.** A valid signature only shows the provider
sent it. The handler then asks the provider for the charge and compares the
amount and currency with what was requested. A charge for the wrong amount
fails the payment; it does not settle it.

**The payment row is written before the provider is called.** If that call
fails or the process dies, there is a record to reconcile, not a charge at the
provider nobody here knows about.

**No row lock is held across a network call.** The provider is queried first;
the lock, the status change and the ledger post then happen in one short
database transaction.

**Reconciliation never guesses.** The sweep only settles or fails a payment on
the provider's word. One still unpaid after 24 hours is marked
`expired_unpaid`, and if the customer pays late through the old checkout link,
that money is still recorded. Paystack reports every unpaid checkout as
`abandoned` from the moment it opens, so that status is treated as open, not
failed; running against test mode is what showed this. One sweep runs at a time across
all instances, using a PostgreSQL advisory lock.

**A refund is only "failed" when the provider said no.** Refunds send money
out, so an unclear answer is treated differently from a refusal. If the call
times out or the connection drops, the provider may already have acted. The
refund becomes `unknown`, its amount stays reserved against the payment, and
the idempotency key keeps returning that answer. Retrying blind is how a
customer gets refunded twice. An `unknown` refund needs a person to resolve it.

**Refund amounts are reserved under a lock.** The payment row is locked while
the refundable balance is checked and the refund is inserted, so five refunds
racing for the last naira cannot all get it. The ledger is posted when the
provider reports the refund processed, not when it is requested.

## Ledger entries for a captured payment

A customer pays NGN 1,500.00 and the provider keeps NGN 22.50:

| Account             | Type      |     Debit |    Credit |
| ------------------- | --------- | --------: | --------: |
| `clearing:paystack` | asset     | 1,477.50  |           |
| `fees:provider`     | expense   |    22.50  |           |
| `merchant:payable`  | liability |           | 1,500.00  |

Refunding that payment in full later posts:

| Account             | Type      |     Debit |    Credit |
| ------------------- | --------- | --------: | --------: |
| `merchant:payable`  | liability | 1,500.00  |           |
| `clearing:paystack` | asset     |           | 1,500.00  |

The provider keeps its fee, so the NGN 22.50 stays in `fees:provider` as a cost.

## API

All amounts are integers in kobo. Every route except `/health` and
`/webhooks/*` needs `Authorization: Bearer <API_KEY>`.

| Method | Path                       | Purpose                                         |
| ------ | -------------------------- | ----------------------------------------------- |
| POST   | `/payments`                | Create a payment. Requires `Idempotency-Key`.   |
| GET    | `/payments/:id`            | Read a payment and its status.                  |
| POST   | `/payments/:id/refunds`    | Refund a payment. Requires `Idempotency-Key`.   |
| GET    | `/refunds/:id`             | Read a refund and its status.                   |
| POST   | `/webhooks/:provider`      | Provider callbacks (`paystack`, `flutterwave`). |
| GET    | `/accounts/:code/balance`  | Balance of one ledger account.                  |
| GET    | `/ledger/trial-balance`    | Total debits and credits. They must match.      |
| GET    | `/health`                  | Liveness, including the database.               |

```http
POST /payments
Authorization: Bearer <API_KEY>
Idempotency-Key: order-8841
Content-Type: application/json

{ "provider": "paystack", "amount": 150000, "currency": "NGN", "customerEmail": "ada@example.com" }
```

A refund body is `{ "amount": 50000 }` for a partial refund, or `{}` to refund
everything still refundable. Responses: `201` processed or accepted, `422` the
provider refused, `202` outcome unknown and amount held. Flutterwave takes
partial refunds in whole naira only, so a partial amount with kobo is refused
for payments made through it; a full refund works for any amount.

Idempotency responses: a repeat of a finished request returns the stored
response with `Idempotent-Replay: true`; a repeat while the first is still
running returns `409`; the same key with a different body returns `422`.

## Run it

Needs Node 22 or newer. No Docker and no PostgreSQL install: a real PostgreSQL
binary is downloaded as a dev dependency.

```bash
npm install
npm test          # starts a throwaway PostgreSQL and runs the suite
npm run typecheck
```

To run the server:

```bash
cp .env.example .env    # then fill in API_KEY and your provider test keys
npm run db:dev          # terminal 1: local PostgreSQL on port 5433
npm start               # terminal 2: migrates, then listens on PORT
```

To check the adapters against the providers' real test modes (test keys only;
it refuses a live key), run `npm run live-check`. It opens a checkout, then
probes the lookups the test suite can only assume.

The server sweeps for unsettled payments every `RECONCILE_INTERVAL_SECONDS`
(default 60). Set it to `0` and run `npm run reconcile` from cron instead if
you prefer one sweep per invocation.

## Landing page

`site/` is a static page that explains Owo, with a ledger demo you can click
through. It has no build step: `npm run site` serves it at
http://localhost:3322, and any static host can deploy the folder as it is.

## Tests

The suite runs against a real PostgreSQL, because the guarantees under test
(unique keys, row locks, the balance trigger) live in the database. The
provider adapters run unchanged against an in-memory stand-in for both HTTP
APIs. Among the cases covered:

- twenty identical create requests at once produce one payment
- ten copies of one webhook at the same moment post to the ledger once
- a forged signature, and a body altered after signing, are rejected
- a signed "success" for a charge the provider reports as failed does not settle
- an underpaid or wrong-currency charge fails the payment
- an unbalanced ledger write through raw SQL is rejected at commit
- a paid payment whose webhook never arrived is settled by the sweep
- a webhook and a sweep settling the same payment together post once
- money arriving after a payment expired is still recorded
- ten simultaneous full refunds of one payment refund it once
- racing partial refunds never exceed what was paid
- a refund whose response was lost is not sent to the provider again
- a signed refund webhook claiming "processed" is checked with the provider first

## What is not built yet

- A full run against the providers' real test modes. Confirmed against
  Paystack test mode so far: opening a checkout, verifying it unpaid and
  paid (amount, currency, fee), creating a partial refund, looking it up, and
  the "not found" answers for an unknown transaction and refund. Not yet
  confirmed: a refund reaching `processed`, any webhook (they need a public
  URL), and anything on Flutterwave.
- A way to resolve an `unknown` refund by looking it up at the provider.
- Recovery for an idempotency key left `in_progress` by a crashed process.
- Payouts to the merchant, with their ledger entries.
- Settlement reconciliation against provider reports.
- Rate limiting, structured audit logs, and deployment.

## Layout

```text
migrations/        schema, ledger triggers, chart of accounts
src/money.ts       minor-unit arithmetic and conversion
src/ledger.ts      posting and balances
src/idempotency.ts idempotency keys
src/payments.ts    create payment, webhook handling, settlement
src/refunds.ts     refund reservation, provider call, ledger reversal
src/reconcile.ts   sweep for payments and refunds left open
src/providers/     Paystack and Flutterwave adapters behind one interface
src/app.ts         HTTP API
test/              suite, fake provider gateway, PostgreSQL bootstrap
site/              static landing page with an interactive ledger demo
```
