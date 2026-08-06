# GBrain durable runs contract

Этот контракт обслуживает долговечные процессы разных агентов. Invoice Agent —
первый профиль `invoice`; его поля и машина состояний не становятся общей
моделью остальных агентов.

Исполняемые схемы запросов и ответов клиента находятся в
`src/invoice-snapshots/snapshot-contracts.ts`, а семантические opaque ID — в
`src/invoice-snapshots/identifiers.ts`.

## Логическая модель

- `durable_runs`: тип запуска, внешняя привязка, coarse state, текущая ревизия,
  terminal outcome и сроки хранения.
- `run_snapshots`: неизменяемые версионированные payload агента.
- `run_commands`: идемпотентные команды, actor и привязка к ревизии.
- `side_effect_receipts`: связь run с канонической квитанцией внешнего side
  effect; для Invoice Agent используется тип `revolut_draft` и ключ
  `inputRevisionId`, а provider outcome хранится в `revolut_draft_receipts`.
- `delivery_receipts`: резервирование, подтверждение или неоднозначный результат
  отправки пользователю.

Поиск незавершённого инвойса — индексированный запрос к открытому
`durable_runs` с типом `invoice`. Для одной авторизованной внешней привязки
допускается не более одного открытого invoice run. Отдельная таблица поиска не
нужна.

## Полномочия

Все endpoints требуют OAuth 2.0 client credentials.

- `durable_runs_ingress`: поиск открытого запуска, создание исходного snapshot,
  добавление уточнения и запись пользовательской команды.
- `durable_runs_worker`: preflight, чтение snapshot, запись state/результатов,
  проверка approval, запись side-effect receipt, доставка и finalize.

Ingress client не получает scopes `invoice_analysis` или `revolut_draft`.
OAuth clients с этими scopes принадлежат только Worker и используются через
соответствующие MCP endpoints.

## Ingress API

Все Telegram ID и тексты передаются только в HTTPS body и не возвращаются в
ответе.

| Method | Path | Назначение и идемпотентность |
| --- | --- | --- |
| `POST` | `/v1/durable-runs/invoice/open:find` | Найти единственный открытый run по авторизованным `chatId` и `actorId`. |
| `POST` | `/v1/durable-runs/invoice/sources/text` | Создать исходный текстовый snapshot; ключ — `(channel, updateId)`. |
| `POST` | `/v1/durable-runs/invoice/sources/attachment` | Создать snapshot и долговечное вложение через multipart; ключ — `(channel, updateId)`. |
| `POST` | `/v1/durable-runs/{runId}/invoice/clarifications` | Добавить неизменяемую ревизию; ключ — Telegram `updateId`. |
| `POST` | `/v1/durable-runs/{runId}/invoice/commands` | Записать изменяющую состояние команду `approve`, `reject` или `cancel`; ключ — `(kind, updateId)`. `/status` выполняется как Temporal Query без записи команды. |

Создание источника возвращает `created`, `existing` с теми же `runId`,
`snapshotId`, `inputRevisionId` либо `busy`, если уже открыт другой invoice
run. Approval дополнительно возвращает `approvalId`, неизменно связанный с
`runId`, текущими `snapshotId` и `inputRevisionId`, actor и `commandId`.
Если после одобренной попытки Revolut пользователь выбирает обязательный
`transferReasonCode`, новый `draft_input` хранит ссылки на одобренную
родительскую ревизию и наследует её approval. Повторная команда `/approve` для
этого технического уточнения не нужна. Banking-уточнение меняет данные инвойса,
поэтому проходит повторный анализ и требует нового approval.

## Worker API

| Method | Path | Назначение |
| --- | --- | --- |
| `GET` | `/v1/durable-runs/preflight` | Проверить auth, schema version и доступность хранилища до polling Temporal queue. |
| `PUT` | `/v1/durable-runs/{runId}/state` | Идемпотентно записать coarse Workflow state и текущую ревизию. |
| `POST` | `/v1/durable-runs/{runId}/invoice/analysis-input:load` | Загрузить полный `analyze_invoice` input для точной ревизии. |
| `POST` | `/v1/durable-runs/{runId}/invoice/analysis-results` | Сохранить полный анализ и подготовить стабильную delivery receipt. |
| `POST` | `/v1/durable-runs/{runId}/invoice/review:prepare` | Подготовить review после draft-specific уточнения. |
| `POST` | `/v1/durable-runs/{runId}/invoice/approvals:validate` | Проверить actor и совпадение одобренной ревизии либо её авторизованного `draft_input`-потомка. |
| `POST` | `/v1/durable-runs/{runId}/invoice/draft-input:load` | Повторно проверить approval и вернуть Worker полный draft input. |
| `POST` | `/v1/durable-runs/{runId}/invoice/draft-receipts` | Связать run с канонической provider receipt и подготовить delivery; ключ — `inputRevisionId`. |
| `POST` | `/v1/durable-runs/{runId}/invoice/draft-clarifications` | Создать новую immutable revision для banking или transfer reason. |
| `POST` | `/v1/durable-runs/{runId}/invoice/draft-operator-receipts` | Зафиксировать безопасную категорию неизвестного/неповторяемого результата. |
| `POST` | `/v1/durable-runs/{runId}/deliveries/{deliveryId}:reserve` | Атомарно вернуть `send`, уже `confirmed` либо `operator_required`. |
| `POST` | `/v1/durable-runs/{runId}/deliveries/{deliveryId}:confirm` | Записать подтверждённый Telegram message ID. |
| `POST` | `/v1/durable-runs/{runId}/deliveries/{deliveryId}:ambiguous` | Запретить автоматическую повторную отправку после неизвестного результата. |
| `POST` | `/v1/durable-runs/{runId}/deliveries/{deliveryId}:rejected` | Зафиксировать определённый отказ Telegram. |
| `POST` | `/v1/durable-runs/{runId}:finalize` | Закрыть индекс открытого run и применить retention policy. |

Analysis endpoints идемпотентны по `(runId, snapshotId, inputRevisionId)`.
Draft receipt идемпотентна по `inputRevisionId`. Delivery endpoints
идемпотентны по `deliveryId`; `reserve` обязан быть атомарным.
Идентификаторы `runId` и `deliveryId`, уже присутствующие в path, не
дублируются в JSON body.

## Ошибки и приватность

- `400`/`422`: недопустимый input, не повторять.
- `401`/`403`: auth/scope, не повторять.
- `409`: конфликт текущего состояния или открытого run, не повторять.
- `429`/`5xx`/timeout: временная недоступность; повтор разрешён только для
  идемпотентных storage операций.

Ответы Worker содержат только используемые Workflow opaque ID, bounded status
и delivery ID. Тексты инвойса, вопросы, Telegram ID, invoice values, draft ID и
provider payload никогда не возвращаются в Temporal Activity result.

## Хранение и удаление

- Открытые runs и их необходимые snapshots не удаляются.
- Обычные terminal runs, snapshots и delivery receipts хранятся 90 дней после
  закрытия.
- Подтверждённые draft receipts хранятся не менее 365 дней.
- `operator_required` и неизвестные draft outcomes не удаляются до явного
  разрешения оператором; после разрешения применяется минимум 365 дней.
- Удаление attachment допускается только после истечения связанного snapshot и
  запрещено, пока он нужен открытому run, approval audit или разрешению
  неизвестного side effect.
