# CRM Update Agent systemd runbook

Deploy and verify the Learning Center HubSpot capability before CRM Update Agent. Approved-agent outcomes continue to use its exact `record_hubspot_conversation_outcome` contract. Telegram conversations use the official HubSpot MCP and require a separate HubSpot MCP Auth App plus one user authorization.

## Files

```text
/opt/cirqle-agents/crm-current/
/opt/cirqle-agents/shared/crm-agent.env
/opt/cirqle-agents/shared/crm-agent/hubspot-oauth-tokens.json
/etc/systemd/system/cirqle-crm-agent.service
/etc/systemd/system/cirqle-crm-worker.service
```

The environment file must be owned by the runtime user with mode `0600`. It contains the model token, Telegram token, both outbound MCP client secrets, and one secret for each approved upstream agent. Set `CRM_AGENT_ACCESS_REGISTRY_DATABASE_URL` to the Learning Center PostgreSQL URL when employee credentials from Entities are enabled. A database outage fails employee authentication closed but does not disable configured machine tokens; it emits the rate-limited `employee_mcp_registry_lookup_failed` event without tokens or connection details. The OAuth token file and its parent directory must be owned by `andrey` with modes `0600` and `0700`. Publish the loopback inbound MCP port through the approved HTTPS reverse proxy; do not expose it directly.

## Official HubSpot authorization

1. In HubSpot, open **Development → MCP Auth Apps**, create `CIRQLE CRM Agent`, and set redirect URL `http://localhost:8765/oauth/callback`. MCP Auth Apps do not define scopes manually: install it as a dedicated HubSpot user and grant the permissions presented by HubSpot; that user's native permissions determine the accessible CRM data.
2. Set the `CRM_AGENT_HUBSPOT_REMOTE_*` variables from `.env.example` on a trusted workstation. Set `CRM_AGENT_HUBSPOT_REMOTE_TOKEN_FILE` to an absolute path outside the repository.
3. Run `npm run hubspot:authorize --workspace @cirqle/crm-agent`, open the printed HubSpot URL, and approve the app. The command writes the token response with mode `0600` and never prints it.
4. Transfer that file to `/opt/cirqle-agents/shared/crm-agent/hubspot-oauth-tokens.json`, set owner `andrey:andrey`, and retain mode `0600`. Never place it in Git or a release archive.

The CRM worker persists every refreshed token response atomically at that path. Re-run authorization when HubSpot access is revoked or the refresh token is no longer valid. Accounts with HubSpot Sensitive Data enabled may not expose activities such as tasks through the official MCP.

## Services

`cirqle-crm-worker.service` connects to Temporal, verifies both HubSpot MCP connections, owns model execution, and writes `/run/cirqle-crm-worker/healthy`. Inside that one process, the interactive worker polls `TEMPORAL_CRM_TASK_QUEUE` while an activity-only worker polls `TEMPORAL_CRM_RECONCILIATION_TASK_QUEUE` with two execution slots. The workflow starts at most one model-backed proposal build, leaving the other slot available for discovery or publication. Slow five-minute scans therefore cannot consume Telegram or MCP activity capacity. It is the only CRM process with write access to the persistent HubSpot OAuth token directory.

Each successful discovery scan stores immutable GBrain revisions in the Temporal workflow backlog before advancing its checkpoint. The backlog drains one revision at a time; three exhausted proposal-builder attempts quarantine only that revision, and publication failures are not retried automatically because a Telegram batch may have been partially sent. Query `crmReconciliationState` for `pendingDeltaCount`, `processedDeltaCount`, `failedDeltaCount`, and `recentDeltaFailures` when checking backlog health.

`cirqle-crm-agent.service` connects to Temporal, serves inbound MCP, and polls Telegram. It starts after the worker and does not open model or HubSpot connections.

## Rollout

The `Deploy Cirqle Agents` workflow packages CRM Update Agent and Invoice Agent into one release archive. Invoice uses `/opt/cirqle-agents/current`; CRM uses `/opt/cirqle-agents/crm-current`. A failed Invoice startup restores the entire previous release. A failed CRM startup restores only the previous CRM link and environment, preserving the healthy Invoice release and its refreshed model token.

After a successful deployment and its health checks, the deploy script keeps only releases referenced by `current` and `crm-current`. Older release directories are removed. A failed deployment can still restore the release that was active when it started; returning to an older version after a successful deployment requires rebuilding and redeploying a compatible Git commit. Persistent configuration and CRM OAuth state remain under `shared`, outside release directories.

The release that removes the legacy direct-request interpreter is not replay-compatible with conversational workflows started by an older CRM worker. When the previous release contains that interpreter, the deployment script stops CRM ingress and terminates every running `crmTelegramConversationWorkflow` and `crmMcpConversationWorkflow` before switching the CRM release. It never terminates `crmReconciliationWorkflow`; proposal reconciliation remains compatible and continues from its existing checkpoint. Later releases skip this one-time migration automatically.

1. Build and start the Learning Center HubSpot capability with the CRM-agent client disabled from external traffic.
2. Verify OAuth metadata, token issuance, one-tool MCP discovery, and a non-mutating `review_required` call.
3. Complete official HubSpot authorization and install the token file before deploying CRM Update Agent.
4. Build CRM Update Agent and run configuration checks for `ingress` and `worker`. Start the worker and require `crm_worker_started` to report both the interactive and reconciliation task queues, plus its health file, before starting ingress.
5. Verify the worker startup log reports a non-zero `officialToolCount` and ingress reports `crm_agent_started`. Confirm the reconciliation checkpoint continues advancing while `pendingDeltaCount` drains independently. From Telegram, run one read-only request and one controlled standalone task creation. Verify the result in HubSpot.
6. Verify CRM Agent OAuth discovery and token issuance for one approved test client, then discover exactly `record_conversation_outcome` and run the existing controlled contact-update scenario.

## Rollback

Delete employee CRM grants in Learning Center to revoke those tokens immediately,
or unset `CRM_AGENT_ACCESS_REGISTRY_DATABASE_URL` and restart ingress to disable
all employee tokens while retaining configured machine clients. Stop
`cirqle-crm-agent.service` to stop Telegram and agent-to-agent intake, then stop
`cirqle-crm-worker.service` to stop queued CRM execution. Rotate or remove an
approved-agent secret to revoke that source; restart clears all in-memory
inbound access tokens. Revoke the MCP Auth App or dedicated HubSpot user's
access to stop official MCP access, and remove the server token file only after
the worker is stopped. Stop the Learning Center capability only after both CRM
services are stopped. Once reconciliation has recorded the activity-queue or
durable-backlog patch marker, roll back only to a compatibility build that
retains both patch branches and backlog fields; code predating these migrations
cannot safely replay the running workflow. Do not retry an interactive request with an unknown
external outcome until HubSpot is checked manually.
