# Invoice Agent systemd runbook

Runbook описывает целевое развёртывание и порядок проверок. Production workflow
использует те же unit-файлы и запускается отдельно; чтение runbook или merge PR
сами по себе не являются ручной командой запуска workflow.

## Файлы

```text
/opt/cirqle-agents/current/                         release checkout
/opt/cirqle-agents/shared/invoice-ingress.env       ingress-only secrets
/opt/cirqle-agents/shared/invoice-worker.env        Worker-only secrets
/etc/systemd/system/cirqle-invoice-agent.service
/etc/systemd/system/cirqle-invoice-worker.service
/run/cirqle-invoice-worker/healthy
```

Оба env-файла должны принадлежать runtime user и иметь mode `0600`. Ingress env
не содержит model, `invoice_analysis` или `revolut_draft` credentials.

## Unit ingress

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

## Unit Worker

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

## Установка релиза без включения трафика

После подготовки release checkout и env-файлов:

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

Ingress на этом шаге не запускается. Сначала проверяются Worker preflight,
отсутствие invoice payload в логах и polling правильной task queue.

## Переключение ingress

Только после staging acceptance и завершения старых in-memory сессий:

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

Worker не останавливается, пока есть Workflow в `creating_draft` или ожидается
разрешение неизвестного side effect. Старый прямой draft path не включается.
