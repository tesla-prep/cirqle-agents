#!/usr/bin/env sh
set -eu

ARCHIVE_PATH="${1:?release archive path is required}"
INGRESS_ENV_PATH="${2:?ingress environment path is required}"
WORKER_ENV_PATH="${3:?worker environment path is required}"
RELEASE_ID="${4:?release id is required}"

DEPLOY_ROOT=/opt/cirqle-agents/stripe-payment-links
RELEASES_DIR="$DEPLOY_ROOT/releases"
SHARED_DIR="$DEPLOY_ROOT/shared"
CURRENT_LINK="$DEPLOY_ROOT/current"
INGRESS_SERVICE=cirqle-stripe-payment-links-agent.service
WORKER_SERVICE=cirqle-stripe-payment-links-worker.service
INGRESS_UNIT_PATH="/etc/systemd/system/$INGRESS_SERVICE"
WORKER_UNIT_PATH="/etc/systemd/system/$WORKER_SERVICE"
INGRESS_ENV="$SHARED_DIR/stripe-payment-links-ingress.env"
WORKER_ENV="$SHARED_DIR/stripe-payment-links-worker.env"
RELEASE_DIR="$RELEASES_DIR/$RELEASE_ID"
NEXT_LINK="$DEPLOY_ROOT/.current-$RELEASE_ID"
INGRESS_ENV_BACKUP="$SHARED_DIR/.stripe-payment-links-ingress.env-$RELEASE_ID"
WORKER_ENV_BACKUP="$SHARED_DIR/.stripe-payment-links-worker.env-$RELEASE_ID"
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
  echo "[stripe-payment-links-deploy] $1" >&2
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
  echo "[stripe-payment-links-deploy] release failed; restoring previous release" >&2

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
  restore_unit "$INGRESS_SERVICE" "$INGRESS_UNIT_PATH" \
    "$INGRESS_UNIT_BACKUP" "$had_ingress_unit"
  restore_unit "$WORKER_SERVICE" "$WORKER_UNIT_PATH" \
    "$WORKER_UNIT_BACKUP" "$had_worker_unit"

  rm -f "$NEXT_LINK"
  if [ -n "$previous_release" ]; then
    ln -s "$previous_release" "$NEXT_LINK"
    mv -Tf "$NEXT_LINK" "$CURRENT_LINK"
  else
    rm -f "$CURRENT_LINK"
  fi

  sudo systemctl daemon-reload || true
  if [ -n "$previous_release" ] && [ "$had_worker_unit" -eq 1 ]; then
    sudo systemctl restart "$WORKER_SERVICE" || true
  else
    sudo systemctl stop "$WORKER_SERVICE" || true
  fi
  if [ -n "$previous_release" ] && [ "$had_ingress_unit" -eq 1 ]; then
    sudo systemctl restart "$INGRESS_SERVICE" || true
  else
    sudo systemctl stop "$INGRESS_SERVICE" || true
  fi
}

cleanup() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ] && [ "$changes_started" -eq 1 ] \
    && [ "$release_ready" -eq 0 ]; then
    rollback
  fi

  rm -f "$ARCHIVE_PATH" "$INGRESS_ENV_PATH" "$WORKER_ENV_PATH" "$NEXT_LINK" \
    "$INGRESS_ENV_BACKUP" "$WORKER_ENV_BACKUP"
  sudo rm -f "$INGRESS_UNIT_BACKUP" "$WORKER_UNIT_BACKUP"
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
  /tmp/cirqle-stripe-payment-links-*.tgz) ;;
  *) fail "invalid release archive path" ;;
esac
case "$INGRESS_ENV_PATH" in
  /tmp/cirqle-stripe-payment-links-*-ingress.env) ;;
  *) fail "invalid ingress environment path" ;;
esac
case "$WORKER_ENV_PATH" in
  /tmp/cirqle-stripe-payment-links-*-worker.env) ;;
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

for env_file in "$INGRESS_ENV_PATH" "$WORKER_ENV_PATH"; do
  awk '
    !/^[A-Z0-9_]+=[^[:space:]]+$/ { exit 1 }
    {
      key = $0
      sub(/=.*/, "", key)
      if (seen[key]++) exit 1
    }
  ' "$env_file" || fail "runtime environment file has an invalid or duplicate entry"
done

trap cleanup EXIT
trap 'exit 1' HUP INT TERM

sudo install -d -o andrey -g andrey -m 755 \
  "$DEPLOY_ROOT" "$RELEASES_DIR" "$SHARED_DIR"
mkdir "$RELEASE_DIR" || fail "release already exists: $RELEASE_ID"
if tar -tzf "$ARCHIVE_PATH" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
  fail "release archive contains an unsafe path"
fi

echo "[stripe-payment-links-deploy] preparing release $RELEASE_ID"
tar -xzf "$ARCHIVE_PATH" -C "$RELEASE_DIR"
test -f "$RELEASE_DIR/code/stripe-payment-links-agent/dist/main.js" \
  || fail "compiled ingress entrypoint is missing"
test -f "$RELEASE_DIR/code/stripe-payment-links-agent/dist/worker-main.js" \
  || fail "compiled worker entrypoint is missing"
test -f "$RELEASE_DIR/code/stripe-payment-links-agent/dist/config-check.js" \
  || fail "compiled config check is missing"
test -f "$RELEASE_DIR/deploy/stripe-payment-links-agent/$INGRESS_SERVICE" \
  || fail "ingress systemd unit is missing"
test -f "$RELEASE_DIR/deploy/stripe-payment-links-agent/$WORKER_SERVICE" \
  || fail "worker systemd unit is missing"
(
  cd "$RELEASE_DIR"
  npm_install_cache="$(mktemp -d "${TMPDIR:-/tmp}/cirqle-npm-cache.XXXXXX")"
  trap 'rm -rf "$npm_install_cache"' EXIT
  trap 'exit 1' HUP INT TERM
  npm ci --omit=dev --ignore-scripts --cache "$npm_install_cache"
)
node --env-file="$INGRESS_ENV_PATH" \
  "$RELEASE_DIR/code/stripe-payment-links-agent/dist/config-check.js" ingress
node --env-file="$WORKER_ENV_PATH" \
  "$RELEASE_DIR/code/stripe-payment-links-agent/dist/config-check.js" worker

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
  "$RELEASE_DIR/deploy/stripe-payment-links-agent/$INGRESS_SERVICE" \
  "$INGRESS_UNIT_PATH"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/stripe-payment-links-agent/$WORKER_SERVICE" \
  "$WORKER_UNIT_PATH"
sudo systemctl daemon-reload
ln -s "$RELEASE_DIR" "$NEXT_LINK"
mv -Tf "$NEXT_LINK" "$CURRENT_LINK"
sudo systemctl enable "$WORKER_SERVICE" "$INGRESS_SERVICE" >/dev/null
sudo systemctl reset-failed "$WORKER_SERVICE" "$INGRESS_SERVICE" 2>/dev/null || true

sudo systemctl restart "$WORKER_SERVICE"
wait_for_service "$WORKER_SERVICE" 'stripe_payment_links_worker_started' \
  '/run/cirqle-stripe-payment-links-worker/healthy' \
  || fail "worker did not become ready"
sudo systemctl restart "$INGRESS_SERVICE"
wait_for_service "$INGRESS_SERVICE" 'stripe_payment_links_agent_started' \
  || fail "ingress did not become ready"

release_ready=1
echo "[stripe-payment-links-deploy] release $RELEASE_ID is active"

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
