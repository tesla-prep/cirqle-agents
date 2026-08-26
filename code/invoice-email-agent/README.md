# Invoice Agent Email Service (Jeff)

> Статус: не развёрнут. Текущий Invoice Agent больше не публикует legacy Jeff
> API; перед включением этот adapter нужно перевести на новый conversational
> ingress.

Jeff — отдельный сервис вокруг Invoice Agent. Он принимает письма из уже
существующего Gmail-ящика, ведёт переписку с отправителем, отправляет ограниченные
review-пакеты в приватный finance Telegram и передаёт готовый инвойс в Invoice
Agent. У процесса нет банковских credentials и операций создания recipient,
draft, approval, funding или payment.

Email открыт для всех отправителей. Адрес отправителя и `Reply-To` — только
непроверенные контактные данные; они не подтверждают личность и не дают
финансовых полномочий. Telegram intake остаётся доступен только явно
allowlisted сотрудникам.

## Поток одного инвойса

1. Authenticated Gmail Pub/Sub push запускает ограниченный повторный просмотр
   inbox. Gmail message ID и стабильные GBrain IDs дедуплицируют повторы.
2. Классификатор отделяет payment request от остальных писем. Обычное письмо не
   получает ответа; в недельную сводку попадает только безопасная метаинформация.
3. Для каждого инвойса в письме создаётся отдельный `PaymentRequest`. Текст и
   вложения сохраняются в private objects GBrain, а Temporal получает только
   opaque IDs, states и названия отсутствующих полей.
   В batch-переписке исходящий RFC Message-ID связывается с конкретным request;
   неоднозначный ответ никогда не применяется сразу к нескольким инвойсам.
4. Если Jeff уже видит недостающие обязательные данные, receipt перечисляет их,
   а отправка в Invoice Agent ждёт ответа. После ответа Invoice Agent выполняет
   собственную проверку и при необходимости возвращает дополнительные вопросы.
5. Выбор Revolut, Mercury или Wise принимает только allowlisted finance approver
   в настроенном finance-чате. Invoice Agent остаётся единственным процессом,
   который может создать банковский draft.
6. Созданный draft даёт отдельное уведомление «placed for payment» и остаётся
   открытым. Сообщение «payment sent» появляется только после authenticated
   read-only provider observation; draft сам по себе оплатой не считается.

Повторный callback, Gmail push, Telegram update, Activity или HTTP command не
создаёт вторую заявку, второй draft или повторное уведомление. Неопределённый
результат внешней доставки переводится в operator hold и автоматически не
отправляется повторно.

## Процессы

- `start:ingress` — `/healthz`, `/readyz`, Gmail push, Telegram webhook и
  подписанный Invoice Agent callback;
- `start:worker` — Temporal Worker на `TEMPORAL_INVOICE_EMAIL_TASK_QUEUE`;
- `start:scheduler` — GBrain outbox, daily/weekly summaries и продление Gmail
  watch каждые шесть часов;
- `config:check` — проверка environment без печати secret values.

`GET /healthz` проверяет только процесс. `GET /readyz` отражает Temporal,
GBrain, включённый Jeff API Invoice Agent, Gmail и Telegram. Provider preflight
может оставить ingress живым, но unready; небезопасная production-конфигурация
останавливает startup.

## Обязательная конфигурация

Начните с [`.env.example`](.env.example): обязательные значения активны, а
необязательные overrides закомментированы вместе с defaults. Все secret values
должны быть разными. Production принимает только HTTPS service, callback и
Pub/Sub audience URLs. Employee и finance chat IDs должны различаться.

Основные связи OAuth identities:

- `GBRAIN_INVOICE_EMAIL_CLIENT_ID` владеет `PaymentRequest`, private objects,
  notifications и schedules;
- `INVOICE_AGENT_CLIENT_ID` — отдельный GBrain OAuth client, токен которого Jeff
  передаёт Invoice Agent; этот ID входит в `JEFF_OAUTH_CLIENT_IDS` у Invoice
  Agent;
