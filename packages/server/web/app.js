const $app = document.getElementById("app");
const VIEWS = [["chat", "الشات"], ["tasks", "المهام"], ["browser", "المتصفح"], ["mcp", "الموصلات"], ["settings", "الإعدادات"]];
const STATUS = { queued: "في الطابور", running: "شغال", waiting: "مستنيك", done: "خلص", failed: "فشل", cancelled: "اتلغى", interrupted: "اتقطع" };
const WAIT = { approval: "مستني موافقتك", takeover: "محتاجك في المتصفح", answer: "مستني ردك" };
let S = null, view = "chat", openTask = null, rfb = null, timer = null, drafts = { chat: "" };

/** Element builder. Text always goes through textContent, so nothing from the agent is parsed as HTML. */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false || v === null) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== undefined && kid !== null && kid !== false) el.append(kid);
  return el;
}
function toast(text) {
  const t = document.getElementById("toast");
  t.textContent = text;
  t.classList.add("on");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove("on"), 3500);
}
async function api(path, body) {
  const res = await fetch(`/api/${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json", "x-instinct-web": "1" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !["login", "setup"].includes(path)) { location.reload(); throw new Error("signed out"); }
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { data, status: res.status });
  return data;
}
/** Runs an action from a button: disabled while it runs, message if it fails. */
const act = (fn, done) => async (e) => {
  const b = e?.currentTarget;
  if (b?.tagName === "BUTTON") b.disabled = true;
  try { await fn(e); if (done) toast(done); await refresh(); } catch (err) { toast(`ماتمش: ${err.message}`); } finally { if (b?.tagName === "BUTTON") b.disabled = false; }
};
const when = (iso) => { const d = new Date(iso); return d.toLocaleString("ar-EG", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }); };
/** **bold**, `code` and links; everything else is plain text. */
function rich(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(/\*\*([^*\n]+)\*\*|`([^`\n]+)`|(https?:\/\/[^\s<>"')\]]+)/g)) {
    out.push(text.slice(last, m.index));
    out.push(m[1] ? h("strong", {}, m[1]) : m[2] ? h("code", {}, m[2]) : h("a", { href: m[3], target: "_blank", rel: "noopener noreferrer" }, m[3]));
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}

function gate(setup) {
  const err = h("p", { class: "err", role: "alert", id: "err" });
  const code = h("input", { id: "code", dir: "ltr", autocomplete: "off", required: true, "aria-describedby": "err" });
  const pass = h("input", { id: "pass", type: "password", dir: "ltr", autocomplete: setup ? "new-password" : "current-password", required: true, "aria-describedby": "err" });
  const text = { code: "كود التثبيت غلط.", weak: "الباسورد لازم 10 حروف على الأقل.", password: "الباسورد غلط.", limited: "محاولات كتير. جرب بعد 15 دقيقة.", exists: "فيه باسورد معمول بالفعل. حدّث الصفحة." };
  $app.replaceChildren(h("form", { class: "gate", onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = "";
    try { await api(setup ? "setup" : "login", { password: pass.value, code: code.value }); start(); } catch (x) { err.textContent = text[x.message] || `حصل خطأ: ${x.message}`; }
  } },
    h("h1", {}, setup ? "أول تشغيل" : "Instinct"),
    h("p", { class: "hint" }, setup ? "اكتب كود التثبيت اللي على السيرفر، واختار باسورد للموقع." : "اكتب الباسورد عشان تدخل."),
    setup && [h("label", { for: "code" }, "كود التثبيت"), code],
    h("label", { for: "pass" }, setup ? "باسورد جديد" : "الباسورد"), pass, err,
    h("button", { class: "main" }, setup ? "ابدأ" : "دخول")));
  (setup ? code : pass).focus();
}

function frame() {
  $app.replaceChildren(h("div", { class: "shell" }, h("nav", { id: "nav", "aria-label": "الأقسام" }), h("main", {}, h("div", { class: "banners", id: "banners" }), h("section", { id: "view", class: "view" }))));
}
function go(v, task = null) {
  view = v; openTask = task;
  if (rfb) { rfb.disconnect(); rfb = null; }
  sig = {};
  document.getElementById("view").replaceChildren();
  paint();
}
let sig = {};
/** Redraw a part only when its data changed, so typing and scrolling are left alone. */
function when_changed(name, data, draw) {
  const s = JSON.stringify(data);
  if (sig[name] === s) return;
  sig[name] = s;
  draw();
}
function paint() {
  if (!S) return;
  const active = S.tasks.filter((t) => ["queued", "running"].includes(t.status)).length;
  const waiting = S.tasks.filter((t) => t.status === "waiting").length;
  const human = S.desktop?.mode === "human";
  when_changed("nav", [view, active, waiting, human, S.usage, S.name], () => {
    document.getElementById("nav").replaceChildren(
      h("div", { class: "brand" }, S.name),
      ...VIEWS.map(([id, label]) => h("button", { "aria-current": id === view ? "page" : undefined, onclick: () => go(id) }, label,
        id === "tasks" && (waiting ? h("span", { class: "count warn", title: "مستنياك" }, String(waiting)) : active ? h("span", { class: "count" }, String(active)) : null),
        id === "browser" && human && h("span", { class: "count warn" }, "!"))),
      h("div", { class: "foot" }, "صرف النهارده ", h("bdi", { dir: "ltr" }, `$${S.usage.usd.toFixed(2)} / $${S.usage.limit}`)));
  });
  when_changed("banners", [S.approvals, S.desktop?.mode, S.desktop?.reason, S.hasKey, view], () => {
    document.getElementById("banners").replaceChildren(
      ...(!S.hasKey ? [h("div", { class: "banner" }, h("div", { class: "what" }, h("b", {}, "ناقص مفتاح DeepSeek. "), "من غيره الوكيل مش هيرد."), view !== "settings" && h("button", { class: "main", onclick: () => go("settings") }, "ضيف المفتاح"))] : []),
      ...S.approvals.map((a) => h("div", { class: "banner" },
        h("div", { class: "what" }, h("b", {}, "محتاج موافقتك: "), h("bdi", {}, a.summary)),
        h("button", { class: "main", onclick: act(() => api(`approvals/${a.token}`, { approved: true }), "تمت الموافقة") }, "موافق"),
        h("button", { onclick: act(() => api(`approvals/${a.token}`, { approved: false }), "اترفض") }, "ارفض"))),
      ...(human && S.desktop.reason && view !== "browser" ? [h("div", { class: "banner" }, h("div", { class: "what" }, h("b", {}, "محتاجك في المتصفح: "), h("bdi", {}, S.desktop.reason)), h("button", { class: "main", onclick: () => go("browser") }, "افتح المتصفح"))] : []));
  });
  ({ chat: chatView, tasks: tasksView, browser: browserView, mcp: mcpView, settings: settingsView })[view](document.getElementById("view"));
}

function chatView(root) {
  if (!root.dataset.view || root.dataset.view !== "chat" || !root.firstChild) {
    root.dataset.view = "chat"; root.className = "view chat";
    const box = h("textarea", { rows: 1, id: "box", "aria-label": "رسالتك", placeholder: "اكتب طلبك…", value: drafts.chat, oninput: (e) => { drafts.chat = e.target.value; e.target.style.height = "auto"; e.target.style.height = `${e.target.scrollHeight + 2}px`; } });
    const send = async (e) => {
      e?.preventDefault();
      const text = box.value.trim();
      if (!text) return;
      box.value = drafts.chat = ""; box.style.height = "auto";
      try { await api("chat", { text }); await refresh(); } catch (x) { box.value = drafts.chat = text; toast(`ماتبعتش: ${x.message}`); }
    };
    box.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer:fine)").matches) send(e); });
    root.replaceChildren(h("div", { class: "log", id: "log" }, h("div", { class: "inner", id: "lines" })), h("div", { class: "composer" }, h("form", { onsubmit: send }, box, h("button", { class: "main" }, "ابعت"))));
    box.focus({ preventScroll: true });
  }
  when_changed("lines", [S.chat.lines.at(-1)?.id, S.chat.lines.length, S.chat.busy], () => {
    const log = document.getElementById("log");
    const bottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120 || !log.dataset.seen;
    log.dataset.seen = "1";
    const lines = S.chat.lines.map((l) => {
      const n = l.from === "notice" && /^(done|failed|waiting)\|([0-9a-f]+)\|([\s\S]*)$/.exec(l.text);
      if (n) return h("div", { class: "msg notice" }, { done: "خلصت مهمة ", failed: "فشلت مهمة ", waiting: "مهمة مستنياك " }[n[1]], h("a", { href: "#", onclick: (e) => { e.preventDefault(); go("tasks", n[2]); } }, n[3]));
      return h("div", { class: `msg ${l.from}` }, rich(l.text));
    });
    document.getElementById("lines").replaceChildren(
      ...(lines.length ? [h("div", { class: "row" }, h("span", { class: "space" }), h("button", { class: "quiet", onclick: () => confirm("تبدأ محادثة جديدة؟ الميموري والمهام هيفضلوا زي ما هما.") && act(() => api("chat/reset", {}))() }, "محادثة جديدة"))] : [h("p", { class: "empty" }, "اكتب له أي حاجة. الشغل الطويل بينزل في لوحة المهام لوحده وإنت تكمل كلامك.")]),
      ...lines,
      S.chat.busy ? h("div", { class: "msg notice", role: "status" }, "بيكتب… ", h("button", { class: "quiet", onclick: act(() => api("chat/stop", {})) }, "وقفه")) : "");
    if (bottom) log.scrollTop = log.scrollHeight;
  });
}

const tag = (t) => h("span", { class: `tag ${t.status}` }, t.status === "waiting" ? WAIT[t.waitingFor] || STATUS.waiting : STATUS[t.status]);
function tasksView(root) {
  root.className = "view";
  if (openTask) return taskView(root);
  if (root.dataset.view !== "tasks" || !root.firstChild) {
    root.dataset.view = "tasks";
    const box = h("textarea", { rows: 3, id: "newtask", placeholder: "مثلًا: دور على 5 موردين ماكينات حلاقة في القاهرة وقارن أسعارهم" });
    root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "المهام"),
      h("form", { class: "panel", onsubmit: act(async (e) => { e.preventDefault(); if (!box.value.trim()) return; await api("tasks", { prompt: box.value }); box.value = ""; }) }, h("label", { for: "newtask", style: "margin-top:0" }, "مهمة جديدة"), box, h("div", { class: "row", style: "margin-top:10px" }, h("button", { class: "main" }, "ضيفها للطابور"))),
      h("div", { id: "board" })));
  }
  when_changed("board", [S.tasks, S.schedules], () => {
    const group = (title, list) => (list.length ? [h("h3", {}, title), h("ul", { class: "list" }, list.map((t) => h("li", {}, h("button", { class: "item", onclick: () => go("tasks", t.id) }, h("div", { class: "row" }, h("span", { class: "t" }, t.title), h("span", { class: "space" }), tag(t)), t.last && h("div", { class: "d" }, t.last)))))] : []);
    const by = (...s) => S.tasks.filter((t) => s.includes(t.status));
    document.getElementById("board").replaceChildren(
      ...group("مستنياك", by("waiting", "interrupted")), ...group("شغالة دلوقتي", by("running")), ...group("لسه", by("queued").reverse()), ...group("خلصت", by("done", "failed", "cancelled")),
      ...(S.schedules.length ? [h("h3", {}, "مواعيد متكررة"), h("ul", { class: "list" }, S.schedules.map((s) => h("li", { class: "item" }, h("div", { class: "row" }, h("span", { class: "t" }, s.name), h("span", { class: "space" }), h("span", { class: "hint" }, s.nextRunAt ? when(s.nextRunAt) : ""), h("button", { class: "quiet bad", onclick: act(() => api(`schedules/${s.id}/delete`, {}), "اتمسح") }, "امسح")))))] : []),
      ...(S.tasks.length || S.schedules.length ? [] : [h("p", { class: "empty" }, "مفيش مهام لسه. اكتب أول مهمة فوق، أو اطلبها من الشات.")]));
  });
}
async function taskView(root) {
  const id = openTask;
  let t;
  try { t = await api(`tasks/${id}`); } catch { return go("tasks"); }
  if (openTask !== id || view !== "tasks") return;
  if (root.dataset.view !== id || !root.firstChild) {
    root.dataset.view = id;
    const box = h("textarea", { rows: 2, id: "reply", "aria-label": "رد على المهمة", placeholder: "اكتب رد أو تعديل على المهمة" });
    root.replaceChildren(h("div", { class: "inner" }, h("button", { class: "quiet", onclick: () => go("tasks") }, "كل المهام"), h("div", { id: "task" }),
      h("form", { id: "replyform", class: "panel", style: "margin-top:16px", onsubmit: act(async (e) => { e.preventDefault(); if (!box.value.trim()) return; await api(`tasks/${id}/reply`, { text: box.value }); box.value = ""; }) }, box, h("div", { class: "row", style: "margin-top:8px" }, h("button", { class: "main" }, "ابعت")))));
  }
  document.getElementById("replyform").hidden = t.status === "running";
  when_changed(`task-${id}`, t, () => {
    const live = ["queued", "running", "waiting"].includes(t.status);
    document.getElementById("task").replaceChildren(
      h("div", { class: "row" }, h("h2", { style: "margin:0" }, h("bdi", {}, t.title)), tag(t), h("span", { class: "space" }),
        t.waitingFor === "takeover" && h("button", { class: "main", onclick: () => go("browser") }, "افتح المتصفح"),
        live && h("button", { class: "bad", onclick: () => confirm("تلغي المهمة؟ اللي اتعمل منها مش هيرجع.") && act(() => api(`tasks/${id}/cancel`, {}), "اتلغت")() }, "الغيها"),
        ["failed", "interrupted", "cancelled"].includes(t.status) && h("button", { onclick: act(() => api(`tasks/${id}/retry`, {})) }, "كمّل"),
        !live && h("button", { class: "quiet bad", onclick: act(async () => { await api(`tasks/${id}/delete`, {}); go("tasks"); }) }, "امسحها")),
      h("p", { class: "hint" }, `بدأت ${when(t.createdAt)}`),
      h("div", { class: "log", style: "padding:0" }, h("div", { class: "inner" }, t.messages.map((m) => h("div", { class: `msg ${m.from}` }, rich(m.text))), t.status === "running" && h("div", { class: "msg notice", role: "status" }, "شغال عليها…"))),
      t.steps.length ? h("details", {}, h("summary", {}, `الخطوات (${t.steps.length})`), h("ul", { class: "steps" }, t.steps.slice().reverse().map((s) => h("li", { class: s.error ? "e" : undefined }, s.text || s.tool)))) : "");
  });
}

