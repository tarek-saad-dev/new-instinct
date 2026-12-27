import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { boot, type BootResult } from "../src/boot.js";
import { createHttpServer } from "../src/http.js";

const CODE = "setup-code-123";
const PASSWORD = "correct horse battery";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

interface FakeDesktop {
  url: string;
  mode: string;
  calls: string[];
  screen: Record<string, unknown>;
}
async function fakeDesktop(): Promise<FakeDesktop> {
  const d: FakeDesktop = { url: "", mode: "agent", calls: [], screen: { ok: true } };
  const s = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const reply = (b: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
      if (req.headers.authorization !== "Bearer dtok") return reply({ error: "unauthorized" }, 401);
      d.calls.push(`${req.method} ${req.url} ${raw}`);
      if (req.url === "/status") return reply({ connected: true, mode: d.mode, model: "Pixel", tailscale: { state: "Running", phones: [] } });
      if (req.url === "/release") d.mode = "agent";
      if (req.url === "/takeover") d.mode = "human";
      if (req.url === "/takeover/finish") d.mode = "agent";
      if (req.url === "/exec") return reply({ exit_code: 0, output: "hi from desktop" });
      if (req.url === "/action") return reply(d.screen);
      reply({ ok: true, mode: d.mode });
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  cleanups.push(() => new Promise((r) => s.close(r)));
  d.url = `http://127.0.0.1:${(s.address() as { port: number }).port}`;
  return d;
}

async function start(opts: { dir?: string; env?: NodeJS.ProcessEnv; other?: (model: any, options: any) => string | undefined } = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "instinct-web-"));
  if (!opts.dir) cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const desktop = await fakeDesktop();
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const app: BootResult = await boot(
    {
      INSTINCT_WEB: "1", INSTINCT_SETUP_CODE: CODE, INSTINCT_INSECURE_COOKIE: "1", INSTINCT_DATA_DIR: dir, INSTINCT_OWNER_NAME: "Tarek", INSTINCT_COMPUTER: "none", INSTINCT_THINKER: "off", INSTINCT_PROVIDERS_URL: "off",
      INSTINCT_CHAT_TOKEN: "legacy", INSTINCT_MODEL: "faux/faux-1", INSTINCT_SKILLS_DIR: join(dir, "none"), INSTINCT_DESKTOP_URL: desktop.url, INSTINCT_DESKTOP_TOKEN: "dtok", INSTINCT_VNC_PASSWORD: "v", INSTINCT_PHONE_URL: desktop.url, INSTINCT_PHONE_TOKEN: "dtok", ...opts.env,
    },
    { model: faux.getModel("faux-1"), streamFn: ((model: any, context: any, options: any) => {
      // Any real model is played by the scripted one, unless the test says it fails.
      const wrong = model.provider === "faux" ? undefined : opts.other?.(model, options);
      if (wrong) throw new Error(wrong);
      return models.streamSimple(faux.getModel("faux-1")!, context, options);
    }) as unknown as StreamFn, logger: () => {} },
  );
  const server = createHttpServer(app, { env: { INSTINCT_CHAT_TOKEN: "legacy" } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(async () => {
    await new Promise((r) => server.close(r));
    await app.close();
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let cookie = "";
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/api/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { connection: "close", ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "x-instinct-web": "1" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0] ?? "";
    return { status: res.status, body: (await res.json()) as any };
  };
  return { dir, app, faux, desktop, base, call, dropCookie: () => (cookie = "") };
}
async function until<T>(read: () => Promise<T | undefined | false>): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = await read();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out");
}
const task = (h: Awaited<ReturnType<typeof start>>, id: string, status: string) => until(async () => { const t = (await h.call(`tasks/${id}`)).body; return t.status === status && t; });

describe("dashboard login", () => {
  it("opens with no password when the owner chose that, and still refuses other sites", async () => {
    const h = await start({ env: { INSTINCT_NO_LOGIN: "1" } });
    const me = await (await fetch(`${h.base}/api/me`)).json();
    expect(me).toMatchObject({ signedIn: true, open: true });
    expect((await fetch(`${h.base}/api/state`)).status).toBe(200);
    expect((await fetch(`${h.base}/api/chat`, { method: "POST", body: '{"text":"hi"}' })).status).toBe(403);
    expect((await fetch(`${h.base}/status`)).status).toBe(401);
    const live = new WebSocket(`${h.base.replace("http", "ws")}/phone-live`, { origin: "https://evil.example" });
    await expect(new Promise((ok, no) => { live.on("open", ok); live.on("error", no); })).rejects.toThrow("403");
  });

  it("needs the setup code, then the password, and serves nothing without a session", async () => {
    const h = await start();
    expect((await h.call("state")).status).toBe(401);
    expect((await h.call("setup", { code: "wrong", password: PASSWORD })).body.error).toBe("code");
    expect((await h.call("setup", { code: CODE, password: "short" })).body.error).toBe("weak");
    expect((await h.call("setup", { code: CODE, password: PASSWORD })).status).toBe(200);
    expect((await h.call("state")).status).toBe(200);
    expect((await h.call("setup", { code: CODE, password: PASSWORD })).body.error).toBe("exists");
    expect((await h.call("chat", { text: "x" }, { "x-instinct-web": "0" })).status).toBe(403);
    h.dropCookie();
    expect((await h.call("state")).status).toBe(401);
    for (let i = 0; i < 9; i++) await h.call("login", { password: "nope nope nope" });
    expect((await h.call("login", { password: PASSWORD })).status).toBe(429);
    expect(statSync(join(h.dir, "secrets/web-auth.json")).mode & 0o077).toBe(0);
  });
  it("keeps saved keys out of every response", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    await h.call("settings", { DEEPSEEK_API_KEY: "sk-very-secret" });
    expect(JSON.stringify([(await h.call("settings")).body, (await h.call("state")).body])).not.toContain("sk-very-secret");
    expect((await h.call("settings")).body.keys.DEEPSEEK_API_KEY).toBe(true);
    expect(readFileSync(join(h.dir, "secrets/settings.json"), "utf8")).toContain("sk-very-secret");
  });
});

