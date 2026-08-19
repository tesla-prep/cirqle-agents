# Customer-facing agents: Reception, Sales и Customer Support

Этот workspace реализует общий durable-runtime трёх агентов. Respond.io остаётся
единой рабочей поверхностью: один Temporal workflow на контакт последовательно
обрабатывает события, гарантирует эксклюзивного автоматического владельца и
останавливает автоматизацию, как только разговор забрал человек.

## Как работает система

### Reception

1. Проверяет HMAC-подпись Respond.io по исходному телу и нормализует Instagram,
   Messenger, WhatsApp, SMS и публичный email в типизированное событие.
2. Дедуплицирует provider events и сериализует работу по Respond.io contact ID.
3. Даёт модели только bounded history и задачу классификации. Модель не отвечает
   клиенту и не получает tools; каждое evidence должно быть точной подстрокой
   customer message.
4. Детерминированная policy table выбирает ровно один destination: Sales,
   Support или Human. Для выбора используется только минимальный CRM status.
5. Сначала сохраняет decision и effect intent, затем идемпотентно назначает
   Respond.io assignee. После подтверждённого назначения durable activation
   немедленно передаёт целевому агенту исходный turn — ждать следующего сообщения
   клиента не нужно.

### Sales

- На каждый ответ загружает опубликованный и проиндексированный Sales Knowledge
  snapshot и текущие общие Communication Guidelines.
- Модель работает без tools. Цены, программы, сроки, наличие и другие факты
  проходят проверку exact source/quote; неподтверждённые утверждения закрываются.
- Volunteered qualification facts сохраняются с message provenance. За один turn
  разрешён максимум один ещё не отвеченный qualification question и максимум
  один настроенный conversion goal.
- Агент не принимает оплату, не регистрирует, не резервирует места, не даёт
  скидки и не сообщает об успехе внешнего действия без receipt. Запрос человека,
  callback, готовность платить, negative/uncertain sentiment или нехватка
  полномочий переводят разговор человеку.
- Допускается один grounded recovery nudge. Temporal отменяет его при новом
  сообщении или takeover и перед отправкой заново проверяет текущие Content и
  Communication Guidelines.

### Customer Support

- До customer-specific ответа подтверждает ровно одну identity. Binding действует
  только для того же provider contact и conversation generation; имя никогда не
  считается подтверждением. Challenge просит on-file email/phone, но не хранит
  и не раскрывает список кандидатов.
- G-Brain вызывается только после действующего binding. Knowledge capability
  получает binding coordinates, возвращает один immutable snapshot постранично,
  а runtime проверяет одинаковый snapshot ID и SHA-256 каждого source chunk.
- Current Customer Record добавляется как приоритетный источник. Факты ответа
  должны быть дословно поддержаны допустимыми sources; один необходимый
  уточняющий вопрос агент может сформулировать сам без заранее заданного списка.
- Refund, cancellation, payment, purchase и другие account/commercial actions
  всегда идут человеку.
- Negative/uncertain sentiment блокирует обычный ответ, latch сохраняется на всю
  conversation generation; допускается один проверенный calm acknowledgement,
  после чего создаётся human handoff.

## Human control и внешние эффекты

Подтверждённое operator message, human assignment или неизвестный assignee
немедленно ставит barrier. Входящее сообщение клиента само не снимает human
control. Перед каждым reply Respond.io повторно проверяются operator activity и
точный текущий automated assignee. Перед отправкой также заново проверяются
Content snapshot, Communication Guidelines, rollout flag и Support identity
binding. Неопределённый provider result только сверяется read-only и никогда не
повторяется вслепую.

Replies, assignments, destination activations, CRM outcomes и recovery nudge
имеют детерминированные IDs, durable intents и receipts. Sales и Support не имеют
HubSpot write credential: они отправляют только typed outcome в отдельную
идемпотентную CRM capability.

## Agent Content

Source of truth находится в PostgreSQL Learning Center и редактируется в разделе
`Agent Content` админки. Клиент видит ровно три свободных Markdown-документа:
общие Communication Guidelines, Sales Knowledge и необязательный Support
Knowledge. Draft, direct publish, retirement, rollback и audit выполняются в
админке. Старые Agent Instructions, Sales Automation Rules и Diagnostic and
Handoff Rules сохраняются в истории базы, но больше не редактируются и не входят
в runtime snapshots.

