#!/usr/bin/env sh
set -eu

ARCHIVE_PATH="${1:?release archive path is required}"
INGRESS_ENV_PATH="${2:?ingress environment path is required}"
WORKER_ENV_PATH="${3:?worker environment path is required}"
RELEASE_ID="${4:?release id is required}"

DEPLOY_ROOT=/opt/cirqle-agents
RELEASES_DIR="$DEPLOY_ROOT/releases"
SHARED_DIR="$DEPLOY_ROOT/shared"
CURRENT_LINK="$DEPLOY_ROOT/current"
INGRESS_SERVICE=cirqle-invoice-agent.service
WORKER_SERVICE=cirqle-invoice-worker.service
RELEASE_DIR="$RELEASES_DIR/$RELEASE_ID"
NEXT_LINK="$DEPLOY_ROOT/.current-$RELEASE_ID"
INGRESS_ENV="$SHARED_DIR/invoice-ingress.env"
WORKER_ENV="$SHARED_DIR/invoice-worker.env"
INGRESS_ENV_BACKUP="$SHARED_DIR/.invoice-ingress.env-$RELEASE_ID"
WORKER_ENV_BACKUP="$SHARED_DIR/.invoice-worker.env-$RELEASE_ID"
INGRESS_UNIT_PATH="/etc/systemd/system/$INGRESS_SERVICE"
WORKER_UNIT_PATH="/etc/systemd/system/$WORKER_SERVICE"
INGRESS_UNIT_BACKUP="$SHARED_DIR/.$INGRESS_SERVICE-$RELEASE_ID"
WORKER_UNIT_BACKUP="$SHARED_DIR/.$WORKER_SERVICE-$RELEASE_ID"

release_ready=0
changes_started=0
had_ingress_env=0
had_worker_env=0
had_ingress_unit=0
had_worker_unit=0
previous_release=

fail() {
  echo "[invoice-agent-deploy] $1" >&2
  exit 1
}

wait_for_service_log() {
  service="$1"
  marker="$2"
  health_file="${3:-}"
  service_pid="$(systemctl show "$service" -p MainPID --value 2>/dev/null || echo 0)"
  case "$service_pid" in
    *[!0-9]* | 0 | "") return 1 ;;
  esac
  service_invocation_id="$(systemctl show "$service" -p InvocationID --value 2>/dev/null || true)"
  case "$service_invocation_id" in
    *[!0-9a-f]* | "") return 1 ;;
  esac
  [ "${#service_invocation_id}" -eq 32 ] || return 1

  ready=0
  attempt=0
  while [ "$attempt" -lt 45 ]; do
    sleep 2
    attempt=$((attempt + 1))
    service_state="$(systemctl is-active "$service" 2>/dev/null || true)"
    service_restarts="$(systemctl show "$service" -p NRestarts --value 2>/dev/null || echo 1)"
    current_pid="$(systemctl show "$service" -p MainPID --value 2>/dev/null || echo 0)"
    current_invocation_id="$(systemctl show "$service" -p InvocationID --value 2>/dev/null || true)"

    if [ "$service_state" != active ] || [ "$service_restarts" -ne 0 ] \
      || [ "$current_pid" != "$service_pid" ] \
      || [ "$current_invocation_id" != "$service_invocation_id" ]; then
      sudo journalctl -u "$service" -n 30 --no-pager || true
      return 1
    fi

    if sudo journalctl "_SYSTEMD_INVOCATION_ID=$service_invocation_id" -o cat --no-pager 2>/dev/null \
      | grep -Fq "$marker"; then
      if [ -z "$health_file" ] || sudo test -s "$health_file"; then
        ready=1
        break
      fi
    fi
  done

  if [ "$ready" -ne 1 ]; then
    sudo journalctl -u "$service" -n 30 --no-pager || true
    return 1
  fi
}

cleanup() {
  status=$?
  trap - EXIT

  if [ "$status" -ne 0 ] && [ "$changes_started" -eq 1 ]; then
    rollback
  fi

  rm -f "$ARCHIVE_PATH" "$INGRESS_ENV_PATH" "$WORKER_ENV_PATH" "$NEXT_LINK"
  rm -f "$INGRESS_ENV_BACKUP" "$WORKER_ENV_BACKUP"
  sudo rm -f "$INGRESS_UNIT_BACKUP" "$WORKER_UNIT_BACKUP"

  if [ "$release_ready" -eq 0 ] && [ -d "$RELEASE_DIR" ]; then
    rm -rf "$RELEASE_DIR"
  fi

  exit "$status"
}

