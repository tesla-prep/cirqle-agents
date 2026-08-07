# CRM Update Agent systemd runbook

Deploy and verify the Learning Center HubSpot capability before CRM Update Agent. The capability must expose exactly `record_hubspot_conversation_outcome` and accept the CRM-agent client with scope `hubspot.crm.update`.

## Files

```text
/opt/cirqle-agents/crm-current/
/opt/cirqle-agents/shared/crm-agent.env
/etc/systemd/system/cirqle-crm-agent.service
```

The environment file must be owned by the runtime user with mode `0600`. It contains the model token, Telegram token, outbound HubSpot capability secret, and one secret for each approved upstream agent. Publish the loopback MCP port through the approved HTTPS reverse proxy; do not expose it directly.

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
3. Build CRM Update Agent, run its configuration check, and start the unit. Startup preflight must succeed before the MCP listener and Telegram polling start.
4. Verify CRM Agent OAuth discovery and token issuance for one approved test client, then discover exactly `record_conversation_outcome`.
5. Run controlled contact update and follow-up scenarios before enabling remaining upstream clients.

## Rollback

Stop `cirqle-crm-agent.service` to stop Telegram and agent-to-agent intake. Rotate or remove an approved-agent secret to revoke that source; restart clears all in-memory access tokens. Stop the Learning Center capability only after CRM Agent is stopped. Do not retry a request with an unknown external outcome until HubSpot is checked manually.
