#!/usr/bin/env sh
set -eu

ARCHIVE_PATH="${1:?release archive path is required}"
ENV_PATH="${2:?environment path is required}"
RELEASE_ID="${3:?release id is required}"

DEPLOY_ROOT=/opt/cirqle-agents/customer-facing
RELEASES_DIR="$DEPLOY_ROOT/releases"
SHARED_DIR="$DEPLOY_ROOT/shared"
CURRENT_LINK="$DEPLOY_ROOT/current"
SERVICE=cirqle-customer-facing-agent.service
UNIT_PATH="/etc/systemd/system/$SERVICE"
RUNTIME_ENV="$SHARED_DIR/customer-facing-agent.env"
RELEASE_DIR="$RELEASES_DIR/$RELEASE_ID"
NEXT_LINK="$DEPLOY_ROOT/.current-$RELEASE_ID"
ENV_BACKUP="$SHARED_DIR/.customer-facing-agent.env-$RELEASE_ID"
UNIT_BACKUP="$SHARED_DIR/.$SERVICE-$RELEASE_ID"

release_ready=0
changes_started=0
had_env=0
had_unit=0
previous_release=

fail() {
  echo "[customer-facing-deploy] $1" >&2
  exit 1
}

rollback() {
  echo "[customer-facing-deploy] release failed; restoring previous release" >&2

  if [ "$had_env" -eq 1 ]; then
    mv -f "$ENV_BACKUP" "$RUNTIME_ENV"
  else
    rm -f "$RUNTIME_ENV"
  fi
  if [ "$had_unit" -eq 1 ]; then
    sudo mv -f "$UNIT_BACKUP" "$UNIT_PATH"
  else
    sudo systemctl disable "$SERVICE" >/dev/null 2>&1 || true
    sudo rm -f "$UNIT_PATH"
  fi

  rm -f "$NEXT_LINK"
  if [ -n "$previous_release" ]; then
    ln -s "$previous_release" "$NEXT_LINK"
    mv -Tf "$NEXT_LINK" "$CURRENT_LINK"
    sudo systemctl daemon-reload || true
    sudo systemctl restart "$SERVICE" || true
  else
    rm -f "$CURRENT_LINK"
    sudo systemctl daemon-reload || true
    sudo systemctl stop "$SERVICE" || true
  fi
}

cleanup() {
  status=$?
  trap - EXIT

  if [ "$status" -ne 0 ] && [ "$changes_started" -eq 1 ] && [ "$release_ready" -eq 0 ]; then
    rollback
  fi

  rm -f "$ARCHIVE_PATH" "$ENV_PATH" "$NEXT_LINK" "$ENV_BACKUP"
  sudo rm -f "$UNIT_BACKUP"
  if [ "$release_ready" -eq 0 ] && [ -d "$RELEASE_DIR" ]; then
    rm -rf "$RELEASE_DIR"
  fi
  exit "$status"
}

wait_for_service() {
  service_pid="$(systemctl show "$SERVICE" -p MainPID --value 2>/dev/null || echo 0)"
  case "$service_pid" in
    *[!0-9]* | 0 | "") return 1 ;;
  esac
  invocation_id="$(systemctl show "$SERVICE" -p InvocationID --value 2>/dev/null || true)"
  case "$invocation_id" in
    *[!0-9a-f]* | "") return 1 ;;
  esac
  [ "${#invocation_id}" -eq 32 ] || return 1

  attempt=0
  while [ "$attempt" -lt 45 ]; do
    sleep 2
    attempt=$((attempt + 1))
    state="$(systemctl is-active "$SERVICE" 2>/dev/null || true)"
    restarts="$(systemctl show "$SERVICE" -p NRestarts --value 2>/dev/null || echo 1)"
    current_pid="$(systemctl show "$SERVICE" -p MainPID --value 2>/dev/null || echo 0)"
    current_invocation_id="$(systemctl show "$SERVICE" -p InvocationID --value 2>/dev/null || true)"
    if [ "$state" != active ] || [ "$restarts" -ne 0 ] \
      || [ "$current_pid" != "$service_pid" ] \
      || [ "$current_invocation_id" != "$invocation_id" ]; then
      sudo journalctl -u "$SERVICE" -n 30 --no-pager || true
      return 1
    fi
    if sudo journalctl "_SYSTEMD_INVOCATION_ID=$invocation_id" -o cat --no-pager 2>/dev/null \
      | grep -Fq '"event":"service_started"'; then
      curl -fsS http://127.0.0.1:8797/healthz >/dev/null || return 1
      curl -fsS http://127.0.0.1:8797/readyz >/dev/null || return 1
      sudo test -s /run/cirqle-customer-facing-agent/healthy || return 1
      return 0
    fi
  done

  sudo journalctl -u "$SERVICE" -n 30 --no-pager || true
  return 1
}

