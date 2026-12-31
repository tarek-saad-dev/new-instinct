# The agent's computer: a virtual display with Chromium, an API to drive it, and a shell.
# It holds no credentials. The only way out is the egress proxy (see deploy/compose.yml).
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium tigervnc-standalone-server tigervnc-tools openbox xdotool xclip scrot x11-utils \
    python3 python3-pil python3-pip python3-venv curl ca-certificates git jq unzip poppler-utils ffmpeg nodejs npm \
    fonts-noto-core fonts-noto-color-emoji fonts-liberation tini util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 10001 desk && useradd -u 10001 -g desk -m -d /home/desk -s /bin/bash desk \
  && mkdir -p /data/workspace /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix && chown -R desk:desk /data /home/desk
COPY start.sh desktopd.py page.py /opt/desktop/
RUN chmod 0755 /opt/desktop/start.sh
# Per-account downloads are configured via each profile's Preferences + CDP Browser.setDownloadBehavior
# so isolated browser accounts never mix downloaded files.
RUN mkdir -p /etc/chromium/policies/managed && printf '%s' '{"PasswordManagerEnabled":false,"BrowserSignin":0,"DefaultNotificationsSetting":2,"URLBlocklist":["file://*"]}' > /etc/chromium/policies/managed/agent.json
USER 10001:10001
ENV HOME=/home/desk DISPLAY=:1
EXPOSE 5901 5911
HEALTHCHECK --interval=20s --timeout=5s --start-period=30s CMD curl -fsS -H "Authorization: Bearer $DESKTOP_TOKEN" http://127.0.0.1:5911/health || exit 1
ENTRYPOINT ["tini","-g","--","/opt/desktop/start.sh"]
