# Invoice Agent

Invoice Agent принимает текст, PDF и фотографии из Telegram, распознаёт инвойс
через OpenAI Agents SDK и детерминированно создаёт черновик платежа в Revolut.
Модель маршрутизирует tools, но run останавливается на `analyze_invoice`:
application code использует структурированный результат MCP напрямую, без
модельного пересказа. Draft tool application code также вызывает напрямую.

Мозг пилота — существующий Codex provider внутри GBrain. Invoice Agent использует
стандартный `OpenAIProvider` Agents SDK против Responses-compatible GBrain
endpoint и не запускает локальный Codex/Claude CLI. Device authentication,
обновление токенов и model discovery остаются в GBrain. `OPENAI_API_KEY`,
`CODEX_API_KEY` и `ANTHROPIC_API_KEY` в Invoice Agent не нужны. Hosted OpenAI
tracing и sensitive-data logging отключены.

## Workflow и границы

1. Application code проверяет обязательный Telegram user allowlist.
2. Для нового инвойса создаётся `inputRevisionId`; ответы на уточнения сохраняют
   revision и повторно используют исходный text/attachment.
3. Текст передаётся inline в bounded-виде. PDF/JPEG/PNG/WEBP сначала скачивается
   во временный каталог `0700`, проверяется и загружается в attachment ingress.
4. Модель получает flat v1 input: `inputRevisionId` и ровно один из
   bounded `text` либо opaque `attachmentId` с `mediaType`. Bounded Telegram
   caption передаётся рядом с attachment как untrusted `supplementalText` и
   сохраняется между уточнениями. File URL, bot token и local path в MCP не
   передаются.
5. Модель видит только GBrain tools `query`, `search`, `get_page` и Invoice tool
   `analyze_invoice`. После `analyze_invoice` Agents SDK завершает run его tool
   result без дополнительного модельного шага. Результат принимается только
   после schema validation, проверки обязательных полей и точного совпадения
   `inputRevisionId`.
6. Все недостающие поля показываются одним сообщением. Пользователь может
   ответить по одному либо сразу несколькими строками `field: value`.
7. Отдельный MCP-клиент со scope `revolut_draft` вызывает только
   `create_revolut_invoice_payment_draft`. Этот клиент и tool не передаются
   модели.
8. Успех принимается только для `schemaVersion: "1"`, `draft_created`, provider
   `revolut`, точной текущей revision, непустого `draftId` и boolean
   `idempotentReplay`.
9. Недостающие поддерживаемые банковские поля снова проходят через
   `analyze_invoice` с той же revision. Причина перевода принимается только как
   точный код из вариантов, возвращённых Revolut.

Invoice Agent создаёт только черновик. Отправка, подтверждение, планирование или
одобрение платежа не входят в его capabilities. Дополнительного Telegram-
подтверждения перед созданием черновика нет.

## GBrain model endpoint

GBrain должен опубликовать используемую Invoice Agent часть OpenAI Responses
contract поверх уже существующего Codex provider: instructions/history,
function tools, tool results, structured output и non-streaming response.

Codex subscription/device authentication настраивается на стороне GBrain.
`GBRAIN_MODEL_AUTH_TOKEN` — отдельный service credential между Invoice Agent и
GBrain, а не upstream OpenAI API key. Consumer-side provider fallback отсутствует.

## Обязательная конфигурация

```sh
export TELEGRAM_BOT_TOKEN='deployment secret'
export TELEGRAM_ALLOWED_USER_IDS='123456789,987654321'

export GBRAIN_MODEL_BASE_URL='https://gbrain.example/v1'
export GBRAIN_MODEL_NAME='codex'
export GBRAIN_MODEL_AUTH_TOKEN='deployment secret'

export GBRAIN_MCP_URL='https://gbrain.example/mcp'
export GBRAIN_MCP_CLIENT_ID='cirqle-invoice-agent'
export GBRAIN_MCP_CLIENT_SECRET='deployment secret'

export INVOICE_MCP_URL='https://invoice.example/mcp'
export INVOICE_MCP_CLIENT_ID='cirqle-invoice-agent'
export INVOICE_MCP_CLIENT_SECRET='deployment secret'

export REVOLUT_DRAFT_MCP_URL='https://gbrain.example/mcp'
export REVOLUT_DRAFT_MCP_CLIENT_ID='cirqle-invoice-agent-revolut-draft'
export REVOLUT_DRAFT_MCP_CLIENT_SECRET='deployment secret'

export ATTACHMENT_UPLOAD_URL='https://invoice.example/invoice-attachments'
```

