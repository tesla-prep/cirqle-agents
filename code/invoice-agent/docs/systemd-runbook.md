# Invoice Agent systemd runbook

Production состоит из двух процессов:

```text
/opt/cirqle-agents/shared/invoice-ingress.env
/opt/cirqle-agents/shared/invoice-worker.env
/etc/systemd/system/cirqle-invoice-agent.service
/etc/systemd/system/cirqle-invoice-worker.service
/run/cirqle-invoice-worker/healthy
```

Environment files принадлежат runtime user и имеют mode `0600`. Ingress env
содержит DSN общего employee MCP access registry, но не содержит model или
provider credentials. Worker payment-draft client разрешает только три
`create_*_invoice_payment_draft` операции.

## Проверка release

```sh
cd /opt/cirqle-agents/current
npm ci --omit=dev --ignore-scripts
node --env-file=/opt/cirqle-agents/shared/invoice-ingress.env \
  code/invoice-agent/dist/config-check.js ingress
node --env-file=/opt/cirqle-agents/shared/invoice-worker.env \
  code/invoice-agent/dist/config-check.js worker
```

## Порядок запуска

Сначала запускается Worker и проходит preflight, затем общий Telegram + MCP
ingress. MCP слушает `127.0.0.1:8790/mcp` внутри
`cirqle-invoice-agent.service`:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now cirqle-invoice-worker.service
sudo test -s /run/cirqle-invoice-worker/healthy
sudo systemctl enable --now cirqle-invoice-agent.service
sudo systemctl status --no-pager cirqle-invoice-worker.service
sudo systemctl status --no-pager cirqle-invoice-agent.service
```

Deploy script также окончательно останавливает и удаляет прежний отдельный
`cirqle-invoice-mcp.service` и его `invoice-mcp.env`; employee MCP остаётся
доступен из основного ingress service.

## Fail-closed rollback

```sh
sudo systemctl stop cirqle-invoice-agent.service
sudo systemctl status --no-pager cirqle-invoice-worker.service
```

Worker оставляют работающим, пока provider mutation не получил достоверный
результат. Чтобы остановить создание новых drafts, отзывают OAuth client из
`PAYMENT_DRAFT_MCP_CLIENT_ID`. `outcome_unknown` нельзя повторять до ручной
проверки банка.
