import fs from "node:fs"; import { execSync } from "node:child_process";
const B = "http://127.0.0.1:3510/api/"; let cookie = "";
const call = async (p, b) => { const r = await fetch(B + p, { method: b ? "POST" : "GET", headers: { ...(cookie ? { cookie } : {}), ...(b ? { "x-instinct-web": "1", "x-forwarded-proto": "https" } : {}) }, ...(b ? { body: JSON.stringify(b) } : {}) }); const c = r.headers.get("set-cookie"); if (c) cookie = c.split(";")[0]; return r.json(); };
const code = execSync("sudo cat /tmp/ni/env/setup-code").toString().trim();
console.log("## setup", JSON.stringify(await call("setup", { code, password: "a-long-password-1" })));
const t0 = Date.now(); console.log("## switch", JSON.stringify(await call("models", { model: "chatgpt/web" })), ((Date.now() - t0) / 1000).toFixed(0) + "s");
for (const text of (process.env.ORDERS || "افتح في المتصفح الى عندك يوتيوب على اغنيه انا هونت عليك").split("|")) {
  await call("chat", { text }); const t = Date.now(); let s;
  do { await new Promise((r) => setTimeout(r, 3000)); s = await call("state"); } while (s.chat.busy && !s.chat.waiting && Date.now() - t < 9 * 60e3);
  console.log(`## order ${text}\n## took ${((Date.now() - t) / 1000).toFixed(0)}s waiting=${s.chat.waiting} approvals=${s.approvals.length}\n## said ${JSON.stringify(s.chat.lines.at(-1).text)}`);
}
execSync(`docker exec $(docker ps -qf name=agent) node -e '
const h={authorization:"Bearer "+process.env.INSTINCT_DESKTOP_TOKEN,"content-type":"application/json"};fetch(process.env.INSTINCT_DESKTOP_URL+"/action",{method:"POST",headers:h,body:JSON.stringify({action:"screenshot"})}).then(r=>r.json()).then(s=>console.log(s.image_b64))' > /tmp/s.b64`);
console.log("## PIC " + fs.readFileSync("/tmp/s.b64", "utf8").trim());
console.log(execSync("sudo find /tmp/ni/state/data -name '*udit*' | head; sudo find /tmp/ni/state/data -name '*udit*' -type f | sudo xargs grep -h -E 'tool_call|error' | cut -c1-500 | sed 's/^/## /' ; docker compose -f deploy/compose.yml logs agent --tail 30 | sed 's/^/## /'").toString());
console.log("## health", await fetch("https://ai-providers.drvotech.com/health").then((r) => r.text()).catch((e) => e.message));
