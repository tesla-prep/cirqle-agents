# Invoice Agent

Invoice Agent принимает текст, PDF и фотографии из Telegram и ведёт обычный
диалог до создания одного банковского черновика. Пользователь может свободным
текстом ответить на вопрос, исправить несколько полей и выбрать Revolut,
Mercury или Wise в одной реплике. Следующий ответ не привязывается к заранее
выбранному полю.

Обычный текст сразу попадает в диалог и сам по себе не создаёт invoice source
или run. Агент сам решает, является ли сообщение запросом на создание или
продолжение черновика. Приветствия, общие вопросы и несвязанные сообщения не
вызывают банковские tools. Перед вызовом банковского tool агент одним коротким
сообщением запрашивает все известные ему отсутствующие или неоднозначные данные:
банк, сумму, валюту, получателя или тип получателя. В одном сообщении может быть
несколько вопросов. Остальные специфичные требования он не предсказывает, а
получает из ответа выбранного банковского tool.
Только при этом вызове исходный текст пользовательского сообщения неизменно
сохраняется в GBrain и анализируется. PDF и изображения
сохраняются до модельного хода, потому что их байты нельзя помещать в историю
Temporal; Worker загружает исходные байты и передаёт их основному агенту как
native PDF/image input через GBrain Model Gateway. Отдельного invoice analyzer
и промежуточного структурированного результата нет. Агент уточняет только
отсутствующие или неоднозначные существенные данные и не требует подтверждения
всех распознанных полей. Если в инвойсе нет банковского
`paymentReference`, tool формирует его из номера, назначения или даты инвойса.
Название поставщика не требуется, если получатель платежа уже известен.
Для каждого банка агент отдельно передаёт подтверждённый тип получателя:
физическое лицо (`personal`) или компания (`business`). Платёжный rail не
угадывается: Mercury требует его явно, а Revolut и Wise возвращают допустимые
варианты, когда для реквизитов доступно несколько маршрутов. Provider adapter
возвращает агенту точные названия всех недостающих или отклонённых банком полей
одной пачкой. Перед вопросом пользователю следующий model turn перечитывает
исходный PDF, изображение или текст по каждому полю из этой пачки. Найденные
значения используются для повторного вызова того же банковского tool, а обо всех
оставшихся проблемах агент спрашивает одним сообщением, не откладывая часть из
них на следующий ход.
Ответ пользователя передаётся обратно под тем же именем; Wise повторно
запрашивает динамические recipient/transfer requirements после полей с
`refreshRequirementsOnChange`.

У агента три mutation tools: `create_revolut_invoice_payment_draft`,
`create_mercury_invoice_payment_draft` и `create_wise_invoice_payment_draft`.
Они не используются для чтения документа. При вызове агент передаёт все
конкретные значения, которые извлёк из исходника и разговора, а tool напрямую
вызывает банковский API через принадлежащий Invoice Agent provider adapter.
Фраза вроде «это есть в инвойсе» остаётся контекстом разговора, а не значением
банковского поля.

Перед первым банковским вызовом агент читает получателей, уже сохранённых в
выбранном банке, через `list_saved_payment_recipients`: имя, тип, страну банка,
rail и последние четыре цифры счёта. Полный номер счёта модели не передаётся.
Модель сама решает, какой сохранённый получатель — плательщик по инвойсу:
разница в пунктуации, регистре, «Inc/Ltd» или добавленном совладельце не мешает,
а другая компания, страна или человек — это другой получатель. Выбранный
`savedRecipientId` код проверяет по свежему списку банка и платит только на
сохранённый счёт; реквизиты в инвойсе тогда не нужны. Если в инвойсе указан
другой счёт, чем у сохранённого получателя с тем же именем, черновик не
создаётся (`saved_recipient_account_mismatch`), пока пользователь явно не
подтвердит новые реквизиты (`confirmNewRecipient`). В ответе агент называет
получателя и окончание счёта, отмечает отличие имени от инвойса и предупреждает,
если получатель новый.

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
- Worker загружает текущую immutable source revision из GBrain и передаёт сырой
  текст, PDF или изображение в тот же `InvoiceAgent`, у которого есть три прямых
  банковских tools. Для обычного текста source лениво открывается из точного
  пользовательского сообщения только при первом банковском вызове.
- GBrain хранит source, техническую проекцию run и delivery records. Invoice
  Agent самостоятельно хранит только идемпотентные provider receipts в своей
  базе. GBrain не участвует в цепочке создания банковского драфта. Состояния
  `queued`, `analyzing` и `creating_draft` не определяют смысл следующей
  пользовательской реплики.

Отдельного MCP-процесса, legacy recognition workflow и старых
`submit/status/clarify/provider/cancel` MCP tools нет. Опциональный HTTP API
`/v1/jeff/*` подключает email adapter к тому же разговорному runtime.

## Jeff email adapter

По умолчанию `JEFF_API_ENABLED=false`. При включении ingress обслуживает
`GET /v1/jeff/preflight`, `GET /v1/jeff/submissions/{id}:status` и POST-команды
`submit`, `answer`, `choose-provider`, `cancel`, `provider-status` на том же
порту, что `/mcp`. Employee MCP token не заменяет service OAuth.

```text
Jeff → authenticated command → private GBrain command + revision
                                  ↓
                       Temporal command workflow
                                  ↓
                     Invoice Agent worker / runtime
                                  ↓
             private result → tracked draft → status outbox → Jeff
```

