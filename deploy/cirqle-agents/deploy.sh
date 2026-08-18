#!/usr/bin/env sh
set -eu

ARCHIVE_PATH="${1:?release archive path is required}"
INGRESS_ENV_PATH="${2:?ingress environment path is required}"
WORKER_ENV_PATH="${3:?worker environment path is required}"
CRM_ENV_PATH="${4:?CRM environment path is required}"
MCP_ENV_PATH="${5:?MCP ingress environment path is required}"
RELEASE_ID="${6:?release id is required}"

DEPLOY_ROOT=/opt/cirqle-agents
RELEASES_DIR="$DEPLOY_ROOT/releases"
SHARED_DIR="$DEPLOY_ROOT/shared"
CURRENT_LINK="$DEPLOY_ROOT/current"
CRM_CURRENT_LINK="$DEPLOY_ROOT/crm-current"
INGRESS_SERVICE=cirqle-invoice-agent.service
WORKER_SERVICE=cirqle-invoice-worker.service
MCP_SERVICE=cirqle-invoice-mcp.service
CRM_SERVICE=cirqle-crm-agent.service
CRM_WORKER_SERVICE=cirqle-crm-worker.service
RELEASE_DIR="$RELEASES_DIR/$RELEASE_ID"
NEXT_LINK="$DEPLOY_ROOT/.current-$RELEASE_ID"
CRM_NEXT_LINK="$DEPLOY_ROOT/.crm-current-$RELEASE_ID"
INGRESS_ENV="$SHARED_DIR/invoice-ingress.env"
WORKER_ENV="$SHARED_DIR/invoice-worker.env"
CRM_ENV="$SHARED_DIR/crm-agent.env"
MCP_ENV="$SHARED_DIR/invoice-mcp.env"
CRM_STATE_DIR="$SHARED_DIR/crm-agent"
INGRESS_ENV_BACKUP="$SHARED_DIR/.invoice-ingress.env-$RELEASE_ID"
WORKER_ENV_BACKUP="$SHARED_DIR/.invoice-worker.env-$RELEASE_ID"
CRM_ENV_BACKUP="$SHARED_DIR/.crm-agent.env-$RELEASE_ID"
MCP_ENV_BACKUP="$SHARED_DIR/.invoice-mcp.env-$RELEASE_ID"
INGRESS_UNIT_PATH="/etc/systemd/system/$INGRESS_SERVICE"
WORKER_UNIT_PATH="/etc/systemd/system/$WORKER_SERVICE"
MCP_UNIT_PATH="/etc/systemd/system/$MCP_SERVICE"
CRM_UNIT_PATH="/etc/systemd/system/$CRM_SERVICE"
CRM_WORKER_UNIT_PATH="/etc/systemd/system/$CRM_WORKER_SERVICE"
INGRESS_UNIT_BACKUP="$SHARED_DIR/.$INGRESS_SERVICE-$RELEASE_ID"
WORKER_UNIT_BACKUP="$SHARED_DIR/.$WORKER_SERVICE-$RELEASE_ID"
MCP_UNIT_BACKUP="$SHARED_DIR/.$MCP_SERVICE-$RELEASE_ID"
CRM_UNIT_BACKUP="$SHARED_DIR/.$CRM_SERVICE-$RELEASE_ID"
CRM_WORKER_UNIT_BACKUP="$SHARED_DIR/.$CRM_WORKER_SERVICE-$RELEASE_ID"

release_ready=0
changes_started=0
had_ingress_env=0
had_worker_env=0
had_crm_env=0
had_mcp_env=0
had_ingress_unit=0
had_worker_unit=0
had_mcp_unit=0
had_crm_unit=0
had_crm_worker_unit=0
previous_release=
previous_crm_release=

fail() {
  echo "[cirqle-agents-deploy] $1" >&2
  exit 1
}