case "$RELEASE_ID" in
  *[!0-9a-f-]* | "") fail "invalid release id" ;;
esac
case "$ARCHIVE_PATH" in
  /tmp/cirqle-customer-facing-*.tgz) ;;
  *) fail "invalid release archive path" ;;
esac
case "$ENV_PATH" in
  /tmp/cirqle-customer-facing-*.env) ;;
  *) fail "invalid environment path" ;;
esac

for command in curl node npm tar sudo systemctl; do
  command -v "$command" >/dev/null 2>&1 || fail "missing required command: $command"
done
node_major="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
[ "$node_major" -ge 24 ] || fail "Node.js 24 or newer is required"
[ -f "$ARCHIVE_PATH" ] || fail "release archive is missing"
[ -f "$ENV_PATH" ] || fail "runtime environment file is missing"
awk '
  !/^[A-Z0-9_]+=[^[:space:]]+$/ { exit 1 }
  {
    key = $0
    sub(/=.*/, "", key)
    if (seen[key]++) exit 1
  }
' "$ENV_PATH" || fail "runtime environment file has an invalid or duplicate entry"

trap cleanup EXIT
trap 'exit 1' HUP INT TERM

sudo install -d -o andrey -g andrey -m 755 "$DEPLOY_ROOT" "$RELEASES_DIR" "$SHARED_DIR"
mkdir "$RELEASE_DIR" || fail "release already exists: $RELEASE_ID"
if tar -tzf "$ARCHIVE_PATH" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
  fail "release archive contains an unsafe path"
fi

echo "[customer-facing-deploy] preparing release $RELEASE_ID"
tar -xzf "$ARCHIVE_PATH" -C "$RELEASE_DIR"
test -f "$RELEASE_DIR/code/customer-facing-agent/dist/main.js" || fail "compiled entrypoint is missing"
test -f "$RELEASE_DIR/code/customer-facing-agent/dist/config-check.js" || fail "compiled config check is missing"
test -f "$RELEASE_DIR/deploy/customer-facing-agent/cirqle-customer-facing-agent.service" || fail "systemd unit is missing"
(
  cd "$RELEASE_DIR"
  npm_install_cache="$(mktemp -d "${TMPDIR:-/tmp}/cirqle-npm-cache.XXXXXX")"
  trap 'rm -rf "$npm_install_cache"' EXIT
  trap 'exit 1' HUP INT TERM
  npm ci --omit=dev --ignore-scripts --cache "$npm_install_cache"
)
node --env-file="$ENV_PATH" "$RELEASE_DIR/code/customer-facing-agent/dist/config-check.js"

previous_release="$(readlink "$CURRENT_LINK" 2>/dev/null || true)"
case "$previous_release" in
  "$RELEASES_DIR"/*) ;;
  *) previous_release= ;;
esac
if [ -f "$RUNTIME_ENV" ]; then
  cp -p "$RUNTIME_ENV" "$ENV_BACKUP"
  had_env=1
fi
if sudo test -f "$UNIT_PATH"; then
  sudo cp -p "$UNIT_PATH" "$UNIT_BACKUP"
  had_unit=1
fi

changes_started=1
install -m 600 "$ENV_PATH" "$RUNTIME_ENV"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/customer-facing-agent/cirqle-customer-facing-agent.service" \
  "$UNIT_PATH"
sudo systemctl daemon-reload
ln -s "$RELEASE_DIR" "$NEXT_LINK"
mv -Tf "$NEXT_LINK" "$CURRENT_LINK"
sudo systemctl enable "$SERVICE" >/dev/null
sudo systemctl reset-failed "$SERVICE" 2>/dev/null || true
sudo systemctl restart "$SERVICE"
wait_for_service || fail "service did not become ready"

release_ready=1
echo "[customer-facing-deploy] release $RELEASE_ID is active"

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
