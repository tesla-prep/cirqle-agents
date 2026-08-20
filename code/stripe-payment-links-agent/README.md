# Stripe Agent

Internal conversational Telegram and MCP agent backed by Stripe's official MCP
server. It can answer Stripe questions and choose the appropriate MCP
discovery, read, or write tool for the user's request. The restricted Stripe
key remains the authorization boundary. Payment Link creation is one supported
action rather than the agent's only capability.

## Runtime boundary

```text
allowlisted Telegram user -> Telegram ingress ----+
                                                    |
employee with stripe.converse -> ask_stripe MCP ---+-> Temporal -> GBrain model
                                                                  + Stripe MCP
```

The ingress process receives the Telegram token and employee access-registry
connection, but no Stripe or model secret.
The worker owns the model and Stripe credentials, connects to
`https://mcp.stripe.com`, and fails startup when the required API discovery,
read, write, or documentation tools are unavailable. Temporal serialises turns
per chat and retains user and assistant turns for the configured idle TTL, so a
follow-up such as "make it $125 instead" is interpreted in context.
Different chats have no application-level concurrency cap; Temporal admits them
independently and queues work when runtime capacity is occupied. A single chat
still processes one turn at a time to preserve conversational order.

The employee-facing `/mcp` endpoint is stateless and exposes one tool,
`ask_stripe`. The caller sends a unique `requestId`, a natural-language
`question`, and up to 20 relevant prior user/assistant turns. Retrying the same
request ID replays the first successful Temporal result. Follow-ups use a new
request ID and resend the relevant conversation, exactly like `ask_crm`.

Model-backed activities are not automatically retried because a Stripe write
may have completed before an interrupted MCP call loses its result. Telegram
delivery remains durable and idempotent: the streaming draft stops before the
workflow releases the final reply, and a 30-second fallback delivers it if the
ingress process disappears. The previous payment-link workflow and direct SDK
activities remain registered temporarily so already-running Temporal histories
can drain safely; new conversations use the official MCP workflow.

## Configuration

Copy `.env.example` into two operator-owned environment files:

- ingress: Telegram, employee MCP, limits, and Temporal variables;
- worker: model, Stripe MCP, Telegram delivery, legacy compatibility,
  health-file, and Temporal variables.

Use a Stripe restricted key (`rk_test_...` first, then `rk_live_...`). Its
permissions determine which official MCP operations the agent can execute;
grant only the reads and writes the team intends to expose. The agent defaults
an omitted Payment Link currency to USD. MCP tool output is treated as
untrusted data, and the agent is instructed to confirm ambiguous destructive or
money-moving actions.

The model can use up to 50 sequential turns within a ten-minute run. Individual
MCP requests keep their own two-minute timeout.

## Employee scope

Expose the loopback MCP port through the approved HTTPS reverse proxy, then add
this capability to the Entities service catalog:

```json
{
  "service": "stripe",
  "scopes": ["stripe.converse"],
  "tool": "ask_stripe"
}
```

An active person whose role is `employee` can authenticate with the shared
token from `entity_mcp_credentials` only while their current
`entity_mcp_access` row contains that service and scope. Removing the grant or
deactivating the employee revokes the next request. A registry outage fails
employee authentication closed.

The PostgreSQL credential must own (or be granted DDL and read/write access to)
the `stripe_payment_link_operations` and `stripe_payment_link_deliveries`
tables. The delivery table provides durable final replies, while the operation
table and legacy currency settings remain until the old payment-link workflow
contract is retired.

Worker startup preflights the official MCP tool contract and the legacy
Product, Price, and Payment Link read contract. The agent can only perform
operations allowed by both Stripe MCP and the restricted key.

## Local verification

```bash
npm run check:stripe-payment-links-agent
npm test --workspace @cirqle/stripe-payment-links-agent
npm run build:stripe-payment-links-agent
```

No unit test calls PostgreSQL, Telegram, Temporal, GBrain, Stripe MCP, or the
Stripe API. Run operator evaluations in Stripe test mode before provisioning a
live restricted key, especially for write and destructive workflows.

## Production deployment

`.github/workflows/deploy-stripe-payment-links-agent.yml` builds a dedicated
release, provisions both environment files, installs both systemd units,
starts the worker before ingress, checks their health markers, and rolls both
services back atomically on failure. The release is isolated under
`/opt/cirqle-agents/stripe-payment-links`.

Provision the workflow's `STRIPE_PAYMENT_LINKS_*` production variables and
secrets, complete the test-mode evaluations, then set
`STRIPE_PAYMENT_LINKS_DEPLOY_ENABLED=true`. The flag is intentionally disabled
until the Telegram bot, restricted Stripe key, and PostgreSQL database are
ready.

The production workflow reads the shared `MCP_ACCESS_REGISTRY_DATABASE_URL`
secret and publishes the Stripe MCP server on loopback port `8798` by default.
The reverse-proxy route and the matching URL in the Entities catalog are owned
by the deployment environment, not by this process.