terminate_legacy_crm_conversations() {
  (
    cd "$RELEASE_DIR"
    node --env-file="$CRM_ENV_PATH" --input-type=module <<'NODE'
import { connectTemporalClient } from "@cirqle/orchestration";

const connection = await connectTemporalClient({
  address: process.env.TEMPORAL_ADDRESS,
  namespace: process.env.TEMPORAL_NAMESPACE,
  apiKey: process.env.TEMPORAL_API_KEY,
  rpcTimeoutMs: 10_000,
});
const workflowTypes = [
  "crmTelegramConversationWorkflow",
  "crmMcpConversationWorkflow",
];
let terminated = 0;

try {
  for (const workflowType of workflowTypes) {
    for await (const workflow of connection.client.workflow.list({
      query: `WorkflowType = "${workflowType}" AND ExecutionStatus = "Running"`,
    })) {
      await connection.client.workflow
        .getHandle(workflow.workflowId, workflow.runId)
        .terminate("Retiring the legacy CRM direct-request workflow history");
      terminated += 1;
    }
  }
} finally {
  await connection.close();
}

console.log(`[cirqle-agents-deploy] terminated ${terminated} legacy CRM conversational workflow(s)`);
NODE
  )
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

  if [ "$status" -ne 0 ] && [ "$changes_started" -eq 1 ] && [ "$release_ready" -eq 0 ]; then
    rollback
  fi

  rm -f "$ARCHIVE_PATH" "$INGRESS_ENV_PATH" "$WORKER_ENV_PATH" "$CRM_ENV_PATH" \
    "$MCP_ENV_PATH" "$NEXT_LINK" "$CRM_NEXT_LINK"
  rm -f "$INGRESS_ENV_BACKUP" "$WORKER_ENV_BACKUP" "$CRM_ENV_BACKUP" \
    "$MCP_ENV_BACKUP"
  sudo rm -f "$INGRESS_UNIT_BACKUP" "$WORKER_UNIT_BACKUP" "$MCP_UNIT_BACKUP" \
    "$CRM_UNIT_BACKUP" "$CRM_WORKER_UNIT_BACKUP"

  if [ "$release_ready" -eq 0 ] && [ -d "$RELEASE_DIR" ]; then
    rm -rf "$RELEASE_DIR"
  fi

  exit "$status"
}

rollback() {
  echo "[cirqle-agents-deploy] release failed; restoring previous release" >&2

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
  if [ "$had_crm_env" -eq 1 ]; then
    mv -f "$CRM_ENV_BACKUP" "$CRM_ENV"
  else
    rm -f "$CRM_ENV"
  fi
  if [ "$had_mcp_env" -eq 1 ]; then
    mv -f "$MCP_ENV_BACKUP" "$MCP_ENV"
  else
    rm -f "$MCP_ENV"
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
  if [ "$had_mcp_unit" -eq 1 ]; then
    sudo mv -f "$MCP_UNIT_BACKUP" "$MCP_UNIT_PATH"
  else
    sudo systemctl disable "$MCP_SERVICE" >/dev/null 2>&1 || true
    sudo rm -f "$MCP_UNIT_PATH"
  fi
  if [ "$had_crm_unit" -eq 1 ]; then
    sudo mv -f "$CRM_UNIT_BACKUP" "$CRM_UNIT_PATH"
  else
    sudo systemctl disable "$CRM_SERVICE" >/dev/null 2>&1 || true
    sudo rm -f "$CRM_UNIT_PATH"
  fi
  if [ "$had_crm_worker_unit" -eq 1 ]; then
    sudo mv -f "$CRM_WORKER_UNIT_BACKUP" "$CRM_WORKER_UNIT_PATH"
  else
    sudo systemctl disable "$CRM_WORKER_SERVICE" >/dev/null 2>&1 || true
    sudo rm -f "$CRM_WORKER_UNIT_PATH"
  fi
  sudo systemctl daemon-reload || true

  rm -f "$NEXT_LINK"
  if [ -n "$previous_release" ]; then
    ln -s "$previous_release" "$NEXT_LINK"
    mv -Tf "$NEXT_LINK" "$CURRENT_LINK"
    sudo systemctl restart "$WORKER_SERVICE" || true
    sudo systemctl restart "$INGRESS_SERVICE" || true
    if [ "$had_mcp_unit" -eq 1 ]; then
      sudo systemctl restart "$MCP_SERVICE" || true
    else
      sudo systemctl stop "$MCP_SERVICE" || true
    fi
    if [ "$had_crm_worker_unit" -eq 1 ]; then
      sudo systemctl restart "$CRM_WORKER_SERVICE" || true
    else
      sudo systemctl stop "$CRM_WORKER_SERVICE" || true
    fi
    if [ "$had_crm_unit" -eq 1 ]; then
      sudo systemctl restart "$CRM_SERVICE" || true
    else
      sudo systemctl stop "$CRM_SERVICE" || true
    fi
  else
    rm -f "$CURRENT_LINK"
    sudo systemctl stop "$INGRESS_SERVICE" || true
    sudo systemctl stop "$WORKER_SERVICE" || true
    sudo systemctl stop "$MCP_SERVICE" || true
    sudo systemctl stop "$CRM_WORKER_SERVICE" || true
    sudo systemctl stop "$CRM_SERVICE" || true
  fi
}

