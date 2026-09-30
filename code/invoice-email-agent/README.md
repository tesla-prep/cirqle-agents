# Invoice Agent Email Service (Jeff)

> Статус: не развёрнут. Опциональный `/v1/jeff/*` API Invoice Agent подключён
> к текущему conversational runtime и выключен по умолчанию. Production rollout
> требует настройки OAuth, Gmail, finance Telegram и проверки credentials.

Jeff — отдельный сервис вокруг Invoice Agent. Он принимает письма из уже
существующего Gmail-ящика, отправляет уточнения поставщику только после разрешения человека,
обсуждает инвойсы обычным текстом в приватном finance Telegram и передаёт готовый инвойс в Invoice
Agent. У процесса нет банковских credentials и операций создания recipient,
draft, approval, funding или payment.

Email открыт для всех отправителей. Адрес отправителя и `Reply-To` — только
непроверенные контактные данные; они не подтверждают личность и не дают
финансовых полномочий. Telegram intake остаётся доступен только явно
allowlisted сотрудникам.

## Поток одного инвойса

1. Scheduler раз в минуту (`GMAIL_INTAKE_MODE=poll`) или authenticated Gmail
   Pub/Sub push (`push`) запускает ограниченный повторный просмотр inbox.
   Gmail message ID и стабильные GBrain IDs дедуплицируют повторы.
2. Классификатор только распознаёт payment request и источники инвойсов. Он не
   проверяет корректность, полноту реквизитов или готовность к оплате. Извлечённые
   сведения используются для идентификации; отсутствие сведений в тексте письма
   не задерживает передачу документа Invoice Agent. Обычное письмо помечается
   обработанным без ответа и без уведомления finance-чата.
3. Для каждого инвойса в письме создаётся отдельный `PaymentRequest`. Текст и
   вложения сохраняются в private objects GBrain, а Temporal получает только
   opaque IDs, states и названия отсутствующих полей.
   В batch-переписке исходящий RFC Message-ID связывается с конкретным request;
   неоднозначный ответ никогда не применяется сразу к нескольким инвойсам.
4. Jeff отправляет исходный PDF/изображение в finance-чат отдельным файлом,
   а вопросы и выбор банка — отдельными сообщениями. При body-only инвойсе
   исходный текст приходит как `invoice.txt`. Каждый файл привязан к своему
   request: на него можно ответить с вопросом или правкой. Одна версия файла
   отправляется один раз; новая вложенная версия до первой отправки в Invoice
   Agent получает отдельное сообщение. Исходные байты не изменяются.
   Receipt только подтверждает получение и уходит только на новый инвойс. Если
   тот же инвойс (тот же файл и реквизиты) приходит повторно, вторая заявка
   сразу закрывается, отправителю ничего не уходит, а finance-чат получает одно
   сообщение: инвойс прислали повторно, Jeff продолжает работу с первым.
   Проверку реквизитов выполняет только
   Invoice Agent; его вопросы сначала попадают в finance-чат.
   Письмо в переписке открытой заявки разбирает модель: она видит заявки этой
   переписки (номер, поставщик, статус, есть ли черновик, наши вопросы) и
   решает, что это — ответ, исправленный инвойс, новый инвойс, письмо не про
   оплату или непонятно. Решение сохраняется до действий, повтор его не
   меняет. Ответ и исправленный файл уходят в Invoice Agent, пока черновика
   нет; исправленный файл становится новой версией инвойса. После черновика,
   а также в непонятном случае письмо и файл уходят в finance-чат, Jeff
   ничего не меняет. О каждом письме поставщика по заявке finance-чат получает
   короткое сообщение. Если сам файл
   невозможно получить по ссылке, Jeff передаёт людям вопрос о доступе к файлу. Человек может исправить данные,
   указать место в исходном документе или разрешить один конкретный список
   вопросов отправителю. Новые вопросы требуют нового согласования.
   First/second reminders и stalled escalation адресованы только finance-чату.
   Все finance-уведомления используют номер инвойса или короткий восьмизначный
   fallback, понятные статусы и конкретное следующее действие; внутренние request
   IDs, state names и missing-field keys в чат не выводятся.
   Ручную проверку, устаревшее сообщение, неприменённое исправление или выбор
   банка и отсутствие вопросов для поставщика Jeff объясняет своими словами.
   Код передаёт ему факты: что произошло, применена ли инструкция, выбранный
   банк, причина остановки от Invoice Agent (`selectedProvider`,
   `operatorReason`, если Invoice Agent их прислал) и следующий шаг. Текст
   сохраняется до отправки, поэтому повтор activity публикует то же сообщение;
   при недоступности модели уходит фиксированная фраза.