async function browserView(root) {
  root.className = "view";
  if (root.dataset.view !== "browser" || !root.firstChild) {
    root.dataset.view = "browser";
    root.replaceChildren(h("div", { class: "browser" }, h("div", { class: "row", id: "bar" }), h("div", { class: "screen", id: "screen" }), h("p", { class: "hint" }, "اللي تكتبه وإنت ماسك المتصفح مابيشوفهوش الوكيل. تسجيل الدخول بيفضل محفوظ للمرات الجاية.")));
    connect();
  }
  const d = S.desktop, mine = d?.mode === "human";
  when_changed("bar", d, () => {
    document.getElementById("screen").classList.toggle("mine", mine);
    if (rfb) rfb.viewOnly = !mine;
    document.getElementById("bar").replaceChildren(...(!d?.online ? [h("p", {}, "المتصفح مش شغال دلوقتي.")]
      : mine ? [h("div", { class: "space" }, h("strong", {}, "المتصفح معاك. "), h("bdi", {}, d.reason || "")), h("button", { class: "main", onclick: act(() => api("desktop/release", { success: true }), "رجع للوكيل") }, "خلصت، كمّل"), d.reason ? h("button", { onclick: act(() => api("desktop/release", { success: false })) }, "ماينفعش") : ""]
      : [h("div", { class: "space" }, d.holder ? "الوكيل شغال على المتصفح." : "المتصفح فاضي."), h("button", { onclick: act(() => api("desktop/take", {})) }, "امسك المتصفح")]));
  });
}
async function connect() {
  const { default: RFB } = await import("/novnc/core/rfb.js");
  const { password } = await api("desktop");
  const el = document.getElementById("screen");
  if (!el || view !== "browser") return;
  rfb = new RFB(el, `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/vnc`, { credentials: { password }, shared: true });
  rfb.scaleViewport = true;
  rfb.viewOnly = S.desktop?.mode !== "human";
  rfb.background = "#1b1f1d";
  const mine = rfb;
  rfb.addEventListener("disconnect", () => { if (rfb === mine && view === "browser") { rfb = null; setTimeout(() => view === "browser" && !rfb && connect(), 2000); } });
}