rollback_crm() {
  echo "[cirqle-agents-deploy] CRM failed; preserving the active Invoice release" >&2

  if [ "$had_crm_env" -eq 1 ]; then
    mv -f "$CRM_ENV_BACKUP" "$CRM_ENV"
  else
    rm -f "$CRM_ENV"
  fi

  if [ "$had_crm_unit" -eq 1 ]; then
    sudo mv -f "$CRM_UNIT_BACKUP" "$CRM_UNIT_PATH"
  else
    sudo systemctl disable "$CRM_SERVICE" >/dev/null 2>&1 || true
    sudo rm -f "$CRM_UNIT_PATH"
  fi
  if [ "$had_crm_worker_unit" -eq 1 ]; then
    sudo mv -f "$CRM_WORKER_UNIT_BACKUP" "$CRM_WORKER_UNIT_PATH"
  else
    sudo systemctl disable "$CRM_WORKER_SERVICE" >/dev/null 2>&1 || true
    sudo rm -f "$CRM_WORKER_UNIT_PATH"
  fi

  rm -f "$CRM_NEXT_LINK"
  if [ -n "$previous_crm_release" ]; then
    ln -s "$previous_crm_release" "$CRM_NEXT_LINK"
    mv -Tf "$CRM_NEXT_LINK" "$CRM_CURRENT_LINK"
  else
    rm -f "$CRM_CURRENT_LINK"
  fi

  sudo systemctl daemon-reload || true
  if [ "$had_crm_worker_unit" -eq 1 ]; then
    sudo systemctl restart "$CRM_WORKER_SERVICE" || true
  else
    sudo systemctl stop "$CRM_WORKER_SERVICE" || true
  fi
  if [ "$had_crm_unit" -eq 1 ]; then
    sudo systemctl restart "$CRM_SERVICE" || true
  else
    sudo systemctl stop "$CRM_SERVICE" || true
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

case "$CRM_ENV_PATH" in
  /tmp/cirqle-agents-*-crm.env) ;;
  *) fail "invalid CRM environment path" ;;
esac

case "$MCP_ENV_PATH" in
  /tmp/cirqle-agents-*-mcp.env) ;;
  *) fail "invalid MCP ingress environment path" ;;
esac

for command in node npm tar sudo systemctl; do
  command -v "$command" >/dev/null 2>&1 || fail "missing required command: $command"
done

node_major="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
[ "$node_major" -ge 24 ] || fail "Node.js 24 or newer is required"
[ -f "$ARCHIVE_PATH" ] || fail "release archive is missing"
[ -f "$INGRESS_ENV_PATH" ] || fail "ingress environment file is missing"
[ -f "$WORKER_ENV_PATH" ] || fail "worker environment file is missing"
[ -f "$CRM_ENV_PATH" ] || fail "CRM environment file is missing"
[ -f "$MCP_ENV_PATH" ] || fail "MCP ingress environment file is missing"

for env_file in "$INGRESS_ENV_PATH" "$WORKER_ENV_PATH" "$CRM_ENV_PATH" \
  "$MCP_ENV_PATH"; do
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
sudo install -d -o andrey -g andrey -m 700 "$CRM_STATE_DIR"
mkdir "$RELEASE_DIR" || fail "release already exists: $RELEASE_ID"