5. Выбор Revolut, Mercury или Wise принимает только allowlisted finance approver
   в настроенном finance-чате. Invoice Agent остаётся единственным процессом,
   который может создать банковский draft. После `submit` он сначала запрашивает
   этот выбор, затем анализирует исходник и уточняет отсутствующие реквизиты.
   Пока draft не создан, банк можно сменить обычным сообщением, в том числе
   во время уточнения реквизитов.
6. Созданный draft даёт отдельное уведомление «placed for payment» и остаётся
   открытым. Invoice Agent раз в 3 часа читает draft в банке; когда банк
   сообщает об оплате, Jeff пишет в finance-чат «<банк> reports the payment as
   sent» и отправителю «Payment has now been reported as sent», затем закрывает
   заявку. Draft сам по себе оплатой не считается. Если банк больше не держит
   оплачиваемый draft, заявка уходит на ручную проверку с этой причиной.

Повторный callback, Gmail push, Telegram update, Activity или HTTP command не
создаёт вторую заявку, второй draft или повторное уведомление. Неопределённый
результат внешней доставки переводится в operator hold и автоматически не
отправляется повторно.

## Процессы

- `start:ingress` — `/healthz`, `/readyz`, Gmail push, Telegram webhook и
  подписанный Invoice Agent callback;
- `start:worker` — Temporal Worker на `TEMPORAL_INVOICE_EMAIL_TASK_QUEUE`;
- `start:scheduler` — GBrain outbox, daily summary и проверка Gmail
  раз в минуту в режиме poll или продление watch каждые шесть часов в режиме push;
- `config:check` — проверка environment без печати secret values.

`GET /healthz` проверяет только процесс. `GET /readyz` отражает Temporal,
GBrain, включённый Jeff API Invoice Agent, Gmail и Telegram. Provider preflight
может оставить ingress живым, но unready; небезопасная production-конфигурация
останавливает startup.

## Обязательная конфигурация

Начните с [`.env.example`](.env.example): обязательные значения активны, а
необязательные overrides закомментированы вместе с defaults. Все secret values
должны быть разными. Production принимает только HTTPS service, callback и
Pub/Sub audience URLs (в режиме push). Employee и finance chat IDs должны различаться.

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

- `JEFF_INGRESS_ENABLED` — Gmail/Telegram intake и Gmail polling/watch;
- `JEFF_CALLBACKS_ENABLED` — callback ingress и доставка status events;
- `JEFF_OUTBOUND_ENABLED` — email и Telegram sends из durable outbox;
- `JEFF_LINKED_INVOICE_FETCH_ENABLED` — однократная загрузка HTTPS invoice link
  с DNS/IP, redirect, port, media-type и size проверками.

Отключение флага не удаляет GBrain records и Temporal histories.

## Подключение существующего Gmail-ящика

`GMAIL_INTAKE_MODE=poll` — рекомендуемый режим для одного ящика; он указан в
`.env.example`. Scheduler сразу после запуска и затем примерно раз в 60 секунд
передаёт проверку в Temporal. Пока предыдущая проверка выполняется или повторяется
после ошибки, вторая не запускается. После перезапуска используется тот же ID
проверки ящика. Обработанные инвойсы и ответы сохраняют прежнюю дедупликацию.
Проверяется существующее окно inbox: последние 7 дней, максимум 1000 сообщений,
в порядке от старых к новым. После простоя больше 7 дней требуется отдельное
восстановление старой почты; polling не является полным импортом архива.