MCP URL могут совпадать. Три клиента остаются логически и credential-wise
раздельными: GBrain client запрашивает scope `read`, Invoice client — sibling
scope `invoice_analysis`, Revolut draft client — sibling scope
`revolut_draft`. Для draft client зарегистрируйте отдельный confidential OAuth
client; `read` и административные scopes не заменяют `revolut_draft`. MCP SDK
выполняет OAuth discovery, `client_credentials`, token cache и обновление после
`401`. Attachment ingress переиспользует bearer token и client identity Invoice
MCP, отдельный attachment secret не нужен. Если secret хранится под другим
именем, задайте reference, например
`REVOLUT_DRAFT_MCP_CLIENT_SECRET_ENV=MY_REVOLUT_DRAFT_SECRET`. Значения секретов,
банковские поля и raw tool payloads логировать запрещено.

Attachment ingress принимает authenticated `POST` raw media body с MIME в
`Content-Type` и revision в `X-Input-Revision-Id`. Multipart, filename, URL и
path metadata не принимаются. Ответ имеет camelCase v1 contract:

```json
{
  "attachmentId": "64-character-lowercase-hex-id",
  "inputRevisionId": "current-revision-id",
  "mediaType": "application/pdf",
  "expiresAt": "2026-08-04T18:00:00Z"
}
```

Удаление выполняется `DELETE {ATTACHMENT_UPLOAD_URL}/{attachmentId}`. Ответы
`404` и `410` считаются уже очищенным/истёкшим attachment.

## Limits

Все limits имеют безопасные defaults и могут быть переопределены:

| Переменная | Default |
| --- | ---: |
| `MAX_TEXT_CHARACTERS` | `20000` |
| `MAX_MEDIA_BYTES` | `10485760` |
| `MAX_QUEUE_SIZE` | `20` |
| `MAX_CONCURRENT_RUNS` | `2` |
| `MAX_MODEL_TURNS` | `8` |
| `MCP_TIMEOUT_MS` | `30000` |
| `RUN_TIMEOUT_MS` | `180000` |
| `CLARIFICATION_TTL_MS` | `1800000` |

Локальные model subprocesses отсутствуют. После `analyze_invoice` второй
model loop не запускается: tool result сразу становится результатом run.
MCP-вызовы ограничены `MCP_TIMEOUT_MS`; `RUN_TIMEOUT_MS` задаёт окно очистки
временных файлов.

## Запуск

Из корня репозитория:

```sh
npm install
npm run check --workspace @cirqle/invoice-agent
npm run build --workspace @cirqle/invoice-agent
npm start --workspace @cirqle/invoice-agent
```

Startup завершится до polling, если обязательная model/MCP/attachment
configuration невалидна либо MCP endpoint/tool contract недоступен. Фактическая
готовность GBrain model endpoint проверяется первым model request. Одновременно
должен работать только один long-polling process с данным Telegram bot token.

## Требуемая ревизия GBrain и развёртывание

GBrain должен содержать закрытые контракты `analyze_invoice` с
`supplementalText` и `create_revolut_invoice_payment_draft`, sibling scopes
`invoice_analysis`/`revolut_draft`, provider read-back и идемпотентность по OAuth
client ID и `inputRevisionId`. Более ранняя версия не пройдёт startup preflight.

Порядок controlled smoke в staging:

1. Использовать отдельный Revolut sandbox/staging account и allowlisted Telegram
   user.
2. Отправить один тестовый инвойс с однозначными реквизитами и, если Revolut
   запросит причину, ответить точным предложенным кодом.
3. Убедиться, что Telegram вернул `Draft ID`, а в Revolut появился только
   черновик: без отправки, approval и schedule.
4. Повторить тот же tool input с тем же `inputRevisionId` только для проверки
   `idempotentReplay: true`; новый черновик появиться не должен.

Для rollback откатывается только Invoice Agent до версии без прямого draft
вызова либо отключается его отдельный OAuth client. Уже созданные drafts и
idempotency receipts в GBrain не удаляются. Revision с неизвестным исходом нельзя
повторять до ручной проверки Revolut.

Для Telegram-альбома Invoice Agent обрабатывает только первый полученный photo
update и отправляет один итоговый ответ. Остальные фото той же media group
отсекаются до скачивания и распознавания. Объединённое распознавание
многостраничного альбома в этом этапе не поддерживается.

Логи содержат только технические identifiers и категории. Текст/caption,
filename, temp path, attachment ID, invoice fields, prompts, model/tool
arguments/results, raw remote errors и auth data логировать
запрещено.