rollback() {
  echo "[invoice-agent-deploy] release failed; restoring previous release" >&2

  if [ "$had_ingress_env" -eq 1 ]; then
    mv -f "$INGRESS_ENV_BACKUP" "$INGRESS_ENV"
  else
    rm -f "$INGRESS_ENV"
  fi
  if [ "$had_worker_env" -eq 1 ]; then
    mv -f "$WORKER_ENV_BACKUP" "$WORKER_ENV"
  else
    rm -f "$WORKER_ENV"
  fi

  if [ "$had_ingress_unit" -eq 1 ]; then
    sudo mv -f "$INGRESS_UNIT_BACKUP" "$INGRESS_UNIT_PATH"
  else
    sudo rm -f "$INGRESS_UNIT_PATH"
  fi
  if [ "$had_worker_unit" -eq 1 ]; then
    sudo mv -f "$WORKER_UNIT_BACKUP" "$WORKER_UNIT_PATH"
  else
    sudo rm -f "$WORKER_UNIT_PATH"
  fi
  sudo systemctl daemon-reload || true

  rm -f "$NEXT_LINK"
  if [ -n "$previous_release" ]; then
    ln -s "$previous_release" "$NEXT_LINK"
    mv -Tf "$NEXT_LINK" "$CURRENT_LINK"
    sudo systemctl restart "$WORKER_SERVICE" || true
    sudo systemctl restart "$INGRESS_SERVICE" || true
  else
    rm -f "$CURRENT_LINK"
    sudo systemctl stop "$INGRESS_SERVICE" || true
    sudo systemctl stop "$WORKER_SERVICE" || true
  fi
}

case "$RELEASE_ID" in
  *[!0-9a-f-]* | "") fail "invalid release id" ;;
esac

case "$ARCHIVE_PATH" in
  /tmp/cirqle-agents-*.tgz) ;;
  *) fail "invalid release archive path" ;;
esac

case "$INGRESS_ENV_PATH" in
  /tmp/cirqle-agents-*-ingress.env) ;;
  *) fail "invalid ingress environment path" ;;
esac

case "$WORKER_ENV_PATH" in
  /tmp/cirqle-agents-*-worker.env) ;;
  *) fail "invalid worker environment path" ;;
esac

for command in node npm tar sudo systemctl; do
  command -v "$command" >/dev/null 2>&1 || fail "missing required command: $command"
done

node_major="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
[ "$node_major" -ge 24 ] || fail "Node.js 24 or newer is required"
[ -f "$ARCHIVE_PATH" ] || fail "release archive is missing"
[ -f "$INGRESS_ENV_PATH" ] || fail "ingress environment file is missing"
[ -f "$WORKER_ENV_PATH" ] || fail "worker environment file is missing"

awk -F= '
  BEGIN {
    required["TELEGRAM_BOT_TOKEN"] = 1
    required["TELEGRAM_ALLOWED_USER_IDS"] = 1
    required["GBRAIN_SNAPSHOT_URL"] = 1
    required["GBRAIN_SNAPSHOT_INGRESS_CLIENT_ID"] = 1
    required["GBRAIN_SNAPSHOT_INGRESS_CLIENT_SECRET"] = 1
    required["TEMPORAL_ADDRESS"] = 1
    required["TEMPORAL_NAMESPACE"] = 1
    required["TEMPORAL_API_KEY"] = 1
    required["TEMPORAL_INVOICE_TASK_QUEUE"] = 1
  }
  !($1 in required) || seen[$1]++ || length(substr($0, index($0, "=") + 1)) == 0 { exit 1 }
  END { for (key in required) if (!seen[key]) exit 1 }
' "$INGRESS_ENV_PATH" || fail "ingress environment file has missing, duplicate, empty, or unexpected entries"

awk -F= '
  BEGIN {
    required["TELEGRAM_BOT_TOKEN"] = 1
    required["GBRAIN_SNAPSHOT_URL"] = 1
    required["GBRAIN_SNAPSHOT_WORKER_CLIENT_ID"] = 1
    required["GBRAIN_SNAPSHOT_WORKER_CLIENT_SECRET"] = 1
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
    required["TEMPORAL_ADDRESS"] = 1
    required["TEMPORAL_NAMESPACE"] = 1
    required["TEMPORAL_API_KEY"] = 1
    required["TEMPORAL_INVOICE_TASK_QUEUE"] = 1
    required["INVOICE_WORKER_HEALTH_FILE"] = 1
  }
  !($1 in required) || seen[$1]++ || length(substr($0, index($0, "=") + 1)) == 0 { exit 1 }
  END { for (key in required) if (!seen[key]) exit 1 }
' "$WORKER_ENV_PATH" || fail "worker environment file has missing, duplicate, empty, or unexpected entries"