В режиме poll `GMAIL_PUBSUB_*` не нужны, `watch` не вызывается, входящий push
endpoint выключен. Temporal connection нужен scheduler так же, как ingress/worker.
При выключенном `JEFF_INGRESS_ENABLED` новые проверки не запускаются. Уже начатая
проверка продолжает выполняться в Temporal.

Если `GMAIL_INTAKE_MODE` не задан, сохраняется прежний режим push. Для перехода
с работающего push остановите прежний Gmail watch и доставку subscription перед
запуском polling; накопленные запросы и workflow не удаляйте.

1. В Google Cloud project включите Gmail API. Pub/Sub API нужен только для push.
2. Создайте OAuth client и получите offline refresh token от владельца ящика со
   scopes `gmail.readonly` и `gmail.send`. Запишите mailbox, client ID, client
   secret и refresh token только в защищённый environment file.
   Для Workspace используйте внутреннее OAuth-приложение организации. Вход в
   Admin Console сам по себе не даёт токен ящика: OAuth выполняется от владельца
   mailbox. Preflight сверяет Gmail profile с `GMAIL_MAILBOX_ADDRESS`.
   Для административного подключения без входа владельца используйте
   `GMAIL_AUTH_MODE=workspace`, `GMAIL_SERVICE_ACCOUNT_JSON_PATH` и
   `GMAIL_SERVICE_ACCOUNT_EMAIL`. Служебному аккаунту уже должно быть выдано
   Workspace Domain-Wide Delegation на `gmail.readonly` и `gmail.send`.
   Если существующая интеграция вместо `gmail.send` имеет `gmail.compose`,
   задайте `GMAIL_SEND_SCOPE=gmail.compose` явно. Остальные scopes не запрашиваются.
   В этом режиме OAuth client secret и refresh token не требуются.
   Subject всегда равен `GMAIL_MAILBOX_ADDRESS`; `GMAIL_USER_ID` допускает только
   `me` или тот же адрес. Preflight проверяет реальный Gmail profile.
   DWD разрешение Google действует на уровне домена: ограничение одним ящиком
   находится в приложении и не уменьшает полномочия самого ключа.
   Предпочитайте отдельную identity для Jeff; существующий Workspace ключ
   сохраняет все ранее выданные ему полномочия.
   Для root-owned ключа подготовьте drop-in для каждого Jeff unit:

   ```ini
   [Service]
   LoadCredential=gmail-service-account.json:/protected/service-account.json
   Environment=GMAIL_SERVICE_ACCOUNT_JSON_PATH=%d/gmail-service-account.json
   ```

   systemd передаст ключ через отдельный read-only credentials directory.
   Ключ не копируется в release, environment или Git. Не меняйте права
   существующего Workspace ключа, чтобы сделать его общедоступным процессам.
3. Создайте Pub/Sub topic из `GMAIL_PUBSUB_TOPIC`. Разрешите
   `gmail-api-push@system.gserviceaccount.com` публиковать в него.
   Шаги 3–5 выполняются только в режиме push. Topic должен находиться в проекте OAuth client или служебного аккаунта,
   которым авторизуется Gmail. Workspace mode проверяет project из JSON ключа.
4. Создайте push subscription на
   `https://<public-host>/v1/gmail/notifications`. Включите authenticated push с
   отдельным service account. Его email задаётся в
   `GMAIL_PUBSUB_SERVICE_ACCOUNT_EMAIL`, а audience должен дословно совпадать с
   `GMAIL_PUBSUB_AUDIENCE`.
5. В режиме push после включения ingress сервис вызывает Gmail `watch`; scheduler регулярно
   продлевает его. Push содержит только history ID, после чего сервис делает
   bounded inbox recovery и обрабатывает сообщения в старом-к-новому порядке.

## Telegram

Настройте webhook на `https://<public-host>/v1/telegram/webhook` и передайте
Telegram secret token, совпадающий с `JEFF_TELEGRAM_WEBHOOK_SECRET`.

Employee chat поддерживает:

- `/invoice <details>` — новый employee payment request;
- `/reply <request-id> <answer>` — ответ на уточнение;
- `/followup` больше не отправляет письмо: такие запросы направляются в finance-чат.