- `INVOICE_AGENT_PROCESSOR_CLIENT_ID` должен точно совпадать с
  `GBRAIN_MCP_INGRESS_CLIENT_ID` запущенного Invoice Agent. Только он читает
  переданные private objects и публикует status events;
- provider status reader использует ещё один OAuth client из
  `INVOICE_STATUS_REPORTER_OAUTH_CLIENT_IDS`; его credentials не передаются
  Jeff.

Callback URL задаётся полностью в `JEFF_CALLBACK_PUBLIC_URL`, например
`https://invoice-email.example.com/v1/invoice-agent/status`. Одинаковые
`JEFF_CALLBACK_SIGNING_KEY` и `JEFF_CALLBACK_SIGNING_KEY_REFERENCE` должны быть
доступны scheduler и ingress процессам. Сам key и URL не записываются в GBrain:
там хранятся только opaque references.

Feature controls по умолчанию выключены:

- `JEFF_INGRESS_ENABLED` — Gmail/Telegram intake и Gmail watch;
- `JEFF_CALLBACKS_ENABLED` — callback ingress и доставка status events;
- `JEFF_OUTBOUND_ENABLED` — email и Telegram sends из durable outbox;
- `JEFF_LINKED_INVOICE_FETCH_ENABLED` — однократная загрузка HTTPS invoice link
  с DNS/IP, redirect, port, media-type и size проверками.

Отключение флага не удаляет GBrain records и Temporal histories.

## Подключение существующего Gmail-ящика

1. В одном Google Cloud project включите Gmail API и Pub/Sub API.
2. Создайте OAuth client и получите offline refresh token от владельца ящика со
   scopes `gmail.readonly` и `gmail.send`. Запишите mailbox, client ID, client
   secret и refresh token только в защищённый environment file.
3. Создайте Pub/Sub topic из `GMAIL_PUBSUB_TOPIC`. Разрешите
   `gmail-api-push@system.gserviceaccount.com` публиковать в него.
4. Создайте push subscription на
   `https://<public-host>/v1/gmail/notifications`. Включите authenticated push с
   отдельным service account. Его email задаётся в
   `GMAIL_PUBSUB_SERVICE_ACCOUNT_EMAIL`, а audience должен дословно совпадать с
   `GMAIL_PUBSUB_AUDIENCE`.
5. После включения ingress сервис вызывает Gmail `watch`; scheduler регулярно
   продлевает его. Push содержит только history ID, после чего сервис делает
   bounded inbox recovery и обрабатывает сообщения в старом-к-новому порядке.

## Telegram

Настройте webhook на `https://<public-host>/v1/telegram/webhook` и передайте
Telegram secret token, совпадающий с `JEFF_TELEGRAM_WEBHOOK_SECRET`.

Employee chat поддерживает:

- `/invoice <details>` — новый employee payment request;
- `/reply <request-id> <answer>` — ответ на уточнение;
- `/followup <request-id> <email>` — явно разрешённый новый email thread для
  запроса данных у указанного контакта.

Finance chat поддерживает только:

- `/process <request-id> <revolut|mercury|wise>`;
- `/reject <request-id>`.

Команда принимается только при совпадении chat ID и user ID из соответствующего
allowlist. Неавторизованный Telegram-пользователь не создаёт request и получает
адрес Gmail intake.

Founder allowlist остаётся в отдельном Invoice Agent ingress
(`TELEGRAM_ALLOWED_USER_IDS`). Finance approver Jeff не подменяет founder и не
получает recipient, draft или payment capabilities.

## Provider status

Репозиторий не содержит банковского read-status adapter. Отдельный
operator-managed reconciler с read-only provider credentials сверяет draft и
вызывает:

```text
POST /v1/jeff/submissions/{submissionId}:provider-status
Authorization: Bearer <status-reporter OAuth token>
```