if tar -tzf "$ARCHIVE_PATH" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
  fail "release archive contains an unsafe path"
fi

echo "[cirqle-agents-deploy] preparing release $RELEASE_ID"
tar -xzf "$ARCHIVE_PATH" -C "$RELEASE_DIR"
test -f "$RELEASE_DIR/code/invoice-agent/dist/main.js" || fail "compiled entrypoint is missing"
test -f "$RELEASE_DIR/code/invoice-agent/dist/worker-main.js" || fail "compiled Worker entrypoint is missing"
test -f "$RELEASE_DIR/code/invoice-agent/dist/mcp-main.js" || fail "compiled MCP ingress entrypoint is missing"
test -f "$RELEASE_DIR/code/crm-agent/dist/main.js" || fail "compiled CRM entrypoint is missing"
test -f "$RELEASE_DIR/code/crm-agent/dist/worker-main.js" || fail "compiled CRM Worker entrypoint is missing"
test -f "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-agent.service" || fail "ingress systemd unit is missing"
test -f "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-worker.service" || fail "Worker systemd unit is missing"
test -f "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-mcp.service" || fail "MCP ingress systemd unit is missing"
test -f "$RELEASE_DIR/deploy/crm-agent/cirqle-crm-agent.service" || fail "CRM systemd unit is missing"
test -f "$RELEASE_DIR/deploy/crm-agent/cirqle-crm-worker.service" || fail "CRM Worker systemd unit is missing"

(
  cd "$RELEASE_DIR"
  npm ci --omit=dev --ignore-scripts
)

node --env-file="$INGRESS_ENV_PATH" \
  "$RELEASE_DIR/code/invoice-agent/dist/config-check.js" ingress
node --env-file="$WORKER_ENV_PATH" \
  "$RELEASE_DIR/code/invoice-agent/dist/config-check.js" worker
node --env-file="$MCP_ENV_PATH" \
  "$RELEASE_DIR/code/invoice-agent/dist/config-check.js" mcp
node --env-file="$CRM_ENV_PATH" \
  "$RELEASE_DIR/code/crm-agent/dist/config-check.js" ingress
node --env-file="$CRM_ENV_PATH" \
  "$RELEASE_DIR/code/crm-agent/dist/config-check.js" worker
