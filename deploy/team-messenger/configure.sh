#!/usr/bin/env bash
# Prepares a Team Messenger stand (local/ or prod/): generates bridge configs,
# applies the relay-mode settings the team setup depends on, registers both
# bridges and the relay bot as appservices on tuwunel, and writes the relay
# bot's environment. Safe to re-run; generated secrets are kept.
#
# Every connected account (a WhatsApp number, a teacher's Telegram) is owned by
# its own Matrix user `@account_<bridge>_<name>`. Owners and staff are plain
# bridge users; `@relay-bot` is the only bridge admin and turns relay on in
# each chat, so connecting a new account needs no change here.
#
# Usage: TELEGRAM_API_ID=... TELEGRAM_API_HASH=... deploy/team-messenger/configure.sh local
#        (prod values: see deploy/team-messenger/prod/README.md)
set -euo pipefail
cd "$(dirname "$0")/${1:?stand directory, e.g. local or prod}"

SERVER_NAME=${SERVER_NAME:-messenger.localhost}
RELAY_BOT_URL=${RELAY_BOT_URL:-http://host.docker.internal:9010}
BOT_HOMESERVER_URL=${BOT_HOMESERVER_URL:-http://127.0.0.1:8008}
CONNECTION_PUBLIC_URL=${CONNECTION_PUBLIC_URL:-http://127.0.0.1:9020}
CONNECTION_LISTEN_HOST=${CONNECTION_LISTEN_HOST:-127.0.0.1}
TELEGRAM_PROVISIONING_URL=${TELEGRAM_PROVISIONING_URL:-http://127.0.0.1:29317}
WHATSAPP_PROVISIONING_URL=${WHATSAPP_PROVISIONING_URL:-http://127.0.0.1:29318}

mkdir -p data/tuwunel data/appservices data/whatsapp data/telegram

yq() { docker run --rm -u "$(id -u):$(id -g)" -v "$PWD/data:/workdir" mikefarah/yq:4 "$@"; }

configure_bridge() {
  local bridge=$1 image=$2 port=$3
  if [ ! -f "data/$bridge/config.yaml" ]; then
    docker run --rm -v "$PWD/data/$bridge:/data" "$image" >/dev/null
  fi
  yq -i "
    .homeserver.address = \"http://tuwunel:8008\" |
    .homeserver.domain = \"$SERVER_NAME\" |
    .appservice.address = \"http://mautrix-$bridge:$port\" |
    .appservice.hostname = \"0.0.0.0\" |
    .appservice.port = $port |
    .database.type = \"sqlite3-fk-wal\" |
    .database.uri = \"file:/data/bridge.db?_txlock=immediate\" |
    .bridge.permissions = {\"*\": \"relay\", \"$SERVER_NAME\": \"user\", \"@relay-bot:$SERVER_NAME\": \"admin\"} |
    .bridge.kick_matrix_users = false |
    .matrix.message_status_events = true |
    .bridge.relay.enabled = true |
    .bridge.relay.admin_only = true |
    .bridge.relay.prefer_default = false |
    .bridge.relay.message_formats.\"m.text\" = \"{{ .Message }}\" |
    .bridge.relay.message_formats.\"m.notice\" = \"{{ .Message }}\" |
    .bridge.relay.message_formats.\"m.emote\" = \"{{ .Message }}\" |
    .bridge.relay.message_formats.\"m.file\" = \"{{ .Caption }}\" |
    .bridge.relay.message_formats.\"m.image\" = \"{{ .Caption }}\" |
    .bridge.relay.message_formats.\"m.audio\" = \"{{ .Caption }}\" |
    .bridge.relay.message_formats.\"m.video\" = \"{{ .Caption }}\" |
    .bridge.relay.message_formats.\"m.location\" = \"{{ .Caption }}\" |
    .encryption.allow = false |
    .encryption.default = false |
    .backfill.enabled = true |
    .provisioning.allow_matrix_auth = false |
    .logging.writers |= map(select(.type == \"stdout\"))
  " "$bridge/config.yaml"
  if [ ! -f "data/$bridge/registration.yaml" ]; then
    docker run --rm -v "$PWD/data/$bridge:/data" "$image" >/dev/null
  fi
  cp "data/$bridge/registration.yaml" "data/appservices/$bridge.yaml"
}

configure_bridge whatsapp dock.mau.dev/mautrix/whatsapp:latest 29318
configure_bridge telegram dock.mau.dev/mautrix/telegram:latest 29317

# A newly linked WhatsApp number brings a year of history: the phone sends it
# only when asked at linking (full sync), and each new chat gets up to 1000 of
# its messages. The bridge sends full_sync_config only when all three are set.
# Keep operator-defined labels and proxy routes.
yq -i '
  .network.history_sync.request_full_sync = true |
  .network.history_sync.full_sync_config.days_limit = 365 |
  .network.history_sync.full_sync_config.size_mb_limit = 2048 |
  .network.history_sync.full_sync_config.storage_quota_mb = 10240 |
  .backfill.max_initial_messages = 1000 |
  (.network.os_name | select(. == "Mautrix-WhatsApp bridge" or . == null)) = "Linux" |
  (.network.browser_name | select(. == "unknown" or . == null)) = "chrome"
' whatsapp/config.yaml

# Contacts are named as on WhatsApp, without the bridge's default " (WA)": the
# inbox beside each chat already says which messenger it is. Changing it renames
# every contact as the bridge next syncs them (after a restart, `sync contacts`).
yq -i '.network.displayname_template = "{{or .BusinessName .PushName .Phone .RedactedPhone \"Unknown user\"}}"' whatsapp/config.yaml
chmod 600 data/whatsapp/config.yaml

if [ -n "${TELEGRAM_API_ID:-}" ]; then
  yq -i ".network.api_id = ${TELEGRAM_API_ID} | .network.api_hash = \"${TELEGRAM_API_HASH}\"" telegram/config.yaml
fi

# Relay bot environment: keep values that already exist, add missing ones.
relay_umask=$(umask)
umask 077
touch data/relay-bot.env
chmod 600 data/relay-bot.env
set_env() {
  { grep -v "^$1=" data/relay-bot.env || true; echo "$1=$2"; } > data/relay-bot.env.tmp
  mv data/relay-bot.env.tmp data/relay-bot.env
}
keep_env() { grep -q "^$1=" data/relay-bot.env || set_env "$1" "$2"; }
keep_env TEAM_MESSENGER_HOMESERVER_URL "$BOT_HOMESERVER_URL"
keep_env TEAM_MESSENGER_SERVER_NAME "$SERVER_NAME"
keep_env TEAM_MESSENGER_AS_TOKEN "$(openssl rand -hex 32)"
keep_env TEAM_MESSENGER_HS_TOKEN "$(openssl rand -hex 32)"
# Learning Center's appservice: the relay bot registers it with the current staff;
# the AS token also goes to Learning Center (see prod/README.md).
keep_env TEAM_MESSENGER_LEARNING_CENTER_AS_TOKEN "$(openssl rand -hex 32)"
keep_env TEAM_MESSENGER_LEARNING_CENTER_HS_TOKEN "$(openssl rand -hex 32)"
keep_env TEAM_MESSENGER_LISTEN_HOST 0.0.0.0
keep_env TEAM_MESSENGER_STAFF ""
keep_env WHATSAPP_RELINK_MAX_ATTEMPTS 3
keep_env WHATSAPP_RELINK_BACKOFF_MINUTES 5,15,60
keep_env WHATSAPP_RELINK_POLL_TTL_MINUTES 10
keep_env WHATSAPP_RELINK_CODE_RESEND_MINUTES 3
keep_env WHATSAPP_MANUAL_LOGIN_PAUSE_MINUTES 5
keep_env WHATSAPP_FIRST_CHAT_WINDOW_HOURS 48
keep_env WHATSAPP_MIRROR_TYPING false
keep_env TEAM_MESSENGER_CONNECTION_SECRET "$(openssl rand -hex 32)"
keep_env TEAM_MESSENGER_CONNECTION_PUBLIC_URL "$CONNECTION_PUBLIC_URL"
keep_env TEAM_MESSENGER_CONNECTION_LISTEN_HOST "$CONNECTION_LISTEN_HOST"
keep_env TEAM_MESSENGER_ADMIN_API_TOKEN "$(openssl rand -hex 32)"
keep_env TEAM_MESSENGER_TELEGRAM_PROVISIONING_URL "$TELEGRAM_PROVISIONING_URL"
keep_env TEAM_MESSENGER_WHATSAPP_PROVISIONING_URL "$WHATSAPP_PROVISIONING_URL"
# Bridges generate their provisioning secrets; keep the bot in sync with them.
set_env TEAM_MESSENGER_TELEGRAM_PROVISIONING_SECRET "$(yq '.provisioning.shared_secret' telegram/config.yaml)"
set_env TEAM_MESSENGER_WHATSAPP_PROVISIONING_SECRET "$(yq '.provisioning.shared_secret' whatsapp/config.yaml)"
# Teacher number pool: service sessions sign in with the bridge's Telegram app;
# the key seals their sessions and cloud passwords on the homeserver.
set_env TEAM_MESSENGER_TELEGRAM_API_ID "$(yq '.network.api_id' telegram/config.yaml)"
set_env TEAM_MESSENGER_TELEGRAM_API_HASH "$(yq '.network.api_hash' telegram/config.yaml)"
keep_env TEAM_MESSENGER_TELEGRAM_SECRETS_KEY "$(openssl rand -hex 32)"
chmod 600 data/relay-bot.env
umask "$relay_umask"
# shellcheck disable=SC1091
. data/relay-bot.env

cat > data/appservices/relay-bot.yaml <<EOF
id: team-messenger-relay-bot
url: $RELAY_BOT_URL
as_token: $TEAM_MESSENGER_AS_TOKEN
hs_token: $TEAM_MESSENGER_HS_TOKEN
sender_localpart: relay-bot
rate_limited: false
# Staff read receipts and typing, which the owner repeats (element-chats/read-typing-mirror.ts).
receive_ephemeral: true
de.sorunome.msc2409.push_ephemeral: true
namespaces:
  users:
    - exclusive: true
      regex: '@account_.*:${SERVER_NAME//./\\.}'
    # Contacts staff pick in Element's own search (element-chats/new-chat-users.ts).
    - exclusive: true
      regex: '@newchat_.*:${SERVER_NAME//./\\.}'
EOF

# Sygnal's VAPID key pair for CIRQLE Messenger's notifications, made once.
../sygnal-keys.sh "$(basename "$PWD")"

echo "Configured $(pwd). Start with: docker compose up -d"
