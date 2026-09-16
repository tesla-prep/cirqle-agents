#!/usr/bin/env sh
set -eu

ARCHIVE_PATH="${1:?release archive path is required}"
RUNTIME_ENV_PATH="${2:?runtime environment path is required}"
RELEASE_ID="${3:?release id is required}"

DEPLOY_ROOT=/opt/cirqle-agents/invoice-email
RELEASES_DIR="$DEPLOY_ROOT/releases"
STATE_DIR="$DEPLOY_ROOT/shared"
CURRENT_LINK="$DEPLOY_ROOT/current"
INGRESS_SERVICE=cirqle-invoice-email-agent.service
WORKER_SERVICE=cirqle-invoice-email-worker.service
SCHEDULER_SERVICE=cirqle-invoice-email-scheduler.service
INGRESS_UNIT_PATH="/etc/systemd/system/$INGRESS_SERVICE"
WORKER_UNIT_PATH="/etc/systemd/system/$WORKER_SERVICE"
SCHEDULER_UNIT_PATH="/etc/systemd/system/$SCHEDULER_SERVICE"
# All three units read one environment file; keep the path the units declare.
RUNTIME_ENV=/opt/cirqle-agents/shared/invoice-email-agent.env
RELEASE_DIR="$RELEASES_DIR/$RELEASE_ID"
NEXT_LINK="$DEPLOY_ROOT/.current-$RELEASE_ID"
RUNTIME_ENV_BACKUP="$STATE_DIR/.invoice-email-agent.env-$RELEASE_ID"
INGRESS_UNIT_BACKUP="$STATE_DIR/.$INGRESS_SERVICE-$RELEASE_ID"
WORKER_UNIT_BACKUP="$STATE_DIR/.$WORKER_SERVICE-$RELEASE_ID"
SCHEDULER_UNIT_BACKUP="$STATE_DIR/.$SCHEDULER_SERVICE-$RELEASE_ID"

release_ready=0
changes_started=0
had_runtime_env=0
had_ingress_unit=0
had_worker_unit=0
had_scheduler_unit=0
previous_release=

fail() {
  echo "[invoice-email-deploy] $1" >&2
  exit 1
}

restore_unit() {
  service="$1"
  unit_path="$2"
  backup="$3"
  existed="$4"
  if [ "$existed" -eq 1 ]; then
    sudo mv -f "$backup" "$unit_path"
  else
    sudo systemctl disable "$service" >/dev/null 2>&1 || true
    sudo rm -f "$unit_path"
  fi
}

rollback() {
  echo "[invoice-email-deploy] release failed; restoring previous release" >&2

  if [ "$had_runtime_env" -eq 1 ]; then
    mv -f "$RUNTIME_ENV_BACKUP" "$RUNTIME_ENV"
  else
    rm -f "$RUNTIME_ENV"
  fi
  restore_unit "$INGRESS_SERVICE" "$INGRESS_UNIT_PATH" \
    "$INGRESS_UNIT_BACKUP" "$had_ingress_unit"
  restore_unit "$WORKER_SERVICE" "$WORKER_UNIT_PATH" \
    "$WORKER_UNIT_BACKUP" "$had_worker_unit"
  restore_unit "$SCHEDULER_SERVICE" "$SCHEDULER_UNIT_PATH" \
    "$SCHEDULER_UNIT_BACKUP" "$had_scheduler_unit"

  rm -f "$NEXT_LINK"
  if [ -n "$previous_release" ]; then
    ln -s "$previous_release" "$NEXT_LINK"
    mv -Tf "$NEXT_LINK" "$CURRENT_LINK"
  else
    rm -f "$CURRENT_LINK"
  fi

  sudo systemctl daemon-reload || true
  for entry in \
    "$SCHEDULER_SERVICE:$had_scheduler_unit" \
    "$WORKER_SERVICE:$had_worker_unit" \
    "$INGRESS_SERVICE:$had_ingress_unit"; do
    service="${entry%:*}"
    existed="${entry##*:}"
    if [ -n "$previous_release" ] && [ "$existed" -eq 1 ]; then
      sudo systemctl restart "$service" || true
    else
      sudo systemctl stop "$service" || true
    fi
  done
}

