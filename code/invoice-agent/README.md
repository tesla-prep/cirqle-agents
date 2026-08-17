# Invoice Agent

Invoice Agent принимает текст, PDF и фотографии из Telegram, сохраняет вход в
GBrain до обработки и запускает долговечный Temporal Workflow. Перезапуск
Telegram ingress или Worker не теряет анализ, уточнение или выбор банка.
Все фотографии одного Telegram-альбома собираются по порядку в один
многостраничный PDF и анализируются как один инвойс; ни один снимок альбома не
отбрасывается.
Пользователь может указать Revolut, Mercury или Wise в исходном сообщении либо
подписи к вложению. Если банк не указан, агент сначала показывает распознанные
данные и просит выбрать банк свободной фразой. После выбора Worker автоматически
создаёт объект ровно в этом банке для точной неизменяемой ревизии.

Revolut создаёт только payment draft, Mercury — запрос платежа, ожидающий
одобрения другим человеком, Wise — неподтверждённый и непрофинансированный
transfer. Отправка, одобрение, funding, планирование или исполнение платежа не
входят в capabilities.

## Пользовательский поток

```text
invoice -> queued -> analyzing ----------------------------+
                       |                                   |
                       +-> awaiting_clarification ----------+
                       +-> not_invoice
                       +-> awaiting_provider --банк---------+
                       |
                       v
                creating_draft -> completed
                       |        -> operator_required
          /reject или /cancel до начала draft
```

После полного анализа агент отправляет распознанные данные отдельным сообщением.
Если банк уже был назван, создание начинается сразу; иначе агент ждёт свободный
ответ с одним из названий банков. Доступные команды:

Уточнения накопительны: ответ в следующем раунде не удаляет ранее принятую
валюту или другое поле. Несколько строгих значений можно прислать одной фразой,
например `CHECKING, US`, только когда каждое значение однозначно соответствует
одному из заданных вопросов.

- `/reject` — закрыть запуск без создания черновика;
- `/cancel` — отменить запуск до начала draft Activity;
- `/status` — получить coarse state без полей инвойса.

После перехода в `creating_draft` автоматическая отмена запрещена: прерывание
может скрыть уже принятый финансовый side effect. Неизвестный исход становится
`operator_required` и автоматически не повторяется.

## Границы процессов

```text
Telegram ingress        MCP ingress              Invoice Worker
----------------        -----------             --------------
Telegram allowlist      bearer allowlist         OpenAI Agents runtime
GBrain invoice write    GBrain invoice write     GBrain read MCP
Temporal start/signal   Temporal start/signal    invoice MCP (`analyze_invoice`)
                        Temporal query           protected payment-draft MCP (3 tools)
                                                 GBrain invoice read/write
                                                 Telegram delivery
                                                 Temporal Worker
```

Оба ingress равноправны и пишут в один и тот же run. Ни один из них не видит
модель. Run, начатый через MCP, не появится в Telegram и наоборот: GBrain
привязывает run к каналу, который его создал, и отклоняет команды с чужой
идентичностью.

Ingress никогда не получает model, invoice-analysis MCP или payment-draft MCP
credentials. Модель видит только GBrain read tools и `analyze_invoice`; draft
tool в её список не входит. Все invoice-клиенты запрашивают единый scope
`invoice`, но используют разные credentials и локальные allowlists инструментов.

