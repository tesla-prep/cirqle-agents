#!/usr/bin/env sh
set -eu

ARCHIVE_PATH="${1:?release archive path is required}"
RUNTIME_ENV_PATH="${2:?runtime environment path is required}"
RELEASE_ID="${3:?release id is required}"

DEPLOY_ROOT=/opt/cirqle-agents
RELEASES_DIR="$DEPLOY_ROOT/releases"
SHARED_DIR="$DEPLOY_ROOT/shared"
CURRENT_LINK="$DEPLOY_ROOT/current"
SERVICE=cirqle-invoice-agent.service
RELEASE_DIR="$RELEASES_DIR/$RELEASE_ID"
NEXT_LINK="$DEPLOY_ROOT/.current-$RELEASE_ID"
RUNTIME_ENV="$SHARED_DIR/invoice-agent.env"
RUNTIME_ENV_BACKUP="$SHARED_DIR/.invoice-agent.env-$RELEASE_ID"
UNIT_PATH="/etc/systemd/system/$SERVICE"
UNIT_BACKUP="$SHARED_DIR/.$SERVICE-$RELEASE_ID"

release_ready=0
changes_started=0
had_runtime_env=0
had_unit=0
previous_release=

fail() {
  echo "[invoice-agent-deploy] $1" >&2
  exit 1
}

cleanup() {
  status=$?
  trap - EXIT

  if [ "$status" -ne 0 ] && [ "$changes_started" -eq 1 ]; then
    rollback
  fi

  rm -f "$ARCHIVE_PATH" "$RUNTIME_ENV_PATH" "$NEXT_LINK"
  rm -f "$RUNTIME_ENV_BACKUP"
  sudo rm -f "$UNIT_BACKUP"

  if [ "$release_ready" -eq 0 ] && [ -d "$RELEASE_DIR" ]; then
    rm -rf "$RELEASE_DIR"
  fi

  exit "$status"
}

rollback() {
  echo "[invoice-agent-deploy] release failed; restoring previous release" >&2

  if [ "$had_runtime_env" -eq 1 ]; then
    mv -f "$RUNTIME_ENV_BACKUP" "$RUNTIME_ENV"
  else
    rm -f "$RUNTIME_ENV"
  fi

  if [ "$had_unit" -eq 1 ]; then
    sudo mv -f "$UNIT_BACKUP" "$UNIT_PATH"
  else
    sudo rm -f "$UNIT_PATH"
  fi
  sudo systemctl daemon-reload || true

  rm -f "$NEXT_LINK"
  if [ -n "$previous_release" ]; then
    ln -s "$previous_release" "$NEXT_LINK"
    mv -Tf "$NEXT_LINK" "$CURRENT_LINK"
    sudo systemctl restart "$SERVICE" || true
  else
    rm -f "$CURRENT_LINK"
    sudo systemctl stop "$SERVICE" || true
  fi
}

case "$RELEASE_ID" in
  *[!0-9a-f-]* | "") fail "invalid release id" ;;
esac

case "$ARCHIVE_PATH" in
  /tmp/cirqle-agents-*.tgz) ;;
  *) fail "invalid release archive path" ;;
esac

case "$RUNTIME_ENV_PATH" in
  /tmp/cirqle-agents-*.env) ;;
  *) fail "invalid runtime environment path" ;;
esac

for command in node npm tar sudo systemctl; do
  command -v "$command" >/dev/null 2>&1 || fail "missing required command: $command"
done

node_major="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
[ "$node_major" -ge 24 ] || fail "Node.js 24 or newer is required"
[ -f "$ARCHIVE_PATH" ] || fail "release archive is missing"
[ -f "$RUNTIME_ENV_PATH" ] || fail "runtime environment file is missing"

awk -F= '
  BEGIN {
    required["TELEGRAM_BOT_TOKEN"] = 1
    required["TELEGRAM_ALLOWED_USER_IDS"] = 1
    required["GBRAIN_MODEL_BASE_URL"] = 1
    required["GBRAIN_MODEL_NAME"] = 1
    required["GBRAIN_MODEL_AUTH_TOKEN"] = 1
    required["GBRAIN_MCP_URL"] = 1
    required["INVOICE_MCP_URL"] = 1
    required["GBRAIN_MCP_CLIENT_ID"] = 1
    required["GBRAIN_MCP_CLIENT_SECRET"] = 1
    required["INVOICE_MCP_CLIENT_ID"] = 1
    required["INVOICE_MCP_CLIENT_SECRET"] = 1
    required["REVOLUT_DRAFT_MCP_URL"] = 1
    required["REVOLUT_DRAFT_MCP_CLIENT_ID"] = 1
    required["REVOLUT_DRAFT_MCP_CLIENT_SECRET"] = 1
    required["ATTACHMENT_UPLOAD_URL"] = 1
  }
  !($1 in required) || seen[$1]++ || length(substr($0, index($0, "=") + 1)) == 0 {
    exit 1
  }
  END {
    for (key in required) {
      if (!seen[key]) exit 1
    }
  }
' "$RUNTIME_ENV_PATH" || fail "runtime environment file has missing, duplicate, empty, or unexpected entries"

if grep -Ev '^[A-Z0-9_]+=[^[:space:]]+$' "$RUNTIME_ENV_PATH" >/dev/null; then
  fail "runtime environment file contains an invalid value"
