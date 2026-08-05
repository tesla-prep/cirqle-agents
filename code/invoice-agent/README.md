# Invoice Agent

Invoice Agent принимает текст, PDF и фотографии из Telegram, запускает
распознавание через OpenAI Agents SDK и возвращает русскую сводку либо вопросы
для уточнения. Используется архитектура variant B: модель выбирает инструмент,
а `Runner` Agents SDK выполняет MCP-вызов и продолжает tool loop.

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
4. Модель получает только flat v1 input: `inputRevisionId` и ровно один из
   bounded `text` либо opaque `attachmentId` с `mediaType`. Telegram caption,
   file URL, bot token, local path, Base64 и document bytes модели не передаются.
5. Модель видит только `gbrain` tools `query`, `search`, `get_page` и Invoice tool
   `analyze_invoice`. Agents SDK публикует их с server prefix.
6. `analysis_complete` принимается только при наличии успешного
   `analyze_invoice` для текущей revision и полном совпадении final output с
   validated tool evidence.

В этом этапе нет banking tools. Machine-ready `AnalysisCompleted` предназначен
для автоматического перехода к provider-specific draft tool в следующей задаче.
Дополнительного Telegram-подтверждения перед будущим созданием драфта не будет;
отправка денег в scope Invoice Agent не входит.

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
export INVOICE_MCP_URL='https://invoice.example/mcp'
export GBRAIN_MCP_CLIENT_ID='cirqle-invoice-agent'
export GBRAIN_MCP_CLIENT_SECRET='deployment secret'
export INVOICE_MCP_CLIENT_ID='cirqle-invoice-agent'
export INVOICE_MCP_CLIENT_SECRET='deployment secret'

export ATTACHMENT_UPLOAD_URL='https://invoice.example/invoice-attachments'
```

`GBRAIN_MCP_URL` и `INVOICE_MCP_URL` могут совпадать. Клиенты всё равно остаются
логически раздельными и используют разные OAuth clients/tool filters. GBrain
client запрашивает scope `read`, Invoice client — sibling scope
`invoice_analysis`. MCP SDK выполняет OAuth discovery, `client_credentials`,
token cache и обновление после `401`. Attachment ingress переиспользует bearer
token и client identity Invoice MCP, отдельный attachment secret не нужен. Если
secret хранится под другим именем, задайте reference, например
`GBRAIN_MCP_CLIENT_SECRET_ENV=MY_GBRAIN_SECRET`; в модель попадает только каталог
tools, но не credential.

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

Локальные model subprocesses отсутствуют. Model request ограничивается общим
`RUN_TIMEOUT_MS`; tool loop дополнительно ограничен `MAX_MODEL_TURNS`.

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

Для Telegram-альбома Invoice Agent обрабатывает только первый полученный photo
update и отправляет один итоговый ответ. Остальные фото той же media group
отсекаются до скачивания и распознавания. Объединённое распознавание
многостраничного альбома в этом этапе не поддерживается.

Логи содержат только технические identifiers и категории. Текст/caption,
filename, temp path, attachment ID, invoice fields, prompts, model/tool
arguments/results, raw remote errors и auth data логировать
запрещено.
