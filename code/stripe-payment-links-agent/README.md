# Stripe Payment Links Agent

Internal Telegram agent for creating one fixed-amount Stripe Payment Link from
a product, amount, and currency. The model extracts evidence from the operator's
text; application code validates money and performs the Stripe side effect.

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
                                  official Stripe Node SDK
                                           |
                                           v
                            verified URL + exact same-chat summary
```

The ingress process receives the Telegram token but no Stripe or model secret.
The worker receives the model token and a restricted Stripe key but exposes no
Stripe tool to the model. Temporal serialises turns per chat and retains an
unconfirmed command so a later retry uses the same Stripe idempotency key.

## Configuration

Copy `.env.example` into two operator-owned environment files:

- ingress: Telegram, limits, and Temporal variables;
- worker: model, Stripe, currency, health-file, and Temporal variables.

Use a Stripe restricted key (`rk_test_...` first, then `rk_live_...`) with only
the Product, Price, and Payment Link write/read permissions required by this
service. `STRIPE_PAYMENT_LINKS_CURRENCIES` is an explicit allowlist of currency
codes and minor-unit exponents, for example `EUR:2,USD:2,JPY:0`.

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

No unit test calls Telegram, Temporal, GBrain, or Stripe. Run an operator smoke
test against Stripe test mode before provisioning a live restricted key.

CI builds the service and includes both systemd units in the release archive,
but the production deploy script does not install or start them. Provision the
two environment files, complete the test-mode smoke, and then explicitly
install and enable the units during the production rollout.