for env_file in "$INGRESS_ENV_PATH" "$WORKER_ENV_PATH"; do
  if grep -Ev '^[A-Z0-9_]+=[^[:space:]]+$' "$env_file" >/dev/null; then
    fail "runtime environment file contains an invalid value"
  fi
  grep -Eq '^TELEGRAM_BOT_TOKEN=[0-9]+:[A-Za-z0-9_-]+$' "$env_file" || fail "Telegram bot token is invalid"
  grep -Eq '^GBRAIN_SNAPSHOT_URL=https://[^[:space:]]+$' "$env_file" || fail "GBRAIN_SNAPSHOT_URL must use HTTPS"
  grep -Eq '^TEMPORAL_ADDRESS=[A-Za-z0-9.-]+:[0-9]+$' "$env_file" || fail "TEMPORAL_ADDRESS is invalid"
  grep -Eq '^TEMPORAL_NAMESPACE=[A-Za-z0-9._-]+$' "$env_file" || fail "TEMPORAL_NAMESPACE is invalid"
  grep -Eq '^TEMPORAL_API_KEY=[^[:space:]]+$' "$env_file" || fail "TEMPORAL_API_KEY is invalid"
  grep -Eq '^TEMPORAL_INVOICE_TASK_QUEUE=[A-Za-z0-9._-]+$' "$env_file" || fail "TEMPORAL_INVOICE_TASK_QUEUE is invalid"
done

grep -Eq '^TELEGRAM_ALLOWED_USER_IDS=[0-9]+(,[0-9]+)*$' "$INGRESS_ENV_PATH" || fail "Telegram allowlist is invalid"
grep -Eq '^GBRAIN_SNAPSHOT_INGRESS_CLIENT_ID=gbrain_cl_[a-f0-9]{64}$' "$INGRESS_ENV_PATH" || fail "ingress snapshot client ID is invalid"
grep -Eq '^GBRAIN_SNAPSHOT_WORKER_CLIENT_ID=gbrain_cl_[a-f0-9]{64}$' "$WORKER_ENV_PATH" || fail "worker snapshot client ID is invalid"

for key in GBRAIN_MODEL_BASE_URL GBRAIN_MCP_URL INVOICE_MCP_URL REVOLUT_DRAFT_MCP_URL; do
  grep -Eq "^$key=https://[^[:space:]]+$" "$WORKER_ENV_PATH" || fail "$key must use HTTPS"
done

for key in GBRAIN_MCP_CLIENT_ID INVOICE_MCP_CLIENT_ID REVOLUT_DRAFT_MCP_CLIENT_ID; do
  grep -Eq "^${key}=gbrain_cl_[a-f0-9]{64}$" "$WORKER_ENV_PATH" || fail "$key is invalid"
done

grep -Eq '^INVOICE_WORKER_HEALTH_FILE=/run/cirqle-invoice-worker/healthy$' "$WORKER_ENV_PATH" || fail "worker health path is invalid"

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
test -f "$RELEASE_DIR/code/invoice-agent/dist/worker-main.js" || fail "compiled Worker entrypoint is missing"
test -f "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-agent.service" || fail "ingress systemd unit is missing"
test -f "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-worker.service" || fail "Worker systemd unit is missing"

(
  cd "$RELEASE_DIR"
  npm ci --omit=dev --ignore-scripts
)

previous_release="$(readlink "$CURRENT_LINK" 2>/dev/null || true)"
case "$previous_release" in
  "$RELEASES_DIR"/*) ;;
  *) previous_release= ;;
esac

if [ -f "$INGRESS_ENV" ]; then
  cp -p "$INGRESS_ENV" "$INGRESS_ENV_BACKUP"
  had_ingress_env=1
fi
if [ -f "$WORKER_ENV" ]; then
  cp -p "$WORKER_ENV" "$WORKER_ENV_BACKUP"
  had_worker_env=1
fi

if sudo test -f "$INGRESS_UNIT_PATH"; then
  sudo cp -p "$INGRESS_UNIT_PATH" "$INGRESS_UNIT_BACKUP"
  had_ingress_unit=1
fi
if sudo test -f "$WORKER_UNIT_PATH"; then
  sudo cp -p "$WORKER_UNIT_PATH" "$WORKER_UNIT_BACKUP"
  had_worker_unit=1
fi

changes_started=1
install -m 600 "$INGRESS_ENV_PATH" "$INGRESS_ENV"
install -m 600 "$WORKER_ENV_PATH" "$WORKER_ENV"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-agent.service" \
  "$INGRESS_UNIT_PATH"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-worker.service" \
  "$WORKER_UNIT_PATH"
sudo systemctl daemon-reload

ln -s "$RELEASE_DIR" "$NEXT_LINK"
mv -Tf "$NEXT_LINK" "$CURRENT_LINK"

sudo systemctl enable "$WORKER_SERVICE" "$INGRESS_SERVICE" >/dev/null
sudo systemctl reset-failed "$WORKER_SERVICE" "$INGRESS_SERVICE" 2>/dev/null || true

if ! sudo systemctl restart "$WORKER_SERVICE"; then
  exit 1
fi
if ! wait_for_service_log "$WORKER_SERVICE" 'invoice_worker_started' '/run/cirqle-invoice-worker/healthy'; then
  exit 1
fi

if ! sudo systemctl restart "$INGRESS_SERVICE"; then
  exit 1
fi
if ! wait_for_service_log "$INGRESS_SERVICE" 'telegram_ingress_started'; then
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