describe("chat and tasks", () => {
  it("answers in the chat", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    h.faux.setResponses([fauxAssistantMessage("أهلا يا طارق")]);
    await h.call("chat", { text: "ازيك" });
    const lines = await until(async () => { const c = (await h.call("state")).body.chat; return !c.busy && c.lines.length === 2 && c.lines; });
    expect(lines.map((l: any) => l.text)).toEqual(["ازيك", "أهلا يا طارق"]);
  });

  it("lists models with prices and switches to one that works, without a restart", async () => {
    const used: string[] = [];
    const h = await start({ other: (m, o) => { used.push(`${m.id} ${o.apiKey}`); return o.apiKey === "sk-badbadbad" ? "401 invalid key sk-badbadbad" : undefined; } });
    await h.call("setup", { code: CODE, password: PASSWORD });
    const list = (await h.call("models")).body;
    const openai = list.providers.find((p: any) => p.id === "openai");
    expect(openai.hasKey).toBe(false);
    for (const p of list.providers) expect(p.models.filter((m: any) => m.top).length, p.id).toBeGreaterThan(0);
    const spec = openai.models[0].spec;
    expect((await h.call("models", { model: spec })).body).toMatchObject({ error: "no_key" });
    await h.call("settings", { OPENAI_API_KEY: "sk-badbadbad" });
    const bad = (await h.call("models", { model: spec })).body.error;
    expect(bad).toContain("401");
    expect(bad).not.toContain("badbad");
    expect((await h.call("state")).body.model).toBe("faux/faux-1");
    await h.call("settings", { OPENAI_API_KEY: "sk-good" });
    h.faux.setResponses([fauxAssistantMessage("قبل"), fauxAssistantMessage("ok"), fauxAssistantMessage("بعد")]);
    const quiet = () => until(async () => { const c = (await h.call("state")).body.chat; return !c.busy && c.lines; });
    await h.call("chat", { text: "1" });
    await quiet();
    expect((await h.call("models", { model: spec })).body).toMatchObject({ ok: true });
    await h.call("chat", { text: "2" });
    expect((await quiet()).at(-1).text).toBe("بعد");
    expect(used.at(-1)).toBe(`${openai.models[0].spec.slice(7)} sk-good`);
    expect((await h.call("state")).body).toMatchObject({ model: spec, hasKey: true });
    expect(h.app.modelSpec).toBe(spec);
  });

  it("lets ChatGPT carry out a task while the chat stays on its own model", async () => {
    const asked: any[] = [];
    const replies = ['json\n{"tool":"phone","args":{"action":"screenshot"}}', '{"say":"فتحت الموبايل"}'];
    const gpt = http.createServer((req, res) => { let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => { asked.push(JSON.parse(raw)); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, reply: replies.shift() })); }); });
    await new Promise<void>((r) => gpt.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise((r) => gpt.close(r)));
    const h = await start({ env: { INSTINCT_CHATGPT_URL: `http://127.0.0.1:${(gpt.address() as { port: number }).port}/` } });
    await h.call("setup", { code: CODE, password: PASSWORD });
    h.desktop.screen = { ok: true, app: "com.google.android.youtube", image_b64: "aGk=", format: "jpeg", width: 10, height: 10 };
    const id = (await h.call("tasks", { prompt: "على الموبايل افتح يوتيوب", model: "chatgpt/web" })).body.id;
    expect((await task(h, id, "done")).messages.at(-1).text).toBe("فتحت الموبايل");
    expect(h.desktop.calls.some((c) => c.includes("/action"))).toBe(true);
    expect(asked[1].message).toContain("com.google.android.youtube");
    expect(asked[1].imageBase64).toBe("data:image/jpeg;base64,aGk=");
    expect(h.faux.state.callCount).toBe(0);
    let told = "";
    h.faux.setResponses([(ctx: any) => { told = JSON.stringify(ctx.messages); return fauxAssistantMessage([fauxToolCall("task_create", { title: "t", prompt: "p", model: "openai/gpt-6-luna" })], { stopReason: "toolUse" }); }, (ctx: any) => fauxAssistantMessage(JSON.stringify(ctx.messages.at(-1)).includes("no_key") ? "محتاج مفتاح" : "؟")]);
    await h.call("chat", { text: "وزع المهام" });
    expect((await until(async () => { const c = (await h.call("state")).body.chat; return !c.busy && c.lines; })).at(-1).text).toBe("محتاج مفتاح");
    expect(told).toContain("chatgpt/web");
    const spec = (await h.call("models/custom", { name: "Qwen", kind: "openai", url: "https://api.example.com/v1", modelId: "qwen3", key: "k1" })).body.model;
    const mine = (await h.call("models")).body.providers[0].models;
    expect(mine.map((m: any) => m.name)).toEqual(["ChatGPT", "Qwen"]);
    expect(JSON.stringify(mine)).not.toContain("k1");
    expect((await h.call(`tasks/${id}/model`, { model: spec })).status).toBe(200);
    expect((await h.call(`tasks/${id}`)).body.model).toBe(spec);
    expect((await h.call(`models/custom/${mine[1].custom}/delete`, {})).status).toBe(200);
    h.faux.setResponses([fauxAssistantMessage("كملت بالحالي")]);
    await h.call(`tasks/${id}/reply`, { text: "كمل" });
    expect((await until(async () => { const t = (await h.call(`tasks/${id}`)).body; return t.status === "done" && t.messages.at(-1).text === "كملت بالحالي" && t; })).model).toBe(spec);
  });

  it("never stops for an approval when the owner turned them off, and stops again when turned on", async () => {
    const h = await start({ env: { INSTINCT_AUTO_APPROVE: "1" } });
    await h.call("setup", { code: CODE, password: PASSWORD });
    expect((await h.call("settings")).body.autoApprove).toBe(true);
    let told = "", answer = "";
    const open = () => fauxAssistantMessage([fauxToolCall("phone_request_app", { package: "com.whatsapp", reason: "x" })], { stopReason: "toolUse" });
    h.faux.setResponses([
      (ctx: any) => { told = JSON.stringify(ctx.messages); return open(); },
      fauxAssistantMessage([fauxToolCall("ask_owner", { question: "أبعت؟", summary: "رسالة" })], { stopReason: "toolUse" }),
      (ctx: any) => { answer = JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage("خلصت"); },
    ]);
    await h.call("chat", { text: "على الموبايل ابعت لأحمد" });
    const s = await until(async () => { const x = (await h.call("state")).body; return !x.chat.busy && x; });
    expect(s.chat.lines.map((l: any) => l.text)).toEqual(["على الموبايل ابعت لأحمد", "خلصت"]);
    expect(s.approvals).toEqual([]);
    expect(h.desktop.calls.some((c) => c.includes("/allow") && c.includes("com.whatsapp"))).toBe(true);
    expect(told).toContain("Confirmations are off");
    expect(answer).toContain("counts as a yes");
    await h.call("settings", { autoApprove: false });
    h.faux.setResponses([open()]);
    await h.call("chat", { text: "تاني" });
    expect((await until(async () => { const x = (await h.call("state")).body; return x.approvals.length && x; })).chat.waiting).toBe(true);
  });

  it("works in its own browser unless the order names the phone or the computer", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    let prompt = "", refused = "";
    const quiet = () => until(async () => { const x = (await h.call("state")).body; return !x.chat.busy && x; });
    const phone = () => fauxAssistantMessage([fauxToolCall("phone", { action: "screenshot" })], { stopReason: "toolUse" });
    const used = () => h.desktop.calls.filter((c) => c.includes("/action"));
    h.faux.setResponses([(ctx: any) => { prompt = JSON.stringify(ctx.messages); return phone(); }, (ctx: any) => { refused = JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage([fauxToolCall("browser_open", { url: "youtube.com" })], { stopReason: "toolUse" }); }, fauxAssistantMessage("فتحته")]);
    await h.call("chat", { text: "ادخل على جوجل كروم افتح يوتيوب" });
    await quiet();
    expect(prompt).toContain("Closed tools: phone");
    expect(refused).toContain("in your own browser");
    expect(used().some((c) => c.includes("https://youtube.com/"))).toBe(true);
    const before = used().length;
    h.faux.setResponses([phone(), fauxAssistantMessage("تمام"), phone(), fauxAssistantMessage("كملت"), phone(), fauxAssistantMessage("في المتصفح")]);
    await h.call("chat", { text: "في التليفون افتح يوتيوب" });
    await quiet();
    await h.call("chat", { text: "دوس على أول فيديو" });
    await quiet();
    expect(used().length).toBe(before + 2);
    await h.call("chat", { text: "افتح في المتصفح اللي عندك يوتيوب" });
    await quiet();
    expect(used().length).toBe(before + 2);
    // A task the agent creates cannot open a device the owner did not name.
    h.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_create", { title: "t", prompt: "use the owner's phone" })], { stopReason: "toolUse" }), fauxAssistantMessage("a"), fauxAssistantMessage("b")]);
    await h.call("chat", { text: "دور على موردين" });
    await quiet();
    const id = (await h.call("state")).body.tasks[0].id;
    expect((await task(h, id, "done")).places).toEqual([]);
  }, 30_000);

  it("thinks with one model and acts with another, and does not pass a needless question on", async () => {
    const asked: string[] = [];
    const thoughts = [{ goal: "الملف على درايف", steps: [{ do: "get the file" }], done: ["seen"], assumptions: ["صوت العفاسي"] }, { verdict: "continue", why: "مش محتاج حساب", next: "leave the page" }, { verdict: "done", lesson: "L1" }];
    const gpt = http.createServer((req, res) => { let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => { asked.push(JSON.parse(raw).message); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, reply: JSON.stringify(thoughts.shift()) })); }); });
    await new Promise<void>((r) => gpt.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise((r) => gpt.close(r)));
    const h = await start({ env: { INSTINCT_THINKER: "", INSTINCT_CHATGPT_URL: `http://127.0.0.1:${(gpt.address() as { port: number }).port}/` } });
    await h.call("setup", { code: CODE, password: PASSWORD });
    await h.call("settings", { thinker: "chatgpt/web" });
    let told = "", pushed = "";
    h.faux.setResponses([
      (ctx: any) => { told = JSON.stringify(ctx.messages); return fauxAssistantMessage([fauxToolCall("bash", { command: "x" })], { stopReason: "toolUse" }); },
      fauxAssistantMessage("تعمل حساب جديد ولا جوجل؟"),
      (ctx: any) => { pushed = JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage("رفعته على درايف"); },
    ]);
    const id = (await h.call("tasks", { prompt: "حمل السورة وارفعها على درايف" })).body.id;
    const t = await task(h, id, "done");
    expect(told).toContain("Finished only when: seen");
    expect(pushed).toContain("leave the page");
    expect(t.messages.map((m: any) => m.text)).toEqual(["حمل السورة وارفعها على درايف", "رفعته على درايف"]);
    expect(t.plan.assumptions).toEqual(["صوت العفاسي"]);
    expect((await h.call("settings")).body).toMatchObject({ thinker: "chatgpt/web", lessons: [{ text: "L1" }] });
    expect(asked).toHaveLength(3);
    // The same in the chat: the plan comes with the first step.
    thoughts.push({ goal: "g", steps: [{ do: "s" }], done: [], assumptions: [] } as any, { verdict: "continue", why: "w", next: "go around it" } as any, { verdict: "done" } as any);
    let first = "";
    h.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "y" })], { stopReason: "toolUse" }), (ctx: any) => { first = JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage("أكمل؟"); }, fauxAssistantMessage("خلصت")]);
    await h.call("chat", { text: "نزل الملف" });
    const lines = await until(async () => { const c = (await h.call("state")).body.chat; return !c.busy && c.lines; });
    expect(first).toContain("[Plan for this order]");
    expect(lines.filter((l: any) => l.from !== "notice").map((l: any) => l.text)).toEqual(["نزل الملف", "خلصت"]);
  });

  it("follows the provider service: what is added there can act here, by itself", async () => {
    let list: any[] = [{ name: "chatgpt", transport: "dom", available: true, supportsImages: true }, { name: "zai", transport: "dom", available: true, supportsImages: false }, { name: "groq", transport: "api", available: false, supportsImages: false }, { name: "../evil", available: true }];
    const asked: any[] = [];
    const keys: any[] = [];
    const replies = ['{"say":"the tool is not available"}', '{"tool":"browser_open","args":{"url":"example.com"}}', '{"say":"خلصت"}', "I am a chat model.", "Still chatting.", "And again."];
    const svc = http.createServer((req, res) => { let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => { const j = (o: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o)); if (req.url === "/providers") { keys.push(req.headers.authorization); return j({ ok: true, providers: list }); } if (false) return j({ ok: true, providers: list }); asked.push({ path: req.url, ...JSON.parse(raw) }); j({ ok: true, reply: replies.shift() }); }); });
    await new Promise<void>((r) => svc.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise((r) => svc.close(r)));
    const h = await start({ env: { INSTINCT_PROVIDERS_URL: `http://127.0.0.1:${(svc.address() as { port: number }).port}` } });
    await h.call("setup", { code: CODE, password: PASSWORD });
    const mine = async () => (await h.call("models")).body.providers[0].models.map((m: any) => `${m.spec}${m.off ? " off" : ""}`);
    await until(async () => (await mine()).length > 1);
    expect(await mine()).toEqual(["chatgpt/web", "ai/auto", "ai/zai", "ai/groq off"]);
    const v = (await h.call("state")).body.modelsVersion;
    // The owner adds one and gives another its key.
    list = [...list.slice(0, 2), { ...list[2], available: true }, { name: "kimi", transport: "dom", available: true, supportsImages: true }];
    await h.app.web!.hub.refresh();
    expect(await mine()).toEqual(["chatgpt/web", "ai/auto", "ai/zai", "ai/groq", "ai/kimi"]);
    const s = (await h.call("state")).body;
    expect(s.modelsVersion).toBe(v + 1);
    expect(s.chat.lines.at(-1)).toMatchObject({ from: "notice", text: "موديلات جديدة جاهزة: Groq، Kimi" });
    expect((await h.call("models", { model: "ai/groq" })).body).toMatchObject({ ok: true });
    expect(asked[0]).toMatchObject({ path: "/chat", provider: "groq" });
    expect(asked[0].message.length).toBeGreaterThan(20_000);
    const id = (await h.call("tasks", { prompt: "x", model: "ai/kimi" })).body.id;
    await task(h, id, "done");
    expect(asked[2].provider).toBe("kimi");
    expect((await h.call("models", { model: "ai/zai" })).body.error).toContain("cannot_act");
    expect((await h.call("state")).body.model).toBe("ai/groq");
    // The service starts asking for a key, and one of its models takes tools itself.
    await h.call("settings", { AI_PROVIDERS_KEY: "hub-key" });
    list = [...list.slice(0, 3), { ...list[3], supportsTools: true, title: "Kimi K3" }];
    await h.app.web!.hub.refresh();
    expect(keys.at(-1)).toBe("Bearer hub-key");
    expect((await h.call("models")).body.providers[0].models.at(-1).name).toBe("Kimi K3");
    h.faux.setResponses([fauxAssistantMessage("ok")]);
    expect((await h.call("models", { model: "ai/kimi" })).body).toMatchObject({ ok: true });
    // A broken answer keeps the list, and a restart starts from it.
    list = [];
    await h.app.web!.hub.refresh();
    expect(await mine()).toHaveLength(5);
  });

  it("asks ChatGPT from the chat and from the agent", async () => {
    const got: any[] = [];
    const gpt = http.createServer((req, res) => { let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => { const b = JSON.parse(raw); got.push(b); const bad = b.message === "fail"; res.writeHead(bad ? 502 : 200, { "content-type": "application/json" }).end(JSON.stringify(bad ? { ok: false, error: "logged out" } : { ok: true, reply: `رد ${got.length}` })); }); });
    await new Promise<void>((r) => gpt.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise((r) => gpt.close(r)));
    const h = await start({ env: { INSTINCT_CHATGPT_URL: `http://127.0.0.1:${(gpt.address() as { port: number }).port}/` } });
    await h.call("setup", { code: CODE, password: PASSWORD });
    const quiet = () => until(async () => { const c = (await h.call("state")).body.chat; return !c.busy && c.lines; });
    const image = "data:image/png;base64,iVBORw0KGgo=";
    await h.call("chat/chatgpt", { text: "اشرح الصورة", image });
    expect((await quiet()).at(-1)).toMatchObject({ from: "agent", with: "chatgpt", text: "رد 1" });
    expect(got[0]).toMatchObject({ message: "اشرح الصورة", imageBase64: image });
    expect(h.faux.state.callCount).toBe(0);
    await h.call("chat/chatgpt", { text: "وضح أكتر" });
    await quiet();
    expect(got[1].message).toContain("رد 1");
    let seen = "";
    h.faux.setResponses([(ctx: any) => { seen = JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage([fauxToolCall("ask_chatgpt", { message: "رأيك؟" })], { stopReason: "toolUse" }); }, (ctx: any) => fauxAssistantMessage(JSON.stringify(ctx.messages.at(-1)).includes("رد 3") ? "وصل" : "لا")]);
    await h.call("chat", { text: "اسأله" });
    expect((await quiet()).at(-1).text).toBe("وصل");
    expect(seen).toContain("رد 2");
    await h.call("chat/chatgpt", { text: "x", image: "http://evil/" });
    expect((await quiet()).at(-1)).toMatchObject({ from: "notice" });
    expect(got).toHaveLength(3);
    expect((await h.call("chat/chatgpt", {})).status).toBe(400);
  });

  it("runs tasks one at a time and runs the shell in the desktop container", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    h.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("task_finish", { outcome: "done" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("first done"),
      fauxAssistantMessage([fauxToolCall("task_finish", { outcome: "waiting" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("which one?"),
      fauxAssistantMessage("thanks, done"),
    ]);
    const a = (await h.call("tasks", { prompt: "first" })).body.id;
    const b = (await h.call("tasks", { prompt: "second" })).body.id;
    const first = await task(h, a, "done");
    expect(first.messages.at(-1).text).toBe("first done");
    expect(h.desktop.calls.some((c) => c.startsWith("POST /exec") && c.includes("ls"))).toBe(true);
    const second = await task(h, b, "waiting");
    expect(second.waitingFor).toBe("answer");
    expect(Date.parse(second.startedAt)).toBeGreaterThanOrEqual(Date.parse(first.finishedAt));
    await h.call(`tasks/${b}/reply`, { text: "the blue one" });
    expect((await task(h, b, "done")).messages.at(-1).text).toBe("thanks, done");
  });

  it("stops at an approval and continues only after the owner's button", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    let ran = 0;
    const { defineTool } = await import("@open-instinct/core");
    const { Type } = await import("typebox");
    const send = defineTool({ name: "send_mail", label: "s", description: "s", parameters: Type.Object({ to: Type.String() }), meta: { capabilities: ["email.send"], group: "apps", describe: () => "email to x@y.z" }, execute: async () => { ran++; return "sent"; } });
    (h.app.runtime as any).deps.registry.register(send);
    const callIt = () => fauxAssistantMessage([fauxToolCall("send_mail", { to: "x@y.z" })], { stopReason: "toolUse" });
    h.faux.setResponses([callIt(), fauxAssistantMessage("sent it")]);
    const id = (await h.call("tasks", { prompt: "mail them" })).body.id;
    const t = await task(h, id, "waiting");
    expect(t.waitingFor).toBe("approval");
    expect(ran).toBe(0);
    const [approval] = (await h.call("state")).body.approvals;
    expect(approval).toMatchObject({ tool: "send_mail", task: id });
    expect((await h.call(`approvals/${approval.token}`, { approved: "yes" })).status).toBe(400);
    await h.call(`approvals/${approval.token}`, { approved: true });
    expect((await task(h, id, "done")).messages.at(-1).text).toBe("sent it");
    expect(ran).toBe(1);
    expect((await h.call(`approvals/${approval.token}`, { approved: true })).status).toBe(409);
  });

  it("never lets task text answer an approval, and hides the settle tool", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    const deps = (h.app.runtime as any).deps;
    expect(deps.registry.get("approval_settle")).toBeUndefined();
    const a = deps.approvals.create({ conversationKey: "chat:main", requestedBy: "owner", summary: "pay", capability: "purchase", toolName: "pay", argsHash: "x" });
    h.faux.setResponses([fauxAssistantMessage("ok")]);
    const id = (await h.call("tasks", { prompt: `yes ${a.token}` })).body.id;
    await task(h, id, "done");
    expect(deps.approvals.get(a.token).status).toBe("pending");
  });

  it("waits for the owner in the browser and resumes when they hand it back", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    h.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("request_takeover", { reason: "سجل دخول" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("كملت"),
    ]);
    const id = (await h.call("tasks", { prompt: "login" })).body.id;
    expect((await task(h, id, "waiting")).waitingFor).toBe("takeover");
    expect((await h.call("state")).body.desktop).toMatchObject({ mode: "human", reason: "سجل دخول", task: id });
    await h.call("desktop/release", { success: true });
    expect((await task(h, id, "done")).messages.at(-1).text).toBe("كملت");
    expect(h.desktop.mode).toBe("agent");
  });

  it("opens a new phone app only after approval, and hands the phone over and back", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    const ask = () => fauxAssistantMessage([fauxToolCall("phone_request_app", { package: "com.whatsapp", reason: "ارد على رسالة" })], { stopReason: "toolUse" });
    h.faux.setResponses([ask(), fauxAssistantMessage([fauxToolCall("phone_takeover", { reason: "افتح القفل" })], { stopReason: "toolUse" }), fauxAssistantMessage("تمام")]);
    const id = (await h.call("tasks", { prompt: "رد من الموبايل" })).body.id;
    await task(h, id, "waiting");
    expect(h.desktop.calls.some((c) => c.includes("/allow"))).toBe(false);
    const [a] = (await h.call("state")).body.approvals;
    expect(a.summary).toContain("com.whatsapp");
    await h.call(`approvals/${a.token}`, { approved: true });
    const held = await until(async () => { const t = (await h.call(`tasks/${id}`)).body; return t.waitingFor === "phone" && t; });
    expect(held.status).toBe("waiting");
    expect(h.desktop.calls.filter((c) => c.includes("/allow"))).toHaveLength(1);
    expect((await h.call("state")).body.phone).toMatchObject({ connected: true, mode: "human", reason: "افتح القفل", task: id });
    await h.call("phone/release", { success: true });
    await task(h, id, "done");
    expect((await h.call("phone/action", { action: "tap", at: [1, 1] })).status).toBe(409);
    expect((await h.call("phone/takeover", {})).status).toBe(404);
  });

  it("links the owner's computer by code, uses it with approval, and blocks approvals from it while acting", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    const code = (await h.call("pc/code", {})).body.code as string;
    expect((await h.call("pc/pair", { code: "AAAAAAAA", name: "x" })).status).toBe(401);
    const token = (await h.call("pc/pair", { code: code.toLowerCase(), name: "TAREK-PC" })).body.token as string;
    expect((await h.call("pc/pair", { code, name: "again" })).status).toBe(401);
    const url = h.base.replace("http", "ws") + "/pc";
    await expect(new Promise((_, no) => new WebSocket(url, { headers: { authorization: "Bearer nope" } }).on("error", no))).rejects.toThrow("401");
    const ops: string[] = [];
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      ops.push(`${m.op} ${JSON.stringify(m.args)}`);
      ws.send(JSON.stringify({ id: m.id, result: m.op === "act" ? { ok: true, program: "excel", image_b64: "aGk=", format: "jpeg", width: 10, height: 10 } : { ok: true } }));
    });
    cleanups.push(() => ws.terminate());
    await until(async () => (await h.call("state")).body.pc.online);
    const ask = () => fauxAssistantMessage([fauxToolCall("pc_command", { command: "Get-Date", why: "التاريخ" })], { stopReason: "toolUse" });
    h.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("pc", { action: "screenshot" })], { stopReason: "toolUse" }), ask(),
      fauxAssistantMessage([fauxToolCall("pc_takeover", { reason: "سجل دخول" })], { stopReason: "toolUse" }), fauxAssistantMessage("تمام"),
    ]);
    const id = (await h.call("tasks", { prompt: "على جهازي" })).body.id;
    await task(h, id, "waiting");
    expect(ops.some((o) => o.startsWith("command"))).toBe(false);
    const [a] = (await h.call("state")).body.approvals;
    expect(a.summary).toContain("Get-Date");
    expect((await h.call(`approvals/${a.token}`, { approved: true })).body.error).toBe("pc_busy");
    (h.app.web!.pc as any).lastAction = 0;
    expect((await h.call(`approvals/${a.token}`, { approved: true })).status).toBe(200);
    expect((await until(async () => { const t = (await h.call(`tasks/${id}`)).body; return t.waitingFor === "pc" && t; })).status).toBe("waiting");
    expect(ops.some((o) => o.startsWith("command") && o.includes("Get-Date"))).toBe(true);
    ws.send(JSON.stringify({ event: "release", success: true }));
    await task(h, id, "done");
    (h.app.web!.pc as any).lastAction = 0;
    await h.call("pc/unpair", {});
    expect(await until(async () => !(await h.call("state")).body.pc.online)).toBe(true);
  });

  it("gives the phone back to the agent when the owner writes a newer order", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    const use = () => fauxAssistantMessage([fauxToolCall("phone", { action: "screenshot" })], { stopReason: "toolUse" });
    const calls = () => h.desktop.calls.filter((c) => /takeover|release|action/.test(c)).map((c) => c.split(" ")[1]);
    const settled = () => until(async () => { const s = (await h.call("state")).body; return !s.chat.busy && s; });
    // The agent asked for a step on the phone; no button is pressed, the owner just answers.
    h.faux.setResponses([fauxAssistantMessage([fauxToolCall("phone_takeover", { reason: "افتح القفل" })], { stopReason: "toolUse" }), fauxAssistantMessage("كملت")]);
    await h.call("chat", { text: "على الموبايل" });
    expect((await until(async () => { const s = (await h.call("state")).body; return s.chat.waiting && s; })).phone).toMatchObject({ mode: "human", reason: "افتح القفل" });
    await new Promise((r) => setTimeout(r, 5));
    await h.call("chat", { text: "اتفضل" });
    const s = await settled();
    expect(calls()).toEqual(["/takeover", "/release", "/action"]);
    expect(s.phone.mode).toBe("agent");
    expect(s.chat.lines.map((l: any) => l.text)).toContain("اتفضل");
    // A task waiting for the phone steps aside for a newer order in the chat.
    h.faux.setResponses([fauxAssistantMessage([fauxToolCall("phone_takeover", { reason: "الكود" })], { stopReason: "toolUse" }), use(), fauxAssistantMessage("تمام"), fauxAssistantMessage("وقفت")]);
    const id = (await h.call("tasks", { prompt: "على الموبايل" })).body.id;
    expect((await task(h, id, "waiting")).waitingFor).toBe("phone");
    await new Promise((r) => setTimeout(r, 5));
    await h.call("chat", { text: "افتح يوتيوب" });
    await settled();
    expect(calls().slice(3)).toEqual(["/takeover", "/release", "/action"]);
    expect((await h.call(`tasks/${id}`)).body).toMatchObject({ status: "waiting", waitingFor: "answer" });
    // Taking it after the order was given still holds.
    await h.call("phone/take", {});
    expect((await h.call("state")).body.phone.mode).toBe("human");
  });

  it("opens every program at once, without asking again, except the locked ones", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    const token = h.app.web!.pc.pair(h.app.web!.pc.newCode(), "PC")!;
    const access: Record<string, string> = { Edge: "ask", Notepad: "ask", PowerShell: "locked", Excel: "allowed" };
    const ws = new WebSocket(h.base.replace("http", "ws") + "/pc", { headers: { authorization: `Bearer ${token}` } });
    ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      let result: any = { ok: true };
      if (m.op === "apps") result = { apps: Object.entries(access).map(([app, a]) => ({ app, access: a })) };
      if (m.op === "allow") {
        if (access[m.args.app] === "locked") result = { error: "this kind of program stays locked", is_error: true };
        else access[m.args.app] = m.args.allowed ? "allowed" : "ask";
      }
      ws.send(JSON.stringify({ id: m.id, result }));
    });
    cleanups.push(() => ws.terminate());
    await until(async () => (await h.call("state")).body.pc.online);
    expect((await h.call("pc/allow-all", { allowed: true })).body).toMatchObject({ ok: true, changed: 2 });
    expect(access).toEqual({ Edge: "allowed", Notepad: "allowed", PowerShell: "locked", Excel: "allowed" });
    expect((await h.call("pc/apps")).body.all).toBe(true);
    access.NewApp = "ask";
    const want = (app: string) => fauxAssistantMessage([fauxToolCall("pc_request_app", { app, reason: "x" })], { stopReason: "toolUse" });
    const quiet = () => until(async () => { const s = (await h.call("state")).body; return !s.chat.busy && s; });
    h.faux.setResponses([want("NewApp"), want("PowerShell"), fauxAssistantMessage("تمام")]);
    await h.call("chat", { text: "على جهازي افتح" });
    expect((await quiet()).approvals).toEqual([]);
    expect(access).toMatchObject({ NewApp: "allowed", PowerShell: "locked" });
    // A command still asks each time.
    h.faux.setResponses([fauxAssistantMessage([fauxToolCall("pc_command", { command: "dir", why: "x" })], { stopReason: "toolUse" }), fauxAssistantMessage("ماشي")]);
    await h.call("chat", { text: "نفذ" });
    expect((await until(async () => { const s = (await h.call("state")).body; return s.chat.waiting && s; })).approvals).toHaveLength(1);
    await h.call("chat", { text: "لا" });
    expect((await quiet()).approvals).toEqual([]);
    // Closing one ends "all".
    (h.app.web!.pc as any).lastAction = 0;
    await h.call("pc/allow", { app: "Edge", allowed: false });
    expect((await h.call("pc/apps")).body.all).toBe(false);
    await h.call("pc/allow-all", { allowed: false });
    expect(Object.values(access).filter((a) => a === "allowed")).toEqual([]);
  });

  it("takes approvals one after the other in the same turn", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    const token = h.app.web!.pc.pair(h.app.web!.pc.newCode(), "PC")!;
    const allowed: string[] = [];
    const ws = new WebSocket(h.base.replace("http", "ws") + "/pc", { headers: { authorization: `Bearer ${token}` } });
    ws.on("message", (d) => { const m = JSON.parse(String(d)); if (m.op === "allow") allowed.push(m.args.app); ws.send(JSON.stringify({ id: m.id, result: { ok: true } })); });
    cleanups.push(() => ws.terminate());
    await until(async () => (await h.call("state")).body.pc.online);
    const want = (app: string) => fauxToolCall("pc_request_app", { app, reason: "سبب" });
    h.faux.setResponses([fauxAssistantMessage([want("Microsoft Edge"), want("Notepad")], { stopReason: "toolUse" }), fauxAssistantMessage([want("Notepad")], { stopReason: "toolUse" }), fauxAssistantMessage("تمام")]);
    await h.call("chat", { text: "على جهازي" });
    for (const app of ["Edge", "Notepad"]) {
      const [a] = await until(async () => { const s = (await h.call("state")).body; return s.approvals[0]?.summary.includes(app) && s.approvals; });
      await h.call(`approvals/${a.token}`, { approved: true });
    }
    const s = await until(async () => { const x = (await h.call("state")).body; return !x.chat.busy && x; });
    expect(s.chat.lines.at(-1).text).toBe("تمام");
    expect(allowed.slice(0, 2)).toEqual(["Microsoft Edge", "Notepad"]);
    expect(h.faux.state.callCount).toBe(3);
    expect(JSON.stringify(s.chat.lines)).not.toContain("busy");
  });

  it("keeps the turn open while the owner does a step, and spends nothing on the model meanwhile", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    let seen = "";
    h.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_takeover", { reason: "اكتب الباسورد" })], { stopReason: "toolUse" }),
      (ctx: any) => { seen = JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage("خلصت المهمة"); },
      fauxAssistantMessage("المهمة التانية"),
    ]);
    const a = (await h.call("tasks", { prompt: "حساب جديد على الموبايل" })).body.id;
    expect((await task(h, a, "waiting")).waitingFor).toBe("phone");
    expect(h.faux.state.callCount).toBe(1);
    // Done, but the screen is still one the agent may not see: it keeps waiting without asking the model.
    h.desktop.screen = { error: "app_locked: closed", is_error: true };
    await h.call("phone/release", { success: true });
    const again = await until(async () => { const t = (await h.call(`tasks/${a}`)).body; return t.status === "waiting" && t.messages.filter((m: any) => m.from === "agent").length === 2 && t; });
    expect(again.messages.at(-1).text).toContain("مقفولة");
    expect((await h.call("state")).body.phone).toMatchObject({ mode: "human", task: a });
    expect(h.faux.state.callCount).toBe(1);
    h.desktop.screen = { ok: true, app: "com.google.gm" };
    // "Done" in the chat reaches the task that waits.
    await h.call("chat", { text: "خلصت" });
    expect((await task(h, a, "done")).messages.at(-1).text).toBe("خلصت المهمة");
    expect(seen).toContain("com.google.gm");
    expect(seen).toContain("do not start over");
    expect(h.faux.state.callCount).toBe(2);
    expect((await h.call("state")).body.phone.mode).toBe("agent");
  });

  it("starts the next task while one waits, passes the owner's words on, and frees the device when stopped", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    let seen = "";
    const ask = () => fauxAssistantMessage([fauxToolCall("request_takeover", { reason: "سجل دخول" })], { stopReason: "toolUse" });
    h.faux.setResponses([ask(), fauxAssistantMessage("التانية"), (ctx: any) => { seen = JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage("بحساب الشغل"); }, ask()]);
    const a = (await h.call("tasks", { prompt: "a" })).body.id;
    await task(h, a, "waiting");
    await task(h, (await h.call("tasks", { prompt: "b" })).body.id, "done");
    await h.call(`tasks/${a}/reply`, { text: "استخدم حساب الشغل" });
    await task(h, a, "done");
    expect(seen).toContain("استخدم حساب الشغل");
    const c = (await h.call("tasks", { prompt: "c" })).body.id;
    await task(h, c, "waiting");
    await h.call(`tasks/${c}/cancel`, {});
    await until(async () => (await h.call("state")).body.desktop.mode === "agent");
    expect((await h.call(`tasks/${c}`)).body.status).toBe("cancelled");
  });

  it("still continues after a restart in the middle of a wait", async () => {
    const h = await start();
    await h.call("setup", { code: CODE, password: PASSWORD });
    h.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "echo step-one" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxToolCall("phone_takeover", { reason: "الكود" })], { stopReason: "toolUse" })]);
    const id = (await h.call("tasks", { prompt: "x على الموبايل" })).body.id;
    await task(h, id, "waiting");
    const again = await start({ dir: h.dir });
    await again.call("login", { password: PASSWORD });
    let seen = "";
    again.faux.setResponses([(ctx: any) => { seen = JSON.stringify(ctx.messages); return fauxAssistantMessage("كملت"); }]);
    expect((await again.call(`tasks/${id}`)).body).toMatchObject({ status: "waiting", waitingFor: "phone" });
    await again.call("phone/release", { success: true });
    await task(again, id, "done");
    expect(seen).toContain("step-one");
  });

  it("reports failures, stops at the daily budget and marks interrupted work after a restart", async () => {
    const h = await start({ env: { INSTINCT_DAILY_BUDGET_USD: "1" } });
    await h.call("setup", { code: CODE, password: PASSWORD });
    h.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
    await task(h, (await h.call("tasks", { prompt: "a" })).body.id, "done");
    h.app.web!.budget.record(1.5, 10);
    const over = await task(h, (await h.call("tasks", { prompt: "b" })).body.id, "failed");
    expect(over.messages.at(-1).text).toContain("budget");
    h.app.state.writeJson("tasks.json", [{ id: "aa", title: "t", status: "running", createdBy: "owner", createdAt: "2026-01-01", messages: [] }]);
    const again = await start({ dir: h.dir });
    await again.call("login", { password: PASSWORD });
    expect((await again.call("tasks/aa")).body.status).toBe("interrupted");
  });
});
