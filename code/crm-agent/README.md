# CRM Update Agent

CRM Update Agent accepts completed sales or support outcomes from approved agents over MCP and direct conversations from allowlisted Telegram users. The two surfaces have separate agents and separate HubSpot capabilities.

## Surfaces

- Agent-to-agent: stateless streamable HTTP MCP tool `record_conversation_outcome`, OAuth `client_credentials`, exact resource binding, and scope `crm.update`. Every approved source has a separate client identity.
- Telegram: text-only messages from `CRM_AGENT_TELEGRAM_ALLOWED_USER_IDS`. The model decides whether to answer naturally, ask for missing information, or call one or more tools from the official HubSpot MCP. Non-terminal replies are retained in a Temporal workflow per chat for the configured TTL.
- Approved-agent HubSpot path: outbound Learning Center MCP uses a dedicated client identity, scope `hubspot.crm.update`, and an exact one-tool allowlist. Startup fails closed when the remote contract drifts.
- Telegram HubSpot path: outbound `https://mcp.hubspot.com` uses user-delegated OAuth 2.1 with PKCE. Every tool dynamically returned for the authenticated HubSpot user is available; the application applies no tool-name allowlist.

## Local checks

```sh
npm install
npm run check:crm-agent
npm run build:crm-agent
npm run config:check --workspace @cirqle/crm-agent
node code/crm-agent/dist/config-check.js worker
```

Use `code/crm-agent/.env.example` as the deployment configuration reference. Variables ending in `_ENV` name the environment variable that owns the actual secret. Configuration validation resolves those references without printing their values.

## Result behavior

Approved-agent calls never return model prose. A completed call returns the structured Learning Center capability evidence; absence of tool evidence fails the run. Telegram runs can observe and chain official HubSpot tool results before producing bounded natural language, retain the exchange durably for the next turn, and require no commands or internal response markers.

Ingress serves Telegram and inbound MCP, then submits work to Temporal. A separate CRM worker owns model and HubSpot MCP connections. Approved outcomes use bounded activity retries under their stable outcome identity. Interactive turns are not automatically retried because an official HubSpot write may have completed before an activity lost its result.

`review_required` means the capability performed no contact or task mutation. A task is created or updated only when owner, channel, and time are all present.

The official MCP tool set is determined by HubSpot and by the authenticated user's permissions and app installation scopes. New or removed official tools take effect on the next service start without a code change.

Deployment and rollback order are documented in [the systemd runbook](docs/systemd-runbook.md).
