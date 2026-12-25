#!/bin/bash
set -euo pipefail
: "${PHONE_TOKEN:?}"
export HOME=/state ADB_MDNS_AUTO_CONNECT=0
if [ "${PHONE_DIRECT:-}" != 1 ]; then
  env -u PHONE_TOKEN tailscaled --tun=userspace-networking --socks5-server=127.0.0.1:1055 --state=/state/tailscaled.state --socket=/state/tailscaled.sock >/tmp/tailscaled.log 2>&1 &
  ts=$!
fi
python3 "$(dirname "$0")/phoned.py" &
api=$!
wait -n ${ts:-} "$api"
