# Stripe Payment Links Agent

Internal conversational Telegram agent for creating one fixed-amount Stripe
Payment Link from a product, amount, and currency. It answers brief capability
and help questions without storing a chat transcript. For payment work, the
model extracts evidence from the operator's text; application code validates
money and performs the Stripe side effect.

## Runtime boundary

```text
allowlisted Telegram user
          |
          v
Telegram ingress -> Temporal workflow -> structured GBrain interpretation
                                           |
                                           v
                                  deterministic validation
                                           |
                                           v
                    PostgreSQL operation intent + official Stripe SDK
                                           |
                                           v
                     durable Telegram delivery + same-chat summary
```

The ingress process receives the Telegram token but no Stripe or model secret.
The worker receives the model token, Telegram token, PostgreSQL URL, and a
restricted Stripe key but exposes no Stripe tool to the model. Temporal
serialises turns per chat and retains only the structured product, amount, and
currency draft needed for clarification; unrelated conversation does not
discard that draft. PostgreSQL retains the canonical command, retry
deadline, Stripe outcome, verified receipt, and Telegram-delivery reservation,
so a new workflow or process restart cannot turn the same Telegram message into
a second Stripe link. After an interrupted provider call, the worker first
reconciles the operation against Stripe Payment Link metadata and only retries
creation when no matching link exists and the stored safe-retry window remains
open.

## Configuration

Copy `.env.example` into two operator-owned environment files:

- ingress: Telegram, limits, and Temporal variables;
- worker: model, Stripe, PostgreSQL, Telegram delivery, currency, health-file,
  and Temporal variables.

Use a Stripe restricted key (`rk_test_...` first, then `rk_live_...`) with only
the Product, Price, and Payment Link write/read permissions required by this
service. `STRIPE_PAYMENT_LINKS_CURRENCIES` is an explicit allowlist of currency
codes and minor-unit exponents, for example `EUR:2,USD:2,JPY:0`.
`STRIPE_PAYMENT_LINKS_DECIMAL_SEPARATOR` declares which separator is decimal
for three-decimal currencies; the other separator remains ambiguous and causes
a clarification instead of a guessed amount.

The PostgreSQL credential must own (or be granted DDL and read/write access to)
the `stripe_payment_link_operations` and `stripe_payment_link_deliveries`
tables. The worker creates the tables idempotently at startup and fails closed
if the store is unavailable.

Worker startup performs read-only Product, Price, and Payment Link probes. This
fails closed when the key, account, or read permissions do not satisfy the
runtime contract; the test-mode smoke verifies the corresponding writes.

The Stripe account, business verification, payout bank, payout schedule, tax,
discounts, subscriptions, refunds, and payment-status tracking are outside this
service. Configure and verify those separately in Stripe Dashboard.

## Local verification

```bash
npm run check:stripe-payment-links-agent
npm test --workspace @cirqle/stripe-payment-links-agent
npm run build:stripe-payment-links-agent
```

No unit test calls PostgreSQL, Telegram, Temporal, GBrain, or Stripe. Run an
operator smoke test against Stripe test mode before provisioning a live
restricted key.

## Production deployment

`.github/workflows/deploy-stripe-payment-links-agent.yml` builds a dedicated
release, provisions both environment files, installs both systemd units,
starts the worker before ingress, checks their health markers, and rolls both
services back atomically on failure. The release is isolated under
`/opt/cirqle-agents/stripe-payment-links`.

Provision the workflow's `STRIPE_PAYMENT_LINKS_*` production variables and
secrets, complete the test-mode smoke, then set
`STRIPE_PAYMENT_LINKS_DEPLOY_ENABLED=true`. The flag is intentionally disabled
until the Telegram bot, restricted Stripe key, and PostgreSQL database are
ready.
