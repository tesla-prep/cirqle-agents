# CRM Update Agent systemd runbook

Deploy and verify the Learning Center HubSpot capability before CRM Update Agent. Approved-agent outcomes continue to use its exact `record_hubspot_conversation_outcome` contract. Telegram conversations use the official HubSpot MCP and require a separate HubSpot MCP Auth App plus one user authorization.

## Files

```text
/opt/cirqle-agents/crm-current/
/opt/cirqle-agents/shared/crm-agent.env
/opt/cirqle-agents/shared/crm-agent/hubspot-oauth-tokens.json
/etc/systemd/system/cirqle-crm-agent.service
```

The environment file must be owned by the runtime user with mode `0600`. It contains the model token, Telegram token, both outbound MCP client secrets, and one secret for each approved upstream agent. The OAuth token file and its parent directory must be owned by `andrey` with modes `0600` and `0700`. Publish the loopback inbound MCP port through the approved HTTPS reverse proxy; do not expose it directly.

## Official HubSpot authorization

1. In HubSpot, open **Development → MCP Auth Apps**, create `CIRQLE CRM Agent`, and set redirect URL `http://localhost:8765/oauth/callback`. MCP Auth Apps do not define scopes manually: install it as a dedicated HubSpot user and grant the permissions presented by HubSpot; that user's native permissions determine the accessible CRM data.
2. Set the `CRM_AGENT_HUBSPOT_REMOTE_*` variables from `.env.example` on a trusted workstation. Set `CRM_AGENT_HUBSPOT_REMOTE_TOKEN_FILE` to an absolute path outside the repository.
3. Run `npm run hubspot:authorize --workspace @cirqle/crm-agent`, open the printed HubSpot URL, and approve the app. The command writes the token response with mode `0600` and never prints it.
4. Transfer that file to `/opt/cirqle-agents/shared/crm-agent/hubspot-oauth-tokens.json`, set owner `andrey:andrey`, and retain mode `0600`. Never place it in Git or a release archive.

The service persists every refreshed token response atomically at that path. Re-run authorization when HubSpot access is revoked or the refresh token is no longer valid. Accounts with HubSpot Sensitive Data enabled may not expose activities such as tasks through the official MCP.

## Unit

```ini
[Unit]
Description=CIRQLE CRM Update Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=andrey
WorkingDirectory=/opt/cirqle-agents/crm-current
EnvironmentFile=/opt/cirqle-agents/shared/crm-agent.env
ExecStartPre=/usr/bin/npm run config:check --workspace @cirqle/crm-agent
ExecStart=/usr/bin/npm run start --workspace @cirqle/crm-agent
Restart=on-failure
RestartSec=5
TimeoutStopSec=45
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

## Rollout

The `Deploy Cirqle Agents` workflow packages CRM Update Agent and Invoice Agent into one release archive. Invoice uses `/opt/cirqle-agents/current`; CRM uses `/opt/cirqle-agents/crm-current`. A failed Invoice startup restores the entire previous release. A failed CRM startup restores only the previous CRM link and environment, preserving the healthy Invoice release and its refreshed model token.

1. Build and start the Learning Center HubSpot capability with the CRM-agent client disabled from external traffic.
2. Verify OAuth metadata, token issuance, one-tool MCP discovery, and a non-mutating `review_required` call.
3. Complete official HubSpot authorization and install the token file before deploying CRM Update Agent.
4. Build CRM Update Agent, run its configuration check, and start the unit. Both outbound MCP preflights must succeed before the inbound listener and Telegram polling start.
5. Verify the startup log reports a non-zero `officialToolCount`. From Telegram, run one read-only request and one controlled standalone task creation. Verify the result in HubSpot.
6. Verify CRM Agent OAuth discovery and token issuance for one approved test client, then discover exactly `record_conversation_outcome` and run the existing controlled contact-update scenario.

## Rollback

Stop `cirqle-crm-agent.service` to stop Telegram and agent-to-agent intake. Rotate or remove an approved-agent secret to revoke that source; restart clears all in-memory inbound access tokens. Revoke the MCP Auth App or dedicated HubSpot user's access to stop official MCP access, and remove the server token file only after the service is stopped. Stop the Learning Center capability only after CRM Agent is stopped. Do not retry a request with an unknown external outcome until HubSpot is checked manually.
