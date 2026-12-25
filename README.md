# new-instinct

وكيل شخصي شغال على سيرفرك: شات، لوحة مهام، متصفح Chromium حقيقي، موافقات، ميموري، ومواعيد، وموصلات MCP.

مبني على [Open Instinct](https://github.com/mariagorskikh/open-instinct) (رخصة MIT، شوف `LICENSE`). الـREADME الأصلي في `docs/UPSTREAM-README.md`.

## الأجزاء

| الجزء | المكان |
|---|---|
| الموقع (سيرفر) | `packages/server/src/web/` |
| الموقع (واجهة) | `packages/server/web/` |
| المتصفح والـshell | `desktop/` |
| البوابة الوحيدة للإنترنت من المتصفح | `egress/` |
| التحكم في موبايل أندرويد (adb عن طريق Tailscale) | `phone/` |
| برنامج ويندوز للتحكم في جهازك | `windows/` |
| التشغيل | `deploy/compose.yml` |

الوكيل ومفاتيحه في container، والمتصفح والأوامر في container تاني مافيهوش أي مفاتيح ومايقدرش يوصل للسيرفر نفسه.

## تشغيل محلي

```bash
export RELEASE=dev ENV_DIR=$PWD/.local/env STATE_DIR=$PWD/.local/state
docker build -t new-instinct-agent:dev -f deploy/Dockerfile.agent .
docker build -t new-instinct-desktop:dev desktop
docker build -t new-instinct-phone:dev phone
deploy/make-env.sh "$ENV_DIR"
mkdir -p "$STATE_DIR"/{data,workspace,desk,phone} && sudo chown -R 10001:10001 "$STATE_DIR"
docker compose -f deploy/compose.yml up -d && deploy/smoke.sh
cat "$ENV_DIR/setup-code"
```

الموقع على `127.0.0.1:3510` ومحتاج HTTPS قدامه، لأن الـcookie بتاع الدخول Secure.

## نسيت باسورد الموقع

على السيرفر: امسح `data/secrets/web-auth.json` من مجلد الحالة، واعمل باسورد جديد بكود التثبيت.
