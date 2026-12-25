// CI only, on Windows: the real program against the real server module.
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PcHub } from "../packages/server/dist/web/pc.js";
import { StateDir } from "../packages/core/dist/index.js";

const exe = process.argv[2];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ni-"));
const state = new StateDir(dir);
state.ensure();
const released = [];
const hub = new PcHub({ state, log: console.log, onRelease: (k, s) => released.push([k, s]) });
const page = (title, body) => `<!doctype html><meta charset=utf8><title>${title}</title><body style="font:20px sans-serif">${body}`;
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c)).on("end", () => {
    if (req.url === "/api/pc/pair") {
      const b = JSON.parse(raw), token = hub.pair(b.code, b.name);
      return res.writeHead(token ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify(token ? { token } : { error: "code" }));
    }
    res.writeHead(200, { "content-type": "text/html" }).end(req.url === "/bank" ? page("My Bank - Login", "secret balance") : page("Shop", `<input id=q aria-label="Search box" style="width:400px;height:40px"><button style="height:46px" onclick="o.textContent='Found '+q.value">Go</button><h1 id=o></h1>`));
  });
});
server.on("upgrade", (q, s, h) => hub.upgrade(q, s, h));
await new Promise((r) => server.listen(8123, r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const home = path.join(dir, "home");
let app;
const launch = (...args) => (app = spawn(exe, args, { env: { ...process.env, INSTINCT_HOME: home }, stdio: "ignore" }));
const online = async (want = true) => { for (let i = 0; i < 80; i++) { if (hub.status().online === want) return true; await sleep(250); } return false; };
const brief = (r) => JSON.stringify({ ...r, image_b64: r.image_b64 ? `${r.image_b64.length} chars` : undefined }).slice(0, 1800);
/** Puts a picture of the program's own window in the log, so its layout can be checked without a Windows machine. */
const portrait = (name) => {
  const ps = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing;$b=[Windows.Forms.Screen]::PrimaryScreen.Bounds;$i=New-Object Drawing.Bitmap $b.Width,$b.Height;$g=[Drawing.Graphics]::FromImage($i);$g.CopyFromScreen(0,0,0,0,$i.Size);$w=[int]($b.Width/2)-250;$h=[int]($b.Height/2)-280;$c=$i.Clone((New-Object Drawing.Rectangle $w,$h,500,560),$i.PixelFormat);$m=New-Object IO.MemoryStream;$c.Save($m,[Drawing.Imaging.ImageFormat]::Jpeg);[Convert]::ToBase64String($m.ToArray())`;
  try { console.log(`PORTRAIT ${name} ${execSync(`powershell -NoProfile -EncodedCommand ${Buffer.from(ps, "utf16le").toString("base64")}`, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim()}`); } catch { console.log("no portrait"); }
};
let failed = 0;
const check = (name, ok, r) => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || r === undefined ? "" : " " + brief(r)}`); if (!ok) failed++; return ok; };
const act = async (a) => { const r = await hub.call("act", a); if (r.image_b64) fs.writeFileSync(`shot-${String(++act.n).padStart(2, "0")}-${a.action}.jpg`, Buffer.from(r.image_b64, "base64")); return r; };
act.n = 0;
const has = (r, s) => String(r.error ?? "").includes(s);
const seen = (r) => JSON.stringify([r.title, r.elements ?? []]);

try {
  launch("--server", "http://127.0.0.1:8123", "--code", "WRONGONE");
  check("a wrong code does not connect", !(await (async () => { await sleep(4000); return hub.status().online; })()));
  portrait("pairing"); app.kill(); await sleep(500);
  launch("--server", "http://127.0.0.1:8123", "--code", hub.newCode());
  if (!check("connects with the code", await online())) throw new Error("no connection");
  const saved = fs.readFileSync(path.join(home, "desktop.json"), "utf8");
  check("the key is stored encrypted", /"Key":"AQAA/.test(saved), saved.length);

  await sleep(1500); portrait("linked");
  spawn("cmd.exe", ["/c", "start", "mspaint.exe"]); await sleep(5000);
  { const p = await act({ action: "screenshot" }); check("cannot see a program off the list", has(p, "app_not_allowed") && !p.image_b64, p); }
  try { execSync("taskkill /F /IM mspaint.exe"); } catch { /* closed */ } await sleep(800);
  const { apps = [] } = await hub.call("apps");
  const access = Object.fromEntries(apps.map((a) => [a.app, a.access]));
  console.log("programs:", JSON.stringify(access));
  check("lists programs", access.Notepad === "ask" && apps.length > 5, { apps });
  const shell = apps.find((a) => /^Windows PowerShell$/.test(a.app));
  check("PowerShell is locked", shell?.access === "locked", shell ?? {});
  check("PowerShell cannot be allowed", has(await hub.call("allow", { app: shell?.app, allowed: true }), "locked"));
  let r = await act({ action: "open_app", app: "Notepad" });
  check("refuses a program off the list", has(r, "app_not_allowed"), r);
  await hub.call("allow", { app: "Notepad", allowed: true });
  r = await act({ action: "open_app", app: "Notepad" });
  check("opens an allowed program", r.program === "notepad" && r.width > 100, r);
  r = await act({ action: "type", text: "اهلا يا طارق\nHello 123 @#" });
  check("types Arabic and English", seen(r).includes("اهلا يا طارق") && seen(r).includes("Hello 123 @#"), r);
  r = await act({ action: "key", keys: "ctrl+a" }); check("shortcuts work", r.ok === true, r);
  for (const k of ["win+r", "alt+tab", "ctrl+esc"]) check(`refuses ${k}`, has(await act({ action: "key", keys: k }), "not available"));

  spawn("cmd.exe", ["/c", "start", "mspaint.exe"]); await sleep(5000);
  r = await act({ action: "key", keys: "ctrl+end" }); check("takes its window back from another program", r.program === "notepad" && !!r.image_b64, r);
  spawn("cmd.exe", ["/c", "start", "mspaint.exe"]);
  r = await act({ action: "type", text: " وسط الزحمة".repeat(40) }); check("keeps typing in its own window when another opens", r.program === "notepad" && seen(r).includes("Hello 123"), r); try { execSync("taskkill /F /IM mspaint.exe"); } catch { /* closed */ } await sleep(800);
  spawn("cmd.exe", ["/c", "start", "powershell.exe", "-NoExit"]); await sleep(5000);
  r = await act({ action: "type", text: "calc" }); check("types in its own window, not in a console that opened", r.program === "notepad", r);
  try { execSync('powershell -c "Get-Process powershell | Where-Object {$_.MainWindowTitle} | Stop-Process -Force"'); } catch { /* it ends itself too */ }

  const chrome = apps.find((a) => /^(Google Chrome|Microsoft Edge)$/.test(a.app))?.app;
  await hub.call("allow", { app: chrome, allowed: true });
  r = await act({ action: "open_app", app: chrome }); check(`opens ${chrome}`, r.ok === true, r);
  for (let i = 0; i < 6; i++) {
    r = await act({ action: "wait", seconds: 2 });
    const welcome = r.elements?.find((e) => e.type === "Button" && /signed out|without an account|Don.t sign in/i.test(e.text));
    if (welcome) await act({ action: "click", at: welcome.at });
    else if (i > 1 && !JSON.stringify(r.elements).includes("chrome://intro")) break;
  }
  const visit = async (u) => { await act({ action: "key", keys: "ctrl+t" }); await act({ action: "key", keys: "ctrl+l" }); await act({ action: "type", text: u }); await act({ action: "key", keys: "enter" }); return act({ action: "wait", seconds: 3 }); };
  r = await visit("http://localhost:8123/shop");
  const box = r.elements?.find((e) => e.text === "Search box"), go = r.elements?.find((e) => e.text === "Go");
  if (check("reads a web page", box && go, r)) {
    await act({ action: "click", at: box.at }); await act({ action: "type", text: "ماكينة حلاقة" });
    r = await act({ action: "click", at: go.at }); r = await act({ action: "wait", seconds: 1 });
    check("fills a form and presses a button", seen(r).includes("Found ماكينة حلاقة"), r);
  }
  r = await visit("http://localhost:8123/bank"); check("a bank page is locked", has(r, "page_locked") && !r.image_b64, r);
  r = await act({ action: "key", keys: "ctrl+w" }); check("can close the locked tab", r.ok === true, r);
  r = await visit("http://127.0.0.1:8123/shop"); check("the owner's dashboard is locked", has(r, "page_locked"), r);

  check("commands are off at first", has(await hub.call("command", { command: "1", timeout: 5 }), "commands_off"));
  await hub.call("takeover", { reason: "سجل دخول" }); hub.held = { key: "chat:task-1", reason: "x" };
  check("stops while the owner holds it", has(await act({ action: "screenshot" }), "human_in_control"));
  await hub.release(true); check("hands back", released.length === 1 && !has(await act({ action: "screenshot" }), "human_in_control"));

  app.kill(); check("notices the program closing", await online(false));
  const j = JSON.parse(fs.readFileSync(path.join(home, "desktop.json"), "utf8")); j.Commands = true; fs.writeFileSync(path.join(home, "desktop.json"), JSON.stringify(j));
  launch("--tray"); check("reconnects by itself after a restart", await online());
  r = await hub.call("command", { command: "Write-Output 'سلام'; exit 3", timeout: 30 }); check("runs a command", r.exit_code === 3 && r.output.includes("سلام"), r);
  r = await hub.call("command", { command: "Start-Sleep 60", timeout: 3 }); check("stops a long command", r.timed_out === true, r);
  hub.unpair(); await sleep(6000);
  check("unlinking removes the key", !/"Key":"/.test(fs.readFileSync(path.join(home, "desktop.json"), "utf8")));
} catch (e) { console.log("FAIL", e.stack); failed++; }
app?.kill(); hub.close(); server.close();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
