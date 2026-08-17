# Invoice Agent Email Service (Jeff)

Отдельный runtime вокруг Invoice Agent. Jeff принимает письма из уже
существующего Gmail‑ящика, ведёт requester/finance коммуникацию и передаёт
инвойсы в Invoice Agent только через его OAuth‑границу. У Jeff нет банковских
credentials и capability для recipient, draft, approval или payment writes.

Этот пакет не встроен в `code/invoice-agent`: Gmail и requester-facing
возможности остаются в отдельном процессе и с отдельными secrets.

## Процессы

- `start:ingress` — HTTP health/readiness и authenticated Gmail/callback ingress;
- `start:worker` — Temporal Worker на `invoice-email-v1`;
- `start:scheduler` — durable reminder/digest dispatcher;
- `config:check` — безопасная проверка конфигурации без печати secrets.

`GET /healthz` проверяет только живость процесса. `GET /readyz` отражает
Temporal, GBrain, Gmail и Telegram. Неуспешный provider preflight оставляет
процесс живым, но unready; некорректная или небезопасная production
конфигурация останавливает startup.

## Конфигурация

Начните с `.env.example`. Оператор подключает существующий Gmail mailbox через
Google OAuth refresh token и Gmail Pub/Sub topic. Адрес ящика, chat IDs,
allowlists и URLs задаются только через environment; в коде их нет.

Обязательные группы secrets разделены:

- Gmail OAuth client secret и refresh token;
- Telegram bot token;
- GBrain OAuth client credentials;
- Invoice Agent OAuth client credentials;
- callback signing key;
- Temporal API key для cloud namespace.

Конфигурация отклоняется, если разные integrations получили один secret.
Production принимает только HTTPS service/callback URLs. Telegram employee и
private finance chats должны иметь разные IDs. Email sender allowlist и
contractor database отсутствуют: provider-authenticated письмо принимается от
любого отправителя, а адрес хранится только как unverified contact metadata.

Feature controls `JEFF_INGRESS_ENABLED`, `JEFF_CALLBACKS_ENABLED`,
`JEFF_OUTBOUND_ENABLED` и `JEFF_LINKED_INVOICE_FETCH_ENABLED` по умолчанию
выключены. Отключение не удаляет GBrain records или Temporal histories.

## Локальная проверка

```sh
npm install
npm run check:invoice-email-agent
npm run build:invoice-email-agent
npm run config:check --workspace @cirqle/invoice-email-agent
```

Для запуска нужны Temporal, GBrain v135+, настроенный Gmail OAuth grant,
Telegram bot и Invoice Agent с Jeff OAuth surface. Никакие реальные credentials
в репозиторий не добавляются.