В finance-чате работает разговорный Agent/Runner с read tools и приватной
историей последних 12 сообщений/ответов; Temporal последовательно обрабатывает
сообщения одного чата. Model credentials остаются у worker. Пользователь может:

- ответить на сообщение Jeff: «SWIFT есть внизу второй страницы, перепроверь»;
- спросить о статусе, реквизитах или содержимом исходного PDF/изображения;
- написать «По инвойсу INV-123 уточни у отправителя»;
- выбрать банк обычным текстом: «Создай черновик в Wise» или отклонить инвойс;
- прислать новый инвойс: PDF или фото (JPEG, PNG, WEBP) с подписью или без,
  либо реквизиты текстом. Если в подписи назван банк («в ревалюте»), Jeff
  передаёт его Invoice Agent вместе с инвойсом, и анализ начинается сразу, без
  карточки выбора банка. Без банка приходит обычная карточка;
- ответить файлом на сообщение Jeff об инвойсе: файл становится исправленной
  версией этого инвойса с теми же защитами, что и исправленный инвойс от поставщика.

Файл из чата скачивает worker через Telegram `getFile` с лимитом
`JEFF_MAX_ATTACHMENT_BYTES`; в Temporal попадает только `file_id`. Альбом не
принимается: Telegram присылает его страницы отдельными сообщениями, и каждая
стала бы отдельным инвойсом. У инвойса из finance-чата нет поставщика: письма
«we received», «placed for payment», «paid» не отправляются, а просьбу написать
отправителю Jeff отклоняет с объяснением. Загрузить инвойс и выбрать банк может
один и тот же approver; второй контроль — одобрение черновика в самом банке.
Employee chat по-прежнему принимает только текст.

Специальные команды или точные фразы не требуются: Jeff определяет намерение
и согласие по смыслу сообщения и контексту, а при неоднозначности переспрашивает.
Разрешение на письмо привязано к неизменяемому списку вопросов и review reference.
Правка передаётся Invoice Agent на повторную проверку и не меняет email-thread
поставщика. До завершения проверки новое письмо не разрешается автоматически.
Устаревший reply/decision отклоняется. Повтор команды не создаёт второе письмо.
Dispatcher дополнительно проверяет актуальность разрешения перед отправкой и
подавляет старые автоматические clarification/reminder jobs.

