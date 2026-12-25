# Drives the owner's Android phone: adb over a userspace Tailscale node. No shell is offered to the agent.
FROM tailscale/tailscale:stable AS tailscale
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends adb python3 python3-pil ca-certificates tini curl \
  && rm -rf /var/lib/apt/lists/* && groupadd -g 10001 phone && useradd -u 10001 -g phone -d /state -M phone && install -d -o phone -g phone /state
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/
ADD --checksum=sha256:8588238c9a5a00aa542906b6ec7e6d5541d9ffb9b5d0f6e1bc0e365e2303079e --chmod=644 https://github.com/Genymobile/scrcpy/releases/download/v3.3.4/scrcpy-server-v3.3.4 /opt/phone/scrcpy-server
COPY --chmod=755 start.sh phoned.py /opt/phone/
USER 10001:10001
HEALTHCHECK --interval=20s --timeout=5s --start-period=30s CMD curl -fsS -H "Authorization: Bearer $PHONE_TOKEN" http://127.0.0.1:5921/health || exit 1
ENTRYPOINT ["tini","-g","--","/opt/phone/start.sh"]