const MODES = { smart: "اسأل قبل أي تعديل", ask: "اسأل كل مرة", auto: "ماتسألش" };
function mcpView(root) {
  root.className = "view";
  if (root.dataset.view === "mcp" && root.firstChild) return;
  root.dataset.view = "mcp";
  const f = { name: h("input", { id: "m1", required: true }), url: h("input", { id: "m2", dir: "ltr", type: "url", required: true, placeholder: "https://example.com/mcp" }), authorization: h("input", { id: "m3", dir: "ltr", type: "password", autocomplete: "off" }), mode: h("select", { id: "m4" }, Object.entries(MODES).map(([v, l]) => h("option", { value: v }, l))) };
  const list = h("div", { id: "servers" });
  const draw = ({ servers }) => list.replaceChildren(servers.length ? h("ul", { class: "list" }, servers.map((s) => h("li", { class: "item" },
    h("div", { class: "row" }, h("span", { class: "t" }, s.name), h("span", { class: `tag ${s.status}` }, { connected: `شغال، ${s.tools.length} أداة`, connecting: "بيتصل", error: "مش متصل", off: "مقفول" }[s.status]), h("span", { class: "space" }),
      h("select", { style: "width:auto", "aria-label": "الموافقات", onchange: act(async (e) => draw(await api(`mcp/${s.id}/mode`, { mode: e.target.value })), "اتحفظ") }, Object.entries(MODES).map(([v, l]) => h("option", { value: v, selected: s.mode === v }, l))),
      h("button", { onclick: act(async () => draw(await api(`mcp/${s.id}/reconnect`, {}))) }, "اتصل تاني"),
      h("button", { class: "quiet bad", onclick: act(async () => { if (confirm(`تشيل ${s.name}؟`)) draw(await api(`mcp/${s.id}/delete`, {})); }) }, "شيله")),
    h("div", { class: "d", dir: "ltr" }, s.error || s.url)))) : h("p", { class: "hint" }, "مفيش موصلات لسه."));
  root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "الموصلات (MCP)"), list,
    h("form", { class: "panel", style: "margin-top:16px", onsubmit: act(async (e) => { e.preventDefault(); draw(await api("mcp", Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value])))); f.name.value = f.url.value = f.authorization.value = ""; }) },
      h("h3", {}, "ضيف موصل"), h("label", { for: "m1" }, "الاسم"), f.name, h("label", { for: "m2" }, "لينك الـMCP"), f.url, h("label", { for: "m3" }, "التوكن (لو محتاج)"), f.authorization, h("label", { for: "m4" }, "الموافقات"), f.mode,
      h("p", { class: "hint" }, "ضيف موصلات من مصادر تثق فيها بس. الموصل بيشوف البيانات اللي الوكيل بيبعتها له."), h("button", { class: "main" }, "ضيفه"))));
  api("mcp").then(draw).catch((e) => toast(e.message));
}

