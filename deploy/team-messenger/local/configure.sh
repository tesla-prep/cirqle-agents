#!/usr/bin/env bash
# Prepares the local Team Messenger stand: generates bridge configs, applies the
# relay-mode settings the team setup depends on, and registers both bridges and
# the relay bot as appservices on tuwunel. Safe to re-run; tokens are kept.
#
# Every connected account (the WhatsApp number, each teacher's Telegram) is owned
# by its own Matrix user `@account_<bridge>_<name>`, driven by the relay bot.
# Owners are bridge admins so they can run `set-relay` in their portal rooms;
# staff get the `relay` level, so their messages go out through the owner's login.
#
# Usage: WHATSAPP_ACCOUNTS="main" TELEGRAM_ACCOUNTS="test" \
#        TELEGRAM_API_ID=... TELEGRAM_API_HASH=... ./configure.sh
set -euo pipefail
cd "$(dirname "$0")"

SERVER_NAME=messenger.localhost
WHATSAPP_ACCOUNTS=${WHATSAPP_ACCOUNTS:-main}
TELEGRAM_ACCOUNTS=${TELEGRAM_ACCOUNTS:-test}
RELAY_BOT_URL=${RELAY_BOT_URL:-http://host.docker.internal:9010}

mkdir -p data/tuwunel data/appservices data/whatsapp data/telegram

yq() { docker run --rm -u "$(id -u):$(id -g)" -v "$PWD/data:/workdir" mikefarah/yq:4 "$@"; }

owner_permissions() {
  local bridge=$1 accounts=$2 entries="\"*\": \"relay\", \"$SERVER_NAME\": \"relay\""
  for account in $accounts; do
    entries="$entries, \"@account_${bridge}_${account}:$SERVER_NAME\": \"admin\""
  done
  echo "{$entries}"
}

configure_bridge() {
  local bridge=$1 image=$2 port=$3 accounts=$4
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
    .bridge.permissions = $(owner_permissions "$bridge" "$accounts") |
    .bridge.kick_matrix_users = false |
    .bridge.relay.enabled = true |
    .bridge.relay.admin_only = false |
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
    .logging.writers |= map(select(.type == \"stdout\"))
  " "$bridge/config.yaml"
  if [ ! -f "data/$bridge/registration.yaml" ]; then
    docker run --rm -v "$PWD/data/$bridge:/data" "$image" >/dev/null
  fi
  cp "data/$bridge/registration.yaml" "data/appservices/$bridge.yaml"
}

configure_bridge whatsapp dock.mau.dev/mautrix/whatsapp:latest 29318 "$WHATSAPP_ACCOUNTS"
configure_bridge telegram dock.mau.dev/mautrix/telegram:latest 29317 "$TELEGRAM_ACCOUNTS"

if [ -n "${TELEGRAM_API_ID:-}" ]; then
  yq -i ".network.api_id = ${TELEGRAM_API_ID} | .network.api_hash = \"${TELEGRAM_API_HASH}\"" telegram/config.yaml
fi

if [ ! -f data/relay-bot.env ]; then
  cat > data/relay-bot.env <<EOF
TEAM_MESSENGER_HOMESERVER_URL=http://localhost:8008
TEAM_MESSENGER_SERVER_NAME=$SERVER_NAME
TEAM_MESSENGER_AS_TOKEN=$(openssl rand -hex 32)
TEAM_MESSENGER_HS_TOKEN=$(openssl rand -hex 32)
TEAM_MESSENGER_LISTEN_PORT=9010
TEAM_MESSENGER_STAFF=
EOF
fi
# shellcheck disable=SC1091
. data/relay-bot.env
cat > data/appservices/relay-bot.yaml <<EOF
id: team-messenger-relay-bot
url: $RELAY_BOT_URL
as_token: $TEAM_MESSENGER_AS_TOKEN
hs_token: $TEAM_MESSENGER_HS_TOKEN
sender_localpart: relay-bot
rate_limited: false
namespaces:
  users:
    - exclusive: true
      regex: '@account_.*:${SERVER_NAME//./\\.}'
EOF

echo "Configured. Start with: docker compose up -d"
