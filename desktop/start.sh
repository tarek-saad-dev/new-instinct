#!/bin/bash
# Starts the display, window manager, browser and API. Exits when the display or the API dies,
# so Docker restarts the container; the browser is restarted in place when it closes.
set -euo pipefail
: "${DESKTOP_TOKEN:?}" "${VNC_PASSWORD:?}"
export HOME=/home/desk DISPLAY=:1 LANG=C.UTF-8
mkdir -p "$HOME/.vnc" "$HOME/chrome" "$HOME/Downloads"
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1 "$HOME"/chrome/Singleton*
printf '%s' "$VNC_PASSWORD" | vncpasswd -f > "$HOME/.vnc/passwd"
chmod 600 "$HOME/.vnc/passwd"

Xvnc :1 -geometry 1280x800 -depth 24 -rfbport 5901 -SecurityTypes VncAuth -PasswordFile "$HOME/.vnc/passwd" \
  -AlwaysShared -AcceptSetDesktopSize=0 -localhost=0 >/tmp/xvnc.log 2>&1 &
xvnc=$!
for _ in $(seq 50); do xdotool getdisplaygeometry >/dev/null 2>&1 && break; sleep 0.2; done
openbox >/dev/null 2>&1 &

python3 "$(dirname "$0")/desktopd.py" &
api=$!

if [ "${CHROMIUM_SANDBOX:-auto}" != off ] && unshare --user --map-root-user true 2>/dev/null; then
  sandbox=(); echo "[desktop] chromium sandbox: on"
else
  sandbox=(--no-sandbox --test-type); echo "[desktop] chromium sandbox: off (container isolation only)"
fi
browser=$(command -v chromium || command -v google-chrome)
(
  unset DESKTOP_TOKEN VNC_PASSWORD
  while kill -0 "$xvnc" 2>/dev/null; do
    "$browser" "${sandbox[@]}" --user-data-dir="$HOME/chrome" --no-first-run --no-default-browser-check \
      --start-maximized --window-position=0,0 --window-size=1280,800 --disable-dev-shm-usage --disable-gpu \
      --password-store=basic --hide-crash-restore-bubble --lang="${BROWSER_LANG:-ar}" \
      --remote-debugging-port="${BROWSER_DEBUG_PORT:-9222}" \
      --webrtc-ip-handling-policy=disable_non_proxied_udp \
      ${BROWSER_PROXY:+--proxy-server="$BROWSER_PROXY"} "${BROWSER_HOME:-about:blank}" >/tmp/chrome.log 2>&1 || true
    sleep 2
  done
) &
wait -n "$xvnc" "$api"
