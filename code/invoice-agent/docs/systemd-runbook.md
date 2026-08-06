# Invoice Agent systemd runbook

This runbook describes the target deployment and verification order. The
production workflow uses the same unit files and is started separately; reading
this runbook or merging the PR does not start the workflow.

## Files

```text
/opt/cirqle-agents/current/                         release checkout
/opt/cirqle-agents/shared/invoice-ingress.env       ingress-only secrets
/opt/cirqle-agents/shared/invoice-worker.env        Worker-only secrets
/etc/systemd/system/cirqle-invoice-agent.service
/etc/systemd/system/cirqle-invoice-worker.service
/run/cirqle-invoice-worker/healthy
```

Both environment files must be owned by the runtime user and have mode `0600`.
The ingress environment must not contain model, invoice-analysis MCP, or
payment-draft MCP credentials. It contains only the three non-secret
`PAYMENT_DRAFT_*_ENABLED` flags used to reject disabled providers before an
approval is persisted.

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
second. Provider flags remain `false` until credentials, source-resource
allowlists, and separation-of-duties policy are reviewed.

## Enable ingress

Only after staging acceptance and the completion of old in-memory sessions:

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
side effect is awaiting resolution. Do not re-enable the old direct draft path.
Disable only the affected `PAYMENT_DRAFT_*_ENABLED` flag when the other provider
paths are healthy. Never retry an `outcome_unknown` provider write before manual
read-back reconciliation.