Полный [контракт GBrain invoice](https://factory.8090.ai/blueprints/4e672e64-ce76-4ec6-a6e0-825f133c34d5)
хранится в Software Factory как Blueprint `GBrain Invoice API Contract`; он
описывает snapshots, provider binding, команды, side-effect receipts, deliveries и
retention.

## Приватность Temporal

Workflow input, Signals, Queries, Activity inputs/results, memo и логи содержат
только opaque `runId`, `snapshotId`, `inputRevisionId`, `commandId`, enum
`provider` только после его выбора, `resultId`, `receiptId`,
`deliveryId`, bounded state и имена полей схемы.

Текст и вложения инвойса, банковские значения, вопросы, Telegram chat/user ID,
Provider resource ID, MCP payload и secrets хранятся и читаются только через GBrain.
Sensitive-data logging и hosted tracing OpenAI Agents отключены.

## Конфигурация ingress

```sh
export TELEGRAM_BOT_TOKEN='deployment secret'
export TELEGRAM_ALLOWED_USER_IDS='123456789,987654321'

export GBRAIN_URL='https://gbrain.example/'
export GBRAIN_INGRESS_CLIENT_ID='cirqle-invoice-ingress'
export GBRAIN_INGRESS_CLIENT_SECRET='deployment secret'

export TEMPORAL_ADDRESS='cirqle-agents.hnbzy.tmprl.cloud:7233'
export TEMPORAL_NAMESPACE='cirqle-agents.hnbzy'
export TEMPORAL_API_KEY='deployment secret'
export TEMPORAL_INVOICE_TASK_QUEUE='invoice-v1'
```

Ingress GBrain OAuth client запрашивает scope `invoice`.

## Конфигурация MCP ingress

```sh
export GBRAIN_URL='https://gbrain.example/'
export GBRAIN_MCP_INGRESS_CLIENT_ID='gbrain_cl_<64 hex>'
export GBRAIN_MCP_INGRESS_CLIENT_SECRET='deployment secret'

export MCP_INGRESS_HOST='127.0.0.1'
export MCP_INGRESS_PORT='8790'
export MCP_INGRESS_ACTOR_TOKENS='andrey=<не менее 32 символов>'
# Опциональный реестр employee-токенов из Learning Center. Существующие
# deployment actors продолжают работать независимо от доступности реестра.
export MCP_INGRESS_ACCESS_REGISTRY_DATABASE_URL='postgresql://learning_center:<password>@127.0.0.1:55433/learning_center'

export TEMPORAL_ADDRESS='cirqle-agents.hnbzy.tmprl.cloud:7233'
export TEMPORAL_NAMESPACE='cirqle-agents.hnbzy'
export TEMPORAL_API_KEY='deployment secret'
export TEMPORAL_INVOICE_TASK_QUEUE='invoice-v1'
```

`MCP_INGRESS_ACTOR_TOKENS` — список пар `actorId=token` через запятую. `actorId`
становится владельцем run в GBrain; токен хранится в процессе только как
SHA-256. Процесс слушает `POST /mcp` открытым HTTP на loopback и обязан стоять
за тем же TLS-терминатором, что и GBrain.

Когда задан `MCP_INGRESS_ACCESS_REGISTRY_DATABASE_URL`, ingress также принимает
единый токен активного сотрудника из `entity_mcp_credentials`, если текущий
grant в `entity_mcp_access` содержит scope `invoice`. `entity_id` становится
actor ID; удаление grant закрывает Invoice на следующем запросе. Ошибка
PostgreSQL закрывает только employee-доступ,
а статические actors из `MCP_INGRESS_ACTOR_TOKENS` сохраняются.

Подключение клиента:

```sh
claude mcp add --transport http cirqle-invoice https://invoice.example/mcp \
  --header "Authorization: Bearer <token>"
```

## Jeff service API

Тот же MCP ingress процесс обслуживает versioned HTTP surface для отдельного
Invoice Email Agent. Пять прежних MCP операций (`submit_invoice`,
`get_invoice_status`, `answer_invoice_clarification`,
`choose_invoice_payment_provider`, `cancel_invoice`) не переименованы и
продолжают работать.

Добавьте в `invoice-mcp.env`:

```sh
export JEFF_API_ENABLED=false
export JEFF_OAUTH_CLIENT_IDS='gbrain_cl_<64 hex>'
export INVOICE_STATUS_REPORTER_OAUTH_CLIENT_IDS='gbrain_cl_<other 64 hex>'
export JEFF_MAX_ATTACHMENT_BYTES=10485760
```

При включённом API оба allowlist обязательны. Jeff caller, status reporter и
`GBRAIN_MCP_INGRESS_CLIENT_ID` должны быть разными GBrain OAuth identities со
scope `invoice`. Invoice Agent проверяет bearer token через GBrain
`/v1/invoice/identity`; raw token и provider credentials не сохраняются.

Доступные операции:

- `GET /v1/jeff/preflight`;
- `POST /v1/jeff/submissions/{id}:submit`;
- `POST /v1/jeff/submissions/{id}:answer`;
- `POST /v1/jeff/submissions/{id}:choose-provider`;
- `POST /v1/jeff/submissions/{id}:cancel`;
- `GET /v1/jeff/submissions/{id}:status`;
- `POST /v1/jeff/submissions/{id}:provider-status` — только отдельный
  allowlisted read-only status reporter.

Каждая mutation содержит schema version, immutable expected revision и
idempotency key. Один OAuth caller может вести несколько submissions: внутри
legacy workflow каждому submission назначается отдельный стабильный actor ID.
GBrain возвращает уже открытый submission при совпадении duplicate fingerprint,
поэтому второй draft path не создаётся.

Создание draft публикует `draft_created`, сохраняет tracked draft и оставляет
submission открытым. Status reporter может записать `drafted`, `payment_sent`
или `missing` только для уже сохранённых provider/draft identifiers. `missing`
даёт `operator_required`; `payment_sent` — единственный успешный terminal
результат. Ordered events сначала записываются в GBrain outbox, затем Jeff
получает подписанный callback; `:status` остаётся bounded fallback.

У одного actor одновременно открыт максимум один run — то же правило, что и
один run на чат в Telegram. `get_invoice_status` без `runId` возвращает текущий
открытый run, поэтому потерянный идентификатор не блокирует actor до idle
timeout.

Инвойс передаётся как `text` либо как `attachmentBase64` вместе с `mediaType`.
Вложение упирается в контекст вызывающей модели, а не в транспорт: 256 KB PDF —
это порядка 90k токенов у неё в окне. Для больших файлов надёжнее текст.

## Конфигурация Worker

```sh
export TELEGRAM_BOT_TOKEN='deployment secret'

export GBRAIN_URL='https://gbrain.example/'
export GBRAIN_WORKER_CLIENT_ID='cirqle-invoice-worker-gbrain'
export GBRAIN_WORKER_CLIENT_SECRET='deployment secret'

export GBRAIN_MODEL_BASE_URL='https://gbrain.example/v1'
export GBRAIN_MODEL_NAME='codex'
export GBRAIN_MODEL_AUTH_TOKEN='deployment secret'

export GBRAIN_MCP_URL='https://gbrain.example/mcp'
export GBRAIN_MCP_CLIENT_ID='cirqle-invoice-worker-read'
export GBRAIN_MCP_CLIENT_SECRET='deployment secret'

export INVOICE_MCP_URL='https://invoice.example/mcp'
export INVOICE_MCP_CLIENT_ID='cirqle-invoice-worker-analysis'
export INVOICE_MCP_CLIENT_SECRET='deployment secret'

export PAYMENT_DRAFT_MCP_URL='https://gbrain.example/mcp'
export PAYMENT_DRAFT_MCP_CLIENT_ID='cirqle-invoice-worker-payment-drafts'
export PAYMENT_DRAFT_MCP_CLIENT_SECRET='deployment secret'

export TEMPORAL_ADDRESS='cirqle-agents.hnbzy.tmprl.cloud:7233'
export TEMPORAL_NAMESPACE='cirqle-agents.hnbzy'
export TEMPORAL_API_KEY='deployment secret'
export TEMPORAL_INVOICE_TASK_QUEUE='invoice-v1'

export INVOICE_WORKER_HEALTH_FILE='/run/cirqle-invoice-worker/healthy'
```

Worker GBrain OAuth client и оба специализированных MCP clients запрашивают
`invoice`; GBrain read MCP client запрашивает `read`. Все четыре clients остаются
credential-wise раздельными. Если secret хранится под другим именем, используется
соответствующая `*_SECRET_ENV` переменная-reference.

Payment-draft connection exact-allowlist'ит только три операции
`create_revolut_invoice_payment_draft`,
`create_mercury_invoice_payment_draft` и
`create_wise_invoice_payment_draft`. Неизвестный или неоднозначный ответ на
вопрос о банке не создаёт side effect: ingress повторно показывает три варианта.

Temporal без API key разрешён только для `localhost`, `127.0.0.1` или `::1`.
Cloud configuration всегда включает TLS, API key и routing metadata полного
namespace.

## Limits

| Переменная | Процесс | Default |
| --- | --- | ---: |
| `MAX_TEXT_CHARACTERS` | оба ingress | `20000` |
| `MCP_INGRESS_MAX_ATTACHMENT_BYTES` | MCP ingress | `262144` |
| `MCP_INGRESS_STATUS_WAIT_MS` | MCP ingress | `25000` |
| `MAX_MEDIA_BYTES` | ingress | `10485760` |
| `GBRAIN_TIMEOUT_MS` | оба | `30000` |
| `TEMPORAL_RPC_TIMEOUT_MS` | оба | `10000` |
| `INVOICE_IDLE_TIMEOUT_MS` | ingress/Workflow | `2592000000` (30 дней) |
| `MAX_MODEL_TURNS` | Worker | `8` |
| `MCP_TIMEOUT_MS` | Worker | `120000` |
| `RUN_TIMEOUT_MS` | Worker | `180000` |
| `MAX_CONCURRENT_ACTIVITIES` | Worker | `2` |

Для Telegram-альбома `MAX_MEDIA_BYTES` ограничивает суммарный размер всех
фотографий и собранного многостраничного PDF.

## Локальная сборка и запуск

Из корня репозитория:

```sh
npm install
npm run check --workspace @cirqle/invoice-agent
npm run build --workspace @cirqle/invoice-agent
npm run start:worker --workspace @cirqle/invoice-agent
npm run start:ingress --workspace @cirqle/invoice-agent
npm run start:mcp --workspace @cirqle/invoice-agent
```

Worker выполняет preflight Temporal, GBrain invoice API и MCP/tool contracts до polling
`invoice-v1`. При провале preflight процесс завершается. После успешного старта
он обновляет `INVOICE_WORKER_HEALTH_FILE` каждые 30 секунд, если путь задан.
Ingress и Worker закрывают собственные Temporal connections при `SIGINT` или
`SIGTERM`.

Одновременно должен работать только один polling ingress для данного Telegram
bot token. Worker допускает горизонтальное масштабирование на той же task queue,
если внешние MCP/provider quotas это позволяют.

## Rollout и rollback

GBrain должен содержать invoice API, закрытые контракты `analyze_invoice` с
`supplementalText` и все три `create_*_invoice_payment_draft`, sibling scopes
`invoice` и `model_invocation`,
provider read-back и идемпотентность по OAuth client ID и `inputRevisionId`.
Более ранняя версия не пройдёт startup preflight.

Точные systemd units и команды приведены в
[runbook](docs/systemd-runbook.md). Production workflow разворачивает только
проверенную ревизию из `main`.

Production переключается только после deploy GBrain invoice API, создания
раздельных OAuth clients и успешного Worker preflight без трафика.

Rollback выполняется fail closed:

1. Остановить приём новых invoice updates ingress-процессом.
2. Оставить Worker работающим, чтобы начатые Workflow дошли до достоверного
   результата или безопасного `operator_required`.
3. Исправить причину и сделать roll forward.
4. Для остановки всех новых объектов отозвать OAuth client, заданный через
   `PAYMENT_DRAFT_MCP_CLIENT_ID`.

Нельзя повторять ревизию с неизвестным исходом до ручной проверки выбранного
провайдера.
