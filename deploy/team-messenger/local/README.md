# Team Messenger local stand

Matrix (tuwunel), mautrix-whatsapp, mautrix-telegram, Element and Cinny in
Docker, for developing the relay bot without a server.

| Service | Address |
| --- | --- |
| tuwunel | http://127.0.0.1:8008, server name `messenger.localhost` |
| Element | http://127.0.0.1:8080 |
| Cinny | http://127.0.0.1:8081 |
| relay bot | runs on the host, port 9010 |

## Start

```sh
# Real Telegram credentials from my.telegram.org; without them the
# Telegram bridge exits with "api_hash is required".
TELEGRAM_API_ID=... TELEGRAM_API_HASH=... ../configure.sh local
docker compose up -d
```

`configure.sh` sets relay mode without the sender-name prefix, makes
`@relay-bot` the only bridge admin, turns encryption off (the knowledge-base
export needs plaintext), raises the media limit to 100 MB, and writes the relay
bot's environment to `data/relay-bot.env` (secrets included, mode 600).

## One-time server setup

1. Register the first human user; tuwunel makes them server admin and puts
   them in `#admins:messenger.localhost`. Registration token:
   `local-dev-registration`.
2. In that room send `!admin users make-user-admin @relay-bot:messenger.localhost`.
3. Register staff users (for example `anna`) and list them in
   `TEAM_MESSENGER_STAFF` in `data/relay-bot.env`, or grant them later with
   `POST /api/staff/anna/grant`.

## Run the relay bot

```sh
npm run build:team-messenger-relay-bot
set -a; . deploy/team-messenger/local/data/relay-bot.env; set +a
node code/team-messenger-relay-bot/dist/main.js
```

## Connect an account

Ask for a link the way Directory will, then open it and scan the QR:

```sh
. deploy/team-messenger/local/data/relay-bot.env
curl -s -X POST http://127.0.0.1:9020/api/accounts/telegram/anna/invite \
  -H "Authorization: Bearer $TEAM_MESSENGER_ADMIN_API_TOKEN" \
  -H 'Content-Type: application/json' -d '{"displayName": "Анна Иванова"}'
curl -s http://127.0.0.1:9020/api/accounts -H "Authorization: Bearer $TEAM_MESSENGER_ADMIN_API_TOKEN"
```

Use `whatsapp/<name>` for a shared WhatsApp number. The page also offers a
phone-number flow (pairing code for WhatsApp, login code for Telegram).