async function settingsView(root) {
  root.className = "view";
  if (root.dataset.view === "settings" && root.firstChild) return;
  root.dataset.view = "settings";
  root.replaceChildren(h("p", { class: "boot" }, "لحظة…"));
  const [s, m] = await Promise.all([api("settings"), api("memory")]);
  if (view !== "settings") return;
  const key = (id, name, label, hint) => {
    const input = h("input", { id, type: "password", dir: "ltr", autocomplete: "off", placeholder: s.keys[name] ? "محفوظ، اكتب واحد جديد عشان تغيره" : "" });
    return h("form", { class: "panel", onsubmit: act(async (e) => { e.preventDefault(); if (!input.value.trim()) return; const r = await api("settings", { [name]: input.value }); input.value = ""; input.placeholder = "محفوظ"; if (r.restarting) toast("بيعيد التشغيل…"); }, "اتحفظ") }, h("label", { for: id, style: "margin-top:0" }, label), input, h("p", { class: "hint" }, hint), h("button", { class: "main" }, "احفظ"));
  };
  const name = h("input", { id: "s1", value: s.ownerName }), model = h("input", { id: "s2", dir: "ltr", value: s.model }), budget = h("input", { id: "s3", dir: "ltr", type: "number", min: "0.1", max: "100", step: "0.1", value: s.dailyBudgetUsd });
  const mem = h("textarea", { id: "s4", rows: 10, value: m.text });
  root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "الإعدادات"),
    key("k1", "DEEPSEEK_API_KEY", "مفتاح DeepSeek", "بيتحفظ على السيرفر بس، ومابيظهرش هنا تاني."),
    h("form", { class: "panel", onsubmit: act(async (e) => { e.preventDefault(); const r = await api("settings", { ownerName: name.value, model: model.value, dailyBudgetUsd: budget.value }); if (r.restarting) setTimeout(() => toast("بيعيد التشغيل بالموديل الجديد"), 50); }, "اتحفظ") },
      h("label", { for: "s1", style: "margin-top:0" }, "اسمك"), name, h("label", { for: "s2" }, "الموديل"), model, h("label", { for: "s3" }, "أقصى صرف في اليوم بالدولار"), budget, h("p", { class: "hint" }, "لما يوصل للحد بيقف لحد تاني يوم."), h("button", { class: "main" }, "احفظ")),
    key("k2", "COMPOSIO_API_KEY", "مفتاح Composio (لـGmail والكالندر)", "الوكيل بيعيد التشغيل بعد الحفظ. بعدها قوله في الشات: اربط Gmail."),
    h("form", { class: "panel", onsubmit: act(async (e) => { e.preventDefault(); await api("memory", { text: mem.value }); }, "اتحفظ") }, h("label", { for: "s4", style: "margin-top:0" }, "الميموري"), mem, h("p", { class: "hint" }, "ده اللي الوكيل فاكره عنك. عدّل أو امسح أي سطر."), h("button", { class: "main" }, "احفظ")),
    h("button", { class: "bad", onclick: async () => { await api("logout", {}); location.reload(); } }, "تسجيل خروج")));
}

async function refresh() {
  clearTimeout(timer);
  try { S = await api("state"); paint(); } catch (e) { if (e.message === "signed out") return; }
  const quick = S && (S.chat.busy || S.tasks.some((t) => t.status === "running"));
  timer = setTimeout(refresh, document.hidden ? 15000 : quick ? 1500 : 4000);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && S) refresh(); });
async function start() {
  const me = await fetch("/api/me").then((r) => r.json());
  document.title = me.name;
  if (!me.signedIn) return gate(me.setup);
  frame();
  refresh();
}
start().catch(() => { $app.replaceChildren(h("p", { class: "boot" }, "السيرفر مش بيرد. حدّث الصفحة بعد لحظات.")); });
