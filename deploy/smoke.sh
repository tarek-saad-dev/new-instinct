#!/usr/bin/env bash
# Checks a running deployment from the host. Prints PASS lines only; never prints secrets.
set -euo pipefail
cd "$(dirname "$0")"
port=${HOST_PORT:-3510}
dc() { docker compose -f compose.yml "$@"; }
for i in $(seq 60); do
  [[ $(dc ps --format '{{.Service}} {{.Health}}' | grep -c ' healthy$') == 5 ]] && break
  [[ $i == 60 ]] && { dc ps; echo "FAIL not healthy"; exit 1; }
  sleep 2
done
echo "PASS five containers healthy (agent, desktop, egress, phone, worker-cli)"
curl -fsS "http://127.0.0.1:$port/health" | grep '"ok":true' >/dev/null
curl -fsS "http://127.0.0.1:$port/" | grep 'dir="rtl"' >/dev/null
[[ $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/api/state") == 200 ]]
[[ $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/status") == 401 ]]
curl -fsS "http://127.0.0.1:$port/novnc/core/rfb.js" | grep RFB >/dev/null
echo "PASS dashboard up and open with no login"
dc exec -T agent node -e '
const h={authorization:"Bearer "+process.env.INSTINCT_DESKTOP_TOKEN,"content-type":"application/json"},u=process.env.INSTINCT_DESKTOP_URL;
(async()=>{const s=await(await fetch(u+"/action",{method:"POST",headers:h,body:JSON.stringify({action:"screenshot"})})).json();
if(!s.image_b64||s.width!==1200)throw new Error("no screenshot "+s.error);
const w=await(await fetch(u+"/exec",{method:"POST",headers:h,body:JSON.stringify({command:"echo ok > smoke.txt"})})).json();
if(w.exit_code!==0)throw new Error("shell");
if(require("fs").readFileSync("/data/workspace/smoke.txt","utf8").trim()!=="ok")throw new Error("workspace not shared");
require("fs").unlinkSync("/data/workspace/smoke.txt")})().catch(e=>{console.error(e.message);process.exit(1)})'
echo "PASS browser screenshot, shell and shared workspace"
dc exec -T desktop bash -c 'curl -fsS -o /dev/null -m 20 https://example.com'
echo "PASS browser container reaches the web"
gw=$(docker network inspect new-instinct_edge -f '{{(index .IPAM.Config 0).Gateway}}')
dc exec -T desktop bash -c "! curl -s -o /dev/null -m 6 http://$gw/ -f && ! curl -s --noproxy '*' -o /dev/null -m 4 https://1.1.1.1 && ! (exec 3<>/dev/tcp/$gw/22) 2>/dev/null && ! curl -sf -m 6 http://169.254.169.254/"
echo "PASS browser container cannot reach the host or bypass the proxy"
dc exec -T agent node -e '
fetch(process.env.INSTINCT_PHONE_URL+"/status",{headers:{authorization:"Bearer "+process.env.INSTINCT_PHONE_TOKEN}}).then(r=>r.json()).then(s=>{
if(!["NeedsLogin","Running","Stopped","NoState"].includes(s.tailscale.state))throw new Error("tailscale "+s.tailscale.state)}).catch(e=>{console.error(e.message);process.exit(1)})'
ip=$(docker inspect "$(dc ps -q phone)" -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
dc exec -T desktop bash -c "! getent hosts phone && ! (timeout 4 bash -c 'exec 3<>/dev/tcp/$ip/5921') 2>/dev/null"
echo "PASS phone service up and out of the browser container's reach"
dc exec -T agent node -e '
fetch(process.env.INSTINCT_CLI_WORKER_URL+"/workers/audit",{headers:{"x-worker-token":process.env.CLI_WORKER_TOKEN||""}}).then(r=>r.json()).then(s=>{
if(!s.ok||!Array.isArray(s.workers))throw new Error("worker-cli audit failed");console.log("PASS worker-cli connected ("+s.workers.filter(w=>w.state!=="NOT_INSTALLED"&&w.state!=="UNSUPPORTED").length+"/"+s.workers.length+" CLIs installed)")}).catch(e=>{console.error(e.message);process.exit(1)})'
dc exec -T agent node -e 'const b=require("fs").readFileSync("/app/windows/InstinctDesktop.exe");if(b.length<30000||b.toString("latin1",0,2)!=="MZ")process.exit(1)'
echo "PASS Windows program ready to download"
dc logs desktop 2>&1 | grep -m1 'chromium sandbox' | sed 's/^[^[]*/INFO /'
dc exec -T desktop pgrep -f user-data-dir >/dev/null && echo "PASS chromium running"
# The owner's ChatGPT service is a separate system: report it, never fail a deploy over it.
dc exec -T agent node -e '
fetch(process.env.INSTINCT_CHATGPT_URL||"https://ai-providers.drvotech.com/api/v1/chatgpt/chat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({message:"Reply with the single word: ready"}),signal:AbortSignal.timeout(100000)})
.then(async r=>{const b=await r.json();console.log(b.ok&&b.reply?"INFO ChatGPT answers through its service":"INFO ChatGPT service refused: "+r.status+" "+String(b.error).slice(0,120))}).catch(e=>console.log("INFO ChatGPT service not reachable: "+(e.cause?.code||e.name)))' || true
dc exec -T agent node -e '
fetch("https://ai-providers.drvotech.com/api/v1/providers",{signal:AbortSignal.timeout(15000)}).then(r=>r.json()).then(b=>console.log("INFO provider service offers: "+b.providers.filter(p=>p.available).map(p=>p.name).join(" "))).catch(e=>console.log("INFO provider list not reachable: "+e.name))' || true