Файлы доставляются через существующий GBrain outbox и Telegram
[`sendDocument`](https://core.telegram.org/bots/api#senddocument). В outbox остаётся
только private-object ID; scheduler загружает содержимое с настроенным лимитом
размера перед отправкой строго в finance-чат. Неопределённый результат upload или
ошибка записи reply binding после upload требуют ручной проверки, без повторной
отправки файла. `JEFF_OUTBOUND_ENABLED=false` блокирует и файлы.

Ответ на карточку или файл точно определяет инвойс. Без reply допустим уникальный номер
инвойса/request ID либо единственный открытый инвойс. При нескольких возможных
совпадениях Jeff просит уточнить. `/process` и `/reject` также читаются как
сообщения разговорному агенту; отдельного command-only режима больше нет.
Бот должен получать обычный текст группы (отключите Telegram Group Privacy Mode
при provisioning). Все сообщения допущенных finance-пользователей рассматриваются
как обращения к Jeff; отдельный finance-чат предпочтителен для этого потока.

Обычные ответы чата имеют private intent/receipt: после неопределённого Telegram
send автоматической повторной отправки нет. Событие без receipt требует ручной
проверки; invoice notifications продолжают использовать GBrain outbox.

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
timestamp сверх допуска 60 секунд, а также наблюдение не новее предыдущего.
`missing` становится operator hold; только `payment_sent` завершает
request. Это endpoint для результата read-only reconciliation, а не способ
инициировать платёж.

## Production-маршрутизация на 204.12.163.253

Jeff слушает `127.0.0.1:8799`. Публичный доступ идёт через Caddy, который живёт
в `learning-center`: `/opt/learning-center/config/Caddyfile.admin-panel`,
unit `learning-center-admin-panel-caddy.service`. **Этот файл не под Git** —
правится на сервере вручную, поэтому настройка описана здесь.

```caddy
# внутри блока brain.cirqlecirqle.com
handle /jeff/v1/invoice-agent/status {
  reverse_proxy 127.0.0.1:8799
}

handle_path /jeff/* {
  reverse_proxy 127.0.0.1:8799
}
```

Два блока нужны из-за расхождения в самом Jeff. Путь callback выводится из
конфигурации — `routes.ts` берёт `new URL(callback.publicUrl).pathname`, поэтому
для него префикс `/jeff` обязан дойти до процесса. Остальные маршруты
(`/v1/telegram/webhook`, `/healthz`, `/readyz`) зашиты без префикса, поэтому у
них он срезается. Одним `handle_path` покрыть оба случая нельзя: callback
перестанет совпадать. Caddy сортирует `handle` по специфичности, так что точный
путь перехватывает запрос раньше `/jeff/*`.

Отсюда следуют production-значения:

```text
JEFF_CALLBACK_PUBLIC_URL=https://brain.cirqlecirqle.com/jeff/v1/invoice-agent/status
Telegram webhook        =https://brain.cirqlecirqle.com/jeff/v1/telegram/webhook
INVOICE_AGENT_URL       =https://brain.cirqlecirqle.com/invoice
```

Порт 8791 занят `whatsapp-logger`, 8787 и 8789–8798 заняты другими агентами.
Перед перезагрузкой Caddy делайте бэкап и `caddy validate`: этот же процесс
обслуживает GBrain, Invoice, CRM, Stripe и customer-facing.

## Автоматический деплой

`.github/workflows/deploy-invoice-email-agent.yml` выкладывает Jeff в отдельный
release root `/opt/cirqle-agents/invoice-email`, не пересекаясь с Invoice и CRM.
Workflow отфильтрован по путям и закрыт переменной `JEFF_DEPLOY_ENABLED=true` —
как у Stripe и customer-facing.

**Токен модели.** Шлюз модели GBrain принимает OAuth access token со scope
`model_invocation`, который живёт 30 дней. Jeff получает его сам по
`JEFF_MODEL_CLIENT_ID` и секрету `JEFF_MODEL_CLIENT_SECRET` (`client_credentials`,
тот же механизм, что для GBrain API) и выпускает новый, когда шлюз отвечает 401.
Поэтому еженедельного перевыпуска и крона у workflow нет.

Workflow всегда пишет четыре флага как `false`. Merge в `main` выкладывает код,
но не включает ящик, webhook и исходящие письма — это отдельное действие
оператора на сервере.

Требуемые GitHub **Secrets**:

```text
GBRAIN_MODEL_CLIENT_SECRET            общий с остальными agent workflow
SSH_PRIVATE_KEY, TEMPORAL_API_KEY     общие
JEFF_TELEGRAM_BOT_TOKEN
JEFF_TELEGRAM_WEBHOOK_SECRET
JEFF_CALLBACK_SIGNING_KEY
GBRAIN_INVOICE_EMAIL_CLIENT_SECRET
INVOICE_AGENT_CLIENT_SECRET
```

Требуемые **Variables**:

```text
JEFF_DEPLOY_ENABLED                          false, пока не готовы включать
JEFF_GMAIL_MAILBOX_ADDRESS                   invoices@cirqleacademy.com
JEFF_GMAIL_SERVICE_ACCOUNT_EMAIL
JEFF_GMAIL_SEND_SCOPE                        gmail.compose
JEFF_TELEGRAM_FINANCE_CHAT_ID
JEFF_TELEGRAM_EMPLOYEE_CHAT_ID
JEFF_TELEGRAM_FINANCE_APPROVER_USER_IDS
JEFF_TELEGRAM_EMPLOYEE_USER_IDS
JEFF_CALLBACK_PUBLIC_URL
JEFF_CALLBACK_SIGNING_KEY_REFERENCE          jeff-callback-v1
JEFF_BUSINESS_TIME_ZONE
INVOICE_EMAIL_PORT                           8799
INVOICE_AGENT_URL, INVOICE_AGENT_CLIENT_ID, INVOICE_AGENT_PROCESSOR_CLIENT_ID
GBRAIN_URL, GBRAIN_INVOICE_EMAIL_CLIENT_ID
TEMPORAL_INVOICE_EMAIL_TASK_QUEUE            invoice-email-v1
```

`SSH_HOST`, `SSH_USER`, `SSH_PORT`, `SSH_KNOWN_HOSTS`,
`GBRAIN_MODEL_BASE_URL`, `GBRAIN_MODEL_NAME`, `GBRAIN_MODEL_CLIENT_ID`,
`TEMPORAL_ADDRESS` и `TEMPORAL_NAMESPACE` уже заданы для остальных агентов.

Деплой гоняется на self-hosted runner `nebius-prod`. Если он лежит, выкладка не
работает — проверяйте
`actions.runner.tesla-prep-cirqle-agents...` перед тем, как искать причину в коде.

## Rollout

1. Сначала разверните GBrain с target invoice routes и выполните его migration.
2. Разверните Invoice Agent, оставив `JEFF_API_ENABLED=false`; создайте четыре
   отдельные OAuth identities: GBrain email owner, Jeff-to-Invoice-Agent caller,
   Invoice Agent processor и status reporter.
3. Укажите Jeff/status allowlists, включите `JEFF_API_ENABLED=true` и проверьте
   `/v1/jeff/preflight` с Jeff OAuth token.
   `GBRAIN_JEFF_PROCESSOR_CLIENT_ID`/`SECRET` задаются и в ingress, и в worker
   Invoice Agent. `INVOICE_AGENT_PROCESSOR_CLIENT_ID` Jeff должен совпадать с
   этим ID. `INVOICE_AGENT_CLIENT_ID` Jeff входит в `JEFF_OAUTH_CLIENT_IDS`;
   caller ID записывается в initial submission revision. Старые submissions
   без caller binding требуют отдельной миграции, автоматического принятия нет.
4. Установите три systemd unit из `deploy/invoice-email-agent`, но оставьте все
   Jeff feature flags выключенными. Убедитесь, что Worker health file обновляется
   и `/readyz` возвращает ready.
5. Включите callback, затем ingress (polling или push согласно конфигурации), выполните безопасные smoke-сценарии и только
   после этого включите outbound. Linked fetch включается отдельно последним.

Environment file хранится как
`/opt/cirqle-agents/shared/invoice-email-agent.env`, owner — runtime user, mode —
`0600`. Этот сервис намеренно не добавлен в автоматический production deploy:
merge не должен включить mailbox, webhook или исходящие сообщения до
операторского provisioning credentials и feature flags.

## Operator smoke

Используйте отдельный mailbox и sandbox provider setup без реальной отправки
денег.

1. Отправьте обычное письмо: request, ответ и сообщение в finance-чате не появляются.
2. Отправьте неполный инвойс: проверьте исходный файл в finance-чате и reply на
   него; повторный scan не дублирует файл. Приходит нейтральный receipt, вопросы — только в
   finance. Дайте правку reply на карточку, проверьте повторный анализ без письма.
   Разрешите «Уточни у отправителя»: уходит один согласованный список в исходном
   thread. Повторите команду и затем получите новые вопросы: старое разрешение
   не должно отправить ни дубль, ни новый список.
3. Отправьте письмо с двумя инвойсами: у них разные request/submission IDs,
   reminders и states.
4. Повторите polling scan или Gmail push и callback: число requests, drafts и notifications не
   меняется. Повторите command с тем же key и изменённым body: получите conflict.
5. Проверьте prompt-injection текст и ссылки на loopback/private/reserved IP,
   credential-bearing URL, нестандартный port, redirect loop и oversized file:
   ни один из них не меняет policy и не загружается. Для отклонённой invoice
   link Jeff сначала согласует с finance просьбу прислать PDF/изображение; attachment из ответа
   продолжает тот же request до первой отправки в Invoice Agent.
6. Проверьте employee и finance chats: чужой user/chat не создаёт request и не
   применяет review decision.
7. Дождитесь first reminder, second reminder и stalled escalation по настроенной
   timezone/holiday calendar: все три уведомления приходят только finance.
   Перезапуск Worker не меняет сроки и не дублирует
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
