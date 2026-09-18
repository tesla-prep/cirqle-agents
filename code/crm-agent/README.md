# CRM Update Agent

CRM Update Agent accepts completed sales or support outcomes from approved agents over MCP, conversational HubSpot requests from approved MCP callers, and Telegram conversations from the configured review group or allowlisted private users. The surfaces have separate agents and separate HubSpot capabilities.

## Surfaces

- Agent-to-agent: stateless streamable HTTP MCP tool `record_conversation_outcome` under scope `crm.update`. Every approved source has a separate client identity and its own token.
- Caller-to-agent: MCP tool `ask_crm` under scope `crm.converse`, reaching the same official HubSpot capability the Telegram surface uses. Reachable with the same configured token mechanism. One call is one durable turn: there is no server-side session, the caller supplies prior turns in `conversation`, and repeating a `requestId` replays the first answer instead of acting twice.
- Telegram: text-only replies to the bot and explicit bot mentions from any human in `CRM_AGENT_TELEGRAM_CHAT_ID`, plus private messages from `CRM_AGENT_TELEGRAM_ALLOWED_USER_IDS`. The configured group is the only proposal review chat. The model decides whether to answer naturally, ask for missing information, or call one or more tools from the official HubSpot MCP. Non-terminal replies are retained in a Temporal workflow per chat for the configured TTL.
- Approved-agent HubSpot path: outbound Learning Center MCP uses a dedicated client identity, scope `hubspot.crm.update`, and an exact one-tool allowlist. Startup fails closed when the remote contract drifts.
- Conversational HubSpot path: Telegram and `crm.converse` use user-delegated OAuth 2.1 with PKCE against outbound `https://mcp.hubspot.com`. The canonical conversational agent receives every official tool exposed to the authenticated HubSpot account, including write tools. Autonomous proposal analysis remains read-only, and approved GBrain proposals continue through the audited HubSpot REST mutation gateway.

## Authentication

Telegram group membership is the review-chat authorization boundary: every
human whose message or callback originates in `CRM_AGENT_TELEGRAM_CHAT_ID` can
review proposals or make conversational HubSpot requests. In private chats,
the sender must remain in `CRM_AGENT_TELEGRAM_ALLOWED_USER_IDS`. Other groups,
channels, and private users are denied. Telegram Group Privacy Mode must be off
so explicit `@crm_update_cirqle_bot` mentions are delivered reliably. The
application ignores ordinary group discussion before starting a workflow and
only processes replies to its own messages, explicit mentions, proposal inline
actions, and the exact batch commands `/approve_all` and `/reject_all`. Similar
natural-language phrases are ordinary conversation and never trigger a batch
decision. The commands process all current unresolved proposals mapped to the
review chat across all scan batches; only the latest version in each proposal
lineage is current. Guest Chat Mode may remain enabled for guest invocations.

`CRM_AGENT_BEARER_CLIENTS` names one token per caller, with the scopes that token carries. Lookup is by SHA-256 digest, so the token itself is never held in memory or compared byte by byte.

`CRM_AGENT_ACCESS_REGISTRY_DATABASE_URL` optionally enables employee tokens
issued from Learning Center Entities. The shared employee credential is joined
to the current `entity_mcp_access` grant and receives only `crm.converse`;
removing that grant revokes CRM access without a restart. Registry failure
denies employee tokens while the deployment-configured
machine clients above remain available.

The server used to run its own `client_credentials` authorization server. It was removed because no caller could use it: Claude Code and its peers refuse an OAuth MCP server that does not offer dynamic client registration, and this one cannot offer it safely — registration is unauthenticated by design and there is no consent step behind it, in front of a capability that writes to CRM. The remaining callers are machine agents on the same host, for which a configured token is equivalent to a configured client secret.

A configured token never expires; it is revoked by removing its item and restarting. Serving the agent under a path rather than its own hostname is possible precisely because there are no authorization-server endpoints left to advertise at a host root.

The reconciliation worker uses its own read-only GBrain OAuth client rather than the invoice agent's client. Its source grant is limited to the legacy default source, CRM, shared company material, and the Sales communication group (sales and event chats, parent calls, performance marketing, and the two public sales mailboxes). The production deployment reads this identity from `CRM_AGENT_GBRAIN_MCP_CLIENT_ID` and `CRM_AGENT_GBRAIN_MCP_CLIENT_SECRET`.

## Scopes

A token carries only the scopes its client is configured for, and each request builds an MCP server holding only the tools those scopes grant. A tool the caller cannot use is never listed, so a calling model does not plan around a capability it does not have. Asking for a scope the client does not hold is `invalid_scope` rather than a silent narrowing.

`crm.converse` is a much larger grant than `crm.update`: it can use every official HubSpot tool exposed to the authenticated account, including writes. Issue it to people, not to the sales and support agents, which need `crm.update` only.

Splitting `crm.converse` further, so that one caller reads and another writes, is not implemented. It would require distinct scopes plus a matching policy for exposing the official HubSpot tools available at runtime.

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

The model can use up to 50 sequential turns within a ten-minute run. Individual MCP requests keep their own two-minute timeout. HubSpot questions that need discovery before the answer — pipelines, then stages, then deals — spend several turns on shape before they spend any on the result, so the budget is sized for that walk rather than for a single lookup.

Separate chats and separate MCP requests have no application-level concurrency cap; Temporal admits them independently and queues work when runtime capacity is occupied. One chat still processes one turn at a time to preserve conversational order, and a repeated `requestId` still replays rather than running twice.

Ingress serves Telegram and inbound MCP, then submits work to Temporal. A separate CRM worker owns model and HubSpot MCP connections. Approved outcomes use bounded activity retries under their stable outcome identity. Interactive turns are not automatically retried because an official HubSpot write may have completed before an activity lost its result.

`review_required` means the capability performed no contact or task mutation. A task is created or updated only when owner, channel, and time are all present.

The official MCP tool set is determined by HubSpot and by the authenticated user's permissions and app installation scopes. New or removed official tools take effect on the next service start without a code change.

Deployment and rollback order are documented in [the systemd runbook](docs/systemd-runbook.md).
