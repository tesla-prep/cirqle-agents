# Invoice Agent systemd runbook

This runbook describes the target deployment and verification order. The
production workflow uses the same unit files and is started separately; reading
this runbook or merging the PR does not start the workflow.

## Files

```text
/opt/cirqle-agents/current/                         release checkout
/opt/cirqle-agents/shared/invoice-ingress.env       Telegram ingress secrets
/opt/cirqle-agents/shared/invoice-mcp.env           MCP ingress secrets
/opt/cirqle-agents/shared/invoice-worker.env        Worker-only secrets
/etc/systemd/system/cirqle-invoice-agent.service
/etc/systemd/system/cirqle-invoice-mcp.service
/etc/systemd/system/cirqle-invoice-worker.service
/run/cirqle-invoice-worker/healthy
```

Every environment file must be owned by the runtime user and have mode `0600`.
No ingress environment may contain model, invoice-analysis MCP, or
payment-draft MCP credentials. The user may name Revolut, Mercury, or Wise in
the initial invoice message or attachment caption. If omitted, ingress accepts
a later free-form bank reply after analysis; the Worker creates the selected
reviewable object automatically only after that durable binding exists.

The Worker payment-draft MCP client must exact-allowlist only:

- `create_revolut_invoice_payment_draft`
- `create_mercury_invoice_payment_draft`
- `create_wise_invoice_payment_draft`

Mercury creates a request that remains `pendingApproval`; its token owner must
not be the human approver. Wise creates a transfer that remains unfunded. The
Worker has no Mercury immediate-send/approval endpoint and no Wise funding
endpoint.

## Ingress unit

```ini
[Unit]
Description=CIRQLE Invoice Temporal Telegram ingress
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=andrey
WorkingDirectory=/opt/cirqle-agents/current
EnvironmentFile=/opt/cirqle-agents/shared/invoice-ingress.env
ExecStart=/usr/bin/node code/invoice-agent/dist/main.js
Restart=on-failure
RestartSec=5
TimeoutStopSec=45
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

## MCP ingress unit

The MCP ingress is a second entry into the same runs. It is not wired into
`deploy/cirqle-agents/deploy.sh`, so a release never starts it implicitly:
install it by hand once its environment file and OAuth client exist.

```ini
[Unit]
Description=CIRQLE Invoice MCP ingress
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=andrey
WorkingDirectory=/opt/cirqle-agents/current
EnvironmentFile=/opt/cirqle-agents/shared/invoice-mcp.env
ExecStart=/usr/bin/node code/invoice-agent/dist/mcp-main.js
Restart=on-failure
RestartSec=5
TimeoutStopSec=45
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

It binds `127.0.0.1` by default and speaks plain HTTP, so it must sit behind
the same TLS terminator as GBrain and never be exposed directly. Each entry in
`MCP_INGRESS_ACTOR_TOKENS` is a bearer credential that grants one caller the
ability to create payment drafts; rotate an entry by editing the file and
restarting the unit, which invalidates the old token immediately.

The legacy `/mcp` route continues to use those static tokens during migration.
The versioned `/v1/jeff/*` routes on the same unit use GBrain-issued OAuth
client-credentials tokens instead. Configure the MCP environment file with:

```text
JEFF_API_ENABLED=false
JEFF_OAUTH_CLIENT_IDS=gbrain_cl_<Jeff caller ID>
INVOICE_STATUS_REPORTER_OAUTH_CLIENT_IDS=gbrain_cl_<read-only reporter ID>
JEFF_MAX_ATTACHMENT_BYTES=10485760
```

The Jeff caller, status reporter, and `GBRAIN_MCP_INGRESS_CLIENT_ID` must be
different OAuth identities. Keep `JEFF_API_ENABLED=false` until GBrain target
routes, the callback registration, and the separate Invoice Email Service are
ready. Enabling or disabling this flag does not rename or remove any legacy MCP
operation and does not delete submissions, tracked drafts, or callback events.

Set `MCP_INGRESS_ACCESS_REGISTRY_DATABASE_URL` to the Learning Center PostgreSQL
URL to accept employee tokens issued in Entities. The registry grants only the
existing draft workflow and does not add payment execution. Employee lookup is
performed on every request and fails closed on a database outage; configured
actors continue to work. An outage emits the rate-limited
`employee_mcp_registry_lookup_failed` event without tokens or connection
details. Deleting an employee's `invoice` grant revokes it without restarting
this service.

## Worker unit

```ini
[Unit]
Description=CIRQLE Invoice Temporal Worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=andrey
WorkingDirectory=/opt/cirqle-agents/current
EnvironmentFile=/opt/cirqle-agents/shared/invoice-worker.env
RuntimeDirectory=cirqle-invoice-worker
RuntimeDirectoryMode=0700
ExecStart=/usr/bin/node code/invoice-agent/dist/worker-main.js
Restart=on-failure
RestartSec=5
TimeoutStopSec=90
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

## Install a release without enabling traffic

After preparing the release checkout and environment files:

```sh
cd /opt/cirqle-agents/current
npm ci
npm run build --workspace @cirqle/invoice-agent
sudo systemctl daemon-reload
sudo systemctl enable cirqle-invoice-worker.service
sudo systemctl start cirqle-invoice-worker.service
sudo systemctl status --no-pager cirqle-invoice-worker.service
sudo test -s /run/cirqle-invoice-worker/healthy
```

Do not start the ingress at this stage. First verify the Worker preflight, the
absence of invoice payloads in logs, and polling of the correct task queue.
The future rollout order is LC Brain migration/code first and this Worker
second. Confirm credentials, source-resource allowlists, and
separation-of-duties policy before enabling ingress traffic.

## Enable ingress

Only after staging acceptance:

```sh
sudo systemctl enable cirqle-invoice-agent.service
sudo systemctl start cirqle-invoice-agent.service
sudo systemctl status --no-pager cirqle-invoice-agent.service
```

## Fail-closed rollback

```sh
sudo systemctl stop cirqle-invoice-agent.service
sudo systemctl status --no-pager cirqle-invoice-worker.service
```

Keep the Worker running while any Workflow is in `creating_draft` or an unknown
side effect is awaiting resolution. To stop all new payment-draft objects,
revoke the OAuth client configured as
`PAYMENT_DRAFT_MCP_CLIENT_ID`. Never retry an `outcome_unknown` provider write
before manual read-back reconciliation.

To roll back only employee access, delete the grants in Learning Center or
unset `MCP_INGRESS_ACCESS_REGISTRY_DATABASE_URL` and restart the MCP ingress.
This leaves the deployment-configured actors and in-flight workflows unchanged.