cleanup() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ] && [ "$changes_started" -eq 1 ] \
    && [ "$release_ready" -eq 0 ]; then
    rollback
  fi

  rm -f "$ARCHIVE_PATH" "$RUNTIME_ENV_PATH" "$NEXT_LINK" "$RUNTIME_ENV_BACKUP"
  sudo rm -f "$INGRESS_UNIT_BACKUP" "$WORKER_UNIT_BACKUP" "$SCHEDULER_UNIT_BACKUP"
  if [ "$release_ready" -eq 0 ] && [ -d "$RELEASE_DIR" ]; then
    rm -rf "$RELEASE_DIR"
  fi
  exit "$status"
}

wait_for_service() {
  service="$1"
  marker="$2"
  health_file="${3:-}"
  service_pid="$(systemctl show "$service" -p MainPID --value 2>/dev/null || echo 0)"
  case "$service_pid" in
    *[!0-9]* | 0 | "") return 1 ;;
  esac
  invocation_id="$(systemctl show "$service" -p InvocationID --value 2>/dev/null || true)"
  case "$invocation_id" in
    *[!0-9a-f]* | "") return 1 ;;
  esac
  [ "${#invocation_id}" -eq 32 ] || return 1

  attempt=0
  while [ "$attempt" -lt 45 ]; do
    sleep 2
    attempt=$((attempt + 1))
    state="$(systemctl is-active "$service" 2>/dev/null || true)"
    restarts="$(systemctl show "$service" -p NRestarts --value 2>/dev/null || echo 1)"
    current_pid="$(systemctl show "$service" -p MainPID --value 2>/dev/null || echo 0)"
    current_invocation_id="$(systemctl show "$service" -p InvocationID --value 2>/dev/null || true)"
    if [ "$state" != active ] || [ "$restarts" -ne 0 ] \
      || [ "$current_pid" != "$service_pid" ] \
      || [ "$current_invocation_id" != "$invocation_id" ]; then
      sudo journalctl -u "$service" -n 30 --no-pager || true
      return 1
    fi
    if sudo journalctl "_SYSTEMD_INVOCATION_ID=$invocation_id" -o cat --no-pager 2>/dev/null \
      | grep -Fq "$marker"; then
      if [ -z "$health_file" ] || sudo test -s "$health_file"; then
        return 0
      fi
    fi
  done

  sudo journalctl -u "$service" -n 30 --no-pager || true
  return 1
}

case "$RELEASE_ID" in
  *[!0-9a-f-]* | "") fail "invalid release id" ;;
esac
case "$ARCHIVE_PATH" in
  /tmp/cirqle-invoice-email-*.tgz) ;;
  *) fail "invalid release archive path" ;;
esac
case "$RUNTIME_ENV_PATH" in
  /tmp/cirqle-invoice-email-*-runtime.env) ;;
  *) fail "invalid runtime environment path" ;;
esac

for command in node npm tar sudo systemctl; do
  command -v "$command" >/dev/null 2>&1 || fail "missing required command: $command"
done
node_major="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
[ "$node_major" -ge 24 ] || fail "Node.js 24 or newer is required"
[ -f "$ARCHIVE_PATH" ] || fail "release archive is missing"
[ -f "$RUNTIME_ENV_PATH" ] || fail "runtime environment file is missing"

awk '
  !/^[A-Z0-9_]+=[^[:space:]]+$/ { exit 1 }
  {
    key = $0
    sub(/=.*/, "", key)
    if (seen[key]++) exit 1
  }
' "$RUNTIME_ENV_PATH" || fail "runtime environment file has an invalid or duplicate entry"

trap cleanup EXIT
trap 'exit 1' HUP INT TERM

sudo install -d -o andrey -g andrey -m 755 \
  "$DEPLOY_ROOT" "$RELEASES_DIR" "$STATE_DIR"
mkdir "$RELEASE_DIR" || fail "release already exists: $RELEASE_ID"
if tar -tzf "$ARCHIVE_PATH" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
  fail "release archive contains an unsafe path"
fi

echo "[invoice-email-deploy] preparing release $RELEASE_ID"
tar -xzf "$ARCHIVE_PATH" -C "$RELEASE_DIR"
for entrypoint in main.js worker-main.js scheduler-main.js config-check.js; do
  test -f "$RELEASE_DIR/code/invoice-email-agent/dist/$entrypoint" \
    || fail "compiled entrypoint is missing: $entrypoint"
