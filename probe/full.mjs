import fs from "node:fs"; import { execSync } from "node:child_process";
const B = "http://127.0.0.1:3510/api/"; let cookie = "";
const call = async (p, b) => { const r = await fetch(B + p, { method: b ? "POST" : "GET", headers: { ...(cookie ? { cookie } : {}), ...(b ? { "x-instinct-web": "1", "x-forwarded-proto": "https" } : {}) }, ...(b ? { body: JSON.stringify(b) } : {}) }); const c = r.headers.get("set-cookie"); if (c) cookie = c.split(";")[0]; return r.json(); };
const code = execSync("sudo cat /tmp/ni/env/setup-code").toString().trim();
console.log("## setup", JSON.stringify(await call("setup", { code, password: "a-long-password-1" })));
const t0 = Date.now(); for (let i = 0; i < 5; i++) { const r = await call("models", { model: "chatgpt/web" }); console.log("## switch", JSON.stringify(r)); if (r.ok) break; await new Promise((x) => setTimeout(x, 20000)); }
for (const text of (process.env.ORDERS || "افتح في المتصفح الى عندك يوتيوب على اغنيه انا هونت عليك").split("|")) {
  await call("chat", { text }); const t = Date.now(); let s;
  do { await new Promise((r) => setTimeout(r, 3000)); s = await call("state"); } while (s.chat.busy && !s.chat.waiting && Date.now() - t < 15 * 60e3);
  while (s.tasks.some((x) => ["queued", "running"].includes(x.status)) && Date.now() - t < 15 * 60e3) { await new Promise((r) => setTimeout(r, 3000)); s = await call("state"); }
  for (const x of s.tasks) { const d = await call("tasks/" + x.id); console.log("## task", d.status, d.waitingFor || "", "plan", JSON.stringify(d.plan), "notes", JSON.stringify(d.notes || [])); for (const m of d.messages.slice(1)) console.log("## task said", m.from, JSON.stringify(m.text)); }
  console.log(`## order ${text}\n## took ${((Date.now() - t) / 1000).toFixed(0)}s waiting=${s.chat.waiting} approvals=${s.approvals.length}\n## said ${JSON.stringify(s.chat.lines.at(-1).text)}`);
}
console.log("## workspace", execSync("sudo find /tmp/ni/state/workspace -type f -size +1k -printf '%s %f\\n' | head; sudo sh -c 'for f in $(find /tmp/ni/state/workspace -name \"*.mp3\"); do file $f; done'").toString());
try { const p = JSON.parse(execSync("sudo cat /tmp/ni/state/data/lessons.json").toString()); console.log("## lessons", JSON.stringify(p)); } catch {}
const files = execSync("sudo find /tmp/ni/state/data -name '*.jsonl' -o -name '*.log' | head -20").toString().trim().split("\n"); console.log("## files", files.join(" "));
for (const f of files.filter((f) => /session|conv|chat/i.test(f))) for (const l of execSync(`sudo cat '${f}'`, { maxBuffer: 1e9 }).toString().split("\n").filter(Boolean)) { const j = JSON.parse(l), m = j.message || j; const c = Array.isArray(m.content) ? m.content.map((x) => x.type === "image" ? "(img)" : x.type === "toolCall" ? `CALL ${x.name} ${JSON.stringify(x.arguments)}` : x.text) : m.content; if (m.role !== "system") console.log("##", m.role, m.toolName || "", JSON.stringify(c).slice(0, 600), m.errorMessage || ""); }
console.log("## health", await fetch("https://ai-providers.drvotech.com/health").then((r) => r.text()).catch((e) => e.message));