previous_release="$(readlink "$CURRENT_LINK" 2>/dev/null || true)"
case "$previous_release" in
  "$RELEASES_DIR"/*) ;;
  *) previous_release= ;;
esac
previous_crm_release="$(readlink "$CRM_CURRENT_LINK" 2>/dev/null || true)"
case "$previous_crm_release" in
  "$RELEASES_DIR"/*) ;;
  *) previous_crm_release= ;;
esac

if [ -f "$INGRESS_ENV" ]; then
  cp -p "$INGRESS_ENV" "$INGRESS_ENV_BACKUP"
  had_ingress_env=1
fi
if [ -f "$WORKER_ENV" ]; then
  cp -p "$WORKER_ENV" "$WORKER_ENV_BACKUP"
  had_worker_env=1
fi
if [ -f "$CRM_ENV" ]; then
  cp -p "$CRM_ENV" "$CRM_ENV_BACKUP"
  had_crm_env=1
fi
if [ -f "$MCP_ENV" ]; then
  cp -p "$MCP_ENV" "$MCP_ENV_BACKUP"
  had_mcp_env=1
fi

if sudo test -f "$INGRESS_UNIT_PATH"; then
  sudo cp -p "$INGRESS_UNIT_PATH" "$INGRESS_UNIT_BACKUP"
  had_ingress_unit=1
fi
if sudo test -f "$WORKER_UNIT_PATH"; then
  sudo cp -p "$WORKER_UNIT_PATH" "$WORKER_UNIT_BACKUP"
  had_worker_unit=1
fi
if sudo test -f "$MCP_UNIT_PATH"; then
  sudo cp -p "$MCP_UNIT_PATH" "$MCP_UNIT_BACKUP"
  had_mcp_unit=1
fi
if sudo test -f "$CRM_UNIT_PATH"; then
  sudo cp -p "$CRM_UNIT_PATH" "$CRM_UNIT_BACKUP"
  had_crm_unit=1
fi
if sudo test -f "$CRM_WORKER_UNIT_PATH"; then
  sudo cp -p "$CRM_WORKER_UNIT_PATH" "$CRM_WORKER_UNIT_BACKUP"
  had_crm_worker_unit=1
fi

changes_started=1
install -m 600 "$INGRESS_ENV_PATH" "$INGRESS_ENV"
install -m 600 "$WORKER_ENV_PATH" "$WORKER_ENV"
install -m 600 "$CRM_ENV_PATH" "$CRM_ENV"
install -m 600 "$MCP_ENV_PATH" "$MCP_ENV"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-agent.service" \
  "$INGRESS_UNIT_PATH"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-worker.service" \
  "$WORKER_UNIT_PATH"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/invoice-agent/cirqle-invoice-mcp.service" \
  "$MCP_UNIT_PATH"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/crm-agent/cirqle-crm-agent.service" \
  "$CRM_UNIT_PATH"
sudo install -m 644 \
  "$RELEASE_DIR/deploy/crm-agent/cirqle-crm-worker.service" \
  "$CRM_WORKER_UNIT_PATH"
sudo systemctl daemon-reload

ln -s "$RELEASE_DIR" "$NEXT_LINK"
mv -Tf "$NEXT_LINK" "$CURRENT_LINK"

sudo systemctl enable "$WORKER_SERVICE" "$INGRESS_SERVICE" "$MCP_SERVICE" >/dev/null
sudo systemctl reset-failed "$WORKER_SERVICE" "$INGRESS_SERVICE" "$MCP_SERVICE" \
  2>/dev/null || true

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

if ! sudo systemctl restart "$MCP_SERVICE"; then
  exit 1
fi
if ! wait_for_service_log "$MCP_SERVICE" 'mcp_ingress_started'; then
  exit 1
fi

release_ready=1
echo "[cirqle-agents-deploy] Invoice release $RELEASE_ID is active"

if [ -n "$previous_crm_release" ] \
  && [ -f "$previous_crm_release/code/crm-agent/dist/direct-request.js" ]; then
  sudo systemctl stop "$CRM_SERVICE"
  if ! terminate_legacy_crm_conversations; then
    sudo systemctl restart "$CRM_SERVICE" || true
    fail "legacy CRM conversational workflows could not be terminated"
  fi
fi

ln -s "$RELEASE_DIR" "$CRM_NEXT_LINK"
mv -Tf "$CRM_NEXT_LINK" "$CRM_CURRENT_LINK"
sudo systemctl enable "$CRM_WORKER_SERVICE" "$CRM_SERVICE" >/dev/null
sudo systemctl reset-failed "$CRM_WORKER_SERVICE" "$CRM_SERVICE" 2>/dev/null || true

if ! sudo systemctl restart "$CRM_WORKER_SERVICE"; then
  rollback_crm
  exit 1
fi
if ! wait_for_service_log "$CRM_WORKER_SERVICE" 'crm_worker_started' '/run/cirqle-crm-worker/healthy'; then
  rollback_crm
  exit 1
fi

if ! sudo systemctl restart "$CRM_SERVICE"; then
  rollback_crm
  exit 1
fi
if ! wait_for_service_log "$CRM_SERVICE" 'crm_agent_started'; then
  rollback_crm
  exit 1
fi

echo "[cirqle-agents-deploy] release $RELEASE_ID is active"

active_invoice_release="$(readlink "$CURRENT_LINK" 2>/dev/null || true)"
active_crm_release="$(readlink "$CRM_CURRENT_LINK" 2>/dev/null || true)"
find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d \
  -name '[0-9]*-[0-9]*-[0-9a-f]*' -printf '%T@ %f\n' \
  | sort -nr \
  | awk 'NR > 5 { print $2 }' \
  | while IFS= read -r old_release; do
      old_release_path="$RELEASES_DIR/$old_release"
      if [ "$old_release_path" != "$active_invoice_release" ] \
        && [ "$old_release_path" != "$active_crm_release" ]; then
        rm -rf "$old_release_path"
      fi
    done
