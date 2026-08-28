# Invoice Agent

Invoice Agent принимает текст, PDF и фотографии из Telegram и ведёт обычный
диалог до создания одного банковского черновика. Пользователь может свободным
текстом ответить на вопрос, исправить несколько полей и выбрать Revolut,
Mercury или Wise в одной реплике. Следующий ответ не привязывается к заранее
выбранному полю.

Обычный текст сразу попадает в диалог и сам по себе не создаёт invoice source
или run. Агент сам решает, является ли сообщение инвойсом и когда вызывать
один из трёх банковских tools. Только при этом вызове исходный текст
пользовательского сообщения неизменно сохраняется в GBrain и анализируется. PDF и изображения
сохраняются до модельного хода, потому что их байты нельзя помещать в историю
Temporal; их валидированный анализ передаётся агенту как `invoiceSource`.

У агента три mutation tools: `create_revolut_invoice_payment_draft`,
`create_mercury_invoice_payment_draft` и `create_wise_invoice_payment_draft`.
Они не используются для чтения документа. Каждый tool применяет только
подтверждённые пользователем исправления и напрямую вызывает банковский API
через принадлежащий Invoice Agent provider adapter. Фраза вроде «это есть в инвойсе»
ссылается на `invoiceSource`, а не сохраняется как значение поля.

Revolut создаёт payment draft, Mercury — запрос платежа в ожидании отдельного
одобрения, Wise — неподтверждённый и непрофинансированный transfer. Агент не
может отправить, профинансировать, запланировать или одобрить платёж.

## Архитектура

- Telegram ingress проверяет allowlist и передаёт каждую полную текстовую
  реплику прямо в разговорный `invoiceWorkflow`. Только вложения сохраняются в
  GBrain на ingress-границе.
- Входящий MCP живёт в том же ingress-процессе, проверяет employee bearer token
  по digest через общий access registry и предоставляет один tool
  `ask_invoice`. MCP caller, как у Stripe и CRM, передаёт `requestId`, текущий
  вопрос и релевантную историю разговора; первый ход может содержать PDF или
  изображение.
- Temporal хранит ограниченную историю реплик и обеспечивает сериализацию
  ходов, отмену и надёжную доставку.
- Worker один раз анализирует каждую immutable source revision, повторно
  использует результат из GBrain, запускает один `InvoiceAgent` и по решению
  агента лениво открывает source из точного пользовательского текста и вызывает
  один из трёх прямых банковских tools.
- GBrain хранит source, техническую проекцию run и delivery records. Invoice
  Agent самостоятельно хранит только идемпотентные provider receipts в своей
  базе. GBrain не участвует в цепочке создания банковского драфта. Состояния
  `queued`, `analyzing` и `creating_draft` не определяют смысл следующей
  пользовательской реплики.

Отдельного MCP-процесса, Jeff API, legacy recognition workflow и старых
`submit/status/clarify/provider/cancel` MCP tools нет.

Доступные команды:

- `/reject` — закрыть текущий run;
- `/cancel` — отменить run до подтверждённого provider side effect;
- `/status` — показать технический coarse state.

После подтверждённого provider mutation автоматическая отмена запрещена.
При неоднозначном результате агент ограниченно повторяет ту же идемпотентную
операцию: provider adapter сверяет существующий черновик через банковский API и
возвращает успех только после подтверждения. Если банк всё ещё недоступен для
проверки, source остаётся активным для безопасной повторной попытки позже.

## Конфигурация Telegram ingress

```sh
export TELEGRAM_BOT_TOKEN='deployment secret'
export TELEGRAM_ALLOWED_USER_IDS='123456789,987654321'
export GBRAIN_URL='https://gbrain.example/'
export GBRAIN_INGRESS_CLIENT_ID='gbrain_cl_<64 hex>'
export GBRAIN_INGRESS_CLIENT_SECRET='deployment secret'
export GBRAIN_MODEL_NAME='codex'
export MCP_INGRESS_HOST='127.0.0.1'
export MCP_INGRESS_PORT='8790'
export MCP_INGRESS_ACCESS_REGISTRY_DATABASE_URL='postgres://...'
export TEMPORAL_ADDRESS='cirqle-agents.hnbzy.tmprl.cloud:7233'
export TEMPORAL_NAMESPACE='cirqle-agents.hnbzy'
export TEMPORAL_API_KEY='deployment secret'
export TEMPORAL_INVOICE_TASK_QUEUE='invoice-v1'
```