Агенты не читают GitHub напрямую. Sales/Support Knowledge публикуется в
`learning-center-brain` как disposable Markdown projection для индексации
G-Brain. Sales Knowledge получает статус Ready только после успешных sync,
embedding и index receipt. Неиндексированный Support Knowledge не используется,
но Support может ответить из подтверждённого Customer Record или identity-bound
G-Brain. Communication Guidelines управляют только стилем и не считаются
фактическим источником.

Qualification fields, required fields, conversion goals и follow-up delays для
Sales задаются переменными деплоя `CUSTOMER_FACING_SALES_*`. Safety, identity
binding, обязательный human handoff, takeover, assignment и rollout flags
остаются в коде и deployment configuration и не управляются клиентским Markdown.

## Remote capabilities

Startup выполняет OAuth preflight и проверяет точные tool schemas:

- `communication_guidelines.read` — общие правила финального текста;
- `agent_content.read` — только immutable Agent Content snapshots;
- `customer_context.read` — routing status и полный allowlisted Customer Record;
- `customer_conversation_state.write` — decisions, permissions, effect
  intents/receipts и destination activations;
- `hubspot.crm.update` — typed idempotent conversation outcomes;
- `customer_knowledge.read` — identity-bound paginated G-Brain snapshot.

Agent Content и Customer Records используют разные OAuth clients. Поэтому Sales
runtime не получает Customer Records tool даже при общей deployment topology.
Contract drift или недоступность обязательной capability закрывают ingress.

Knowledge adapter обязан реализовать `search_customer_knowledge` с полями
`query`, `provider_contact_reference`, `conversation_generation_id`,
`customer_record_id`, `identity_binding_confirmed_at`, nullable `cursor` и
`max_results`. Ответ содержит стабильный `snapshotId`, `results[]` с `sourceId`,
`contentHash`, `text`, `updatedAt` и nullable `nextCursor`; adapter должен сам
проверять совпадающий active identity binding.

## Endpoints и rollout

`npm start --workspace @cirqle/customer-facing-agent` запускает Worker и HTTP
ingress в одном процессе.

- `POST /v1/respond-io/webhook` — Respond.io webhook;
- `GET /healthz` — процесс жив;
- `GET /readyz` — последняя доставка в Temporal успешна.

Начните с [`.env.example`](.env.example). Все три rollout flags по умолчанию
`false` и включаются последовательно:

1. Развернуть capabilities и создать отдельные OAuth clients/secrets.
2. Создать уникальные Reception, Sales, Support и human assignee IDs в Respond.io;
   настроить входящие, исходящие и assignment webhooks.
3. Оставить все флаги выключенными, проверить startup preflight и health.
4. Опубликовать Communication Guidelines и Sales Knowledge, проиндексировать
   Sales Knowledge, задать `CUSTOMER_FACING_SALES_*` и создать
   `customer_agent_*` properties в HubSpot. Support Knowledge публикуется и
   индексируется, когда нужен общий Support-контент.
5. Провести sandbox smoke по каждому каналу: duplicate event, restart между
   intent/receipt, unknown provider result, одновременный human reply, identity
   challenge, stale content, sentiment handoff и recovery cancellation.
6. Включить Reception, затем Sales и только затем Support на ограниченном списке
   `CUSTOMER_FACING_ENABLED_CHANNELS`.

`CUSTOMER_FACING_ENABLED_CHANNELS` задаёт типы каналов, а не конкретные каналы:
`email` включает сразу все подключённые почтовые ящики. Чтобы пилотировать на
одном тестовом ящике, не затрагивая рабочий, дополнительно задайте
`CUSTOMER_FACING_RESPOND_IO_ALLOWED_CHANNEL_IDS` — список ID каналов Respond.io.
Пустое значение оставляет в области действия все каналы включённых типов.

Три rollout-флага и allowlist читаются деплоем из repository variables, поэтому
включение не требует правки workflow и переживает следующий деплой. Любое
значение флага кроме точного `true` оставляет агента выключенным.

Откат — выключить соответствующий flag и перезапустить сервис. Durable histories
и audit records не удаляются.

## Локальная проверка

```sh
npm install
npm run check:customer-facing-agent
npm run test --workspace @cirqle/customer-facing-agent
npm run build:customer-facing-agent
node --env-file=code/customer-facing-agent/.env.example \
  code/customer-facing-agent/dist/config-check.js
```

Для production enablement нужны реальные Agent Content, Communication Guidelines,
conversation-state и G-Brain knowledge adapters, Temporal/model endpoints,
Respond.io credentials/IDs и успешный sandbox acceptance. Код намеренно остаётся
fail-closed до выполнения этих внешних шагов.
