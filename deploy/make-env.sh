#!/usr/bin/env bash
# Creates the generated secrets once. Existing files are never changed. Usage: make-env.sh <dir>
set -euo pipefail
umask 077
dir=${1:?}
mkdir -p "$dir"
rnd() { head -c 64 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "$1"; }
if [[ ! -f "$dir/agent.env" ]]; then
  code="$(rnd 4)-$(rnd 4)-$(rnd 4)-$(rnd 4)"; token=$(rnd 40); vnc=$(rnd 8)
  printf '%s\n' "$code" > "$dir/setup-code"
  cat > "$dir/desktop.env" <<EOF
DESKTOP_TOKEN=$token
VNC_PASSWORD=$vnc
EOF
  cat > "$dir/agent.env.new" <<EOF
INSTINCT_MODEL=deepseek/deepseek-flash
INSTINCT_AGENT_NAME=Instinct
INSTINCT_OWNER_NAME=Tarek
INSTINCT_OWNER_TIMEZONE=Africa/Cairo
INSTINCT_DAILY_BUDGET_USD=2
INSTINCT_SETUP_CODE=$code
INSTINCT_CHAT_TOKEN=$(rnd 40)
INSTINCT_DESKTOP_TOKEN=$token
INSTINCT_VNC_PASSWORD=$vnc
EOF
  mv "$dir/agent.env.new" "$dir/agent.env"
fi
# Added with the phone service; also reaches installations made before it.
if [[ ! -f "$dir/phone.env" ]]; then
  token=$(rnd 40)
  printf 'PHONE_TOKEN=%s\n' "$token" > "$dir/phone.env.new"
  sed -i '/^INSTINCT_PHONE_TOKEN=/d' "$dir/agent.env"
  printf 'INSTINCT_PHONE_TOKEN=%s\n' "$token" >> "$dir/agent.env"
  mv "$dir/phone.env.new" "$dir/phone.env"
fi
# Added with the isolated subscription-only CLI worker sidecar (W15.2).
if [[ ! -f "$dir/worker-cli.env" ]]; then
  token=$(rnd 40)
  printf 'CLI_WORKER_TOKEN=%s\n' "$token" > "$dir/worker-cli.env.new"
  sed -i '/^CLI_WORKER_TOKEN=/d' "$dir/agent.env"
  printf 'CLI_WORKER_TOKEN=%s\n' "$token" >> "$dir/agent.env"
  mv "$dir/worker-cli.env.new" "$dir/worker-cli.env"
fi