## Конфигурация Worker

```sh
export TELEGRAM_BOT_TOKEN='deployment secret'
export GBRAIN_URL='https://gbrain.example/'
export GBRAIN_WORKER_CLIENT_ID='gbrain_cl_<64 hex>'
export GBRAIN_WORKER_CLIENT_SECRET='deployment secret'

export GBRAIN_MODEL_BASE_URL='https://gbrain.example/v1'
export GBRAIN_MODEL_NAME='codex'
export GBRAIN_MODEL_AUTH_TOKEN='deployment secret'

export INVOICE_MCP_URL='https://invoice.example/mcp'
export INVOICE_MCP_CLIENT_ID='gbrain_cl_<64 hex>'
export INVOICE_MCP_CLIENT_SECRET='deployment secret'
export INVOICE_PROVIDER_DATABASE_URL='postgres://...'

export INVOICE_REVOLUT_CLIENT_ID='deployment credential'
export INVOICE_REVOLUT_ISSUER='deployment credential'
export INVOICE_REVOLUT_PRIVATE_KEY_PATH='/protected/revolut-private-key.pem'
export INVOICE_REVOLUT_REFRESH_TOKEN_PATH='/protected/revolut-refresh-token'

export INVOICE_MERCURY_DRAFTS_ENABLED='true'
export INVOICE_MERCURY_TOKEN_PATH='/protected/mercury-token'
export INVOICE_MERCURY_CREDENTIAL_OWNER='production'
export INVOICE_MERCURY_SOURCE_ACCOUNTS='USD:account-id'

export INVOICE_WISE_DRAFTS_ENABLED='true'
export INVOICE_WISE_TOKEN_PATH='/protected/wise-token'
export INVOICE_WISE_PRIVATE_KEY_PATH='/protected/wise-private-key.pem'
export INVOICE_WISE_CREDENTIAL_OWNER='production'
export INVOICE_WISE_PROFILE_ID='profile-id'
export INVOICE_WISE_SOURCE_BALANCES='USD:balance-id'
export INVOICE_WISE_CORRIDORS='USD:USD'

export TEMPORAL_ADDRESS='cirqle-agents.hnbzy.tmprl.cloud:7233'
export TEMPORAL_NAMESPACE='cirqle-agents.hnbzy'
export TEMPORAL_API_KEY='deployment secret'
export TEMPORAL_INVOICE_TASK_QUEUE='invoice-v1'
export INVOICE_WORKER_HEALTH_FILE='/run/cirqle-invoice-worker/healthy'
```

Модель видит только три банковских mutation tools:

- `create_revolut_invoice_payment_draft`;
- `create_mercury_invoice_payment_draft`;
- `create_wise_invoice_payment_draft`.

Основные limits: `MAX_TEXT_CHARACTERS=20000`,
`MAX_MEDIA_BYTES=10485760`, `INVOICE_IDLE_TIMEOUT_MS=2592000000`,
`MCP_INGRESS_MAX_ATTACHMENT_BYTES=262144`, `MAX_MODEL_TURNS=8`,
`MCP_TIMEOUT_MS=120000`, `RUN_TIMEOUT_MS=180000`.

## Проверка и запуск

```sh
npm run check --workspace @cirqle/invoice-agent
npm run build --workspace @cirqle/invoice-agent
npm run start:worker --workspace @cirqle/invoice-agent
npm run start:ingress --workspace @cirqle/invoice-agent
```

Worker до polling проверяет Temporal, GBrain invoice API, invoice-analysis MCP,
собственную receipt database и файлы банковских credentials. Ingress и Worker
закрывают Temporal connections при `SIGINT` и
`SIGTERM`. Production units и порядок безопасного rollout описаны в
[systemd runbook](docs/systemd-runbook.md).