done
for unit in "$INGRESS_SERVICE" "$WORKER_SERVICE" "$SCHEDULER_SERVICE"; do
  test -f "$RELEASE_DIR/deploy/invoice-email-agent/$unit" \
    || fail "systemd unit is missing: $unit"
done
(
  cd "$RELEASE_DIR"
  npm_install_cache="$(mktemp -d "${TMPDIR:-/tmp}/cirqle-npm-cache.XXXXXX")"
  trap 'rm -rf "$npm_install_cache"' EXIT
  trap 'exit 1' HUP INT TERM
  npm ci --omit=dev --ignore-scripts --cache "$npm_install_cache"
)
node --env-file="$RUNTIME_ENV_PATH" \
  "$RELEASE_DIR/code/invoice-email-agent/dist/config-check.js"

previous_release="$(readlink "$CURRENT_LINK" 2>/dev/null || true)"
case "$previous_release" in
  "$RELEASES_DIR"/*) ;;
  *) previous_release= ;;
esac
if [ -f "$RUNTIME_ENV" ]; then
  cp -p "$RUNTIME_ENV" "$RUNTIME_ENV_BACKUP"
  had_runtime_env=1
fi
if sudo test -f "$INGRESS_UNIT_PATH"; then
  sudo cp -p "$INGRESS_UNIT_PATH" "$INGRESS_UNIT_BACKUP"
  had_ingress_unit=1
fi
if sudo test -f "$WORKER_UNIT_PATH"; then
  sudo cp -p "$WORKER_UNIT_PATH" "$WORKER_UNIT_BACKUP"
  had_worker_unit=1
fi
if sudo test -f "$SCHEDULER_UNIT_PATH"; then
  sudo cp -p "$SCHEDULER_UNIT_PATH" "$SCHEDULER_UNIT_BACKUP"
  had_scheduler_unit=1
fi

changes_started=1
install -m 600 "$RUNTIME_ENV_PATH" "$RUNTIME_ENV"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/invoice-email-agent/$INGRESS_SERVICE" "$INGRESS_UNIT_PATH"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/invoice-email-agent/$WORKER_SERVICE" "$WORKER_UNIT_PATH"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/invoice-email-agent/$SCHEDULER_SERVICE" "$SCHEDULER_UNIT_PATH"
sudo systemctl daemon-reload
ln -s "$RELEASE_DIR" "$NEXT_LINK"
mv -Tf "$NEXT_LINK" "$CURRENT_LINK"
sudo systemctl enable \
  "$WORKER_SERVICE" "$SCHEDULER_SERVICE" "$INGRESS_SERVICE" >/dev/null
sudo systemctl reset-failed \
  "$WORKER_SERVICE" "$SCHEDULER_SERVICE" "$INGRESS_SERVICE" 2>/dev/null || true

# Worker first so activities exist, scheduler next, ingress last: only the
# ingress accepts Telegram and Invoice Agent callbacks.
sudo systemctl restart "$WORKER_SERVICE"
wait_for_service "$WORKER_SERVICE" 'invoice_email_worker_started' \
  '/run/cirqle-invoice-email-worker/healthy' \
  || fail "worker did not become ready"
sudo systemctl restart "$SCHEDULER_SERVICE"
wait_for_service "$SCHEDULER_SERVICE" 'invoice_email_scheduler_started' \
  '/run/cirqle-invoice-email-scheduler/healthy' \
  || fail "scheduler did not become ready"
sudo systemctl restart "$INGRESS_SERVICE"
wait_for_service "$INGRESS_SERVICE" 'invoice_email_ingress_started' \
  || fail "ingress did not become ready"

release_ready=1
echo "[invoice-email-deploy] release $RELEASE_ID is active"

active_release="$(readlink -e "$CURRENT_LINK")"
# Health checks passed: keep only releases referenced by the active links.
find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d \
  -name '[0-9]*-[0-9]*-[0-9a-f]*' -printf '%f\n' \
  | while IFS= read -r old_release; do
      old_release_path="$RELEASES_DIR/$old_release"
      if [ "$old_release_path" != "$active_release" ]; then
        rm -rf "$old_release_path"
      fi
    done
