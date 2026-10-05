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
WHATSAPP_ACCOUNTS="main" TELEGRAM_ACCOUNTS="test" \
TELEGRAM_API_ID=... TELEGRAM_API_HASH=... ./configure.sh
docker compose up -d
```

`configure.sh` sets relay mode without the sender-name prefix, turns
encryption off (the knowledge-base export needs plaintext) and lists each
account owner as a bridge admin. Re-run it after changing the account list,
then `docker compose restart mautrix-whatsapp mautrix-telegram`.

## One-time server setup

1. Register the first human user; tuwunel makes them server admin and puts
   them in `#admins:messenger.localhost`. Registration token:
   `local-dev-registration`.
2. In that room send `!admin users make-user-admin @relay-bot:messenger.localhost`.
3. Register staff users (for example `anna`, `petr`).

## Run the relay bot

```sh
npm run build:team-messenger-relay-bot
set -a; . deploy/team-messenger/local/data/relay-bot.env; set +a
TEAM_MESSENGER_LISTEN_HOST=0.0.0.0 \
TEAM_MESSENGER_ACCOUNTS=whatsapp:main,telegram:test \
TEAM_MESSENGER_STAFF=@anna:messenger.localhost,@petr:messenger.localhost \
node code/team-messenger-relay-bot/dist/main.js
```

## Log an account in

The owner talks to the bridge bot from a management room. With the appservice
token (`data/relay-bot.env`) and `user_id=@account_whatsapp_main:messenger.localhost`:
create a room inviting `@whatsappbot:messenger.localhost`, then send
`login qr` (or `login phone` for an 8-character pairing code). For Telegram use
`@telegrambot` and `login phone`.
