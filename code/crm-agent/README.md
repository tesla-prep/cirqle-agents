# CRM Update Agent

CRM Update Agent accepts completed sales or support outcomes from approved agents over MCP, conversational HubSpot requests from approved MCP callers, and direct conversations from allowlisted Telegram users. The surfaces have separate agents and separate HubSpot capabilities.

## Surfaces

- Agent-to-agent: stateless streamable HTTP MCP tool `record_conversation_outcome`, OAuth `client_credentials`, exact resource binding, and scope `crm.update`. Every approved source has a separate client identity.
- Caller-to-agent: MCP tool `ask_crm` under scope `crm.converse`, reaching the same official HubSpot capability the Telegram surface uses. Reachable with a configured bearer token as well as `client_credentials`, because MCP clients driven by a person do not run the exchange. One call is one durable turn: there is no server-side session, the caller supplies prior turns in `conversation`, and repeating a `requestId` replays the first answer instead of acting twice.
- Telegram: text-only messages from `CRM_AGENT_TELEGRAM_ALLOWED_USER_IDS`. The model decides whether to answer naturally, ask for missing information, or call one or more tools from the official HubSpot MCP. Non-terminal replies are retained in a Temporal workflow per chat for the configured TTL.
- Approved-agent HubSpot path: outbound Learning Center MCP uses a dedicated client identity, scope `hubspot.crm.update`, and an exact one-tool allowlist. Startup fails closed when the remote contract drifts.
- Telegram HubSpot path: outbound `https://mcp.hubspot.com` uses user-delegated OAuth 2.1 with PKCE. Every tool dynamically returned for the authenticated HubSpot user is available; the application applies no tool-name allowlist.

## Authentication

Two doors, one identity. `client_credentials` mints a short-lived token and suits machine callers such as the sales and support agents. `CRM_AGENT_BEARER_CLIENTS` names long-lived tokens for MCP clients driven by a person: Claude Code and its peers require dynamic client registration before they will run an OAuth flow, and this server does not offer it, so a configured token is the only door they can use. Both produce the same `AuthInfo` with the same scopes, and nothing below the verifier knows which was used.

A configured token never expires and is revoked by removing it and restarting, so prefer `client_credentials` wherever the caller can perform the exchange. Only the SHA-256 digest of a configured token is held in memory.

## Scopes

A token carries only the scopes its client is configured for, and each request builds an MCP server holding only the tools those scopes grant. A tool the caller cannot use is never listed, so a calling model does not plan around a capability it does not have. Asking for a scope the client does not hold is `invalid_scope` rather than a silent narrowing.

`crm.converse` is a much larger grant than `crm.update`: it reaches every official HubSpot tool the authenticated account exposes, including writes. Issue it to people, not to the sales and support agents, which need `crm.update` only.

Splitting `crm.converse` further, so that one caller reads and another writes, is not implemented. It needs a per-tier allowlist over the official HubSpot tool names, and those names are only known at runtime from the authenticated account. Nothing holds `crm.converse` yet, so adding tiers stays cheap until the first credential is issued.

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