`submit` сохраняет исходник и запрашивает finance review. Банк разрешает
`choose-provider` или поле `provider` в самом `submit`: Jeff передаёт его, когда
инвойс прислал человек из finance-чата и назвал банк. Тогда анализ начинается
сразу, без finance review. Runtime проверяет это разрешение перед банковским
вызовом. Свободный ответ отправителя не меняет банк. Вопросы
возвращаются как `requester_clarification` и продолжают ту же source revision.
Пока draft не создан, finance может сменить банк той же `choose-provider`:
Invoice Agent заново проверяет инвойс по требованиям нового банка. Если у
другого банка по этой revision остался draft receipt (draft создан или результат
неизвестен), смена переводит запрос оператору.
После создания черновика по заявке Jeff workflow команды запускает
`jeffPaymentWatchWorkflow`. Раз в 3 часа он читает черновик в банке (только
GET): Revolut — `state` платежа в черновике, Mercury — статус заявки на
одобрение и её транзакции (`requestId`), Wise — статус перевода. Когда банк
сообщает об оплате или черновик больше нельзя оплатить (удалён, отклонён,
отменён, возвращён), наблюдатель отправляет обычную команду `provider-status`
внутри worker. Jeff получает `payment_sent` или ручную проверку с причиной
`draft_missing`. Неизвестный статус банка означает «ждём», оплата без ответа
банка не засчитывается. Черновики, созданные людьми через Telegram и MCP,
не отслеживаются.

Ответ о статусе содержит `selectedProvider` (текущий банк или `null`), а при
переводе оператору — `operatorReason`: причину от банковского инструмента
(`auth`, `unknown_outcome` и т.д.), `draft_missing`, `other_bank_draft`,
`command_failed`, `not_invoice` или `unexpected_outcome`. Jeff по ним объясняет
остановку людям; выкатывать это можно только после Jeff, который принимает поля.
Команда, результат и timestamp сохраняются до публикации callback; повторы
используют те же IDs и provider receipts. В историю Temporal попадают только
opaque command references. Исчерпание повторов переводит запрос оператору.

В ingress и worker задайте отдельную processor identity:

```sh
export JEFF_API_ENABLED='true'
export GBRAIN_JEFF_PROCESSOR_CLIENT_ID='gbrain_cl_<64 hex>'
export GBRAIN_JEFF_PROCESSOR_CLIENT_SECRET='deployment secret'
export JEFF_OAUTH_CLIENT_IDS='gbrain_cl_<Jeff caller 64 hex>'
# Optional: only an independently configured read-only status reporter.
export INVOICE_STATUS_REPORTER_OAUTH_CLIENT_IDS='gbrain_cl_<reporter 64 hex>'
```

Processor не совпадает с caller или reporter. Его OAuth credentials используются
только для GBrain target records. Банковские credentials остаются в worker.
В Jeff `INVOICE_AGENT_PROCESSOR_CLIENT_ID` должен совпадать с этим processor,
а `INVOICE_AGENT_CLIENT_ID` — с caller allowlist. Jeff сохраняет caller ID в
initial submission revision; прежние submissions без этого поля не принимаются.
Worker и ingress должны иметь одинаковый флаг и processor ID.

`provider-status` принимает только отдельную reporter identity, текущую revision,
совпадающий draft и timestamp новее последнего наблюдения (допуск часов вперёд —
60 секунд). Автоматического bank status reconciler в этом репозитории нет.
Черновик не считается оплатой. После черновика отмена через Jeff запрещена.
Налоги, W-9/W-8 и проверка обязательства этим adapter не реализуются.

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

Модель видит один read-only tool и три банковских mutation tools:

- `list_saved_payment_recipients`;
- `create_revolut_invoice_payment_draft`;
- `create_mercury_invoice_payment_draft`;
- `create_wise_invoice_payment_draft`.

Основные limits: `MAX_TEXT_CHARACTERS=20000`,
`MAX_MEDIA_BYTES=10485760`, `INVOICE_IDLE_TIMEOUT_MS=2592000000`,
`MCP_INGRESS_MAX_ATTACHMENT_BYTES=262144`, `MAX_MODEL_TURNS=8`,
`RUN_TIMEOUT_MS=180000`.

## Проверка и запуск

```sh
npm run check --workspace @cirqle/invoice-agent
npm run build --workspace @cirqle/invoice-agent
npm run start:worker --workspace @cirqle/invoice-agent
npm run start:ingress --workspace @cirqle/invoice-agent
```

Worker до polling проверяет Temporal, GBrain invoice API, собственную receipt
database и файлы банковских credentials. GBrain Responses endpoint служит
Model Gateway и принимает ограниченные inline PDF/image inputs. Ingress и
Worker закрывают Temporal connections при `SIGINT` и
`SIGTERM`. Production units и порядок безопасного rollout описаны в
[systemd runbook](docs/systemd-runbook.md).

`answer` может нести `source` — исправленный инвойс от отправителя. Invoice
Agent открывает новую версию (новый `requestId`, тот же actor, поэтому GBrain
закрывает прежнюю), сохраняет выбранный банк и историю разговора и проверяет
инвойс заново. Если у любого банка осталась квитанция по прежней версии,
замена не выполняется, запрос уходит оператору с причиной
`earlier_version_draft`.

Jeff также принимает `answer` до выбора банка: правка сохраняется в разговоре,
а запрос остаётся на finance review. Банковский runtime запускается только после
явного выбора банка finance; правка сама по себе не разрешает создание draft.
