# CRM Update Agent

CRM Update Agent accepts completed sales or support outcomes from approved agents over MCP and direct text requests from allowlisted Telegram users. It invokes one high-level Learning Center capability, `record_hubspot_conversation_outcome`, and returns only the observed `created`, `updated`, or `review_required` result.

The model never receives raw HubSpot search, create, update, delete, merge, bulk, or administration tools. The capability performs deterministic identity resolution, contact-property allowlisting, mutation, and optional idempotent follow-up task handling.

## Surfaces

- Agent-to-agent: stateless streamable HTTP MCP tool `record_conversation_outcome`, OAuth `client_credentials`, exact resource binding, and scope `crm.update`. Every approved source has a separate client identity.
- Telegram: text-only messages from `CRM_AGENT_TELEGRAM_ALLOWED_USER_IDS`. The model decides whether to answer naturally, ask for missing information, or call the existing contact/task outcome tool. Non-terminal replies are retained per chat for the configured TTL.
- HubSpot: outbound MCP uses a dedicated client identity, scope `hubspot.crm.update`, and an exact one-tool allowlist. Startup fails closed when the remote contract drifts.

## Local checks

```sh
npm install
npm run check:crm-agent
npm run build:crm-agent
npm run config:check --workspace @cirqle/crm-agent
```

Use `code/crm-agent/.env.example` as the deployment configuration reference. Variables ending in `_ENV` name the environment variable that owns the actual secret. Configuration validation resolves those references without printing their values.

## Result behavior

Approved-agent calls never return model prose. A completed call returns the structured HubSpot capability evidence; absence of tool evidence fails the run. Telegram accepts bounded natural-language prose when no HubSpot result was observed, retains that exchange for the next turn, and requires no commands or internal response markers.

`review_required` means the capability performed no contact or task mutation. A task is created or updated only when owner, channel, and time are all present.

Autonomous CRM actions remain limited to the existing high-level contact update and optional follow-up task capability. The model has no raw HubSpot tools and cannot access companies, deals, tickets, products, deletion, merge, or bulk operations.

Deployment and rollback order are documented in [the systemd runbook](docs/systemd-runbook.md).