Он передаёт текущую submission revision, provider, уже сохранённый draft
reference, observed timestamp и один из `drafted`, `payment_sent`, `missing`.
Invoice Agent отклоняет чужой draft reference, stale revision и будущий
timestamp. `missing` становится operator hold; только `payment_sent` завершает
request. Это endpoint для результата read-only reconciliation, а не способ
инициировать платёж.

## Rollout

1. Сначала разверните GBrain с target invoice routes и выполните его migration.
2. Разверните Invoice Agent, оставив `JEFF_API_ENABLED=false`; создайте четыре
   отдельные OAuth identities: GBrain email owner, Jeff-to-Invoice-Agent caller,
   Invoice Agent processor и status reporter.
3. Укажите Jeff/status allowlists, включите `JEFF_API_ENABLED=true` и проверьте
   `/v1/jeff/preflight` с Jeff OAuth token.
4. Установите три systemd unit из `deploy/invoice-email-agent`, но оставьте все
   Jeff feature flags выключенными. Убедитесь, что Worker health file обновляется
   и `/readyz` возвращает ready.
5. Включите callback, затем ingress, выполните безопасные smoke-сценарии и только
   после этого включите outbound. Linked fetch включается отдельно последним.

Environment file хранится как
`/opt/cirqle-agents/shared/invoice-email-agent.env`, owner — runtime user, mode —
`0600`. Этот сервис намеренно не добавлен в автоматический production deploy:
merge не должен включить mailbox, webhook или исходящие сообщения до
операторского provisioning credentials и feature flags.

## Operator smoke

Используйте отдельный mailbox и sandbox provider setup без реальной отправки
денег.

1. Отправьте обычное письмо: request и ответ не появляются; в недельной сводке
   есть только domain/count.
2. Отправьте неполный инвойс: приходит один receipt со всеми известными
   missing items; ответ в том же thread продолжает тот же request.
3. Отправьте письмо с двумя инвойсами: у них разные request/submission IDs,
   reminders и states.
4. Повторите Gmail push и callback: число requests, drafts и notifications не
   меняется. Повторите command с тем же key и изменённым body: получите conflict.
5. Проверьте prompt-injection текст и ссылки на loopback/private/reserved IP,
   credential-bearing URL, нестандартный port, redirect loop и oversized file:
   ни один из них не меняет policy и не загружается. Для отклонённой invoice
   link Jeff просит PDF/изображение в том же thread; attachment из ответа
   продолжает тот же request до первой отправки в Invoice Agent.
6. Проверьте employee и finance chats: чужой user/chat не создаёт request и не
   применяет review decision.
7. Дождитесь first reminder, second reminder и stalled escalation по настроенной
   timezone/holiday calendar; перезапуск Worker не меняет сроки и не дублирует
   сообщения.
8. Создайте один sandbox draft: requester получает только placement notice.
   Затем отправьте signed `payment_sent` observation и проверьте одно отдельное
   completion notice. `missing` должен дать operator hold, не completion.
9. Остановите сервис между reserve и settle: abandoned delivery становится
   ambiguous и не отправляется автоматически второй раз.

## Rollback

Сначала установите `JEFF_INGRESS_ENABLED=false` и
`JEFF_OUTBOUND_ENABLED=false`, затем перезапустите ingress/scheduler. Оставьте
Worker работающим для уже принятых requests и не удаляйте Temporal histories,
GBrain rows или migration. Callback можно оставить для завершения открытых
requests либо выключить отдельно; после устранения причины выполняется roll
forward.

## Локальная проверка

```sh
npm install
npm run check:invoice-email-agent
npm run build:invoice-email-agent
node --env-file=code/invoice-email-agent/.env.example \
  code/invoice-email-agent/dist/config-check.js
```

Для реального запуска нужны Temporal, GBrain с invoice target surface,
настроенные Gmail/Telegram и включённый Jeff API Invoice Agent. Credentials в
репозиторий не добавляются.