fi
grep -Eq '^TELEGRAM_BOT_TOKEN=[0-9]+:[A-Za-z0-9_-]+$' "$RUNTIME_ENV_PATH" || fail "runtime environment file is invalid"
grep -Eq '^TELEGRAM_ALLOWED_USER_IDS=[0-9]+(,[0-9]+)*$' "$RUNTIME_ENV_PATH" || fail "Telegram allowlist is invalid"

for key in GBRAIN_MODEL_BASE_URL GBRAIN_MCP_URL INVOICE_MCP_URL REVOLUT_DRAFT_MCP_URL ATTACHMENT_UPLOAD_URL; do
  grep -Eq "^$key=https://[^[:space:]]+$" "$RUNTIME_ENV_PATH" || fail "$key must use HTTPS"
done

for key in GBRAIN_MCP_CLIENT_ID INVOICE_MCP_CLIENT_ID REVOLUT_DRAFT_MCP_CLIENT_ID; do
  grep -Eq "^${key}=gbrain_cl_[a-f0-9]{64}$" "$RUNTIME_ENV_PATH" || fail "$key is invalid"
done

trap cleanup EXIT
trap 'exit 1' HUP INT TERM

sudo install -d -o andrey -g andrey -m 755 \
  "$DEPLOY_ROOT" "$RELEASES_DIR" "$SHARED_DIR"
mkdir "$RELEASE_DIR" || fail "release already exists: $RELEASE_ID"

if tar -tzf "$ARCHIVE_PATH" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
  fail "release archive contains an unsafe path"
fi

echo "[invoice-agent-deploy] preparing release $RELEASE_ID"
tar -xzf "$ARCHIVE_PATH" -C "$RELEASE_DIR"
test -f "$RELEASE_DIR/code/invoice-agent/dist/main.js" || fail "compiled entrypoint is missing"
test -f "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-agent.service" || fail "systemd unit is missing"

(
  cd "$RELEASE_DIR"
  npm ci --omit=dev --ignore-scripts
)

previous_release="$(readlink "$CURRENT_LINK" 2>/dev/null || true)"
case "$previous_release" in
  "$RELEASES_DIR"/*) ;;
  *) previous_release= ;;
esac

if [ -f "$RUNTIME_ENV" ]; then
  cp -p "$RUNTIME_ENV" "$RUNTIME_ENV_BACKUP"
  had_runtime_env=1
fi

if sudo test -f "$UNIT_PATH"; then
  sudo cp -p "$UNIT_PATH" "$UNIT_BACKUP"
  had_unit=1
fi

changes_started=1
install -m 600 "$RUNTIME_ENV_PATH" "$RUNTIME_ENV"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-agent.service" \
  "$UNIT_PATH"
sudo systemctl daemon-reload

ln -s "$RELEASE_DIR" "$NEXT_LINK"
mv -Tf "$NEXT_LINK" "$CURRENT_LINK"

sudo systemctl enable "$SERVICE" >/dev/null
sudo systemctl reset-failed "$SERVICE" 2>/dev/null || true

if ! sudo systemctl restart "$SERVICE"; then
  exit 1
fi

service_pid="$(systemctl show "$SERVICE" -p MainPID --value 2>/dev/null || echo 0)"
case "$service_pid" in
  *[!0-9]* | 0 | "") exit 1 ;;
esac
service_invocation_id="$(systemctl show "$SERVICE" -p InvocationID --value 2>/dev/null || true)"
case "$service_invocation_id" in
  *[!0-9a-f]* | "") exit 1 ;;
esac
[ "${#service_invocation_id}" -eq 32 ] || exit 1

ready=0
attempt=0
while [ "$attempt" -lt 45 ]; do
  sleep 2
  attempt=$((attempt + 1))
  service_state="$(systemctl is-active "$SERVICE" 2>/dev/null || true)"
  service_restarts="$(systemctl show "$SERVICE" -p NRestarts --value 2>/dev/null || echo 1)"
  current_pid="$(systemctl show "$SERVICE" -p MainPID --value 2>/dev/null || echo 0)"
  current_invocation_id="$(systemctl show "$SERVICE" -p InvocationID --value 2>/dev/null || true)"

  if [ "$service_state" != active ] || [ "$service_restarts" -ne 0 ] \
    || [ "$current_pid" != "$service_pid" ] \
    || [ "$current_invocation_id" != "$service_invocation_id" ]; then
    sudo journalctl -u "$SERVICE" -n 30 --no-pager || true
    exit 1
  fi

  if sudo journalctl "_SYSTEMD_INVOCATION_ID=$service_invocation_id" -o cat --no-pager 2>/dev/null \
    | grep -Fq 'telegram_ingress_started'; then
    ready=1
    break
  fi
done

if [ "$ready" -ne 1 ]; then
  sudo journalctl -u "$SERVICE" -n 30 --no-pager || true
  exit 1
fi

release_ready=1
echo "[invoice-agent-deploy] release $RELEASE_ID is active"

find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d \
  -name '[0-9]*-[0-9]*-[0-9a-f]*' -printf '%T@ %f\n' \
  | sort -nr \
  | awk 'NR > 5 { print $2 }' \
  | while IFS= read -r old_release; do
      rm -rf "$RELEASES_DIR/$old_release"
    done
