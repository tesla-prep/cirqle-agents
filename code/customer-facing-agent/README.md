# Customer-facing agents: Reception foundation

Этот workspace реализует общую durable-основу трёх customer-facing агентов и
первый из трёх консолидированных work orders — Reception Agent. Respond.io
остаётся единой рабочей поверхностью: webhook принимает сообщения, а один
Temporal workflow на контакт последовательно определяет ровно одного владельца
или передаёт разговор человеку.

## Что делает Reception

1. Проверяет HMAC-подпись Respond.io по исходному телу запроса и нормализует
   Instagram, Messenger, WhatsApp, SMS и публичный email в типизированное событие.
2. Дедуплицирует provider events и сериализует работу по Respond.io contact ID.
3. Немедленно блокирует автоматизацию после подтверждённого сообщения оператора,
   human assignment или неизвестного assignee. Входящее сообщение клиента само
   никогда не снимает human control.
4. Даёт модели только классификацию цели сообщения и bounded customer history.
   Модель не отвечает клиенту и не имеет tools. Её evidence должно быть точной
   подстрокой указанного customer message.
5. Детерминированная policy table выбирает Sales, Support или human. Read-only
   customer lookup сообщает только `enrolled`, `prospective`, `unknown` или
   `unavailable`; Reception не получает полный customer record.
6. Сначала сохраняет routing decision и отдельный intent, затем идемпотентно
   назначает одного Respond.io assignee. Неопределённый provider result сверяется
   read-only и не повторяется вслепую.
7. Для Sales/Support сохраняет durable activation с полным исходным turn сразу
   после подтверждённого назначения. Поэтому целевой агент не ждёт следующего
   сообщения клиента.
8. Необязательный нейтральный acknowledgement компонуется только по текущей
   версии Communication Guidelines. Версия сохраняется вместе с intent/receipt;
   stale, недоступные или нарушенные правила закрывают отправку.

Reception не отвечает на вопросы, не называет внутренний destination и не
обещает срок ответа. Не-текстовые вложения и неподдерживаемые каналы сейчас
игнорируются: они не передаются модели как фиктивный текст.

## Процессы и endpoints

`npm start --workspace @cirqle/customer-facing-agent` запускает Worker и HTTP
ingress в одном процессе. До открытия порта выполняются preflight Respond.io и
трёх отдельных OAuth MCP capabilities:

- `communication_guidelines.read` — текущие общие правила коммуникации;
- `customer_routing_status.read` — минимальный routing status;
- `customer_conversation_state.write` — decisions, permissions, effect
  intents/receipts и destination activations.

Каждая capability имеет отдельную OAuth identity и точный allowlist/schema.
Contract drift или недоступность при startup закрывают ingress.

- `POST /v1/respond-io/webhook` — Respond.io webhook;
- `GET /healthz` — процесс жив;
- `GET /readyz` — последняя доставка в Temporal прошла успешно.

## Конфигурация и безопасный rollout

Начните с [`.env.example`](.env.example). Реальные secrets в Git не добавляются.
ID Reception, Sales и Support должны различаться и не могут совпадать ни с одним
human destination. Один human assignee можно использовать для нескольких
каналов.

`CUSTOMER_FACING_RECEPTION_ENABLED` по умолчанию `false`. Рекомендуемый порядок:

1. Развернуть серверные MCP tools с точными контрактами из `capabilities.ts`.
2. Создать отдельные OAuth clients и Respond.io API/webhook credentials.
3. Создать/проверить assignees и webhook для входящих, исходящих и assignment
   events; endpoint должен получать `X-Webhook-Signature`.
4. Запустить сервис с Reception выключенным и проверить preflight/health.
5. Выполнить sandbox smoke на каждом разрешённом канале, включая повторы,
   одновременный human reply и restart между intent и receipt.
6. Включить Reception сначала на ограниченном наборе
   `CUSTOMER_FACING_ENABLED_CHANNELS`, затем расширять каналы.

Откат — вернуть `CUSTOMER_FACING_RECEPTION_ENABLED=false` и перезапустить
сервис. Temporal histories и conversation-state records не удаляются.

## Локальная проверка

```sh
npm install
npm run check:customer-facing-agent
npm run test --workspace @cirqle/customer-facing-agent
npm run build:customer-facing-agent
node --env-file=code/customer-facing-agent/.env.example \
  code/customer-facing-agent/dist/config-check.js
```

Для production запуска нужны Temporal, Respond.io, model endpoint и три
реализованные remote MCP surfaces. Этот репозиторий содержит клиент и durable
workflow; серверные Learning Center/GBrain capabilities должны быть развернуты
отдельно до включения rollout-флага.
