# CRM Update Agent

CRM Update Agent accepts completed sales or support outcomes from approved agents over MCP and direct text requests from allowlisted Telegram users. It invokes one high-level Learning Center capability, `record_hubspot_conversation_outcome`, and returns only the observed `created`, `updated`, or `review_required` result.

The model never receives raw HubSpot search, create, update, delete, merge, bulk, or administration tools. The capability performs deterministic identity resolution, contact-property allowlisting, mutation, and optional idempotent follow-up task handling.

## Surfaces

- Agent-to-agent: stateless streamable HTTP MCP tool `record_conversation_outcome`, OAuth `client_credentials`, exact resource binding, and scope `crm.update`. Every approved source has a separate client identity.
- Telegram: text-only messages from `CRM_AGENT_TELEGRAM_ALLOWED_USER_IDS`. Bounded conversational replies and one concise clarification question can be retained per chat for the configured TTL.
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

Approved-agent calls never return model prose. A completed call returns the structured HubSpot capability evidence; absence of tool evidence fails the run. Telegram accepts bounded prose only when it starts with the internal `CHAT:` marker for conversation or the `CLARIFY:` marker for a single question, and no HubSpot tool was called. The marker is removed before sending the response to Telegram.

`review_required` means the capability performed no contact or task mutation. A task is created or updated only when owner, channel, and time are all present.

Deployment and rollback order are documented in [the systemd runbook](docs/systemd-runbook.md).
