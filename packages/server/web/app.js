const $app = document.getElementById("app");
const VIEWS = [["workforce", "مركز القيادة"], ["projects", "المشاريع"], ["chat", "الشات"], ["library", "المكتبة والتخزين"], ["tasks", "المهام"], ["browser", "المتصفح"], ["accounts", "الحسابات"], ["pc", "الكمبيوتر"], ["phone", "الموبايل"], ["mcp", "الموصلات"], ["settings", "الإعدادات"]];
const STATUS = { queued: "في الطابور", running: "شغال", waiting: "مستنيك", paused: "متوقف مؤقتًا", done: "خلص", partial_success: "خلص جزئيًا", blocked: "متوقف على شرط", failed: "فشل", cancelled: "اتلغى", interrupted: "اتقطع" };
const WAIT = { approval: "مستني موافقتك", takeover: "محتاجك في المتصفح", phone: "محتاجك على الموبايل", pc: "محتاجك على جهازك", answer: "مستني ردك", external: "مستني خدمة خارجية" };
const KIND_AR = { classify: "تصنيف", hot_path: "فوري ⚡", llm: "موديل AI", tool: "أداة", brain: "تفكير", guard: "حماية", error: "خطأ" };
let S = null, view = "chat", openTask = null, activeBrowserAccount = null, browserFullscreen = false, loginWizard = null, rfb = null, timer = null, liveEs = null, liveTick = null, liveRuns = {}, drafts = { chat: "" };

function fmtMs(ms) {
  if (ms === undefined || ms === null || Number.isNaN(ms)) return "…";
  const n = Math.max(0, Math.round(ms));
  if (n < 1000) return `${n}ms`;
  return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)}s`;
}
function ensureLiveTicker() {
  const hasRunning = Object.values(liveRuns).some((r) => r && r.status === "running") || Boolean(S?.chat?.busy);
  if (hasRunning && !liveTick) {
    liveTick = setInterval(() => {
      const now = Date.now();
      for (const el of document.querySelectorAll("[data-since]")) {
        const since = Number(el.dataset.since);
        if (Number.isFinite(since) && since > 0) el.textContent = fmtMs(now - since);
      }
    }, 100);
  } else if (!hasRunning && liveTick) {
    clearInterval(liveTick);
    liveTick = null;
  }
}
function connectLiveStream() {
  if (liveEs) return;
  try {
    liveEs = new EventSource("/api/live/stream");
    liveEs.addEventListener("snapshot", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data && typeof data === "object") {
          liveRuns = data;
          renderLiveSlot();
          ensureLiveTicker();
        }
      } catch { /* ignore */ }
    });
    liveEs.addEventListener("activity", (ev) => {
      try {
        const { key, run } = JSON.parse(ev.data);
        if (!key) return;
        if (run) liveRuns[key] = run;
        else delete liveRuns[key];
        renderLiveSlot();
        ensureLiveTicker();
        if (run && run.status !== "running") refresh();
      } catch { /* ignore */ }
    });
    liveEs.onerror = () => {
      liveEs?.close();
      liveEs = null;
      setTimeout(() => S && connectLiveStream(), 3000);
    };
  } catch { /* SSE unavailable */ }
}
const RES_COLORS = ["#3aa58c", "#6ea8fe", "#f59e0b", "#a78bfa", "#f472b6", "#38bdf8"];
function fmtTok(n) {
  if (!n) return "0";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}
function buildStepContent(st) {
  const running = st.status === "running";
  const err = st.status === "error";
  const dur = running
    ? h("span", { class: "exec-dur live", "data-since": String(st.startedAt || Date.now()), dir: "ltr" }, fmtMs(Date.now() - (st.startedAt || Date.now())))
    : h("span", { class: "exec-dur", dir: "ltr" }, fmtMs(st.durationMs));
  const chips = [
    st.provider && h("span", { class: "chip prov", dir: "ltr" }, st.provider),
    st.model && h("span", { class: "chip model", dir: "ltr" }, st.model),
    st.visionMode === "vision" && h("span", { class: "chip vis" }, "👁️ بصري"),
    st.visionMode === "dom_only" && h("span", { class: "chip dom" }, "DOM فقط"),
    st.toolsScoped && h("span", { class: "chip" }, st.toolsScoped),
    st.ttftMs !== undefined && h("span", { class: "chip", dir: "ltr" }, `TTFT ${fmtMs(st.ttftMs)}`),
    st.fallbackReason && h("span", { class: "chip warn", dir: "ltr" }, `fallback: ${st.fallbackReason}`),
  ].filter(Boolean);
  return [
    h("span", { class: "exec-ico", "aria-hidden": "true" }, running ? "●" : err ? "✗" : "✓"),
    h("div", { class: "exec-body" },
      h("div", { class: "exec-top" },
        h("span", { class: `kind-pill ${st.kind}` }, KIND_AR[st.kind] || st.kind),
        h("span", { class: "exec-title" }, st.title),
        h("span", { class: "space" }),
        dur),
      st.detail && h("div", { class: "exec-detail" }, h("bdi", {}, st.detail)),
      st.decision && h("div", { class: "exec-decision" }, "↳ ", h("bdi", {}, st.decision)),
      chips.length > 0 && h("div", { class: "exec-chips" }, chips)),
  ];
}
function stepSig(st) {
  return `${st.status}|${st.title}|${st.provider || ""}|${st.model || ""}|${st.decision || ""}|${st.durationMs ?? ""}|${st.ttftMs ?? ""}|${st.fallbackReason || ""}`;
}
function buildTimelineSteps(steps) {
  return h("ol", { class: "exec-steps" }, (steps || []).map((st) =>
    h("li", { class: `exec-step ${st.status} ${st.kind}`, "data-step-id": st.id, "data-sig": stepSig(st) }, ...buildStepContent(st))));
}
function buildResourcesStrip(run) {
  const res = run?.resources;
  if (!res || (res.llmCalls === 0 && res.toolCalls === 0 && (!res.models || res.models.length === 0))) return null;
  const totalTok = (res.tokensIn || 0) + (res.tokensOut || 0);
  const models = res.models || [];
  return h("div", { class: "exec-res" },
    h("div", { class: "res-top" },
      h("span", { class: "res-lbl" }, "الموارد:"),
      res.llmCalls > 0 && h("span", { class: "res-stat" }, `🧠 ${res.llmCalls} AI`),
      res.toolCalls > 0 && h("span", { class: "res-stat" }, `🛠️ ${res.toolCalls} أداة`),
      res.visionCalls > 0 && h("span", { class: "res-stat vis" }, `👁️ ${res.visionCalls} بصري`),
      res.domOnlyCalls > 0 && h("span", { class: "res-stat dom" }, `📄 ${res.domOnlyCalls} DOM`),
      res.fallbacks > 0 && h("span", { class: "res-stat warn" }, `🔁 ${res.fallbacks} بديل`),
      totalTok > 0 && h("span", { class: "res-stat", dir: "ltr" }, `${fmtTok(totalTok)} tok`),
      h("span", { class: "res-stat cost", dir: "ltr" }, res.costUsd > 0 ? `$${res.costUsd.toFixed(4)}` : "مجاني")),
    models.length > 0 && h("div", { class: "res-bar", "aria-hidden": "true" },
      models.map((m, i) => {
        const seg = h("span", { class: "res-seg", title: `${m.model}: ${m.sharePct}%` });
        seg.style.width = `${Math.max(4, m.sharePct)}%`;
        seg.style.background = RES_COLORS[i % RES_COLORS.length];
        return seg;
      })),
    models.length > 0 && h("div", { class: "res-models" },
      models.map((m, i) => {
        const dot = h("span", { class: "res-dot" });
        dot.style.background = RES_COLORS[i % RES_COLORS.length];
        const rolesText = Object.entries(m.roles || {}).map(([r, c]) => (c > 1 ? `${r} (${c})` : r)).join("، ");
        return h("span", { class: "res-pill" },
          dot,
          h("b", { dir: "ltr" }, m.model),
          h("span", { class: "res-pct", dir: "ltr" }, `${m.sharePct}%`),
          h("span", { class: "res-sub", dir: "ltr" }, `${m.calls}× · ${fmtMs(m.totalMs)}`),
          rolesText && h("span", { class: "res-role" }, `— ${rolesText}`));
      })));
}
function createLiveCardShell(run, { waiting = false, onStop } = {}) {
  const startedAt = run?.startedAt || Date.now();
  const jumpBtn = h("button", { type: "button", class: "jump-bottom", hidden: true, onclick: () => {
    const list = card.querySelector(".exec-steps");
    if (list) list.scrollTo({ top: list.scrollHeight, behavior: "smooth" });
    jumpBtn.hidden = true;
  } }, "↓ آخر خطوة");
  const list = h("ol", { class: "exec-steps" });
  list.addEventListener("scroll", () => {
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 64;
    jumpBtn.hidden = atBottom;
  });
  const card = h("div", { class: `exec-card${waiting ? " waiting" : ""}`, "data-run-id": run?.runId || "pending", role: "status", "aria-live": "polite" },
    h("div", { class: "exec-head" },
      h("span", { class: `live-dot${waiting ? " warn" : ""}` }),
      h("div", { class: "exec-phase" }),
      h("span", { class: "exec-total", "data-since": String(startedAt), dir: "ltr" }, fmtMs(Date.now() - startedAt)),
      onStop && h("button", { type: "button", class: "exec-stop", onclick: onStop }, "إيقاف")),
    h("div", { class: "exec-meta" }),
    h("div", { class: "exec-res-slot" }),
    h("div", { class: "exec-steps-wrap" }, list, jumpBtn));
  return card;
}
function syncLiveCard(slot, run, { waiting = false, onStop } = {}) {
  const runKey = run?.runId || "pending";
  let card = slot.firstElementChild;
  const isFresh = !card || !card.classList.contains("exec-card") || card.dataset.runId !== runKey;
  if (isFresh) {
    card = createLiveCardShell(run, { waiting, onStop });
    slot.replaceChildren(card);
  }
  card.classList.toggle("waiting", waiting);
  const dot = card.querySelector(".live-dot");
  if (dot) dot.classList.toggle("warn", waiting);

  const steps = run?.steps || [];
  const totalSteps = run?.resources?.totalSteps ? Math.max(steps.length, run.resources.totalSteps) : steps.length;
  const lastModelStep = [...steps].reverse().find((s) => s.model || s.provider);
  const lastVisionStep = [...steps].reverse().find((s) => s.visionMode);
  const phase = waiting ? "مستنيك، وهيكمّل من نفس المكان" : run?.currentPhase || "بيجهّز الخطوة الأولى…";

  const phaseEl = card.querySelector(".exec-phase");
  if (phaseEl && phaseEl.textContent !== phase) phaseEl.replaceChildren(h("bdi", {}, phase));

  const totalEl = card.querySelector(".exec-total");
  if (totalEl && run?.startedAt) totalEl.dataset.since = String(run.startedAt);

  const metaEl = card.querySelector(".exec-meta");
  const metaSig = `${run?.hotPath}|${run?.level}|${lastModelStep?.provider}|${lastModelStep?.model}|${lastVisionStep?.visionMode}|${totalSteps}`;
  if (metaEl && metaEl.dataset.sig !== metaSig) {
    metaEl.dataset.sig = metaSig;
    metaEl.replaceChildren(
      ...[
        run?.hotPath && h("span", { class: "chip hot" }, "⚡ Hot Path"),
        run?.level && !run?.hotPath && h("span", { class: "chip" }, run.level),
        lastModelStep?.provider && h("span", { class: "chip prov", dir: "ltr" }, lastModelStep.provider),
        lastModelStep?.model && h("span", { class: "chip model", dir: "ltr" }, lastModelStep.model),
        lastVisionStep?.visionMode === "vision" && h("span", { class: "chip vis" }, "👁️ بصري"),
        lastVisionStep?.visionMode === "dom_only" && h("span", { class: "chip dom" }, "DOM فقط"),
        h("span", { class: "chip" }, `${totalSteps} خطوة`),
      ].filter(Boolean));
  }

  const resSlot = card.querySelector(".exec-res-slot");
  const resSig = JSON.stringify(run?.resources || null);
  if (resSlot && resSlot.dataset.sig !== resSig) {
    resSlot.dataset.sig = resSig;
    const strip = buildResourcesStrip(run);
    resSlot.replaceChildren(...(strip ? [strip] : []));
  }

  const list = card.querySelector(".exec-steps");
  const jumpBtn = card.querySelector(".jump-bottom");
  if (!list) return;
  const wasAtBottom = isFresh || list.scrollHeight - list.scrollTop - list.clientHeight < 72;
  const existingMap = new Map([...list.children].map((li) => [li.dataset.stepId, li]));
  const wantedIds = new Set(steps.map((s) => s.id));
  for (const [id, li] of existingMap.entries()) {
    if (!wantedIds.has(id)) li.remove();
  }
  let appended = false;
  for (const st of steps) {
    const sigNow = stepSig(st);
    const oldLi = existingMap.get(st.id);
    if (oldLi) {
      if (oldLi.dataset.sig !== sigNow) {
        oldLi.className = `exec-step ${st.status} ${st.kind}`;
        oldLi.dataset.sig = sigNow;
        oldLi.replaceChildren(...buildStepContent(st));
      }
    } else {
      const li = h("li", { class: `exec-step ${st.status} ${st.kind} enter`, "data-step-id": st.id, "data-sig": sigNow }, ...buildStepContent(st));
      list.append(li);
      appended = true;
    }
  }
  if (steps.length > 0) {
    if (wasAtBottom) {
      requestAnimationFrame(() => {
        list.scrollTo({ top: list.scrollHeight, behavior: isFresh ? "auto" : "smooth" });
        if (jumpBtn) jumpBtn.hidden = true;
      });
    } else if (appended && jumpBtn) {
      jumpBtn.hidden = false;
    }
  }
}
function renderTraceSummary(trace) {
  if (!trace || !Array.isArray(trace.steps) || trace.steps.length === 0) return null;
  const models = (trace.resources?.models || []).length
    ? trace.resources.models.map((m) => `${m.model} (${m.sharePct}%)`)
    : [...new Set(trace.steps.map((s) => s.model).filter(Boolean))];
  const usedVision = trace.steps.some((s) => s.visionMode === "vision");
  const usedDomOnly = !usedVision && trace.steps.some((s) => s.visionMode === "dom_only");
  const totalSteps = trace.resources?.totalSteps ? Math.max(trace.steps.length, trace.resources.totalSteps) : trace.steps.length;
  const labelParts = [
    trace.hotPath ? "⚡ Hot Path" : "⚡ تفاصيل التنفيذ",
    fmtMs(trace.totalMs),
    `${totalSteps} خطوة`,
    models.slice(0, 2).join(" · "),
    usedVision ? "👁️ بصري" : usedDomOnly ? "DOM فقط" : null,
  ].filter(Boolean);
  return h("details", { class: "trace-box" },
    h("summary", {}, h("bdi", {}, labelParts.join(" · "))),
    buildResourcesStrip(trace),
    buildTimelineSteps(trace.steps));
}
function renderLiveSlot() {
  if (view === "chat") {
    const slot = document.getElementById("chat-live");
    if (!slot) return;
    const key = S?.chat?.key;
    const run = (key && liveRuns[key]) || S?.chat?.live || null;
    if (S?.chat?.busy || (run && run.status === "running")) {
      const log = document.getElementById("log");
      const logNearBottom = log && log.scrollHeight - log.scrollTop - log.clientHeight < 180;
      syncLiveCard(slot, run, { waiting: Boolean(S?.chat?.waiting), onStop: act(() => api("chat/stop", {})) });
      if (logNearBottom) requestAnimationFrame(() => log.scrollTo({ top: log.scrollHeight, behavior: "smooth" }));
    } else if (slot.firstChild) {
      slot.replaceChildren();
    }
  } else if (view === "tasks" && openTask) {
    const slot = document.getElementById("task-live");
    if (!slot) return;
    const run = liveRuns[`chat:task-${openTask}`] || null;
    if (run && run.status === "running") {
      syncLiveCard(slot, run, { onStop: act(() => api(`tasks/${openTask}/cancel`, {}), "اتلغت") });
    }
  }
}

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
function toast(text, ms = 3500) {
  const t = document.getElementById("toast");
  t.textContent = text;
  t.classList.add("on");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove("on"), ms);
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
  try { await fn(e); if (done) toast(done); await refresh(); } catch (err) { toast(err.message === "pc_busy" ? "الوكيل شغال على جهازك. استنى 5 ثواني وجرب تاني." : `ماتمش: ${err.message}`); } finally { if (b?.tagName === "BUTTON") b.disabled = false; }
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

let noLogin = false;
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
function go(v, task = null, browserAccount = undefined) {
  view = v;
  openTask = task;
  if (v === "browser") {
    activeBrowserAccount = browserAccount === undefined ? null : (browserAccount || null);
  }
  if (rfb) { rfb.disconnect(); rfb = null; }
  sig = {}; phoneShown = null; pcCode = null;
  document.getElementById("view").replaceChildren();
  paint();
}
function openIsolatedBrowser(accountId) {
  const clean = (accountId || "").trim() || null;
  location.hash = clean ? `#browser?account=${encodeURIComponent(clean)}` : "#browser";
  go("browser", null, clean);
}
async function copyText(txt, okMsg = "تم النسخ ✅") {
  try {
    await navigator.clipboard.writeText(String(txt || ""));
    toast(okMsg);
  } catch {
    toast("⚠️ تعذر النسخ التلقائي — حدّد النص وانسخه");
  }
}
async function advanceWizard(markComplete) {
  const curAccId = activeBrowserAccount;
  if (curAccId) {
    try {
      if (markComplete) {
        await api(`workforce/connections/${encodeURIComponent(curAccId)}/login/complete`, {});
        toast("✅ تم حفظ تسجيل الدخول!");
      }
      await api("desktop/release", { accountId: curAccId, success: Boolean(markComplete) });
      // Stop isolated runtime cleanly before starting the next one so RAM stays lean (1 active at a time!)
      await api(`workforce/accounts/${encodeURIComponent(curAccId)}/runtime/stop`, {});
    } catch {}
  }
  if (!loginWizard || loginWizard.idx + 1 >= loginWizard.queue.length) {
    const totalDone = loginWizard ? loginWizard.queue.length : 1;
    loginWizard = null;
    browserFullscreen = false;
    toast(markComplete ? `🎉 خلصت! تم حفظ ${totalDone > 1 ? "الحسابات" : "الحساب"}` : "تم الرجوع");
    wfTab = "connections";
    go("workforce");
    return;
  }
  loginWizard.idx += 1;
  const next = loginWizard.queue[loginWizard.idx];
  toast(`⏳ جاري فتح ${next.nameAr} (${loginWizard.idx + 1}/${loginWizard.queue.length})…`);
  try {
    const r = await api(`workforce/connections/${encodeURIComponent(next.id)}/login/start`, {});
    if (!r.ok) {
      toast(`⚠️ ${r.error || "تعذر فتح الحساب التالي"}`);
      wfTab = "connections";
      go("workforce");
      return;
    }
    openIsolatedBrowser(next.isLegacyShared ? null : next.id);
  } catch (e) {
    toast(`⚠️ ${e.message || String(e)}`);
    wfTab = "connections";
    go("workforce");
  }
}
function toggleBrowserFullscreen(wrap) {
  browserFullscreen = !browserFullscreen;
  if (wrap) wrap.classList.toggle("is-full", browserFullscreen);
  if (browserFullscreen) {
    try { document.documentElement.requestFullscreen?.()?.catch?.(() => {}); } catch {}
  } else {
    try { if (document.fullscreenElement) document.exitFullscreen?.()?.catch?.(() => {}); } catch {}
  }
  if (rfb) setTimeout(() => { try { rfb.scaleViewport = true; } catch {} }, 120);
  sig = {};
  paint();
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && browserFullscreen && view === "browser") {
    browserFullscreen = false;
    document.querySelector(".browser")?.classList.remove("is-full");
    sig = {};
    paint();
  }
});
window.addEventListener("hashchange", () => {
  const raw = location.hash.replace(/^#/, "");
  const [name, qs] = raw.split("?");
  if (name === "browser") {
    const acc = new URLSearchParams(qs || "").get("account") || null;
    if (view !== "browser" || activeBrowserAccount !== acc) go("browser", null, acc);
  } else if (name === "library" && view !== "library") {
    go("library");
  }
});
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
  const pcHeld = S.pc?.held && S.pc.reason;
  const held = S.phone?.mode === "human" && S.phone.reason;
  when_changed("nav", [view, active, waiting, human, held, pcHeld, S.usage, S.name], () => {
    document.getElementById("nav").replaceChildren(
      h("div", { class: "brand" }, S.name),
      ...VIEWS.map(([id, label]) => h("button", { "aria-current": id === view ? "page" : undefined, onclick: () => go(id) }, label,
        id === "tasks" && (waiting ? h("span", { class: "count warn", title: "مستنياك" }, String(waiting)) : active ? h("span", { class: "count" }, String(active)) : null),
        ((id === "browser" && human) || (id === "phone" && held) || (id === "pc" && pcHeld)) && h("span", { class: "count warn" }, "!"))),
      h("div", { class: "foot" }, "صرف النهارده ", h("bdi", { dir: "ltr" }, `$${S.usage.usd.toFixed(2)} / $${S.usage.limit}`)));
  });
  when_changed("banners", [S.approvals, S.desktop?.mode, S.desktop?.reason, held, pcHeld, S.hasKey, view], () => {
    document.getElementById("banners").replaceChildren(
      ...(!S.hasKey ? [h("div", { class: "banner" }, h("div", { class: "what" }, h("b", {}, "ناقص مفتاح الموديل. "), "من غيره الوكيل مش هيرد."), view !== "settings" && h("button", { class: "main", onclick: () => go("settings") }, "ضيف المفتاح"))] : []),
      ...S.approvals.map((a) => h("div", { class: "banner" },
        h("div", { class: "what" }, h("b", {}, "محتاج موافقتك: "), h("bdi", {}, a.summary)),
        h("button", { class: "main", onclick: act(() => api(`approvals/${a.token}`, { approved: true }), "تمت الموافقة") }, "موافق"),
        h("button", { onclick: act(() => api(`approvals/${a.token}`, { approved: false }), "اترفض") }, "ارفض"))),
      ...(human && S.desktop.reason && view !== "browser" ? [h("div", { class: "banner" }, h("div", { class: "what" }, h("b", {}, "محتاجك في المتصفح: "), h("bdi", {}, S.desktop.reason)), h("button", { class: "main", onclick: () => go("browser") }, "افتح المتصفح"), h("button", { onclick: act(() => api("desktop/release", { success: true }), "بيكمّل") }, "خلصت، كمّل"))] : []),
      ...(held && view !== "phone" ? [h("div", { class: "banner" }, h("div", { class: "what" }, h("b", {}, "محتاجك على الموبايل: "), h("bdi", {}, held)), h("button", { class: "main", onclick: () => go("phone") }, "افتح الموبايل"), h("button", { onclick: act(() => phoneCall("release", { success: true }), "بيكمّل") }, "خلصت، كمّل"))] : []),
      ...(pcHeld ? [h("div", { class: "banner" }, h("div", { class: "what" }, h("b", {}, "محتاجك على جهازك: "), h("bdi", {}, pcHeld)), h("button", { class: "main", onclick: act(() => api("pc/release", { success: true }), "رجع للوكيل") }, "خلصت، كمّل"), h("button", { onclick: act(() => api("pc/release", { success: false })) }, "ماينفعش"))] : []));
  });
  ({ workforce: workforceView, projects: projectsView, chat: chatView, library: libraryView, tasks: tasksView, browser: browserView, accounts: accountsView, pc: pcView, phone: phoneView, mcp: mcpView, settings: settingsView })[view](document.getElementById("view"));
}

/** Photos from a phone are far larger than ChatGPT needs; send them at a size that still reads well. */
async function smaller(file) {
  const b = await createImageBitmap(file), k = Math.min(1, 1800 / Math.max(b.width, b.height)), c = document.createElement("canvas");
  c.width = Math.round(b.width * k); c.height = Math.round(b.height * k);
  const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(b, 0, 0, c.width, c.height); b.close();
  // The site takes a request of up to 1 MB.
  for (const q of [0.9, 0.75, 0.6, 0.4]) { const u = c.toDataURL("image/jpeg", q); if (u.length < 900_000) return u; }
  throw new Error("الصورة كبيرة قوي");
}
let MODELS;
async function loadModels() { const version = S?.modelsVersion; MODELS = await api("models"); MODELS.version = version; return MODELS; }
const modelName = (spec) => MODELS?.providers.flatMap((p) => p.models).find((m) => m.spec === spec)?.name.replace(/^[^:]+: /, "") || spec.split("/").pop();
/** Who answers: the agent on one of the models that have a key, or ChatGPT, which only talks. */
function fillReply(to) {
  const ready = (MODELS?.providers || []).filter((p) => p.hasKey), known = ready.flatMap((p) => p.models.filter((m) => !m.off && (m.top || m.spec === S.model)));
  if (!known.some((m) => m.spec === S.model)) known.unshift({ spec: S.model, name: modelName(S.model) });
  to.replaceChildren(h("optgroup", { label: "بينفذ" }, known.map((m) => h("option", { value: m.spec }, m.name.replace(/^[^:]+: /, ""))), h("option", { value: "more" }, "موديلات تانية…")));
  to.value = S.model;
}
/** A model for one task; the first choice leaves it to the model in use. */
function modelPick(id, chosen = "", onchange) {
  const el = h("select", { id, onchange: () => onchange?.(el.value) });
  const fill = () => {
    const ready = (MODELS?.providers || []).filter((p) => p.hasKey);
    el.replaceChildren(h("option", { value: "" }, "الموديل الحالي"), ...ready.map((p) => h("optgroup", { label: p.name }, p.models.filter((m) => !m.off && (m.top || m.spec === chosen)).map((m) => h("option", { value: m.spec }, m.name.replace(/^[^:]+: /, ""))))));
    if (chosen && ![...el.options].some((o) => o.value === chosen)) el.append(h("option", { value: chosen }, chosen));
    el.value = chosen;
  };
  fill(); (MODELS ? Promise.resolve() : loadModels()).then(fill).catch(() => {});
  return el;
}
function thinkerPick(s) {
  const el = modelPick("thinker", s.thinker === "off" ? "" : s.thinker, act((v) => api("settings", { thinker: v }), "اتحفظ"));
  const label = () => { el.options[0].textContent = `تلقائي (${modelName(s.thinkerNow)})`; if (![...el.options].some((o) => o.value === "off")) el.append(h("option", { value: "off" }, "من غير تفكير")); if (s.thinker === "off") el.value = "off"; };
  label(); setTimeout(label, 1200);
  return el;
}
async function pickReply(to, shown) {
  const v = to.value;
  if (v === "more") { fillReply(to); return go("settings"); }
  if (v !== S.model) { to.disabled = true; await useModel(v); to.disabled = false; fillReply(to); }
  shown();
}
async function useModel(spec) {
  toast(`بيجرب ${modelName(spec)}…`);
  try { await api("models", { model: spec }); S.model = spec; if (MODELS) MODELS.current = spec; toast(`شغال دلوقتي: ${modelName(spec)}`); return true; }
  catch (e) { toast(modelError(e.message), 9000); return false; }
}
function modelError(m) {
  if (/verification|captcha/i.test(m)) return "ChatGPT طالب تأكيد إنك مش روبوت، فالخدمة واقفة. فضلنا على الموديل القديم.";
  if (/cannot_act/.test(m)) return "الموديل ده بيرد بس مش بيعرف ينفذ خطوات. فضلنا على الموديل القديم.";
  if (/no_key/.test(m)) return "ضيف مفتاح الشركة دي الأول من الإعدادات.";
  const why = m.replace(/^model_failed: /, "");
  if (/401|403|invalid.*key|incorrect.*key|unauthori|authentication/i.test(why)) return "المفتاح غلط أو مش مفعّل. فضلنا على الموديل القديم.";
  if (/402|balance|quota|credit|billing|insufficient/i.test(why)) return "مفيش رصيد في حساب الشركة دي. فضلنا على الموديل القديم.";
  return `الموديل مردّش، ففضلنا على القديم: ${why}`;
}
/** The owner's ChatGPT service and every model they add by address. */
function ownModels(p, draw) {
  const price = (m) => m.off ? "مش متاح في الخدمة (ناقص مفتاح)" : m.hub && !m.slow ? "سريع" : m.slow ? "حوالي 30 ثانية للخطوة" : m.in || m.out ? `$${m.in} / $${m.out}` : "من غير سعر";
  const list = h("div", { class: "models" }, p.models.map((m) => h("div", { class: "own" }, h("button", { type: "button", class: `model${m.spec === MODELS.current ? " on" : ""}`, disabled: m.off, "aria-pressed": String(m.spec === MODELS.current), onclick: async (e) => { if (m.spec === MODELS.current) return; const b = e.currentTarget; b.disabled = true; await useModel(m.spec); draw(p.id); } }, h("bdi", {}, m.name), h("span", { class: "hint" }, h("bdi", {}, price(m)), m.vision ? "" : " · مابيشوفش صور")),
    m.custom && h("button", { type: "button", class: "quiet bad", onclick: async () => { if (!confirm(`تمسح ${m.name}؟`)) return; try { await api(`models/custom/${m.custom}/delete`, {}); await loadModels(); draw(p.id); } catch (x) { toast(/in_use/.test(x.message) ? "شغال دلوقتي. اختار موديل تاني الأول." : x.message); } } }, "امسح"))));
  const f = (id, label, a = {}) => [h("label", { for: id }, label), h("input", { id, autocomplete: "off", ...a })];
  const kind = h("select", { id: "mk", onchange: () => { api_only.hidden = kind.value === "text"; } }, h("option", { value: "openai" }, "API متوافق مع OpenAI"), h("option", { value: "text" }, "خدمة نص (زي خدمة ChatGPT بتاعتك)"));
  const api_only = h("div", {}, ...f("mm", "اسم الموديل في الـAPI", { dir: "ltr", placeholder: "qwen3-max" }), h("div", { class: "two" }, h("div", {}, ...f("mi", "سعر الداخل لكل مليون token", { type: "number", min: 0, step: "any", dir: "ltr" })), h("div", {}, ...f("mo", "سعر الخارج", { type: "number", min: 0, step: "any", dir: "ltr" }))));
  const see = h("input", { type: "checkbox", id: "mv" });
  const v = (id) => document.getElementById(id).value;
  return h("details", { class: "panel", open: true }, h("summary", {}, p.name), h("p", { class: "hint" }, "القايمة دي بتتحدث لوحدها من خدمة ai-providers. أي موديل تضيفه هناك بيظهر هنا خلال دقيقة."), list,
    h("details", { style: "margin-top:12px" }, h("summary", {}, "مفتاح خدمة ai-providers"), h("form", { class: "row", style: "flex-wrap:nowrap;margin-top:8px", onsubmit: act(async (e) => { e.preventDefault(); const f = document.getElementById("hubkey"); if (!f.value.trim()) return; await api("settings", { AI_PROVIDERS_KEY: f.value }); f.value = ""; }, "المفتاح اتحفظ") }, h("input", { id: "hubkey", type: "password", dir: "ltr", autocomplete: "off", "aria-label": "مفتاح ai-providers", placeholder: "لو الخدمة بقت بمفتاح" }), h("button", {}, "احفظ"))),
    h("details", { style: "margin-top:12px" }, h("summary", {}, "ضيف موديل"), h("form", { onsubmit: act(async (e) => {
      e.preventDefault();
      await api("models/custom", { name: v("mn"), kind: kind.value, url: v("mu"), modelId: v("mm"), key: v("mkey"), in: v("mi"), out: v("mo"), vision: see.checked });
      await loadModels(); draw(p.id);
    }, "اتضاف. اختاره عشان يتجرب") }, ...f("mn", "الاسم", { required: true, maxlength: 60 }), h("label", { for: "mk" }, "النوع"), kind, ...f("mu", "العنوان", { required: true, type: "url", dir: "ltr", placeholder: "https://api.example.com/v1" }), api_only, ...f("mkey", "المفتاح (لو فيه)", { type: "password", dir: "ltr" }),
      h("label", { class: "app", style: "border:0" }, see, "بيشوف صور"), h("button", { class: "main" }, "ضيفه"))));
}
/** Every company's models with prices; a key opens them. */
function modelsPanel() {
  const box = h("div", { id: "models" }, h("p", { class: "hint" }, "بيحمّل الموديلات…"));
  const draw = (opened) => box.replaceChildren(h("h3", {}, "الموديل"), h("p", {}, "شغال دلوقتي: ", h("strong", {}, h("bdi", {}, modelName(MODELS.current)))), h("p", { class: "hint" }, "السعر بالدولار لكل مليون token: الداخل / الخارج. الصرف كله محسوب في حدك اليومي."),
    ...MODELS.providers.map((p) => {
      if (p.id === "mine") return ownModels(p, draw);
      const list = h("div", { class: "models" }), mine = MODELS.current.startsWith(`${p.id}/`);
      const fill = (all) => list.replaceChildren(...p.models.filter((m) => all || m.top || m.spec === MODELS.current).map((m) => h("button", { type: "button", class: `model${m.spec === MODELS.current ? " on" : ""}`, disabled: !p.hasKey, "aria-pressed": String(m.spec === MODELS.current), onclick: async (e) => { if (m.spec === MODELS.current) return; const b = e.currentTarget; b.disabled = true; await useModel(m.spec); draw(p.id); } },
        h("bdi", {}, m.name.replace(/^[^:]+: /, "")), h("span", { class: "hint" }, m.in || m.out ? h("bdi", { dir: "ltr" }, `$${m.in} / $${m.out}`) : "مجاني", m.vision ? "" : " · مابيشوفش صور"))),
        !all && p.models.some((m) => !m.top) ? h("button", { type: "button", class: "quiet", onclick: () => fill(true) }, `كل الموديلات (${p.models.length})`) : "");
      fill(false);
      const input = h("input", { type: "password", dir: "ltr", autocomplete: "off", "aria-label": `مفتاح ${p.name}`, placeholder: p.hasKey ? "محفوظ" : "المفتاح" });
      return h("details", { class: "panel", open: mine || opened === p.id }, h("summary", {}, p.name, h("span", { class: "hint" }, mine ? " · شغال" : p.hasKey ? " · جاهز" : " · محتاج مفتاح")),
        h("form", { class: "row", style: "flex-wrap:nowrap;margin:8px 0", onsubmit: act(async (e) => { e.preventDefault(); if (!input.value.trim()) return; await api("settings", { [p.key]: input.value }); await loadModels(); draw(p.id); }, "المفتاح اتحفظ، اختار الموديل") }, input, h("button", {}, "احفظ")), h("p", { class: "hint", style: "margin:0 0 8px" }, p.hasKey ? "لتغيير المفتاح اكتب واحد جديد. " : "ضيف المفتاح عشان الموديلات تفتح. هتجيبه من ", !p.hasKey && h("a", { href: `https://${p.site}`, target: "_blank", rel: "noopener", dir: "ltr" }, p.site)), list);
    }));
  loadModels().then(() => draw()).catch((e) => box.replaceChildren(h("p", {}, e.message)));
  return box;
}
function chatView(root) {
  if (!root.dataset.view || root.dataset.view !== "chat" || !root.firstChild) {
    root.dataset.view = "chat"; root.className = "view chat";
    const box = h("textarea", { rows: 1, id: "box", "aria-label": "رسالتك", placeholder: "اكتب طلبك…", value: drafts.chat, oninput: (e) => { drafts.chat = e.target.value; e.target.style.height = "auto"; e.target.style.height = `${e.target.scrollHeight + 2}px`; } });
    const send = async (e) => {
      e?.preventDefault();
      const text = box.value.trim(), file = pick.files[0], gpt = Boolean(file);
      if (!text && !file) return;
      try {
        const image = file ? await smaller(file) : undefined;
        box.value = drafts.chat = ""; box.style.height = "auto"; pick.value = ""; shown();
        await api(gpt ? "chat/chatgpt" : "chat", { text, ...(image ? { image } : {}) }); await refresh();
      } catch (x) { box.value = drafts.chat = text; toast(`ماتبعتش: ${x.message}`); }
    };
    const pick = h("input", { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", id: "pick", hidden: true, onchange: () => shown() });
    const clip = h("button", { type: "button", onclick: () => pick.click() }, "صورة");
    const to = h("select", { id: "to", "aria-label": "الموديل اللي يرد", onchange: () => pickReply(to, shown) });
    const shown = () => { const f = pick.files[0]; clip.textContent = f ? `✓ ${f.name.slice(0, 16)}` : "صورة"; drop.hidden = !f; box.placeholder = f ? "اسأل ChatGPT عن الصورة…" : "اكتب طلبك… (بيتنفذ في المتصفح)"; };
    const drop = h("button", { type: "button", class: "quiet", hidden: true, onclick: () => { pick.value = ""; shown(); } }, "شيل الصورة");
    fillReply(to); loadModels().then(() => { if (to.isConnected) { fillReply(to); shown(); } }).catch(() => {});
    shown();
    box.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer:fine)").matches) send(e); });
    root.replaceChildren(
      h("div", { class: "proj-bar", id: "proj-bar" }),
      h("div", { class: "log", id: "log" }, h("div", { class: "inner", id: "lines" })),
      h("div", { class: "composer" }, h("form", { onsubmit: send }, h("div", { class: "row tools" }, to, clip, drop, pick), box, h("button", { class: "main" }, "ابعت"))),
    );
    box.focus({ preventScroll: true });
  }
  when_changed("projbar", [S.projects, S.conversations, S.chat.projectId, S.chat.conversationId, S.chat.busyConversations], () => {
    const bar = document.getElementById("proj-bar");
    if (!bar) return;
    const pSel = h("select", {
      class: "proj-sel",
      "aria-label": "المشروع الحالي",
      onchange: act(async (e) => { await api(`projects/${e.target.value}/select`, {}); }),
    }, ...(S.projects || []).map((pr) => h("option", { value: pr.id, selected: pr.id === S.chat.projectId }, `${pr.icon || "📁"} ${pr.name}`)));
    const cSel = h("select", {
      class: "proj-sel",
      "aria-label": "المحادثة الحالية",
      onchange: act(async (e) => { await api(`conversations/${e.target.value}/select`, {}); }),
    }, ...(S.conversations || []).map((c) => {
      const isB = (S.chat.busyConversations || []).includes(c.id);
      return h("option", { value: c.id, selected: c.id === S.chat.conversationId }, `${isB ? "● " : ""}${c.title} (${c.messageCount || 0})`);
    }));
    const newChatBtn = h("button", {
      type: "button",
      class: "quiet",
      onclick: act(async () => { await api(`projects/${S.chat.projectId}/conversations`, { title: "محادثة جديدة" }); }, "اتفتحت محادثة جديدة"),
    }, "+ محادثة");
    const busyOthers = (S.chat.busyConversations || []).filter((id) => id !== S.chat.conversationId).length;
    bar.replaceChildren(
      pSel,
      cSel,
      newChatBtn,
      busyOthers ? h("span", { class: "chip", title: "محادثات تانية شغالة في الخلفية" }, `⚡ ${busyOthers} شغالة في الخلفية`) : "",
      h("span", { class: "space" }),
      h("button", { type: "button", class: "quiet", onclick: () => go("projects") }, "كل المشاريع"),
    );
  });
  when_changed("lines", [S.chat.conversationId, S.chat.lines.at(-1)?.id, S.chat.lines.length, S.chat.busy, S.chat.waiting], () => {
    const log = document.getElementById("log");
    const bottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120 || !log.dataset.seen;
    log.dataset.seen = "1";
    const lines = S.chat.lines.map((l) => {
      const n = l.from === "notice" && /^(done|failed|waiting)\|([0-9a-f]+)\|([\s\S]*)$/.exec(l.text);
      if (n) return h("div", { class: "msg notice" }, { done: "خلصت مهمة ", failed: "فشلت مهمة ", waiting: "مهمة مستنياك " }[n[1]], h("a", { href: "#", onclick: (e) => { e.preventDefault(); go("tasks", n[2]); } }, n[3]));
      return h("div", { class: `msg ${l.from}` },
        l.with && h("div", { class: "hint", style: "margin:0 0 4px" }, l.from === "owner" ? "إلى ChatGPT" : "ChatGPT"),
        rich(l.text),
        l.from === "agent" && l.trace && renderTraceSummary(l.trace));
    });
    document.getElementById("lines").replaceChildren(
      ...(lines.length ? [h("div", { class: "row" }, h("span", { class: "space" }), h("button", { class: "quiet", onclick: () => confirm("تبدأ محادثة جديدة؟ الميموري والمهام هيفضلوا زي ما هما.") && act(() => api("chat/reset", {}))() }, "محادثة جديدة"))] : [h("p", { class: "empty" }, "اكتب له أي حاجة. هتشوف كل خطوة وموديل وقرار وزمن لحظة بلحظة.")]),
      ...lines,
      document.getElementById("chat-live") || h("div", { id: "chat-live", class: "live-slot" }));
    renderLiveSlot();
    ensureLiveTicker();
    if (bottom) log.scrollTop = log.scrollHeight;
  });
  renderLiveSlot();
  ensureLiveTicker();
}

const PROJ_STATUS = { active: "شغّال", waiting: "مستني مراجعتك", paused: "متوقف", completed: "مكتمل", archived: "مؤرشف" };
let selectedProjectDetail = null;
function projectsView(root) {
  root.className = "view";
  if (root.dataset.view !== "projects" || !root.firstChild) {
    root.dataset.view = "projects";
    root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "المشاريع"), h("div", { id: "proj-grid" })));
  }
  when_changed("projects-board", [S.businesses, S.projects, S.chat.projectId, selectedProjectDetail], () => {
    const box = document.getElementById("proj-grid");
    if (!box) return;
    if (document.activeElement && box.contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
      sig["projects-board"] = "";
      return;
    }
    const bizMap = Object.fromEntries((S.businesses || []).map((b) => [b.id, b]));
    const pName = h("input", { placeholder: "اسم المشروع (مثلًا: CUT Marketing)", required: true });
    const pBiz = h("select", {}, ...(S.businesses || []).map((b) => h("option", { value: b.id }, `${b.icon || "🏢"} ${b.name}`)));
    const pGoal = h("input", { placeholder: "الهدف الرئيسي للمشروع (اختياري)" });
    const bName = h("input", { placeholder: "اسم الشركة (مثلًا: CUT أو DRVO)", required: true });
    const bIcon = h("input", { placeholder: "أيقونة (مثلًا 💈)", style: "max-width:90px" });
    const cards = (S.projects || []).map((pr) => {
      const biz = bizMap[pr.businessId];
      const activeCard = pr.id === S.chat.projectId;
      return h("div", { class: `panel proj-card${activeCard ? " active" : ""}` },
        h("div", { class: "row" },
          h("strong", {}, `${pr.icon || "📁"} `, h("bdi", {}, pr.name)),
          biz && h("span", { class: "chip" }, `${biz.icon || "🏢"} ${biz.name}`),
          h("span", { class: `tag ${pr.waitingCount ? "waiting" : pr.runningCount ? "running" : "done"}` }, PROJ_STATUS[pr.status] || pr.status),
          pr.unreadCount > 0 && h("span", { class: "count warn", title: "أحداث جديدة" }, String(pr.unreadCount)),
          h("span", { class: "space" }),
          h("button", {
            type: "button",
            class: "main",
            onclick: act(async () => { await api(`projects/${pr.id}/select`, {}); go("chat"); }),
          }, "افتح الشات"),
          h("button", {
            type: "button",
            class: "quiet",
            onclick: async () => { selectedProjectDetail = selectedProjectDetail === pr.id ? null : pr.id; sig["projects-board"] = ""; paint(); },
          }, selectedProjectDetail === pr.id ? "إغلاق" : "التفاصيل")),
        pr.goal && h("p", { class: "hint", style: "margin:6px 0 4px" }, `الهدف: ${pr.goal}`),
        h("div", { class: "row", style: "margin-top:6px;gap:8px" },
          h("span", { class: "chip" }, `المرحلة: ${pr.stage || "active"}`),
          h("span", { class: "chip" }, `💬 ${pr.conversationCount || 0} محادثة`),
          pr.runningCount > 0 && h("span", { class: "chip" }, `🔵 ${pr.runningCount} شغالة`),
          pr.waitingCount > 0 && h("span", { class: "chip warn" }, `🟡 ${pr.waitingCount} مستنياك`),
          pr.doneCount > 0 && h("span", { class: "chip" }, `✅ ${pr.doneCount} مكتملة`)),
        selectedProjectDetail === pr.id && (() => {
          const gIn = h("input", { value: pr.goal || "", placeholder: "الهدف الرئيسي" });
          const stIn = h("input", { value: pr.stage || "", placeholder: "المرحلة الحالية" });
          const decIn = h("input", { placeholder: "أضف قرار معتمد جديد…" });
          const nextIn = h("input", { value: (pr.nextActions || []).join(" | "), placeholder: "الخطوات التالية (افصل بـ |)" });
          return h("div", { class: "proj-detail" },
            h("form", {
              onsubmit: act(async (e) => {
                e.preventDefault();
                await api(`projects/${pr.id}/state`, {
                  goal: gIn.value,
                  stage: stIn.value,
                  nextActions: nextIn.value.split("|").map((s) => s.trim()).filter(Boolean),
                  ...(decIn.value.trim() ? { addDecision: { text: decIn.value.trim() } } : {}),
                });
                decIn.value = "";
              }, "اتحفظت حالة المشروع"),
            },
              h("div", { class: "two" }, h("div", {}, h("label", {}, "الهدف"), gIn), h("div", {}, h("label", {}, "المرحلة"), stIn)),
              h("label", {}, "الخطوات التالية"), nextIn,
              h("label", {}, "إضافة قرار معتمد"), decIn,
              h("div", { class: "row", style: "margin-top:8px" },
                h("button", { class: "main" }, "حفظ الحالة"),
                h("button", { type: "button", class: "quiet", onclick: act(() => api(`projects/${pr.id}/read`, {}), "تم تعليم الأحداث كمقروءة") }, "تعليم كمقروء"))),
            pr.approvedDecisions?.length
              ? h("div", { style: "margin-top:8px" }, h("strong", {}, "القرارات المعتمدة:"), h("ul", { class: "steps" }, pr.approvedDecisions.map((d) => h("li", {}, d.text))))
              : "");
        })());
    });
    box.replaceChildren(
      h("div", { class: "row", style: "margin-bottom:12px" },
        h("details", { class: "panel", style: "flex:1;margin:0" },
          h("summary", {}, "+ مشروع جديد"),
          h("form", {
            style: "margin-top:8px",
            onsubmit: act(async (e) => {
              e.preventDefault();
              if (!pName.value.trim()) return;
              await api("projects", { name: pName.value, businessId: pBiz.value, goal: pGoal.value });
              pName.value = ""; pGoal.value = "";
            }, "تم إنشاء المشروع"),
          }, h("div", { class: "two" }, pName, pBiz), pGoal, h("button", { class: "main", style: "margin-top:8px" }, "إنشاء المشروع"))),
        h("details", { class: "panel", style: "flex:1;margin:0" },
          h("summary", {}, "+ شركة / مساحة عمل جديدة"),
          h("form", {
            style: "margin-top:8px",
            onsubmit: act(async (e) => {
              e.preventDefault();
              if (!bName.value.trim()) return;
              await api("businesses", { name: bName.value, icon: bIcon.value || "🏢" });
              bName.value = ""; bIcon.value = "";
            }, "تم إضافة الشركة"),
          }, h("div", { class: "row" }, bName, bIcon, h("button", { class: "main" }, "إضافة"))))),
      ...cards);
  });
}

function fmtBytes(b) {
  if (!b || b <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = b, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 2)} ${units[i]}`;
}

let libState = { loaded: false, assets: [], stats: null, backups: null, query: "", approvedOnly: false, projectId: "" };
async function loadLibraryData() {
  const qs = new URLSearchParams();
  if (libState.query) qs.set("q", libState.query);
  if (libState.approvedOnly) qs.set("approvedOnly", "true");
  if (libState.projectId) qs.set("projectId", libState.projectId);
  const [aRes, sRes, bRes] = await Promise.all([
    api(`assets?${qs.toString()}`),
    api("storage/stats"),
    api("durable/backups"),
  ]);
  libState.assets = aRes.assets || [];
  libState.stats = sRes;
  libState.backups = bRes;
  libState.loaded = true;
}

function libraryView(root) {
  root.className = "view";
  if (root.dataset.view !== "library" || !root.firstChild) {
    root.dataset.view = "library";
    root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "المكتبة والتخزين والنسخ الاحتياطي"), h("div", { id: "lib-body" }, h("p", { class: "hint" }, "بيحمّل بيانات التخزين والمكتبة…"))));
    loadLibraryData().then(() => drawLibrary()).catch((e) => toast(e.message));
  }
}

function drawLibrary() {
  const box = document.getElementById("lib-body");
  if (!box || view !== "library") return;
  const st = libState.stats || {};
  const gd = st.gdrive || { configured: false, accounts: [], queue: { pending: 0, uploading: 0, failed: 0, done: 0 }, cache: {} };
  const disk = st.disk;
  const bks = libState.backups?.backups || [];
  const redirectUri = `${location.origin}/api/gdrive/callback`;

  const cidIn = h("input", { dir: "ltr", placeholder: "Google OAuth Client ID" });
  const csecIn = h("input", { type: "password", dir: "ltr", placeholder: "Google OAuth Client Secret" });
  const qIn = h("input", { value: libState.query, placeholder: "ابحث بالاسم أو المشروع أو البرومبت…", oninput: (e) => { libState.query = e.target.value; } });
  const appChk = h("input", { type: "checkbox", checked: libState.approvedOnly, onchange: async (e) => { libState.approvedOnly = e.target.checked; await loadLibraryData(); drawLibrary(); } });
  const upFile = h("input", { type: "file", hidden: true, onchange: async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      toast(`جاري رفع ${f.name} (${fmtBytes(f.size)})…`);
      const res = await fetch(`/api/assets/upload?name=${encodeURIComponent(f.name)}&projectId=${encodeURIComponent(S.chat.projectId || "general")}&approve=true`, {
        method: "POST",
        headers: {
          "x-instinct-web": "1",
          "content-type": f.type || "application/octet-stream",
        },
        body: f,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      toast(`✅ اتحفظ الملف: ${f.name} (${fmtBytes(f.size)})`);
      await loadLibraryData(); drawLibrary();
    } catch (err) { toast(`فشل الرفع: ${err.message}`); }
    e.target.value = "";
  } });

  const syncBadge = (s) => s === "synced" ? "🟢 متزامن" : s === "pending_upload" ? "🟡 جاري الرفع" : s === "sync_failed" ? "🔴 فشل الرفع" : "💾 محلي";

  box.replaceChildren(
    // 1. Storage & Disk Overview
    h("div", { class: "panel" },
      h("div", { class: "row" },
        h("h3", { style: "margin:0" }, "لوحة التخزين (Storage Dashboard)"),
        h("span", { class: "space" }),
        h("button", { type: "button", class: "quiet", onclick: async () => { await loadLibraryData(); drawLibrary(); toast("تم التحديث"); } }, "تحديث"),
        h("button", { type: "button", class: "quiet", onclick: act(async () => { const r = await api("storage/cleanup", { maxAgeHours: 24 }); toast(`اتنظف ${r.removedAssets} ملف مؤقت (${fmtBytes(r.freedBytes)})`); await loadLibraryData(); drawLibrary(); }) }, "تنظيف المؤقت الآمن"),
        h("button", { type: "button", class: "quiet", onclick: act(async () => { const r = await api("gdrive/evict-cache", { targetMaxBytes: 0 }); toast(`☁️ تم تفريغ ${r.evictedBlobs} ملف متزامن من الكاش (${fmtBytes(r.freedBytes)})`); await loadLibraryData(); drawLibrary(); }) }, "تفريغ الكاش المتزامن")),
      h("div", { class: "row", style: "margin-top:10px;gap:10px;flex-wrap:wrap" },
        disk && h("span", { class: `chip${disk.pressure !== "ok" ? " warn" : ""}` }, `💿 VPS Disk: ${fmtBytes(disk.freeBytes)} فاضي (${disk.usedPct}% مستخدم)`),
        h("span", { class: "chip" }, `📦 الملفات: ${st.totalAssets || 0} (${st.verifiedRemoteAssets || 0} على Drive · ${st.unsyncedAssets || 0} غير متزامن)`),
        h("span", { class: "chip" }, `💾 الكاش المحلي: ${fmtBytes(st.physicalBytes || 0)} (قابل للتحرير: ${fmtBytes(gd.cache?.evictableBytes || 0)})`),
        h("span", { class: "chip" }, `☁️ طابور الرفع: ${gd.queue.pending} معلق · ${gd.queue.failed} فاشل · ${gd.queue.done} مكتمل`))),

    // 2. Google Drive 5TB Connection Panel
    h("div", { class: "panel" },
      h("div", { class: "row" },
        h("h3", { style: "margin:0" }, "☁️ Google Drive (التخزين الأساسي 5TB)"),
        h("span", { class: "space" }),
        gd.configured && h("button", {
          type: "button",
          class: "main",
          onclick: async () => {
            try {
              const r = await api("gdrive/auth-url", { label: "Primary 5TB" });
              location.href = r.url;
            } catch (err) { toast(err.message); }
          },
        }, gd.accounts.length ? "+ ربط حساب Drive إضافي" : "ربط حساب Google Drive")),
      ...(gd.accounts.length
        ? gd.accounts.map((a) => h("div", { class: "row", style: "margin-top:8px;padding:8px;border:1px solid var(--line,rgba(255,255,255,.08));border-radius:8px" },
            h("strong", {}, `${a.displayName} (${a.email})`),
            h("span", { class: `tag ${a.status === "connected" ? "done" : "failed"}` }, a.status === "connected" ? "متصل" : a.status),
            h("span", { class: "chip", dir: "ltr" }, `${fmtBytes(a.quotaUsedBytes)} / ${fmtBytes(a.quotaTotalBytes)}`),
            h("span", { class: "space" }),
            h("button", { type: "button", class: "quiet", onclick: act(async () => { await api("gdrive/sync", {}); await loadLibraryData(); drawLibrary(); }, "تمت المزامنة") }, "مزامنة الآن"),
            h("button", { type: "button", class: "quiet", onclick: act(async () => { const r = await api(`gdrive/accounts/${a.id}/poll-changes`, {}); toast(`🔍 تم فحص Drive: ${r.processed} تغيير (${r.renamed} إعادة تسمية · ${r.conflicts} تعارض)`); await loadLibraryData(); drawLibrary(); }) }, "فحص تغييرات Drive"),
            gd.queue.failed > 0 && h("button", { type: "button", class: "quiet", onclick: act(async () => { await api("gdrive/retry-failed", {}); await loadLibraryData(); drawLibrary(); }, "جاري إعادة المحاولة") }, "إعادة الفاشل"),
            h("button", { type: "button", class: "quiet bad", onclick: act(async () => { await api(`gdrive/accounts/${a.id}/disconnect`, {}); await loadLibraryData(); drawLibrary(); }, "تم الفصل") }, "فصل")))
        : [h("p", { class: "hint", style: "margin:8px 0" }, "اربط حساب Google Drive (5TB) عشان الملفات والصور والفيديوهات تترفع تلقائيًا في الخلفية داخل مجلد Instinct Workspace.")]),
      h("details", { style: "margin-top:10px", open: !gd.configured },
        h("summary", {}, gd.configured ? "تحديث إعدادات Google OAuth" : "إعداد Google Cloud OAuth (مرة واحدة)"),
        h("p", { class: "hint", style: "margin:6px 0" }, "أضف الـ Redirect URI ده في Google Cloud Console: ", h("code", { dir: "ltr" }, redirectUri)),
        h("form", {
          style: "margin-top:6px",
          onsubmit: act(async (e) => {
            e.preventDefault();
            await api("gdrive/config", { clientId: cidIn.value, clientSecret: csecIn.value, redirectUri });
            cidIn.value = ""; csecIn.value = "";
            await loadLibraryData(); drawLibrary();
          }, "اتحفظت إعدادات Google OAuth — دوس «ربط حساب Google Drive»"),
        }, h("div", { class: "two" }, cidIn, csecIn), h("button", { class: "main", style: "margin-top:8px" }, "حفظ OAuth")))),

    // 3. Encrypted Offsite Backup & Restore Verification Panel
    h("div", { class: "panel" },
      h("div", { class: "row" },
        h("h3", { style: "margin:0" }, "🛡️ النسخ الاحتياطي المشفر (Encrypted Offsite Backup)"),
        h("span", { class: "space" }),
        h("button", {
          type: "button",
          class: "main",
          onclick: act(async () => {
            const r = await api("durable/backup", { verify: true, label: "manual" });
            toast(r.verification?.ok ? `✅ نسخة مشفرة جاهزة وتم التحقق من استعادتها (${fmtBytes(r.sizeBytes)})` : `⚠️ تحذير في التحقق: ${r.verification?.error || "failed"}`, 8000);
            await loadLibraryData(); drawLibrary();
          }),
        }, "إنشاء نسخة مشفرة + تحقق استعادة")),
      bks.length
        ? h("ul", { class: "list", style: "margin-top:8px" }, bks.slice(0, 5).map((b) => {
            const rb = (gd.remoteBackups || []).find((x) => x.filename === b.filename);
            return h("li", { class: "row", style: "padding:6px 0;gap:6px;flex-wrap:wrap" },
              h("code", { dir: "ltr" }, b.filename),
              h("span", { class: "chip" }, fmtBytes(b.sizeBytes)),
              rb && h("span", { class: "tag done" }, rb.lastRestoreOk ? "☁️ Drive + Restore ✓" : "☁️ مرفوع على Drive"),
              h("span", { class: "space" }),
              rb && h("button", { type: "button", class: "quiet", onclick: act(async () => { const r = await api(`durable/backups/${encodeURIComponent(b.filename)}/verify-remote`, {}); toast(r.ok ? `✅ تم تنزيل النسخة من Drive والتحقق من استعادتها (integrity=${r.integrityCheck}, fk=${r.foreignKeyErrors})` : `❌ فشل التحقق: ${r.error || "failed"}`, 8000); await loadLibraryData(); drawLibrary(); }) }, "تحقق الاستعادة من Drive"),
              h("a", { class: "btn", href: `/api/durable/backups/${encodeURIComponent(b.filename)}`, download: b.filename }, "تنزيل لجهازك"));
          }))
        : h("p", { class: "hint", style: "margin-top:8px" }, "مفيش نسخ احتياطية محفوظة لسه. دوس «إنشاء نسخة مشفرة + تحقق استعادة».")),

    // 4. Asset Library Explorer
    h("div", { class: "panel" },
      h("div", { class: "row" },
        h("h3", { style: "margin:0" }, `📁 مكتبة الملفات (${libState.assets.length})`),
        h("span", { class: "space" }),
        upFile,
        h("button", { type: "button", class: "main", onclick: () => upFile.click() }, "+ رفع ملف للمشروع")),
      h("form", {
        class: "row",
        style: "margin-top:8px;gap:8px",
        onsubmit: async (e) => { e.preventDefault(); await loadLibraryData(); drawLibrary(); },
      }, qIn, h("label", { class: "row", style: "gap:4px;margin:0" }, appChk, "المعتمد فقط"), h("button", { type: "submit" }, "بحث")),
      libState.assets.length
        ? h("ul", { class: "list", style: "margin-top:10px" }, libState.assets.map((a) => h("li", { class: "panel", style: "margin:6px 0;padding:10px" },
            h("div", { class: "row" },
              h("strong", {}, h("bdi", {}, a.name)),
              h("span", { class: "chip", dir: "ltr" }, a.folderPath),
              h("span", { class: "chip" }, `v${a.headRevision?.versionNum || 1}`),
              a.approvedRevisionId && h("span", { class: "tag done" }, `معتمد v${a.approvedRevision?.versionNum || 1}`),
              h("span", { class: "chip" }, syncBadge(a.headRevision?.syncStatus)),
              h("span", { class: "space" }),
              !a.approvedRevisionId && h("button", { type: "button", class: "quiet", onclick: act(async () => { await api(`assets/${a.id}/approve`, {}); await loadLibraryData(); drawLibrary(); }, "تم اعتماد الإصدار") }, "اعتماد"),
              h("a", { class: "btn", href: `/api/assets/${a.id}/content${a.approvedRevisionId ? "?approved=true" : ""}`, target: "_blank" }, "فتح / تنزيل")),
            a.headRevision?.sha256 && h("div", { class: "hint", dir: "ltr", style: "margin-top:4px;font-size:.78rem" }, `SHA-256: ${a.headRevision.sha256.slice(0, 16)}… · ${fmtBytes(a.headRevision.sizeBytes)}`))))
        : h("p", { class: "hint", style: "margin-top:10px" }, "مفيش ملفات في المكتبة لسه. ارفع ملف أو خلي الوكيل يولّد صورة/مستند.")));
}

const tag = (t) => h("span", { class: `tag ${t.status}` }, t.status === "waiting" ? WAIT[t.waitingFor] || STATUS.waiting : STATUS[t.status]);
function tasksView(root) {
  root.className = "view";
  if (openTask) return taskView(root);
  if (root.dataset.view !== "tasks" || !root.firstChild) {
    root.dataset.view = "tasks";
    const tm = modelPick("taskmodel");
    const box = h("textarea", { rows: 3, id: "newtask", placeholder: "مثلًا: دور على 5 موردين ماكينات حلاقة في القاهرة وقارن أسعارهم" });
    root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "المهام"),
      h("form", { class: "panel", onsubmit: act(async (e) => { e.preventDefault(); if (!box.value.trim()) return; await api("tasks", { prompt: box.value, model: tm.value }); box.value = ""; }) }, h("label", { for: "newtask", style: "margin-top:0" }, "مهمة جديدة"), box, h("div", { class: "row", style: "margin-top:10px" }, h("label", { for: "taskmodel", style: "margin:0" }, "ينفذها"), tm, h("span", { class: "space" }), h("button", { class: "main" }, "ضيفها للطابور"))),
      h("div", { id: "board" })));
  }
  when_changed("board", [S.tasks, S.schedules], () => {
    const group = (title, list) => (list.length ? [h("h3", {}, title), h("ul", { class: "list" }, list.map((t) => h("li", {}, h("button", { class: "item", onclick: () => go("tasks", t.id) },
      h("div", { class: "row" },
        h("span", { class: "t" }, t.title),
        t.businessId && t.businessId !== "default" && h("span", { class: "chip" }, t.businessId),
        h("span", { class: "space" }),
        typeof t.progressPct === "number" && t.progressPct > 0 && t.progressPct < 100 && h("span", { class: "chip", dir: "ltr" }, `${t.progressPct}%`),
        t.model && h("span", { class: "hint", style: "margin:0" }, h("bdi", {}, modelName(t.model))),
        tag(t)),
      t.last && h("div", { class: "d" }, t.last)))))] : []);
    const by = (...s) => S.tasks.filter((t) => s.includes(t.status));
    document.getElementById("board").replaceChildren(
      ...group("مستنياك", by("waiting", "interrupted", "paused", "blocked")), ...group("شغالة دلوقتي", by("running")), ...group("لسه", by("queued").reverse()), ...group("خلصت", by("done", "partial_success", "failed", "cancelled")),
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
        t.waitingFor === "phone" && h("button", { class: "main", onclick: () => go("phone") }, "افتح الموبايل"),
        t.waitingFor === "takeover" && h("button", { class: "main", onclick: () => go("browser") }, "افتح المتصفح"),
        live && h("button", { class: "bad", onclick: () => confirm("تلغي المهمة؟ اللي اتعمل منها مش هيرجع.") && act(() => api(`tasks/${id}/cancel`, {}), "اتلغت")() }, "الغيها"),
        ["failed", "interrupted", "cancelled"].includes(t.status) && h("button", { onclick: act(() => api(`tasks/${id}/retry`, {})) }, "كمّل"),
        !live && h("button", { class: "quiet bad", onclick: act(async () => { await api(`tasks/${id}/delete`, {}); go("tasks"); }) }, "امسحها")),
      h("p", { class: "hint" }, `بدأت ${when(t.createdAt)}`),
      h("div", { class: "row", style: "margin-bottom:12px" }, h("label", { for: "onemodel", style: "margin:0" }, "الموديل"), t.status === "running" ? h("bdi", {}, t.model ? modelName(t.model) : "الموديل الحالي") : modelPick("onemodel", t.model || "", act((v) => api(`tasks/${id}/model`, { model: v }), "اتغيّر"))),
      t.plan && h("details", { class: "panel", open: live }, h("summary", {}, "الخطة"), h("p", {}, t.plan.goal), h("ol", {}, t.plan.steps.map((p) => h("li", {}, p.do, p.otherwise && h("div", { class: "hint", style: "margin:2px 0 6px" }, `لو ماينفعش: ${p.otherwise}`)))),
        t.plan.assumptions.length > 0 && h("p", { class: "hint" }, `قررها لوحده: ${t.plan.assumptions.join("، ")}`), (t.notes || []).map((n) => h("p", { class: "hint" }, `عدّل طريقه: ${n}`))),
      h("div", { class: "log", style: "padding:0" }, h("div", { class: "inner" },
        t.messages.map((m) => h("div", { class: `msg ${m.from}` }, rich(m.text))),
        h("div", { id: "task-live", class: "live-slot" },
          t.status === "running"
            ? null
            : t.live ? renderTraceSummary(t.live) : null))),
      t.steps.length ? h("details", {}, h("summary", {}, `سجل الأدوات الخام (${t.steps.length})`), h("ul", { class: "steps" }, t.steps.slice().reverse().map((s) => h("li", { class: s.error ? "e" : undefined }, s.text || s.tool)))) : "");
    if (t.status === "running") {
      const tSlot = document.getElementById("task-live");
      if (tSlot) syncLiveCard(tSlot, liveRuns[`chat:task-${id}`] || t.live, { onStop: act(() => api(`tasks/${id}/cancel`, {}), "اتلغت") });
    }
    ensureLiveTicker();
  });
}

async function browserView(root) {
  root.className = "view";
  const wantKey = `browser:${activeBrowserAccount || "default"}`;
  if (root.dataset.view !== wantKey || !root.firstChild) {
    root.dataset.view = wantKey;
    root.replaceChildren(
      h("div", { class: `browser${browserFullscreen ? " is-full" : ""}`, id: "browser-wrap" },
        h("div", { id: "bar" }),
        h("div", { class: "screen", id: "screen" })));
    connect();
  }
  const wrapEl = document.getElementById("browser-wrap");
  if (wrapEl) wrapEl.classList.toggle("is-full", browserFullscreen);
  const d = S.desktop, mine = activeBrowserAccount ? (browserView._accMode === "human") : (d?.mode === "human");
  const accInfo = browserView._accInfo;
  when_changed("bar", [d, activeBrowserAccount, browserView._accMode, accInfo, browserFullscreen, loginWizard?.idx, loginWizard?.queue?.length], () => {
    const screenEl = document.getElementById("screen");
    if (screenEl) screenEl.classList.toggle("mine", mine);
    if (rfb) rfb.viewOnly = !mine;
    const barEl = document.getElementById("bar");
    if (!barEl) return;

    const fullBtn = h("button", {
      class: "btn-sm",
      title: browserFullscreen ? "تصغير (Esc)" : "ملء الشاشة للكتابة بسهولة",
      onclick: () => toggleBrowserFullscreen(document.getElementById("browser-wrap")),
    }, browserFullscreen ? "🗗 تصغير" : "⛶ ملء الشاشة");

    if (activeBrowserAccount && accInfo && !accInfo.isLegacyShared) {
      const inWiz = Boolean(loginWizard && loginWizard.queue[loginWizard.idx]?.id === accInfo.id);
      const hasNext = inWiz && loginWizard.idx + 1 < loginWizard.queue.length;
      const nextAcc = hasNext ? loginWizard.queue[loginWizard.idx + 1] : null;
      const emailToCopy = accInfo.loginEmail || "";
      barEl.replaceChildren(
        h("div", { class: "login-bar isolated" },
          h("div", { class: "who" },
            inWiz && h("span", { class: "hub-stat ok", dir: "ltr" }, `${loginWizard.idx + 1} / ${loginWizard.queue.length}`),
            h("strong", {}, `🔒 ${accInfo.displayNameAr || accInfo.displayName}`),
            emailToCopy && h("button", {
              class: "btn-sm",
              title: "نسخ الإيميل للصقه في صفحة الدخول",
              onclick: () => copyText(emailToCopy, `تم نسخ الإيميل: ${emailToCopy}`),
            }, `📋 ${accInfo.maskedEmail || "نسخ الإيميل"}`),
            !mine && h("button", {
              class: "btn-sm main",
              onclick: act(async () => {
                await api("desktop/take", { accountId: accInfo.id });
                browserView._accMode = "human";
                sig = {};
              }),
            }, "✋ تحكّم")),
          h("span", { class: "space" }),
          fullBtn,
          inWiz && hasNext && h("button", {
            class: "btn-sm quiet",
            onclick: act(() => advanceWizard(false)),
          }, "تخطي ⏭"),
          h("button", {
            class: "btn-sm btn-done",
            onclick: act(async () => {
              if (inWiz) {
                await advanceWizard(true);
              } else {
                await api(`workforce/connections/${encodeURIComponent(accInfo.id)}/login/complete`, {});
                await api("desktop/release", { accountId: accInfo.id, success: true });
                browserView._accMode = "agent";
                browserFullscreen = false;
                toast(`✅ تم حفظ دخول ${accInfo.displayNameAr || accInfo.id}!`);
                wfTab = "connections";
                go("workforce");
              }
            }),
          }, hasNext ? `✅ سجّلت — التالي (${nextAcc.nameAr}) ←` : "✅ تم تسجيل الدخول — خلصت"),
          h("button", {
            class: "btn-sm quiet",
            title: "الرجوع لقائمة الحسابات",
            onclick: () => {
              loginWizard = null;
              browserFullscreen = false;
              wfTab = "connections";
              go("workforce");
            },
          }, "✕ رجوع")));
    } else {
      barEl.replaceChildren(
        h("div", { class: "login-bar" },
          ...(!d?.online
            ? [h("span", {}, "المتصفح مش شغال دلوقتي."), h("span", { class: "space" }), activeBrowserAccount && h("button", { class: "btn-sm quiet", onclick: () => { wfTab = "connections"; go("workforce"); } }, "✕ رجوع")]
            : mine
              ? [
                  h("strong", {}, activeBrowserAccount ? `🌐 ${activeBrowserAccount}` : "المتصفح معاك"),
                  d.reason && h("bdi", { class: "hint", style: "margin:0" }, d.reason),
                  h("span", { class: "space" }),
                  fullBtn,
                  h("button", { class: "btn-sm btn-done", onclick: act(() => api("desktop/release", { success: true }), "تم الرجوع للوكيل ✅") }, "✅ خلصت، كمّل"),
                  d.reason && h("button", { class: "btn-sm quiet", onclick: act(() => api("desktop/release", { success: false })) }, "ماينفعش"),
                  activeBrowserAccount && h("button", { class: "btn-sm quiet", onclick: () => { browserFullscreen = false; wfTab = "connections"; go("workforce"); } }, "✕ رجوع"),
                ]
              : [
                  h("span", {}, d.holder ? "الوكيل شغال على المتصفح." : "المتصفح فاضي."),
                  h("span", { class: "space" }),
                  fullBtn,
                  h("button", { class: "btn-sm main", onclick: act(() => api("desktop/take", {})) }, "✋ امسك المتصفح"),
                  activeBrowserAccount && h("button", { class: "btn-sm quiet", onclick: () => { browserFullscreen = false; wfTab = "connections"; go("workforce"); } }, "✕ رجوع"),
                ])));
    }
  });
}
async function connect() {
  const { default: RFB } = await import("/novnc/core/rfb.js");
  const reqAcc = activeBrowserAccount;
  const info = await api(reqAcc ? `desktop?account=${encodeURIComponent(reqAcc)}` : "desktop");
  browserView._accInfo = info.account || null;
  browserView._accMode = info.account?.mode || null;
  sig = {};
  const el = document.getElementById("screen");
  if (!el || view !== "browser" || activeBrowserAccount !== reqAcc) return;
  const wsPath = reqAcc ? `/vnc?account=${encodeURIComponent(reqAcc)}` : "/vnc";
  rfb = new RFB(el, `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${wsPath}`, { credentials: { password: info.password }, shared: true });
  rfb.scaleViewport = true;
  rfb.viewOnly = reqAcc ? (info.account?.mode !== "human") : (S.desktop?.mode !== "human");
  rfb.background = "#1b1f1d";
  const mine = rfb;
  rfb.addEventListener("disconnect", () => { if (rfb === mine && view === "browser" && activeBrowserAccount === reqAcc) { rfb = null; setTimeout(() => view === "browser" && activeBrowserAccount === reqAcc && !rfb && connect(), 2000); } });
  paint();
}

/* ---------- the owner's computer ---------- */
let pcCode = null;
function pcView(root) {
  root.className = "view";
  const p = S.pc || {};
  if (root.dataset.view !== "pc" || !root.firstChild) { root.dataset.view = "pc"; root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "الكمبيوتر بتاعك"), h("div", { id: "pcbox" }))); }
  if (p.paired && p.online) pcCode = null;
  when_changed("pc", [p.paired, p.online, p.paused, p.name, p.holder, pcCode], () => {
    const box = document.getElementById("pcbox");
    const install = [
      h("div", { class: "panel" }, h("h3", {}, "1. نزّل البرنامج على جهازك"), h("a", { class: "btn", href: "/api/pc/download", download: "InstinctDesktop.exe" }, "نزّل لويندوز"),
        h("p", { class: "hint" }, "افتح الملف بعد التنزيل. ويندوز هيحذرك لأن البرنامج مش موقّع من شركة: دوس ", h("bdi", {}, "More info"), " وبعدها ", h("bdi", {}, "Run anyway"), ".")),
      h("div", { class: "panel" }, h("h3", {}, "2. اكتب الكود ده في البرنامج"), pcCode ? [h("p", { class: "code", dir: "ltr" }, pcCode), h("p", { class: "hint" }, "الكود شغال 10 دقايق ولمرة واحدة.")] : h("button", { class: "main", onclick: act(async () => { pcCode = (await api("pc/code", {})).code; }) }, "هات كود"))];
    const unpair = h("button", { class: "quiet bad", onclick: () => confirm("تفصل الجهاز ده؟") && act(() => api("pc/unpair", {}))() }, "افصل الجهاز");
    if (!p.paired) return box.replaceChildren(...install);
    box.replaceChildren(
      h("div", { class: "panel" }, h("div", { class: "row" }, h("strong", {}, h("bdi", {}, p.name)), h("span", { class: `tag ${p.online && !p.paused ? "connected" : "waiting"}` }, !p.online ? "مش متصل" : p.paused ? "متوقف" : p.holder ? "الوكيل شغال عليه" : "متوصل"), h("span", { class: "space" }), unpair),
        h("p", { class: "hint" }, !p.online ? "افتح Instinct Desktop على الجهاز." : p.paused ? "شغّله من البرنامج أو Ctrl + Alt + Q." : "قول للوكيل في الشات أو المهام: «على جهازي…». للإيقاف في أي لحظة: Ctrl + Alt + Q.")),
      ...(p.online ? [h("details", { class: "panel", ontoggle: (e) => { if (e.target.open) loadPrograms(); } }, h("summary", {}, "البرامج المسموحة للوكيل"), h("p", { class: "hint" }, "الوكيل مايشوفش غير نافذة البرنامج المسموح. برامج الباسوردات والأوامر والإعدادات مقفولة دايمًا."), h("div", { id: "programs" }, "بيحمّل…"))] : []),
      h("figure", { id: "pcfig", hidden: true }, h("img", { id: "pcpic", alt: "آخر نافذة شافها الوكيل" }), h("figcaption", { class: "hint" }, "آخر حاجة شافها الوكيل على جهازك")),
      ...(p.online ? [] : [h("details", { class: "panel" }, h("summary", {}, "توصيل جهاز تاني أو من جديد"), ...install)]));
  });
  const pic = document.getElementById("pcpic");
  if (pic && p.picture && Date.now() - (pcView.at || 0) > 2500) {
    pcView.at = Date.now();
    fetch("/api/pc/picture").then((r) => (r.ok ? r.blob() : null)).then((b) => { if (!b || !pic.isConnected) return; const old = pic.src; pic.src = URL.createObjectURL(b); if (old) URL.revokeObjectURL(old); document.getElementById("pcfig").hidden = false; }).catch(() => {});
  }
}
async function loadPrograms() {
  const box = document.getElementById("programs");
  try {
    const r = await api("pc/apps");
    if (r.is_error) throw new Error(r.error);
    checklist(box, r.apps.map((a) => ({ id: a.app, access: a.access })), (id, on) => api("pc/allow", { app: id, allowed: on }), "دور على برنامج", r.all, async (on) => { await api("pc/allow-all", { allowed: on }); await loadPrograms(); });
  } catch (e) { box.textContent = e.message; }
}
const ALL_NOTE = "يشمل أي برنامج جديد من غير ما يسألك. المقفول يفضل مقفول.";
/** A searchable list of apps with a switch each; locked ones cannot be switched on. */
function checklist(box, items, save, label, all, saveAll) {
  const every = h("input", { type: "checkbox", checked: Boolean(all), onchange: async (e) => {
    const on = e.target.checked;
    e.target.disabled = true; note.textContent = "بيحفظ…";
    try { await saveAll(on); toast(on ? "اتفتح الكل" : "اتقفل الكل"); } catch (x) { e.target.checked = !on; e.target.disabled = false; note.textContent = ALL_NOTE; toast(x.message); }
  } });
  const note = h("p", { class: "hint" }, ALL_NOTE);
  const order = { allowed: 0, ask: 1, locked: 2 };
  const filter = h("input", { "aria-label": label, placeholder: label, oninput: () => draw() });
  const list = h("ul", { class: "list apps" });
  const draw = () => list.replaceChildren(...items.filter((a) => a.id.toLowerCase().includes(filter.value.trim().toLowerCase())).sort((a, b) => order[a.access] - order[b.access] || a.id.localeCompare(b.id)).map((a) => h("li", {}, h("label", { class: "app" },
    h("input", { type: "checkbox", checked: a.access === "allowed", disabled: a.access === "locked", onchange: async (e) => { const on = e.target.checked; try { await save(a.id, on); a.access = on ? "allowed" : "ask"; if (!on) every.checked = false; } catch (x) { e.target.checked = !on; toast(x.message); } } }), h("bdi", {}, a.id), a.access === "locked" && h("span", { class: "tag" }, "مقفول")))));
  draw();
  box.replaceChildren(h("label", { class: "app all" }, every, h("strong", {}, "اسمح بالكل")), note, filter, list);
}

/* ---------- phone ---------- */
let phoneShown = null;
const PHONE_ERR = [[/lock_wrong/, "الموبايل مافتحش. اتأكد من النقش أو الـPIN."], [/lock_unseen/, "مش لاقي النقش على الشاشة. ارسمه على شاشة الموبايل اللي هنا."], [/lock_format/, "النقش 4 نقط على الأقل، والـPIN 4 أرقام على الأقل."], [/pairing failed|Unable to start pairing|protocol fault/i, "الربط مانجحش. اتأكد من الرقم والكود، والشاشة لسه مفتوحة على الموبايل."], [/6 digits/, "كود الربط 6 أرقام."], [/unauthorized/, "وافق على الرسالة اللي ظهرت على الموبايل وجرب تاني."], [/could not connect|did not answer/, "ماعرفش يوصل. اتأكد إن Wireless debugging وTailscale شغالين، وإن الرقم هو اللي ظاهر دلوقتي."], [/fixed port/, "الموبايل ده مابيدعمش التثبيت. الاتصال العادي لسه شغال."], [/port is not valid|Tailscale address/, "الرقم أو العنوان مش مظبوط."], [/stays locked/, "النوع ده من التطبيقات مقفول دايمًا."]];
const phoneCall = async (path, body) => { try { return await api(`phone/${path}`, body); } catch (e) { throw new Error(PHONE_ERR.find(([r]) => r.test(e.message))?.[1] || e.message); } };
async function phoneView(root) {
  root.className = "view";
  if (root.dataset.view !== "phone" || !root.firstChild) { root.dataset.view = "phone"; root.replaceChildren(h("p", { class: "boot" }, "لحظة…")); phoneShown = null; }
  if (phoneView.busy) return;
  phoneView.busy = true;
  try {
    const p = await api("phone").catch((e) => ({ is_error: true, error: e.message }));
    if (view !== "phone") return;
    const t = p.tailscale || {};
    const step = p.is_error ? "down" : p.connected ? "on" : t.state !== "Running" ? "ts" : "pair";
    const key = JSON.stringify(step === "on" ? [step, p.model, S.phone?.mode, S.phone?.reason, S.phone?.holder, S.phone?.locked, S.phone?.unlock, S.phone?.keepOpen] : step === "pair" ? [step, t.phones] : [step, t.authUrl, t.state === "Starting"]);
    if (phoneShown === key) return;
    const was = phoneShown && JSON.parse(phoneShown)[0];
    phoneShown = key;
    if (step === "on") { if (was !== "on" || !document.getElementById("pscreen")) phoneOn(root); phoneBar(); lockPanel(); return; }
    root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "الموبايل"), step === "down" ? h("p", {}, "خدمة الموبايل مش شغالة دلوقتي.") : step === "ts" ? phoneTs(t) : phonePair(p)));
  } finally { phoneView.busy = false; }
}
function phoneTs(t) {
  return h("div", { class: "panel" }, h("h3", {}, "1. وصّل السيرفر بـTailscale"),
    h("p", {}, "ادخل بنفس الحساب اللي على تطبيق Tailscale في الموبايل."),
    t.authUrl ? h("a", { class: "btn", href: t.authUrl, target: "_blank", rel: "noopener noreferrer" }, "افتح صفحة الموافقة") : h("button", { class: "main", onclick: act(() => phoneCall("tailscale/login", {})) }, "وصّل Tailscale"),
    t.authUrl && h("p", { class: "hint" }, "وافق هناك وارجع هنا. الصفحة هتكمل لوحدها."));
}
function phonePair(p) {
  const phones = p.tailscale.phones || [];
  const host = h("select", { id: "p1" }, phones.map((x) => h("option", { value: x.ip, selected: x.ip === p.host }, `${x.name}${x.online ? "" : " (مقفول)"}`)));
  const num = (id, props = {}) => h("input", { id, dir: "ltr", inputmode: "numeric", autocomplete: "off", required: true, ...props });
  const pport = num("p2", { maxlength: 5 }), code = num("p3", { maxlength: 7 }), cport = num("p4", { maxlength: 5, value: p.port && p.port !== 5555 ? p.port : undefined });
  if (!phones.length) return h("div", { class: "panel" }, h("h3", {}, "2. شغّل Tailscale على الموبايل"), h("p", {}, "نزّل Tailscale من Play Store، وادخل بنفس الحساب، وشغّله. الموبايل هيظهر هنا لوحده."), h("button", { class: "quiet", onclick: act(() => phoneCall("tailscale/logout", {})) }, "استخدم حساب Tailscale تاني"));
  return [
    h("div", { class: "panel" }, h("label", { for: "p1", style: "margin-top:0" }, "الموبايل"), host, h("p", { class: "hint" }, "على الموبايل افتح: الإعدادات، خيارات المطور، Wireless debugging.")),
    h("form", { class: "panel", onsubmit: act(async (e) => { e.preventDefault(); await phoneCall("pair", { host: host.value, port: pport.value, code: code.value }); code.value = ""; cport.focus(); }, "اتربط. فاضل الاتصال.") },
      h("h3", {}, "2. الربط (أول مرة بس)"), h("p", {}, "دوس على الموبايل ", h("bdi", {}, "Pair device with pairing code"), " وسيب الشاشة مفتوحة."),
      h("label", { for: "p2" }, "الرقم اللي بعد : في شاشة الكود"), pport, h("label", { for: "p3" }, "كود الربط"), code, h("button", { class: "main", style: "margin-top:12px" }, "اربط")),
    h("form", { class: "panel", onsubmit: act(async (e) => { e.preventDefault(); await phoneCall("connect", { host: host.value, port: cport.value }); }, "الموبايل اتوصل") },
      h("h3", {}, "3. الاتصال"), h("label", { for: "p4" }, "الرقم اللي بعد : في صفحة Wireless debugging نفسها"), cport, h("p", { class: "hint" }, "ده رقم تاني غير رقم الربط، وبيتغير لما تقفل Wireless debugging أو تعيد تشغيل الموبايل."), h("button", { class: "main" }, "وصّل"))];
}
/** The phone's screen as live video on a canvas. Gives back a way to send touches; falls back to pictures. */
function liveScreen(canvas, note) {
  const g = canvas.getContext("2d");
  let ws, dec, cfg, waitKey = true, frames = 0, fails = 0, n = 0;
  const paint = (src, w, h) => { if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; } g.drawImage(src, 0, 0, w, h); note(""); };
  const say = (m) => ws?.readyState === 1 && ws.send(JSON.stringify(m));
  const fresh = () => { waitKey = true; say({ reset: 1 }); };
  const decoder = () => { const d = new VideoDecoder({ output: (f) => { frames++; fails = 0; paint(f, f.displayWidth, f.displayHeight); f.close(); }, error: () => { if (dec === d) { dec = null; fresh(); } } }); return d; };
  const onpart = (e) => {
    const flag = new Uint8Array(e.data, 0, 1)[0], data = new Uint8Array(e.data, 1);
    if (flag === 1) {
      const at = data.findIndex((b, i) => i > 2 && (b & 31) === 7 && data[i - 1] === 1 && data[i - 2] === 0);
      if (at < 0) return;
      cfg = data; waitKey = true;
      if (dec && dec.state !== "closed") dec.close();
      dec = decoder();
      dec.configure({ codec: "avc1." + [...data.slice(at + 1, at + 4)].map((b) => b.toString(16).padStart(2, "0")).join(""), optimizeForLatency: true });
      return;
    }
    if (!dec) { if (!cfg) return; if (flag !== 2) return; dec = decoder(); }
    if (dec.state !== "configured" || (waitKey && flag !== 2)) return;
    if (dec.decodeQueueSize > 12 && flag !== 2) return fresh();
    let chunk = data;
    if (flag === 2) { waitKey = false; chunk = new Uint8Array(cfg.length + data.length); chunk.set(cfg); chunk.set(data, cfg.length); }
    dec.decode(new EncodedVideoChunk({ type: flag === 2 ? "key" : "delta", timestamp: n++ * 33333, data: chunk }));
  };
  const pictures = async () => {
    if (!canvas.isConnected) return;
    if (!document.hidden) try {
      const r = await fetch("/api/phone/screen", { signal: AbortSignal.timeout(8000) });
      if (r.ok) { const b = await createImageBitmap(await r.blob()); paint(b, b.width, b.height); b.close(); }
    } catch { /* the next round tries again */ }
    setTimeout(pictures, document.hidden ? 3000 : 250);
  };
  const connect = () => {
    if (!canvas.isConnected) return;
    if (document.hidden) return void setTimeout(connect, 1000);
    if (fails >= 3) { ws = null; return pictures(); }
    frames = 0; dec = null; cfg = null; waitKey = true;
    const w = ws = new WebSocket(location.origin.replace("http", "ws") + "/phone-live");
    w.binaryType = "arraybuffer";
    w.onmessage = (e) => { try { onpart(e); } catch { fresh(); } };
    const slow = setTimeout(() => { if (!frames) w.close(); }, 20000);
    const watch = setInterval(() => { if (!canvas.isConnected || document.hidden) w.close(); }, 1000);
    w.onclose = () => { clearTimeout(slow); clearInterval(watch); if (!frames) fails++; if (canvas.isConnected && !document.hidden) note("بيوصل الشاشة…"); setTimeout(connect, document.hidden ? 1000 : 700); };
  };
  if (window.VideoDecoder) connect(); else pictures();
  return { touch: (a, p) => { if (ws?.readyState !== 1) return false; say({ touch: [a, ...p, canvas.width, canvas.height] }); return true; } };
}
function phoneOn(root) {
  const canvas = h("canvas", { id: "pscreen", role: "img", "aria-label": "شاشة الموبايل" }), note = h("div", { class: "pnote", role: "status" }, "بيوصل الشاشة…");
  const send = (a) => phoneCall("action", a).catch((e) => toast(`ماتمش: ${e.message}`));
  const at = (e) => { const r = canvas.getBoundingClientRect(), c = (v, max) => Math.max(0, Math.min(max - 1, Math.round(v))); return [c((e.clientX - r.left) / r.width * canvas.width, canvas.width), c((e.clientY - r.top) / r.height * canvas.height, canvas.height)]; };
  let down = null, ready = Promise.resolve();
  root.replaceChildren(h("div", { class: "phone" }, h("div", { class: "pframe", id: "pframe" }, canvas, note), h("div", { class: "pside" }, h("div", { id: "pbar" }), h("div", { id: "plock" }),
    h("div", { id: "pown" }, ownKeys(send)),
    h("details", { class: "panel", style: "margin-top:16px", ontoggle: (e) => { if (e.target.open) loadApps(); } }, h("summary", {}, "التطبيقات المسموحة للوكيل"), h("p", { class: "hint" }, "الوكيل مايشوفش غير المسموح. البنوك والمحافظ والإعدادات مقفولة دايمًا."), h("div", { id: "papps" }, "بيحمّل…")),
    h("div", { class: "row" }, h("button", { onclick: act(() => phoneCall("keep", {}), "اتثبت. تقدر تخرج من البيت.") }, "ثبّت الاتصال برّه الـWi-Fi"), h("button", { class: "quiet bad", onclick: act(async () => { if (confirm("تفصل الموبايل؟")) await phoneCall("disconnect", {}); }) }, "افصل الموبايل")),
    h("p", { class: "hint" }, "التثبيت بيفضل لحد ما تعيد تشغيل الموبايل."))));
  const live = liveScreen(canvas, (t) => { note.hidden = !t; note.textContent = t; });
  // Touching the screen is enough to take the phone; only a working agent has to be stopped on purpose.
  canvas.addEventListener("pointerdown", (e) => {
    if (S.phone?.mode !== "human") {
      if (S.phone?.holder) return toast("الوكيل شغال. دوس «امسك الموبايل» الأول");
      S.phone.mode = "human"; phoneBar();
      ready = phoneCall("take", {}).catch((x) => { toast(x.message); });
    }
    canvas.setPointerCapture(e.pointerId);
    const p = at(e);
    down = { p, t: Date.now(), last: p };
    ready.then(() => { if (down) down.live = live.touch(0, p); });
  });
  canvas.addEventListener("pointermove", (e) => { if (!down) return; const p = at(e); if (p[0] === down.last[0] && p[1] === down.last[1]) return; down.last = p; ready.then(() => { if (down?.live) live.touch(2, p); }); });
  const up = (e) => {
    if (!down) return;
    const d = down, to = e.type === "pointercancel" ? d.last : at(e), ms = Date.now() - d.t;
    ready.then(() => {
      down = null;
      if (d.live) return live.touch(1, to);
      if (Math.hypot(to[0] - d.p[0], to[1] - d.p[1]) > 18) send({ action: "swipe", from: d.p, to, ms: Math.min(1500, Math.max(150, ms)) });
      else send({ action: ms > 550 ? "long_press" : "tap", at: d.p });
    });
  };
  canvas.addEventListener("pointerup", up); canvas.addEventListener("pointercancel", up);
}
function ownKeys(send) {
  // The keys take the phone too, as a touch does.
  const take = async (a) => { if (S.phone?.mode !== "human") { if (S.phone?.holder) return toast("الوكيل شغال. دوس «امسك الموبايل» الأول"); await phoneCall("take", {}); S.phone.mode = "human"; phoneBar(); } await send(a); };
  const text = h("input", { id: "ptext", "aria-label": "اكتب على الموبايل", placeholder: "اكتب هنا وابعته للموبايل", autocomplete: "off" });
  const keyb = (k, l) => h("button", { type: "button", onclick: () => take({ action: "key", key: k }) }, l);
  return [h("div", { class: "row" }, keyb("back", "رجوع"), keyb("home", "الرئيسية"), keyb("recent", "المفتوح"), keyb("wake", "نوّر الشاشة")),
    h("form", { class: "row", style: "margin-top:8px;flex-wrap:nowrap", onsubmit: async (e) => { e.preventDefault(); if (!text.value) return; const v = text.value; text.value = ""; await take({ action: "type", text: v }); } }, text, h("button", {}, "ابعت"))];
}
/** Unlock from here: draw the pattern or type the PIN, once or saved for the agent. */
function lockPanel() {
  const d = S.phone || {}, box = document.getElementById("plock");
  const key = JSON.stringify([d.locked, d.unlock, d.keepOpen]);
  if (!box || box.dataset.key === key) return;
  box.dataset.key = key;
  const open = act(() => phoneCall("unlock", {}), "الموبايل اتفتح");
  const stay = h("label", { class: "app", style: "border:0" }, h("input", { type: "checkbox", checked: Boolean(d.keepOpen), onchange: act(async (e) => { await phoneCall("keep-open", { on: e.target.checked }); }, "اتحفظ") }), "الشاشة ماتقفلش خالص طول ما الموبايل متوصل (بتستهلك بطارية)");
  if (d.unlock) return box.replaceChildren(h("div", { class: "panel" }, h("strong", {}, d.locked ? "الموبايل مقفول" : "فتح القفل محفوظ"), h("p", { class: "hint" }, "الموبايل بيتفتح لوحده أول ما تفتح الصفحة دي، ولما الوكيل يحتاجه."), stay,
    h("div", { class: "row" }, d.locked && h("button", { class: "main", onclick: open }, "افتح القفل"), h("button", { class: "quiet bad", onclick: act(() => phoneCall("unlock/forget", {}), "اتمسح") }, "امسح المحفوظ"))));
  const keep = h("input", { type: "checkbox", id: "lkeep", checked: true });
  const go = async (kind, value) => { msg.textContent = "بيجرب…"; try { await phoneCall("unlock", { kind, value, remember: keep.checked }); toast(keep.checked ? "اتحفظ واتفتح" : "الموبايل اتفتح"); await refresh(); } catch (e) { msg.textContent = e.message; } };
  const msg = h("p", { class: "hint", role: "status" }, "ارسم النقش مرة واحدة هنا، ومش هتشوف القفل تاني من الموقع.");
  const pin = h("input", { id: "lpin", type: "password", dir: "ltr", autocomplete: "off", maxlength: 16, "aria-label": "الـPIN" });
  box.replaceChildren(h("details", { class: "panel", open: true }, h("summary", {}, d.locked ? "الموبايل مقفول، افتحه من هنا" : "خلي الموبايل مفتوح ليا دايمًا"),
    h("label", { class: "app", style: "border:0" }, keep, "احفظه عشان مايطلبهوش تاني"), msg, patternPad((v) => go("pattern", v)),
    h("form", { class: "row", style: "flex-wrap:nowrap", onsubmit: (e) => { e.preventDefault(); const v = pin.value; pin.value = ""; if (v) go("pin", v); } }, h("label", { for: "lpin", style: "margin:0;white-space:nowrap" }, "أو PIN"), pin, h("button", {}, "افتح")), stay));
}
function patternPad(done) {
  const NS = "http://www.w3.org/2000/svg", el = (n, a) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); return e; };
  const svg = el("svg", { viewBox: "0 0 300 300", class: "pattern", role: "application", "aria-label": "ارسم النقش" }), line = el("polyline", { points: "" });
  const dots = Array.from({ length: 9 }, (_, i) => el("circle", { cx: 50 + (i % 3) * 100, cy: 50 + Math.floor(i / 3) * 100, r: 11 }));
  svg.append(line, ...dots);
  let path = null;
  const xy = (i) => [50 + (i % 3) * 100, 50 + Math.floor(i / 3) * 100];
  const draw = (p) => { line.setAttribute("points", [...path.map((i) => xy(i).join(",")), ...(p ? [p.join(",")] : [])].join(" ")); dots.forEach((c, i) => c.classList.toggle("on", path.includes(i))); };
  const add = (i) => { if (path.includes(i)) return; const l = path.at(-1); if (l !== undefined) { const m = (l + i) / 2; if (Number.isInteger(m) && !path.includes(m) && (i % 3 + l % 3) / 2 === m % 3) path.push(m); } path.push(i); };
  const move = (e) => { if (!path) return; const r = svg.getBoundingClientRect(), p = [(e.clientX - r.left) / r.width * 300, (e.clientY - r.top) / r.height * 300]; const i = dots.findIndex((_, k) => Math.hypot(xy(k)[0] - p[0], xy(k)[1] - p[1]) < 34); if (i >= 0) add(i); draw(p); };
  svg.addEventListener("pointerdown", (e) => { path = []; svg.setPointerCapture(e.pointerId); move(e); });
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerup", () => { if (!path) return; const v = path.map((i) => i + 1).join(""); path = []; draw(); path = null; if (v.length >= 4) done(v); else if (v) toast("النقش 4 نقط على الأقل"); });
  return svg;
}
function phoneBar() {
  const d = S.phone || {}, mine = d.mode === "human";
  document.getElementById("pframe").classList.toggle("mine", mine);
  document.getElementById("pbar").replaceChildren(h("h2", {}, h("bdi", {}, d.model || "الموبايل")),
    mine ? h("p", {}, h("strong", {}, "الموبايل معاك. "), h("bdi", {}, d.reason || "")) : h("p", {}, d.holder ? "الوكيل شغال على الموبايل." : "متوصل وجاهز للمهام."),
    h("div", { class: "row", style: "margin-bottom:12px" }, mine ? [h("button", { class: "main", onclick: act(() => phoneCall("release", { success: true }), "رجع للوكيل") }, "خلصت، كمّل"), d.reason && h("button", { onclick: act(() => phoneCall("release", { success: false })) }, "ماينفعش")] : h("button", { onclick: act(() => phoneCall("take", {})) }, "امسك الموبايل")));
}
async function loadApps() {
  const box = document.getElementById("papps");
  try { const r = await phoneCall("apps"); checklist(box, (r.apps || []).map((a) => ({ id: a.package, access: a.access })), (id, on) => phoneCall("allow", { package: id, allowed: on }), "دور على تطبيق", r.all, async (on) => { await phoneCall("allow-all", { allowed: on }); await loadApps(); }); } catch (e) { box.textContent = e.message; }
}

const WF_TABS = [
  ["command", "🏛️ مركز القيادة"],
  ["connections", "🔑 مركز الأدوات والاشتراكات"],
  ["employees", "🤖 الموظفون"],
  ["departments", "🏢 الأقسام"],
  ["channels", "💬 قنوات الفريق"],
  ["resources", "🔌 الموارد والموصلات"],
  ["customers", "📥 صندوق العملاء"],
  ["approvals", "✅ الموافقات"],
];
let wfTab = "command", wfRunId = null, wfChannelId = "ch-dept-marketing";
function workforceView(root) {
  root.className = "view";
  if (root.dataset.view === "workforce" && root.firstChild) return;
  root.dataset.view = "workforce";
  const body = h("div", { id: "wf-body" }, h("p", { class: "hint" }, "بيحمّل مركز قيادة القوى العاملة…"));
  const tabBar = h("div", { class: "row", style: "gap:6px;flex-wrap:wrap;margin-bottom:14px" });

  const renderTabBar = () => {
    tabBar.replaceChildren(
      ...WF_TABS.map(([id, label]) =>
        h("button", {
          class: wfTab === id ? "main" : "",
          onclick: () => { wfTab = id; renderTabBar(); loadTab(); },
        }, label)),
      h("span", { class: "space" }),
      h("button", { class: "quiet", onclick: () => loadTab() }, "🔄 تحديث"));
  };

  const loadTab = async () => {
    try {
      if (wfTab === "command") {
        const [ov, met, pol] = await Promise.all([
          api("workforce/overview"),
          api("workforce/metrics"),
          api("workforce/policy").catch(() => ({ policy: { mode: "hybrid_free" }, admission: null })),
        ]);
        const sum = ov.summary || {};
        const wm = met.workforce || {};
        const sys = met.system || {};
        const activeMode = pol?.policy?.mode || "hybrid_free";
        const objIn = h("textarea", { rows: 3, placeholder: "اكتب هدف تنفيذي للمدير التنفيذي (مثال: جهز حملة إطلاق لخدمة Advanced Cut تشمل دراسة المنافسين و5 أفكار إعلانية و3 سكريبتات Reels وتصميم إعلاني وتعليق صوتي وخطة نشر)…" });
        const bizSel = h("select", { style: "width:auto" }, ...(S?.businesses || [{ id: "default", name: "الافتراضي" }]).map((b) => h("option", { value: b.id }, `${b.icon || "🏢"} ${b.name}`)));
        const projSel = h("select", { style: "width:auto" }, ...(S?.projects || [{ id: "general", name: "عام" }]).map((p) => h("option", { value: p.id }, `${p.icon || "📁"} ${p.name}`)));
        const modeSel = h("select", {
          style: "width:auto",
          onchange: act(async (e) => {
            await api("workforce/policy", { mode: e.target.value });
            toast(`تم تفعيل وضع التنفيذ: ${e.target.value}`);
            await loadTab();
          }),
        },
          h("option", { value: "subscription_only", selected: activeMode === "subscription_only" }, "🔒 Subscription Only (بدون API Keys)"),
          h("option", { value: "hybrid_free", selected: activeMode === "hybrid_free" }, "⚡ Hybrid Free (CLIs + Free Gateway)"),
          h("option", { value: "api_enabled", selected: activeMode === "api_enabled" }, "🔑 API Enabled (مصرح به فقط)"));
        const runDetailBox = h("div", { style: "margin-top:12px" });

        const showRunDetail = async (rid) => {
          wfRunId = rid;
          const d = await api(`workforce/runs/${rid}`);
          const empMap = Object.fromEntries((ov.employees || []).map((e) => [e.id, e]));
          runDetailBox.replaceChildren(
            h("div", { class: "panel", style: "border-color:var(--accent)" },
              h("div", { class: "row", style: "gap:6px;flex-wrap:wrap" },
                h("strong", {}, `تشغيل تنفيذي: ${d.run.id}`),
                h("span", { class: `tag ${d.run.status === "completed" ? "done" : d.run.status === "running" ? "running" : "waiting"}` }, d.run.status),
                d.run.planProvenance && h("span", { class: `chip ${d.run.planProvenance === "REAL_AI_EXECUTION" ? "ok" : ""}`, dir: "ltr" }, `🧠 ${d.run.planProvenance}${d.run.plannerModel ? ` · ${d.run.plannerModel}` : ""}`),
                h("span", { class: "space" }),
                ["planned", "paused", "partial_success"].includes(d.run.status) && h("button", { class: "main", onclick: act(async () => { await api(`workforce/runs/${rid}/execute`, {}); await loadTab(); }) }, "▶ تشغيل / استكمال"),
                d.run.status === "running" && h("button", { onclick: act(async () => { await api(`workforce/runs/${rid}/pause`, {}); await loadTab(); }) }, "⏸ إيقاف مؤقت"),
                h("button", { class: "quiet bad", onclick: act(async () => { await api(`workforce/runs/${rid}/cancel`, {}); await loadTab(); }) }, "إلغاء")),
              h("p", { class: "hint" }, d.run.ownerObjective),
              h("h4", { style: "margin:10px 0 6px" }, `المهام المفوّضة (${d.tasks.length}) · التسليمات (Handoffs): ${d.handoffs.length}`),
              h("ul", { class: "list" }, d.tasks.map((t) => {
                const emp = empMap[t.assignedEmployeeId];
                return h("li", { class: "item" },
                  h("div", { class: "row", style: "gap:6px;flex-wrap:wrap" },
                    h("span", { class: "t" }, `${emp?.avatar || "🤖"} ${t.title}`),
                    h("span", { class: "chip" }, emp?.displayNameAr || t.assignedEmployeeId),
                    h("span", { class: `tag ${t.status === "done" ? "done" : t.status === "blocked" ? "waiting" : t.status === "failed" ? "error" : "running"}` }, t.status),
                    t.executionClassification && h("span", { class: `chip ${t.executionClassification === "REAL_AI_EXECUTION" ? "ok" : ""}`, dir: "ltr" }, t.executionClassification),
                    t.modelUsed && h("span", { class: "chip prov", dir: "ltr" }, `${t.modelUsed} (${t.modelCalls || 0} AI / ${t.toolCalls || 0} tools)`),
                    t.outputAssetIds?.length > 0 && h("span", { class: "chip ok" }, `📎 ${t.outputAssetIds.length} ملف`),
                    t.revisionCount > 0 && h("span", { class: "chip" }, `🔁 ${t.revisionCount} تعديل`),
                    t.recoveryCount > 0 && h("span", { class: "chip" }, `🛟 ${t.recoveryCount} تعافي`),
                    h("span", { class: "space" }),
                    h("button", { class: "quiet", onclick: act(async () => { const fb = prompt("اكتب ملاحظات التعديل المطلوبة:"); if (!fb) return; await api(`workforce/tasks/${t.id}/revise`, { feedback: fb }); await api(`workforce/runs/${rid}/execute`, {}); await loadTab(); }, "تم طلب التعديل وإعادة التنفيذ") }, "✏️ طلب تعديل")),
                  t.outputSummary && h("div", { class: "hint", style: "margin-top:4px" }, t.outputSummary),
                  t.reviewFeedback && h("div", { class: "hint", style: "color:var(--ok);margin-top:2px" }, `🔍 QA: ${t.reviewFeedback}`),
                  t.unavailableConnector && h("div", { class: "hint", style: "color:var(--bad);margin-top:4px" }, `⚠️ موصل غير متاح: ${t.unavailableConnector} — ${t.blockerReason}`));
              })),
              d.run.consolidatedReport && h("details", { open: true, style: "margin-top:10px" },
                h("summary", { style: "cursor:pointer;font-weight:600" }, "📄 التقرير التنفيذي المجمع"),
                h("pre", { style: "white-space:pre-wrap;font-size:13px;background:var(--soft);padding:10px;border-radius:8px;margin-top:6px" }, d.run.consolidatedReport))));
        };

        body.replaceChildren(
          h("div", { class: "panel" },
            h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" },
              h("span", { class: "chip" }, `🤖 إجمالي الموظفين: ${sum.totalEmployees || 0}`),
              h("span", { class: "chip ok" }, `⚡ نشط: ${sum.activeWorking || 0}`),
              h("span", { class: "chip" }, `🟢 متاح: ${sum.idle || 0}`),
              h("span", { class: "chip" }, `🟡 متوقف على شرط: ${sum.blocked || 0}`),
              h("span", { class: "chip" }, `✅ إنجاز موثق: ${wm.verifiedCompletionRatePct ?? 0}% (${wm.doneTasks ?? 0}/${wm.totalTasks ?? 0})`),
              h("span", { class: "chip ok" }, `🧠 Real AI: ${wm.realAiTasks ?? 0} · ${wm.totalModelCalls ?? 0} AI / ${wm.totalToolCalls ?? 0} tools`),
              h("span", { class: "chip" }, `🔁 نسبة التعديل: ${wm.revisionRatePct ?? 0}%`),
              h("span", { class: "chip" }, `🛟 تعافي: ${wm.recoveryRatePct ?? 0}%`),
              h("span", { class: "chip" }, `💾 DB: ${((sys.dbSizeBytes || 0) / 1024).toFixed(0)} KB · RAM: ${sys.ramUsedPct ?? 0}%`),
              h("span", { class: "space" }),
              modeSel)),
          h("form", {
            class: "panel",
            onsubmit: act(async (e) => {
              e.preventDefault();
              if (!objIn.value.trim()) return;
              toast("المدير التنفيذي يخطط ويفوّض المهام للفرق…");
              const r = await api("workforce/runs", { objective: objIn.value, businessId: bizSel.value, projectId: projSel.value, autoExecute: true });
              objIn.value = "";
              wfRunId = r.run?.id || null;
              toast(`اكتمل التشغيل (${r.run?.status}) — ${r.tasks?.filter((t) => t.status === "done").length}/${r.tasks?.length} مهام`);
              await loadTab();
            }),
          },
            h("h3", { style: "margin-top:0" }, "👔 إرسال هدف جديد للمدير التنفيذي (Executive Director)"),
            objIn,
            h("div", { class: "row", style: "gap:8px;margin-top:8px;flex-wrap:wrap" },
              bizSel, projSel, h("span", { class: "space" }), h("button", { class: "main" }, "🚀 تخطيط وتفويض وتنفيذ"))),
          h("div", { class: "panel" },
            h("h3", { style: "margin-top:0" }, `التشغيلات التنفيذية (${(ov.runs || []).length})`),
            (ov.runs || []).length
              ? h("ul", { class: "list" }, ov.runs.map((r) => h("li", { class: "item" },
                  h("div", { class: "row", style: "gap:6px;flex-wrap:wrap" },
                    h("span", { class: "t" }, r.ownerObjective.slice(0, 90)),
                    h("span", { class: `tag ${r.status === "completed" ? "done" : r.status === "running" ? "running" : "waiting"}` }, r.status),
                    h("span", { class: "chip" }, `${r.businessId} / ${r.projectId}`),
                    h("span", { class: "space" }),
                    h("button", { onclick: () => showRunDetail(r.id) }, "عرض التفاصيل والمخرجات")))))
              : h("p", { class: "hint" }, "مفيش تشغيلات تنفيذية لسه — اكتب أول هدف فوق عشان المدير التنفيذي يوزّعه على الموظفين.")),
          runDetailBox);
        if (wfRunId && (ov.runs || []).some((r) => r.id === wfRunId)) showRunDetail(wfRunId);
      } else if (wfTab === "connections") {
        const data = await api("workforce/connections");
        const conns = data.connections || [];
        const providers = data.providers || [];
        const bp = data.browserPool || {};
        const wc = data.workerCli || {};
        const pol = data.policy || { mode: "subscription_only" };
        const adm = data.admission || {};
        const loginModalHost = h("div", {
          id: "wf-login-modal-host",
          class: "acc-modal-host",
          onclick: (e) => { if (e.target === loginModalHost && activeLoginCancelId !== undefined) closeLoginModal(activeLoginCancelId); },
        });
        const formModalHost = h("div", {
          id: "wf-account-form-host",
          class: "acc-modal-host",
          onclick: (e) => { if (e.target === formModalHost) formModalHost.replaceChildren(); },
        });
        let loginPollTimer = null;
        let activeLoginCancelId = undefined;

        const parseCsvList = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);

        const openAddAccountForm = () => {
          const multiProviders = providers.filter((p) => p.supportsMultiAccount);
          const provSel = h("select", { style: "width:auto" },
            ...multiProviders.map((p) => h("option", { value: p.id }, `${p.nameAr} (${p.runtimeKind})`)));
          const nameIn = h("input", { placeholder: "اسم الحساب (مثال: Muse Account 4)", required: true, style: "flex:1;min-width:180px" });
          const hintIn = h("input", { placeholder: "البريد / تلميح الحساب (اختياري)", dir: "ltr", style: "flex:1;min-width:180px" });
          const urlIn = h("input", { placeholder: "رابط البداية (اختياري، مثال: https://muse.ai)", dir: "ltr", style: "flex:1;min-width:200px" });
          const bizIn = h("input", { placeholder: "الشركات المسموحة (comma-separated، فارغ = الكل)", dir: "ltr", style: "flex:1;min-width:160px" });
          const projIn = h("input", { placeholder: "المشاريع المسموحة (اختياري)", dir: "ltr", style: "flex:1;min-width:160px" });
          const empIn = h("input", { placeholder: "الموظفين المسموحين (اختياري)", dir: "ltr", style: "flex:1;min-width:160px" });
          formModalHost.replaceChildren(
            h("form", {
              class: "panel acc-modal-card",
              style: "border:2px solid var(--accent);display:flex;flex-direction:column;gap:8px",
              onsubmit: act(async (e) => {
                e.preventDefault();
                await api("workforce/accounts", {
                  providerId: provSel.value,
                  displayName: nameIn.value,
                  displayNameAr: nameIn.value,
                  accountHint: hintIn.value,
                  targetUrl: urlIn.value || undefined,
                  businessIds: parseCsvList(bizIn.value),
                  projectIds: parseCsvList(projIn.value),
                  employeeIds: parseCsvList(empIn.value),
                });
                formModalHost.replaceChildren();
                toast("✅ تم إنشاء الحساب المعزول بنجاح بدون تعديل الكود!");
                await loadTab();
              }),
            },
            h("div", { class: "row", style: "gap:8px;align-items:center" },
              h("strong", {}, "➕ إضافة حساب جديد"),
              h("span", { class: "space" }),
              h("button", { type: "button", class: "quiet", onclick: () => formModalHost.replaceChildren() }, "إغلاق")),
            h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" }, provSel, nameIn, hintIn),
            h("details", { class: "acc-more" },
              h("summary", {}, "خيارات متقدمة (رابط البداية أو تقييد بشركة/موظف)"),
              h("div", { class: "acc-more-body" },
                urlIn,
                h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" }, bizIn, projIn, empIn))),
            h("div", { class: "row", style: "gap:8px" },
              h("button", { class: "main", type: "submit" }, "💾 إضافة الحساب"))));
        };

        const openEditAccountForm = (c) => {
          const nameIn = h("input", { value: c.nameAr || c.name || "", required: true, style: "flex:1;min-width:180px" });
          const hintIn = h("input", { value: c.accountHint || "", placeholder: "البريد / تلميح الحساب", dir: "ltr", style: "flex:1;min-width:180px" });
          const bizIn = h("input", { value: (c.businessIds || []).join(", "), placeholder: "business IDs", dir: "ltr", style: "flex:1;min-width:150px" });
          const projIn = h("input", { value: (c.projectIds || []).join(", "), placeholder: "project IDs", dir: "ltr", style: "flex:1;min-width:150px" });
          const empIn = h("input", { value: (c.employeeIds || []).join(", "), placeholder: "employee IDs", dir: "ltr", style: "flex:1;min-width:150px" });
          const enChk = h("input", { type: "checkbox", checked: c.isEnabled !== false });
          formModalHost.replaceChildren(
            h("form", {
              class: "panel acc-modal-card",
              style: "border:2px solid var(--accent);display:flex;flex-direction:column;gap:8px",
              onsubmit: act(async (e) => {
                e.preventDefault();
                await api(`workforce/accounts/${encodeURIComponent(c.id)}/update`, {
                  displayName: nameIn.value,
                  displayNameAr: nameIn.value,
                  accountHint: hintIn.value,
                  isEnabled: enChk.checked,
                  businessIds: parseCsvList(bizIn.value),
                  projectIds: parseCsvList(projIn.value),
                  employeeIds: parseCsvList(empIn.value),
                });
                formModalHost.replaceChildren();
                toast("✅ تم تحديث إعدادات وصلاحيات الحساب");
                await loadTab();
              }),
            },
            h("div", { class: "row", style: "gap:8px;align-items:center" },
              h("strong", {}, `⚙️ تعديل صلاحيات: ${c.nameAr} (${c.id})`),
              h("span", { class: "space" }),
              h("button", { type: "button", class: "quiet", onclick: () => formModalHost.replaceChildren() }, "إغلاق")),
            h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" }, nameIn, hintIn, h("label", { style: "display:flex;gap:6px;align-items:center" }, enChk, "مفعّل")),
            h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" }, bizIn, projIn, empIn),
            h("div", { class: "row", style: "gap:8px" },
              h("button", { class: "main", type: "submit" }, "💾 حفظ التعديلات"))));
        };

        const closeLoginModal = async (cancelId) => {
          if (loginPollTimer) { clearInterval(loginPollTimer); loginPollTimer = null; }
          activeLoginCancelId = undefined;
          if (cancelId) { try { await api(`workforce/connections/${cancelId}/login/cancel`, {}); } catch {} }
          loginModalHost.replaceChildren();
        };

        const openCliLoginModal = async (item, selectedProvider = "") => {
          await closeLoginModal();
          const statusTag = h("span", { class: "tag running" }, "جاري التحضير…");
          const msgBox = h("div");
          const providerBox = h("div");
          const stepsBox = h("div");
          const codeFormWrap = h("div", { class: "cli-step", style: "display:none" });
          const codeInput = h("input", {
            type: "password",
            autocomplete: "off",
            spellcheck: "false",
            placeholder: "الصق الكود أو رابط localhost هنا…",
            dir: "ltr",
          });
          const codeSubmitBtn = h("button", { class: "main", type: "submit" }, "✅ تأكيد وربط");
          const pasteBtn = h("button", {
            type: "button",
            onclick: async () => {
              try {
                const clip = (await navigator.clipboard.readText()).trim();
                if (!clip) { toast("الحافظة فاضية"); return; }
                codeInput.value = clip;
                toast("تم اللصق — اضغط تأكيد وربط ✅");
              } catch {
                codeInput.focus();
                toast("اضغط Ctrl+V للصق");
              }
            },
          }, "📋 لصق");
          const codeForm = h("form", {
            class: "cli-code-row",
            onsubmit: async (e) => {
              e.preventDefault();
              const val = codeInput.value.trim();
              if (!val) { codeInput.focus(); return; }
              codeSubmitBtn.disabled = true;
              codeSubmitBtn.textContent = "⏳ جاري الربط…";
              try {
                const res = await api(`workforce/connections/${item.id}/login/submit`, { code: val });
                codeInput.value = "";
                if (res.login) updateModal(res.login);
                if (!res.ok && res.error) toast(`⚠️ ${res.error}`);
                if (res.login?.status === "authenticated") {
                  if (loginPollTimer) { clearInterval(loginPollTimer); loginPollTimer = null; }
                  toast(`✅ تم ربط ${item.nameAr} بنجاح!`);
                  setTimeout(() => loadTab(), 800);
                }
              } catch (err) {
                const msg = err.data?.error || err.message || String(err);
                toast(`⚠️ ${msg}`);
                if (err.data?.login) updateModal(err.data.login);
              } finally {
                codeSubmitBtn.disabled = false;
                codeSubmitBtn.textContent = "✅ تأكيد وربط";
              }
            },
          }, codeInput, pasteBtn, codeSubmitBtn);
          codeFormWrap.append(
            h("div", { class: "cli-step-head" }, h("span", { class: "cli-step-num" }, "2"), "الصق الكود (أو رابط صفحة localhost الكامل لو ظهرلك خطأ)"),
            codeForm);

          const outputBox = h("div");
          const retryBtn = h("button", { class: "quiet", style: "display:none", onclick: () => openCliLoginModal(item, selectedProvider) }, "🔄 إعادة المحاولة");
          const closeBtn = h("button", { class: "quiet", onclick: () => closeLoginModal(item.id) }, "إغلاق");

          // Quick 1-click provider picker for OpenCode (avoids interactive terminal menu!)
          if (item.providerId === "opencode" || item.id === "opencode") {
            const choices = [["opencode", "OpenCode"], ["openai", "OpenAI"], ["google", "Google"], ["anthropic", "Anthropic"]];
            providerBox.replaceChildren(
              h("div", { class: "row", style: "gap:6px;margin-top:8px;flex-wrap:wrap;align-items:center" },
                h("span", { class: "hint", style: "margin:0;font-size:12.5px" }, "المزوّد:"),
                ...choices.map(([val, lbl]) =>
                  h("button", {
                    type: "button",
                    class: `btn-sm ${(selectedProvider || "opencode") === val ? "main" : ""}`,
                    onclick: () => openCliLoginModal(item, val),
                  }, lbl))));
          }

          activeLoginCancelId = item.id;
          loginModalHost.replaceChildren(
            h("div", { class: "panel acc-modal-card", style: "border:2px solid var(--brand);background:var(--card)" },
              h("div", { class: "row", style: "gap:8px;align-items:center;flex-wrap:wrap" },
                h("strong", { style: "font-size:16px" }, `🔑 ربط ${item.nameAr}`),
                statusTag,
                h("span", { class: "space" }),
                retryBtn,
                closeBtn),
              providerBox,
              msgBox,
              stepsBox,
              codeFormWrap,
              outputBox));

          const updateModal = (st) => {
            const done = st.status === "authenticated";
            const failed = st.status === "failed" || st.status === "expired";
            activeLoginCancelId = done || failed ? null : item.id;
            statusTag.className = `tag ${done ? "done" : failed ? "error" : "running"}`;
            statusTag.textContent = done ? "متصل ✅" : failed ? "تعذّر" : st.verificationUrl ? "في انتظارك" : "جاري التحضير…";
            retryBtn.style.display = failed || st.codeSubmitted ? "" : "none";
            closeBtn.textContent = done || failed ? "إغلاق" : "إلغاء";
            closeBtn.onclick = () => closeLoginModal(done || failed ? null : item.id);

            msgBox.replaceChildren(
              done ? h("p", { style: "color:var(--ok);font-weight:700;margin:10px 0 4px" }, `🎉 تم ربط ${item.nameAr} بنجاح${st.accountLabel ? ` (${st.accountLabel})` : ""}!`) : "",
              st.error ? h("p", { style: "color:var(--bad);margin:8px 0" }, `⚠️ ${st.error}`) : "",
              !st.verificationUrl && !done && !failed ? h("p", { class: "hint", style: "margin:10px 0 0" }, "⏳ لحظة واحدة… بنجهّزلك رابط الدخول الرسمي تلقائياً.") : "",
              st.codeSubmitted && !done && !failed ? h("p", { class: "hint", style: "margin:10px 0 0" }, "⏳ جاري تأكيد الكود مع السيرفر…") : "");

            if (!done && st.verificationUrl && st.deviceCode) {
              stepsBox.replaceChildren(
                h("div", { class: "cli-step" },
                  h("div", { class: "cli-step-head" }, h("span", { class: "cli-step-num" }, "1"), "انسخ الكود وافتح صفحة الدخول في ضغطة واحدة"),
                  h("div", { class: "cli-big-code", dir: "ltr" }, st.deviceCode),
                  h("div", { class: "row", style: "gap:8px;justify-content:center" },
                    h("button", {
                      class: "main",
                      style: "min-height:44px;font-size:15px",
                      onclick: async () => {
                        await copyText(st.deviceCode, `✅ اتنسخ الكود (${st.deviceCode}) — الصقه في الصفحة الجديدة`);
                        window.open(st.verificationUrl, "_blank", "noopener,noreferrer");
                      },
                    }, "📋 نسخ الكود وفتح صفحة الدخول"),
                    h("button", { onclick: () => copyText(st.deviceCode, "تم نسخ الكود ✅") }, "نسخ الكود فقط"))));
            } else if (!done && st.verificationUrl) {
              stepsBox.replaceChildren(
                h("div", { class: "cli-step" },
                  h("div", { class: "cli-step-head" }, h("span", { class: "cli-step-num" }, "1"), "افتح صفحة الدخول الرسمية وكمّل تسجيل الدخول"),
                  h("div", { class: "row", style: "gap:8px" },
                    h("a", {
                      href: st.verificationUrl,
                      target: "_blank",
                      rel: "noopener noreferrer",
                      class: "btn",
                      style: "min-height:44px;display:inline-flex;align-items:center;font-size:15px",
                    }, "🔗 افتح صفحة الدخول الرسمية"),
                    h("button", { onclick: () => copyText(st.verificationUrl, "تم نسخ الرابط ✅") }, "نسخ الرابط"))));
            } else {
              stepsBox.replaceChildren();
            }

            // Show Step 2 ONLY once the real auth URL is ready (never prematurely while loading!)
            const showCodePaste = Boolean(!st.deviceCode && st.verificationUrl && (st.acceptsCodeInput || item.authMethod === "oauth_url") && st.status === "waiting_for_user" && !done && !failed);
            codeFormWrap.style.display = showCodePaste ? "" : "none";

            outputBox.replaceChildren(
              st.recentOutput
                ? h("details", { class: "acc-more", style: "margin-top:10px" },
                    h("summary", {}, "سجل تقني (للمتابعة فقط)"),
                    h("pre", { dir: "ltr", style: "white-space:pre-wrap;font-size:11px;background:var(--soft);padding:8px;border-radius:6px;max-height:130px;overflow:auto;margin:6px 0 0" }, st.recentOutput))
                : "");
          };

          updateModal({ status: "starting", verificationUrl: "", deviceCode: "", acceptsCodeInput: item.authMethod === "oauth_url", recentOutput: "", error: "" });
          try {
            const payload = selectedProvider ? { provider: selectedProvider } : {};
            const res = await api(`workforce/connections/${item.id}/login/start`, payload);
            const st = res.login || { status: "failed", error: res.error || "تعذر بدء تسجيل الدخول" };
            updateModal(st);
            if (st.status === "waiting_for_user") {
              loginPollTimer = setInterval(async () => {
                try {
                  const poll = await api(`workforce/connections/${item.id}/login/status`);
                  const cur = poll.login || st;
                  updateModal(cur);
                  if (cur.status === "authenticated" || cur.status === "failed" || cur.status === "expired") {
                    clearInterval(loginPollTimer);
                    loginPollTimer = null;
                    if (cur.status === "authenticated") {
                      toast(`✅ تم ربط ${item.nameAr} بنجاح!`);
                      setTimeout(() => loadTab(), 800);
                    }
                  }
                } catch {}
              }, 2500);
            }
          } catch (e) {
            const failedLogin = e.data?.login || {
              status: "failed",
              error: e.data?.error || e.message || String(e),
              verificationUrl: "",
              deviceCode: "",
              recentOutput: "",
            };
            updateModal(failedLogin);
          }
        };

        const modeSel = h("select", {
          style: "width:auto",
          onchange: act(async (e) => {
            await api("workforce/policy", { mode: e.target.value });
            toast(`تم تفعيل وضع التنفيذ: ${e.target.value}`);
            await loadTab();
          }),
        },
          h("option", { value: "subscription_only", selected: pol.mode === "subscription_only" }, "🔒 Subscription Only (بدون API Keys)"),
          h("option", { value: "hybrid_free", selected: pol.mode === "hybrid_free" }, "⚡ Hybrid Free"),
          h("option", { value: "api_enabled", selected: pol.mode === "api_enabled" }, "🔑 API Enabled"));

        const stateLabelAr = (st) =>
          st === "EXECUTION_VERIFIED" ? "جاهز ✓"
            : st === "AUTHENTICATED" ? "متصل ✓"
            : st === "NEEDS_LOGIN" ? "محتاج دخول"
            : st === "RATE_LIMITED" ? "محدود مؤقتاً"
            : st === "UNSUPPORTED" ? "غير مدعوم"
            : st === "NOT_INSTALLED" ? "غير مثبت"
            : "غير متاح";
        const stateCls = (st) =>
          st === "EXECUTION_VERIFIED" || st === "AUTHENTICATED" ? "done"
            : st === "NEEDS_LOGIN" || st === "INSTALLED" || st === "RATE_LIMITED" ? "waiting"
            : "error";

        const launchBrowserAccount = async (c, startWizardQueue = null) => {
          loginWizard = startWizardQueue ? { queue: startWizardQueue, idx: 0 } : null;
          browserFullscreen = false;
          toast(`⏳ جاري فتح ${c.nameAr}…`);
          const r = await api(`workforce/connections/${encodeURIComponent(c.id)}/login/start`, {});
          if (!r.ok) {
            loginWizard = null;
            toast(`⚠️ ${r.error || "تعذر تشغيل الجلسة"}`);
            return;
          }
          openIsolatedBrowser(c.isLegacyShared ? null : c.id);
        };

        const renderCard = (c) => {
          const isReady = c.state === "AUTHENTICATED" || c.state === "EXECUTION_VERIFIED";
          const isUsable = c.state !== "NOT_INSTALLED" && c.state !== "UNSUPPORTED" && c.state !== "UNAVAILABLE";
          const verifyBox = h("div", { class: "hint", style: "margin:0;font-size:12px", dir: "ltr" }, c.lastVerifiedPreview ? `✓ ${c.lastVerifiedPreview.slice(0, 80)}` : "");
          const hasEmail = Boolean(c.accountHint && c.accountHint.includes("@"));
          const primaryBtn =
            !isUsable ? null
            : c.layer === "cli"
              ? h("button", { class: `acc-cta ${isReady ? "" : "main"}`, onclick: () => openCliLoginModal(c) }, isReady ? "🔄 تبديل / إعادة ربط الحساب" : "🔑 تسجيل الدخول")
            : c.layer === "browser"
              ? h("button", { class: `acc-cta ${isReady ? "" : "main"}`, onclick: act(() => launchBrowserAccount(c)) }, isReady ? "🌐 فتح المتصفح" : "🔑 سجّل دخول الآن")
            : c.layer === "desktop"
              ? h("button", { class: `acc-cta ${isReady ? "" : ""}`, onclick: () => { location.hash = "#pc"; go("pc"); } }, isReady ? "💻 فتح جهازك المتصل" : "💻 ربط من جهازك (PC)")
            : c.layer === "oauth"
              ? h("button", { class: "acc-cta", onclick: () => { location.hash = "#library"; go("library"); } }, "⚙️ إدارة Google Drive")
            : null;

          return h("div", { class: `acc-card${isReady ? " ready" : ""}${c.isEnabled === false ? " disabled" : ""}` },
            h("div", { class: "acc-top" },
              h("div", { style: "min-width:0;flex:1" },
                h("div", { class: "acc-title" }, c.nameAr),
                (c.accountLabel || hasEmail) && h("div", { class: "acc-email-row", style: "margin-top:4px" },
                  h("span", { dir: "ltr" }, c.accountLabel || c.id),
                  hasEmail && h("button", {
                    class: "acc-copy-btn",
                    title: "نسخ الإيميل",
                    onclick: () => copyText(c.accountHint, `تم نسخ الإيميل: ${c.accountHint}`),
                  }, "📋 نسخ"))),
              h("span", { class: `tag ${stateCls(c.state)}` }, c.isEnabled === false ? "معطّل" : stateLabelAr(c.state))),
            c.runtimeState === "running" && c.layer === "browser" && h("div", { class: "hint", style: "margin:0;color:var(--ok);font-size:12.5px" }, `🟢 مفتوح الآن${c.ramMb > 0 ? ` · ${c.ramMb} MB` : ""}`),
            c.state === "NEEDS_LOGIN" && /(error|failed|authentication required|not signed in)/i.test(c.lastError || "") && h("div", { class: "hint", dir: "ltr", style: "margin:0;color:var(--bad);font-size:12px" }, `⚠️ ${c.lastError.slice(0, 140)}`),
            primaryBtn,
            h("details", { class: "acc-more" },
              h("summary", {}, "⋯ خيارات وتفاصيل"),
              h("div", { class: "acc-more-body" },
                h("div", { class: "row", style: "gap:6px;flex-wrap:wrap" },
                  c.layer === "browser" && !isReady && h("button", {
                    class: "btn-sm",
                    onclick: act(async () => {
                      await api(`workforce/connections/${encodeURIComponent(c.id)}/login/complete`, {});
                      toast(`تم تعليم ${c.nameAr} كجاهز ✅`);
                      await loadTab();
                    }),
                  }, "✅ تم الدخول"),
                  c.layer === "browser" && !c.isLegacyShared && c.runtimeState === "running" && h("button", {
                    class: "btn-sm",
                    onclick: act(async () => {
                      await api(`workforce/accounts/${encodeURIComponent(c.id)}/runtime/stop`, {});
                      toast(`تم إيقاف ${c.nameAr} (الجلسة محفوظة)`);
                      await loadTab();
                    }),
                  }, "⏹️ إيقاف المتصفح"),
                  isUsable && h("button", {
                    class: "btn-sm",
                    onclick: act(async () => {
                      verifyBox.textContent = "⏳ جاري الاختبار…";
                      try {
                        const r = await api(`workforce/connections/${encodeURIComponent(c.id)}/verify`, {});
                        verifyBox.textContent = r.ok ? `✅ OK (${r.job?.durationMs ?? 0}ms)` : `⚠️ ${r.job?.stderrExcerpt || r.note || "غير جاهز"}`;
                        if (r.ok) toast(`✅ ${c.nameAr} شغال!`);
                        else toast(`⚠️ ${c.nameAr}: ${(r.job?.stderrExcerpt || r.note || "محتاج تسجيل دخول").slice(0, 120)}`);
                        await loadTab();
                      } catch (err) {
                        const msg = err.data?.error || err.message || "تعذر الاختبار";
                        verifyBox.textContent = `⚠️ ${msg}`;
                        toast(`⚠️ ${msg}`);
                      }
                    }),
                  }, "🧪 اختبار"),
                  h("button", { class: "btn-sm", onclick: () => openEditAccountForm(c) }, "⚙️ صلاحيات"),
                  !c.isDefault && h("button", {
                    class: "btn-sm bad",
                    onclick: () => confirm(`حذف الحساب "${c.nameAr}"؟`) && act(async () => {
                      const del = await api(`workforce/accounts/${encodeURIComponent(c.id)}/delete`, {});
                      if (!del.deleted) toast(`⚠️ ${del.error || "تعذر الحذف"}`);
                      else { toast("تم الحذف"); await loadTab(); }
                    })(),
                  }, "🗑️ حذف")),
                verifyBox,
                h("div", { dir: "ltr", style: "font-size:11px;opacity:.85" },
                  [
                    `id: ${c.id}`,
                    c.installedVersion,
                    c.layer === "browser" ? (c.isLegacyShared ? "Legacy Shared" : "Isolated Profile") : "",
                    c.profileDir && !c.isLegacyShared ? `dir: ${c.profileDir}` : "",
                    c.authHomeDir && c.layer === "cli" ? `HOME: ${c.authHomeDir}` : "",
                    c.businessIds?.length ? `biz: ${c.businessIds.join("/")}` : "",
                  ].filter(Boolean).join(" · ")))));
        };

        const cliGroup = conns.filter((c) => c.layer === "cli" && c.state !== "UNSUPPORTED");
        const unsupportedCliGroup = conns.filter((c) => c.layer === "cli" && c.state === "UNSUPPORTED");
        const browserGroup = conns.filter((c) => c.layer === "browser");
        const desktopOauthGroup = conns.filter((c) => c.layer === "desktop" || c.layer === "oauth");
        const pendingBrowserLogins = browserGroup.filter((c) => c.isEnabled !== false && c.state === "NEEDS_LOGIN" && !c.isLegacyShared);
        const totalReady = conns.filter((c) => c.state === "AUTHENTICATED" || c.state === "EXECUTION_VERIFIED").length;
        const totalNeedsLogin = conns.filter((c) => c.isEnabled !== false && c.state === "NEEDS_LOGIN").length;

        body.replaceChildren(
          h("div", { class: "panel", style: "margin-bottom:14px" },
            h("div", { class: "hub-hero" },
              h("h3", { style: "margin:0;color:var(--ink)" }, "🔑 حساباتك واشتراكاتك"),
              h("div", { class: "hub-summary" },
                h("span", { class: "hub-stat ok" }, `✅ ${totalReady} جاهز`),
                totalNeedsLogin > 0 && h("span", { class: "hub-stat warn" }, `⏳ ${totalNeedsLogin} محتاج دخول`)),
              h("span", { class: "space" }),
              pendingBrowserLogins.length > 0 && h("button", {
                class: "main",
                style: "min-height:44px;font-weight:700",
                onclick: act(() => launchBrowserAccount(pendingBrowserLogins[0], pendingBrowserLogins)),
              }, `🚀 سجّل ${pendingBrowserLogins.length} حسابات متصفح بالتتابع`),
              h("button", { onclick: openAddAccountForm }, "+ إضافة حساب")),
            h("details", { class: "hub-adv" },
              h("summary", {}, "⚙️ إعدادات متقدمة ومراقبة السيرفر"),
              h("div", { class: "hub-adv-body" },
                h("span", { class: `chip ${wc.connected ? "ok" : "hot"}`, dir: "ltr" }, wc.connected ? "🟢 worker-cli متصل" : "🔴 worker-cli غير متصل"),
                h("span", { class: "chip", dir: "ltr" }, `Browser Pool: ${bp.activeDynamicRuntimes ?? 0}/${bp.maxDynamicRuntimes ?? 2}`),
                adm.pressure && h("span", { class: "chip", dir: "ltr" }, `RAM: ${adm.pressure.ramUsedPct}% · Load: ${adm.pressure.cpuLoad1m}/${adm.pressure.cpuCount}`),
                modeSel,
                h("button", {
                  class: "btn-sm",
                  onclick: act(async () => {
                    toast("جاري فحص كل الحسابات المربوطة…");
                    const r = await api("workforce/connections/verify-all", {});
                    toast(`تم فحص ${r.verifiedCount || 0} حسابات بنجاح ✅`);
                    await loadTab();
                  }),
                }, "⚡ فحص الكل")))),
          formModalHost,
          loginModalHost,
          h("h3", { style: "margin:10px 0 8px" }, `🌐 حسابات المتصفح (${browserGroup.filter((c) => c.state === "AUTHENTICATED").length}/${browserGroup.length} جاهز)`),
          h("div", { class: "acc-grid" }, browserGroup.map(renderCard)),
          h("h3", { style: "margin:18px 0 8px" }, `⚡ حسابات الـ CLI والاشتراكات (${cliGroup.filter((c) => c.state === "AUTHENTICATED" || c.state === "EXECUTION_VERIFIED").length}/${cliGroup.length} متصل)`),
          h("div", { class: "acc-grid" }, cliGroup.map(renderCard)),
          h("h3", { style: "margin:18px 0 8px" }, "🖥️ التخزين وسطح المكتب"),
          h("div", { class: "acc-grid" }, [...desktopOauthGroup, ...unsupportedCliGroup].map(renderCard)));
      } else if (wfTab === "employees") {
        const { employees = [], templates = [] } = await api("workforce/employees");
        const tplSel = h("select", { style: "width:auto" }, ...templates.map((t) => h("option", { value: t.id }, `${t.avatar} ${t.jobTitleAr} (${t.departmentId})`)));
        const nameIn = h("input", { placeholder: "اسم الموظف الجديد (مثال: كاتب محتوى CUT)", required: true });
        body.replaceChildren(
          h("form", {
            class: "panel row",
            style: "gap:8px;flex-wrap:wrap",
            onsubmit: act(async (e) => {
              e.preventDefault();
              await api("workforce/employees", { templateId: tplSel.value, displayName: nameIn.value, displayNameAr: nameIn.value });
              nameIn.value = "";
              toast("تم إضافة الموظف بنجاح ✅");
              await loadTab();
            }),
          }, tplSel, nameIn, h("button", { class: "main" }, "+ إضافة موظف من قالب")),
          h("div", { style: "display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:10px" },
            employees.map((e) =>
              h("div", { class: "panel", style: "margin:0" },
                h("div", { class: "row", style: "gap:6px" },
                  h("strong", {}, `${e.avatar} ${e.displayNameAr}`),
                  h("span", { class: `tag ${e.availability === "paused" ? "off" : e.status === "working" ? "running" : e.status === "blocked" ? "error" : "done"}` },
                    e.availability === "paused" ? "متوقف" : e.status),
                  h("span", { class: "space" }),
                  h("span", { class: "chip" }, e.departmentId)),
                h("div", { class: "hint", style: "margin-top:4px" }, `${e.jobTitle} · ميزانية: $${e.spentUsd.toFixed(3)} / $${e.budgetUsd}`),
                h("div", { class: "hint", style: "margin-top:4px" }, `مهام منجزة: ${e.metrics.tasksCompleted} · تعديلات: ${e.metrics.revisionsRequested} · تعافي: ${e.metrics.recoveries}`),
                e.currentResource && h("div", { class: "hint", dir: "ltr" }, `Resource: ${e.currentResource}`),
                e.currentBlocker && h("div", { class: "hint", style: "color:var(--bad)" }, `⚠️ ${e.currentBlocker}`),
                e.lastCompletedSummary && h("div", { class: "hint" }, `آخر إنجاز: ${e.lastCompletedSummary}`),
                h("div", { class: "row", style: "gap:6px;margin-top:8px;flex-wrap:wrap" },
                  e.availability === "paused"
                    ? h("button", { class: "main", onclick: act(async () => { await api(`workforce/employees/${e.id}/resume`, {}); await loadTab(); }) }, "▶ تشغيل")
                    : h("button", { onclick: act(async () => { await api(`workforce/employees/${e.id}/pause`, {}); await loadTab(); }) }, "⏸ إيقاف مؤقت"),
                  h("button", {
                    onclick: act(async () => {
                      const msg = prompt(`محادثة مباشرة مع ${e.displayNameAr}:`);
                      if (!msg) return;
                      toast(`${e.displayNameAr} يفكر ويرد الآن…`);
                      const r = await api(`workforce/employees/${e.id}/chat`, { message: msg, businessId: S?.chat?.businessId || "default", projectId: S?.chat?.projectId || "general" });
                      alert(`${e.avatar} ${e.displayNameAr} (${r.modelUsed || "AI"}):\n\n${r.reply}`);
                    }),
                  }, "💬 محادثة AI"))))));
      } else if (wfTab === "departments") {
        const { summary } = await api("workforce/departments");
        body.replaceChildren(
          h("div", { style: "display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:10px" },
            (summary?.departments || []).map((d) =>
              h("div", { class: "panel", style: "margin:0" },
                h("h3", { style: "margin:0 0 6px" }, `${d.icon} ${d.nameAr}`),
                h("p", { class: "hint" }, d.description),
                h("div", { class: "row", style: "gap:6px" },
                  h("span", { class: "chip" }, `👥 ${d.employeeCount} موظفين`),
                  h("span", { class: "chip ok" }, `⚡ ${d.workingCount} شغال`),
                  d.blockedCount > 0 && h("span", { class: "chip" }, `🟡 ${d.blockedCount} متوقف`))))));
      } else if (wfTab === "channels") {
        const [{ channels = [] }, { messages = [] }] = await Promise.all([
          api("workforce/channels"),
          api(`workforce/messages?channelId=${encodeURIComponent(wfChannelId)}&limit=80`),
        ]);
        const msgIn = h("input", { placeholder: "اكتب إعلان أو توجيه من المالك في القناة…", required: true });
        body.replaceChildren(
          h("div", { class: "row", style: "gap:6px;flex-wrap:wrap;margin-bottom:10px" },
            channels.map((c) => h("button", { class: wfChannelId === c.id ? "main" : "", onclick: () => { wfChannelId = c.id; loadTab(); } }, c.nameAr))),
          h("form", {
            class: "panel row",
            style: "gap:8px;flex-wrap:nowrap",
            onsubmit: act(async (e) => {
              e.preventDefault();
              await api("workforce/messages", { channelId: wfChannelId, messageType: "announcement", fromEmployeeId: "owner", body: msgIn.value });
              msgIn.value = "";
              await loadTab();
            }, "تم النشر في القناة"),
          }, msgIn, h("button", { class: "main" }, "إرسال")),
          h("div", { class: "panel" },
            messages.length
              ? h("ul", { class: "list" }, messages.map((m) =>
                  h("li", { class: "item" },
                    h("div", { class: "row", style: "gap:6px" },
                      h("strong", {}, m.fromEmployeeId),
                      m.toEmployeeId && h("span", { class: "hint", style: "margin:0" }, `→ ${m.toEmployeeId}`),
                      h("span", { class: "chip prov" }, m.messageType),
                      m.assetIds?.length > 0 && h("span", { class: "chip ok" }, `📎 ${m.assetIds.length}`),
                      h("span", { class: "space" }),
                      h("span", { class: "hint", style: "margin:0" }, when(m.createdAt))),
                    h("div", { style: "margin-top:4px" }, m.body))))
              : h("p", { class: "hint" }, "مفيش رسائل في القناة دي لسه.")));
      } else if (wfTab === "resources") {
        const [{ connectors = [] }, workersSnap] = await Promise.all([
          api("workforce/resources"),
          api("workforce/workers").catch(() => ({ layer1CliWorkers: [], layer2BrowserProfiles: [], layer3VirtualDesktop: null })),
        ]);
        const stCls = (st) => st === "READY" ? "done" : st === "UNSUPPORTED" ? "error" : "waiting";
        const vd = workersSnap.layer3VirtualDesktop;
        body.replaceChildren(
          h("div", { class: "panel" },
            h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" },
              h("h3", { style: "margin:0" }, "⚡ بنية العمال الثلاثية على الـ VPS (Zero-API Workers)"),
              h("span", { class: "space" }),
              h("button", { class: "main", onclick: () => { location.hash = "#browser"; } }, "🖥️ فتح المتصفح (noVNC Takeover)")),
            h("h4", { style: "margin:10px 0 6px" }, `Layer 1 — Native CLI Workers (8-State Audit: ${(workersSnap.nativeCliWorkers || []).filter((c) => c.state === "EXECUTION_VERIFIED" || c.state === "AUTHENTICATED").length}/${(workersSnap.nativeCliWorkers || []).length} جاهز)`),
            h("div", { class: "row", style: "gap:6px;flex-wrap:wrap" },
              (workersSnap.nativeCliWorkers || workersSnap.layer1CliWorkers || []).map((c) =>
                h("span", {
                  class: `chip ${c.state === "EXECUTION_VERIFIED" ? "ok" : c.state === "AUTHENTICATED" ? "prov" : ""}`,
                  dir: "ltr",
                  title: c.signInGuidance || c.note || "",
                }, `${c.state === "EXECUTION_VERIFIED" ? "✅" : c.state === "AUTHENTICATED" ? "🔑" : c.state === "NEEDS_LOGIN" ? "🟡" : "⚪"} ${c.id}: ${c.state || (c.installed ? "INSTALLED" : "NOT_INSTALLED")}${c.version ? ` (${c.version})` : ""}`))),
            workersSnap.admission && h("div", { class: "hint", style: "margin-top:6px", dir: "ltr" },
              `Admission (${workersSnap.admission.pressure.level}): CLI ${workersSnap.admission.activeUsage.cliJobs}/${workersSnap.admission.effectiveLimits.maxConcurrentCliJobs} · Browser ${workersSnap.admission.activeUsage.browserTasks}/${workersSnap.admission.effectiveLimits.maxActiveBrowserTasks} · Desktop ${workersSnap.admission.activeUsage.interactiveDesktops}/${workersSnap.admission.effectiveLimits.maxInteractiveDesktops} · Free RAM ${workersSnap.admission.pressure.freeRamMb} MB`),
            h("h4", { style: "margin:12px 0 6px" }, `Layer 2 — Shared Browser Profiles (${(workersSnap.layer2BrowserProfiles || []).length})`),
            h("div", { class: "row", style: "gap:6px;flex-wrap:wrap" },
              (workersSnap.layer2BrowserProfiles || []).map((p) =>
                h("span", { class: `chip ${p.lockedByTaskId ? "hot" : p.authStatus === "ready" ? "ok" : ""}`, dir: "ltr" },
                  `${p.lockedByTaskId ? "🔒" : p.authStatus === "ready" ? "🟢" : "🟡"} ${p.id} (${p.accountHint || p.service}) · uses:${p.usageCount}`))),
            vd && h("div", { class: "row", style: "gap:8px;margin-top:12px;flex-wrap:wrap" },
              h("span", { class: "chip", dir: "ltr" }, `Layer 3 Virtual Desktop: ${vd.status} · Free RAM: ${vd.freeRamMb} MB`),
              vd.status !== "running"
                ? h("button", { onclick: act(async () => { await api("workforce/workers/desktop/start", { app: "antigravity" }); await loadTab(); }) }, "▶ تشغيل Layer 3 IDE")
                : h("button", { class: "quiet bad", onclick: act(async () => { await api("workforce/workers/desktop/stop", {}); await loadTab(); }) }, "⏹ إيقاف Layer 3"))),
          h("div", { class: "panel" },
            h("h3", { style: "margin-top:0" }, `تدقيق الموارد والموصلات (${connectors.length})`),
            h("p", { class: "hint" }, "تقييم حقيقي لحالة كل موصل بدون ادعاء جاهزية مزيفة وبدون استهلاك رصيد مدفوع بدون تفويض."),
            h("ul", { class: "list" }, connectors.map((c) =>
              h("li", { class: "item" },
                h("div", { class: "row", style: "gap:6px;flex-wrap:wrap" },
                  h("strong", {}, c.nameAr),
                  h("span", { class: `tag ${stCls(c.status)}`, dir: "ltr" }, c.status),
                  h("span", { class: "chip", dir: "ltr" }, c.estimatedCostTier),
                  h("span", { class: "space" }),
                  h("span", { class: "hint", dir: "ltr", style: "margin:0" }, c.capabilities.join(", "))),
                h("div", { class: "hint", style: "margin-top:4px" }, c.details),
                c.actionRequired && h("div", { class: "hint", style: "color:var(--warn);margin-top:2px" }, `💡 ${c.actionRequired}`))))));
      } else if (wfTab === "customers") {
        const { threads = [], pendingDrafts = [] } = await api("customers/threads");
        const cName = h("input", { placeholder: "اسم العميل (اختبار معزول)", required: true });
        const cMsg = h("input", { placeholder: "رسالة العميل الواردة (تُعامل كبيانات خارجية غير موثوقة)…", required: true });
        body.replaceChildren(
          h("div", { class: "panel" },
            h("h3", { style: "margin-top:0" }, "📥 صندوق العملاء المعزول (Draft-Only Outbound)"),
            h("p", { class: "hint" }, "العملاء الخارجيون معزولون تماماً عن أدوات المالك وذاكرة الشركات الأخرى — كل الردود تُحفظ كمسودات (Drafts) للموافقة قبل الإرسال."),
            h("form", {
              class: "row",
              style: "gap:8px;flex-wrap:nowrap",
              onsubmit: act(async (e) => {
                e.preventDefault();
                await api("customers/inbound", { businessId: S?.chat?.businessId || "default", channel: "whatsapp", customerExternalId: `sim_${Date.now()}`, customerName: cName.value, body: cMsg.value });
                cName.value = ""; cMsg.value = "";
                toast("تم تسجيل رسالة العميل وإنشاء مسودة رد للمراجعة ✅");
                await loadTab();
              }),
            }, cName, cMsg, h("button", { class: "main" }, "+ محاكاة رسالة عميل"))),
          h("div", { class: "panel" },
            h("h3", { style: "margin-top:0" }, `محادثات العملاء (${threads.length}) · مسودات بانتظار الموافقة: ${pendingDrafts.length}`),
            threads.length
              ? h("ul", { class: "list" }, threads.map((t) =>
                  h("li", { class: "item" },
                    h("div", { class: "row", style: "gap:6px;flex-wrap:wrap" },
                      h("strong", {}, `👤 ${t.customerName}`),
                      h("span", { class: "chip prov" }, t.channel),
                      h("span", { class: `tag ${t.status === "delivered" ? "done" : "waiting"}` }, t.status),
                      t.humanTakeover && h("span", { class: "chip hot" }, "✋ تحكم بشري"),
                      h("span", { class: "space" }),
                      h("button", { onclick: act(async () => { await api(`customers/threads/${t.id}/escalate`, { autoExecute: true }); toast("تم إنشاء مهمة داخلية للفريق ✅"); await loadTab(); }) }, "🚀 تحويل لفريق العمل"),
                      h("button", { onclick: act(async () => { await api(`customers/threads/${t.id}/takeover`, { active: !t.humanTakeover }); await loadTab(); }) }, t.humanTakeover ? "إرجاع للوكيل" : "✋ استلام يدوي")),
                    h("div", { class: "hint", style: "margin-top:4px" }, t.lastMessagePreview))))
              : h("p", { class: "hint" }, "مفيش رسائل عملاء حالياً.")));
      } else if (wfTab === "approvals") {
        const { drafts = [] } = await api("customers/drafts");
        const ownerApprovals = S?.approvals || [];
        body.replaceChildren(
          h("div", { class: "panel" },
            h("h3", { style: "margin-top:0" }, `موافقات المالك المعلقة (${ownerApprovals.length})`),
            ownerApprovals.length
              ? h("ul", { class: "list" }, ownerApprovals.map((a) => h("li", { class: "item row" }, h("span", {}, a.summary), h("span", { class: "space" }),
                  h("button", { class: "main", onclick: act(() => api(`approvals/${a.token}`, { approved: true }), "تمت الموافقة") }, "موافق"),
                  h("button", { onclick: act(() => api(`approvals/${a.token}`, { approved: false }), "اترفض") }, "ارفض"))))
              : h("p", { class: "hint" }, "مفيش موافقات معلقة.")),
          h("div", { class: "panel" },
            h("h3", { style: "margin-top:0" }, `مسودات ردود العملاء بانتظار الاعتماد (${drafts.length})`),
            drafts.length
              ? h("ul", { class: "list" }, drafts.map((d) => h("li", { class: "item" },
                  h("div", {}, d.body),
                  h("div", { class: "row", style: "gap:6px;margin-top:6px" },
                    h("button", { class: "main", onclick: act(async () => { await api(`customers/drafts/${d.id}/approve`, {}); await loadTab(); }, "تم اعتماد المسودة (Draft-Only)") }, "✅ اعتماد المسودة"),
                    h("button", { class: "quiet bad", onclick: act(async () => { await api(`customers/drafts/${d.id}/reject`, {}); await loadTab(); }, "تم رفض المسودة") }, "رفض")))))
              : h("p", { class: "hint" }, "مفيش مسودات ردود عملاء معلقة.")));
      }
    } catch (err) {
      body.replaceChildren(h("p", { class: "hint", style: "color:var(--bad)" }, `خطأ: ${err.message}`));
    }
  };

  renderTabBar();
  root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "مركز قيادة القوى العاملة (AI Workforce)"), tabBar, body));
  loadTab();
}

const AUTH_AR = { google_sso: "Google SSO", email_otp: "Email + OTP", email_password: "Email + Pass" };
function accountsView(root) {
  root.className = "view";
  if (root.dataset.view === "accounts" && root.firstChild) return;
  root.dataset.view = "accounts";
  const box = h("div", { id: "vault-box" }, h("p", { class: "hint" }, "بيحمّل مكتبة الحسابات والإيميلات…"));

  const renderInboxMessages = (container, msgs) => {
    if (!msgs.length) {
      container.textContent = "مفيش رسائل حديثة في البريد الوارد.";
      return;
    }
    container.replaceChildren(
      ...msgs.map((m) =>
        h("div", { style: "margin-top:6px;padding:8px 10px;background:var(--soft);border-radius:8px;border:1px solid var(--line)" },
          h("div", { class: "row", style: "gap:6px" },
            h("strong", {}, m.subject || "(بدون عنوان)"),
            h("span", { class: "space" }),
            h("span", { class: "hint", dir: "ltr", style: "margin:0" }, m.from || "")),
          m.otpCodes?.length > 0 && h("div", { style: "margin-top:5px" },
            "🔑 كود OTP: ",
            ...m.otpCodes.map((c) => h("code", { style: "font-size:15px;font-weight:700;margin-inline:4px;padding:2px 6px;background:var(--bg);border-radius:4px;cursor:pointer", title: "اضغط للنسخ", onclick: () => { navigator.clipboard?.writeText(c); toast(`تم نسخ الكود: ${c}`); } }, c))),
          m.verifyLinks?.length > 0 && h("div", { style: "margin-top:4px" }, h("a", { href: m.verifyLinks[0], target: "_blank", rel: "noopener" }, "🔗 فتح رابط التفعيل")),
          !m.otpCodes?.length && !m.verifyLinks?.length && m.text && h("div", { class: "hint", style: "margin-top:4px" }, m.text.slice(0, 140))),
      ),
    );
  };

  let accQuery = "";
  const draw = ({ mailboxes = [], accounts = [] }) => {
    const gmails = mailboxes.filter((m) => m.provider === "owner");
    const temps = mailboxes.filter((m) => m.provider !== "owner");
    const fullCount = gmails.filter((m) => m.chromeVerified && m.imapVerified).length;
    const chromeCount = gmails.filter((m) => m.chromeVerified).length;
    const imapCount = gmails.filter((m) => m.imapVerified).length;

    const ownerEmail = h("input", { id: "v-owner-email", type: "email", dir: "ltr", placeholder: "my.account@gmail.com", required: true });
    const ownerAppPass = h("input", { id: "v-owner-apppass", type: "password", dir: "ltr", autocomplete: "off", placeholder: "App Password (16 حرف — اختياري للـ OTP التلقائي)" });
    const ownerNotes = h("input", { id: "v-owner-notes", placeholder: "ملاحظة / مشروع (اختياري)" });
    const bulkBox = h("textarea", { rows: 4, dir: "ltr", placeholder: "account1@gmail.com\naccount2@gmail.com:abcd efgh ijkl mnop\naccount3@gmail.com" });
    const tempProv = h("select", { style: "width:auto" },
      h("option", { value: "" }, "مزود تلقائي"),
      h("option", { value: "mail.tm" }, "mail.tm"),
      h("option", { value: "maildrop" }, "maildrop"),
      h("option", { value: "guerrillamail" }, "guerrillamail"),
      h("option", { value: "tempmail.lol" }, "tempmail.lol"));

    const accDomain = h("input", { dir: "ltr", placeholder: "domain.com (مثال: muse.ai)", required: true });
    const accEmail = h("input", { dir: "ltr", type: "email", placeholder: "email@gmail.com" });
    const accPass = h("input", { dir: "ltr", type: "password", autocomplete: "off", placeholder: "كلمة السر (اختياري)" });
    const accMethod = h("select", { style: "width:auto" },
      h("option", { value: "google_sso" }, "Google SSO"),
      h("option", { value: "email_otp" }, "Email + OTP"),
      h("option", { value: "email_password" }, "Email + Pass"));
    const accSearch = h("input", { placeholder: "ابحث في حسابات المواقع…", value: accQuery, style: "max-width:240px", oninput: (e) => { accQuery = e.target.value; draw({ mailboxes, accounts }); } });

    const filteredAccounts = accQuery.trim()
      ? accounts.filter((a) => `${a.domain} ${a.email} ${a.notes}`.toLowerCase().includes(accQuery.trim().toLowerCase()))
      : accounts;

    box.replaceChildren(
      // --- Summary Health Bar ---
      h("div", { class: "panel" },
        h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" },
          h("span", { class: "chip" }, `📧 حسابات Gmail: ${gmails.length}`),
          h("span", { class: `chip ${fullCount > 0 ? "ok" : ""}` }, `⭐ جاهز بالكامل (Chrome + OTP): ${fullCount}`),
          h("span", { class: `chip ${chromeCount > 0 ? "ok" : ""}` }, `🌐 Chrome مفتوح: ${chromeCount}`),
          h("span", { class: `chip ${imapCount > 0 ? "ok" : ""}` }, `⚡ OTP تلقائي (IMAP): ${imapCount}`),
          h("span", { class: "space" }),
          gmails.some((g) => g.hasAppPassword) && h("button", {
            onclick: act(async () => {
              toast("بيفحص اتصال كل حسابات Gmail (IMAP)…");
              const r = await api("vault/verify-all", {});
              const okN = (r.results || []).filter((x) => x.ok).length;
              toast(`اكتمل الفحص: ${okN}/${(r.results || []).length} شغال`);
              draw(await api("vault"));
            }),
          }, "🔄 فحص كل الـ Gmail (IMAP)")),
        h("p", { class: "hint", style: "margin-bottom:0" },
          "لأقوى أداء بدون تعطيل: (1) سجّل دخول حسابات Gmail في متصفح Chrome عشان «Continue with Google» يشتغل بضغطة واحدة، و(2) أضف ",
          h("a", { href: "https://myaccount.google.com/apppasswords", target: "_blank", rel: "noopener" }, "Google App Password (16 حرف)"),
          " عشان الوكيل يقرأ أكواد الـ OTP من Gmail في الخلفية في أقل من ثانية.")),

      // --- Panel 1: Gmail Pool ---
      h("div", { class: "panel" },
        h("div", { class: "row" },
          h("h3", { style: "margin:0" }, `مكتبة حسابات Gmail الحقيقية (${gmails.length})`),
          h("span", { class: "space" }),
          h("a", { href: "https://myaccount.google.com/apppasswords", target: "_blank", rel: "noopener", class: "hint", style: "margin:0" }, "🔑 إنشاء App Password من جوجل ↗")),
        h("form", {
          style: "display:grid;grid-template-columns:1.2fr 1.2fr 1fr auto;gap:8px;margin:12px 0 8px",
          onsubmit: act(async (e) => {
            e.preventDefault();
            const r = await api("vault/mailbox", {
              ownerEmail: ownerEmail.value,
              appPassword: ownerAppPass.value,
              notes: ownerNotes.value || "Owner Gmail",
            });
            ownerEmail.value = "";
            ownerAppPass.value = "";
            ownerNotes.value = "";
            if (r.imapCheck) {
              toast(r.imapCheck.ok ? `تمت الإضافة والتحقق ✅ (${r.imapCheck.inboxCount ?? 0} رسالة في INBOX)` : `اتضاف الجيميل لكن فشل IMAP: ${r.imapCheck.error}`);
            } else {
              toast("اتضاف حساب Gmail — اضغط «افتح في المتصفح» لتسجيل الدخول");
            }
            draw(await api("vault"));
          }),
        }, ownerEmail, ownerAppPass, ownerNotes, h("button", { class: "main" }, "+ إضافة Gmail")),
        h("details", { style: "margin-bottom:12px" },
          h("summary", { class: "hint", style: "cursor:pointer" }, "+ إضافة عدة حسابات Gmail دفعة واحدة (سطر لكل حساب، أو email:appPassword)"),
          h("form", {
            style: "margin-top:8px",
            onsubmit: act(async (e) => {
              e.preventDefault();
              const r = await api("vault/mailbox", { bulkOwnerEmails: bulkBox.value });
              bulkBox.value = "";
              toast(`تمت إضافة ${r.count || 0} حساب Gmail`);
              draw(await api("vault"));
            }),
          }, bulkBox, h("div", { class: "row", style: "margin-top:6px" }, h("button", { class: "main" }, "حفظ القائمة")))),
        gmails.length
          ? h("ul", { class: "list" }, gmails.map((mb) => {
              const inboxBox = h("div", { class: "hint", style: "margin-top:6px" });
              const editPassWrap = h("div", { style: "display:none;margin-top:8px;padding:8px;background:var(--soft);border-radius:8px" });
              const passInput = h("input", { type: "password", dir: "ltr", autocomplete: "off", placeholder: "الصق الـ 16 حرف من Google App Passwords" });
              editPassWrap.append(
                h("form", {
                  class: "row",
                  style: "flex-wrap:nowrap;gap:6px",
                  onsubmit: act(async (e) => {
                    e.preventDefault();
                    const r = await api(`vault/mailbox/${mb.id}/update`, { appPassword: passInput.value });
                    passInput.value = "";
                    editPassWrap.style.display = "none";
                    if (r.imapCheck) {
                      toast(r.imapCheck.ok ? `IMAP شغال ✅ (${r.imapCheck.latencyMs}ms · ${r.imapCheck.inboxCount ?? 0} رسالة)` : `فشل الاتصال: ${r.imapCheck.error}`);
                    }
                    draw(await api("vault"));
                  }),
                }, passInput, h("button", { class: "main" }, "حفظ + اختبار IMAP"), h("button", { type: "button", class: "quiet", onclick: () => { editPassWrap.style.display = "none"; } }, "إلغاء")));

              const chromeBadge = mb.chromeVerified
                ? h("span", { class: "tag done", title: "الحساب مفتوح ومسجل دخول داخل Chrome" }, `🟢 Chrome مفتوح${mb.authUserIndex >= 0 ? ` (u/${mb.authUserIndex})` : ""}`)
                : h("span", { class: "tag off", title: "لم يتم التأكد من تسجيل الدخول في Chrome بعد" }, "⚪ Chrome غير مؤكد");
              const imapBadge = mb.imapVerified
                ? h("span", { class: "tag done", title: "قراءة أكواد OTP تلقائياً عبر IMAP شغالة" }, "⚡ OTP تلقائي (IMAP)")
                : mb.hasAppPassword
                  ? h("span", { class: "tag waiting", title: "App Password محفوظ لكن لم ينجح آخر فحص" }, "🟡 IMAP يحتاج فحص")
                  : h("span", { class: "tag off", title: "أضف App Password لقراءة الـ OTP تلقائياً بدون فتح المتصفح" }, "⚪ بدون App Password");

              return h("li", { class: "item" },
                h("div", { class: "row", style: "gap:6px;flex-wrap:wrap" },
                  h("span", { class: "t", dir: "ltr", style: "font-weight:700" }, mb.email),
                  mb.isPrimary && h("span", { class: "chip hot" }, "⭐ أساسي"),
                  chromeBadge,
                  imapBadge,
                  h("span", { class: "space" }),
                  !mb.isPrimary && h("button", {
                    class: "quiet",
                    onclick: act(async () => { await api(`vault/mailbox/${mb.id}/update`, { isPrimary: true }); draw(await api("vault")); }, "تم تعيينه كأساسي"),
                  }, "⭐ أساسي"),
                  h("button", {
                    class: "main",
                    onclick: act(async () => {
                      await api(`vault/mailbox/${mb.id}/open-chrome`, { mode: mb.chromeVerified ? "inbox" : "signin" });
                      toast(`اتفتح ${mb.email} في المتصفح — سجّل الدخول ودوس «خلصت، كمّل»`);
                      go("browser");
                    }),
                  }, mb.chromeVerified ? "🌐 فتح Gmail" : "🌐 افتح للتسجيل"),
                  h("button", {
                    onclick: async (e) => {
                      const b = e.currentTarget; b.disabled = true; inboxBox.textContent = "بيفحص جلسة Gmail داخل Chrome…";
                      try {
                        const r = await api(`vault/mailbox/${mb.id}/verify-chrome`, {});
                        toast(r.hint || (r.ok ? "متصل في Chrome ✅" : "غير مسجل دخول في Chrome"));
                        draw(await api("vault"));
                      } catch (err) { inboxBox.textContent = err.message; } finally { b.disabled = false; }
                    },
                  }, "✅ فحص Chrome"),
                  h("button", {
                    onclick: () => { editPassWrap.style.display = editPassWrap.style.display === "none" ? "block" : "none"; passInput.focus(); },
                  }, mb.hasAppPassword ? "🔑 تعديل App Pass" : "🔑 ربط App Pass"),
                  mb.hasAppPassword && h("button", {
                    onclick: async (e) => {
                      const b = e.currentTarget; b.disabled = true; inboxBox.textContent = "بيقرأ أحدث رسائل وأكواد OTP من Gmail (IMAP)…";
                      try {
                        const r = await api(`vault/mailbox/${mb.id}/inbox`, {});
                        if (r.error) inboxBox.textContent = `❌ ${r.error}`;
                        else renderInboxMessages(inboxBox, r.messages || []);
                      } catch (err) { inboxBox.textContent = `❌ ${err.message}`; } finally { b.disabled = false; }
                    },
                  }, "📨 فحص الـ OTP"),
                  h("button", { class: "quiet bad", onclick: act(async () => { if (!confirm(`تمسح ${mb.email}؟`)) return; await api(`vault/mailbox/${mb.id}/delete`, {}); draw(await api("vault")); }) }, "امسح")),
                h("div", { class: "hint", style: "margin-top:4px" },
                  `${mb.notes || "Owner Gmail"}${mb.lastVerifiedAt ? ` · آخر فحص: ${when(mb.lastVerifiedAt)}` : ""}`),
                mb.lastError && h("div", { class: "hint", style: "color:var(--bad);margin-top:4px" }, `⚠️ ${mb.lastError}`),
                editPassWrap,
                inboxBox);
            }))
          : h("p", { class: "hint" }, "مفيش حسابات Gmail مضافة لسه — أضف حساباتك فوق عشان الوكيل يستخدمها في Google SSO وقراءة الـ OTP تلقائياً.")),

      // --- Panel 2: Disposable Temp-Mail Pool ---
      h("div", { class: "panel" },
        h("div", { class: "row", style: "gap:8px" },
          h("h3", { style: "margin:0" }, `إيميلات الـ OTP المؤقتة (${temps.length})`),
          h("span", { class: "space" }),
          tempProv,
          h("button", {
            onclick: act(async () => {
              const r = await api("vault/mailbox", { ...(tempProv.value ? { provider: tempProv.value } : {}) });
              toast(`اتعمل إيميل: ${r.mailbox?.email}`);
              draw(await api("vault"));
            }),
          }, "+ إنشاء إيميل مؤقت (OTP)")),
        h("p", { class: "hint" }, "بتُستخدم تلقائيًا كبديل فوري لو عايز حسابات إضافية أو تجارب سريعة مع تبديل تلقائي بين المزودين."),
        temps.length
          ? h("ul", { class: "list" }, temps.map((mb) => {
              const inboxBox = h("div", { class: "hint", style: "margin-top:6px" });
              return h("li", { class: "item" },
                h("div", { class: "row" },
                  h("span", { class: "t", dir: "ltr" }, mb.email),
                  h("span", { class: "chip prov", dir: "ltr" }, mb.provider),
                  mb.businessId && mb.businessId !== "default" && h("span", { class: "chip" }, mb.businessId),
                  h("span", { class: "space" }),
                  h("button", { onclick: async (e) => {
                    const b = e.currentTarget; b.disabled = true; inboxBox.textContent = "بيفحص البريد الوارد…";
                    try {
                      const r = await api(`vault/mailbox/${mb.id}/inbox`, {});
                      renderInboxMessages(inboxBox, r.messages || []);
                    } catch (err) { inboxBox.textContent = err.message; } finally { b.disabled = false; }
                  } }, "فحص الـ OTP"),
                  h("button", { class: "quiet bad", onclick: act(async () => { if (!confirm(`تمسح ${mb.email}؟`)) return; await api(`vault/mailbox/${mb.id}/delete`, {}); draw(await api("vault")); }) }, "امسح")),
                mb.notes && h("div", { class: "hint" }, mb.notes),
                inboxBox);
            }))
          : h("p", { class: "hint" }, "مفيش إيميلات مؤقتة لسه.")),

      // --- Panel 3: Saved Site Accounts ---
      h("div", { class: "panel" },
        h("div", { class: "row", style: "gap:8px;margin-bottom:6px" },
          h("h3", { style: "margin:0" }, `مكتبة حسابات المواقع (${accounts.length})`),
          h("span", { class: "space" }),
          accSearch),
        h("p", { class: "hint" }, "أي موقع الوكيل بيسجّل فيه (بجوجل أو بإيميل + OTP) بيتحفظ هنا تلقائيًا، وتقدر تضيف حساباتك الجاهزة يدوياً."),
        h("details", { style: "margin-bottom:10px" },
          h("summary", { class: "hint", style: "cursor:pointer" }, "+ إضافة حساب موقع يدوياً"),
          h("form", {
            style: "display:grid;grid-template-columns:1fr 1fr 1fr auto auto;gap:8px;margin-top:8px",
            onsubmit: act(async (e) => {
              e.preventDefault();
              await api("vault/account", { domain: accDomain.value, email: accEmail.value, password: accPass.value, authMethod: accMethod.value });
              accDomain.value = accEmail.value = accPass.value = "";
              toast("اتحفظ حساب الموقع ✅");
              draw(await api("vault"));
            }),
          }, accDomain, accEmail, accPass, accMethod, h("button", { class: "main" }, "حفظ"))),
        filteredAccounts.length
          ? h("ul", { class: "list" }, filteredAccounts.map((acc) => {
              const passSlot = h("span", { class: "chip model", dir: "ltr" });
              return h("li", { class: "item" },
                h("div", { class: "row" },
                  h("span", { class: "t", dir: "ltr" }, acc.domain),
                  h("span", { class: "chip prov", dir: "ltr" }, AUTH_AR[acc.authMethod] || acc.authMethod),
                  acc.email && h("span", { class: "chip", dir: "ltr" }, acc.email),
                  h("span", { class: "space" }),
                  acc.hasPassword && h("button", { onclick: async () => { const r = await api(`vault/account/${acc.id}/reveal`, {}); passSlot.textContent = r.password || "(فارغ)"; } }, "إظهار الباسورد"),
                  h("button", { class: "quiet bad", onclick: act(async () => { if (!confirm(`تمسح حساب ${acc.domain}؟`)) return; await api(`vault/account/${acc.id}/delete`, {}); draw(await api("vault")); }) }, "امسح")),
                passSlot.textContent ? h("div", { style: "margin-top:6px" }, passSlot) : passSlot,
                h("div", { class: "hint" }, `آخر استخدام: ${when(acc.lastUsedAt)}${acc.notes ? ` · ${acc.notes}` : ""}`));
            }))
          : h("p", { class: "hint" }, accQuery ? "مفيش نتائج مطابقة للبحث." : "مفيش حسابات مواقع محفوظة لسه.")));
  };
  root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "الحسابات ومكتبة الإيميلات"), box));
  api("vault").then(draw).catch((e) => box.replaceChildren(h("p", {}, e.message)));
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
  const name = h("input", { id: "s1", value: s.ownerName }), budget = h("input", { id: "s3", dir: "ltr", type: "number", min: "0.1", max: "100", step: "0.1", value: s.dailyBudgetUsd });
  const mem = h("textarea", { id: "s4", rows: 10, value: m.text });
  root.replaceChildren(h("div", { class: "inner" }, h("h2", {}, "الإعدادات"),
    modelsPanel(),
    h("form", { class: "panel", onsubmit: act(async (e) => { e.preventDefault(); await api("settings", { ownerName: name.value, dailyBudgetUsd: budget.value }); }, "اتحفظ") },
      h("label", { for: "s1", style: "margin-top:0" }, "اسمك"), name, h("label", { for: "s3" }, "أقصى صرف في اليوم بالدولار"), budget, h("p", { class: "hint" }, "لما يوصل للحد بيقف لحد تاني يوم."), h("button", { class: "main" }, "احفظ")),
    h("div", { class: "panel" }, h("label", { for: "thinker", style: "margin-top:0" }, "الموديل اللي بيفكر"), thinkerPick(s),
      h("p", { class: "hint" }, "بيخطط قبل الشغل، ويصحح لو المنفذ علّق، ويراجع النتيجة قبل ما توصلك. الموديل اللي بتختاره في الشات هو اللي بينفذ."),
      s.lessons.length ? h("details", {}, h("summary", {}, `اللي اتعلمه من الشغل (${s.lessons.length})`), h("ul", {}, s.lessons.slice().reverse().map((l) => h("li", {}, l.text))), h("button", { class: "quiet bad", onclick: act(async () => { await api("settings", { forgetLessons: true }); document.getElementById("view").replaceChildren(); paint(); }, "اتمسح") }, "امسحهم")) : ""),
    h("div", { class: "panel" }, h("label", { class: "app", style: "border:0;margin:0;padding:0" }, h("input", { type: "checkbox", id: "auto", checked: s.autoApprove, onchange: act((e) => api("settings", { autoApprove: e.target.checked }), "اتحفظ") }), h("strong", {}, "موافقة تلقائية على كل حاجة")), h("p", { class: "hint" }, "الوكيل بينفذ أوامرك على طول من غير ما يسألك، وده يشمل الإرسال والنشر. شيل العلامة لو عايز يسألك الأول.")),
    key("k2", "COMPOSIO_API_KEY", "مفتاح Composio (لـGmail والكالندر)", "الوكيل بيعيد التشغيل بعد الحفظ. بعدها قوله في الشات: اربط Gmail."),
    h("form", { class: "panel", onsubmit: act(async (e) => { e.preventDefault(); await api("memory", { text: mem.value }); }, "اتحفظ") }, h("label", { for: "s4", style: "margin-top:0" }, "الميموري"), mem, h("p", { class: "hint" }, "ده اللي الوكيل فاكره عنك. عدّل أو امسح أي سطر."), h("button", { class: "main" }, "احفظ")),
    !noLogin && h("button", { class: "bad", onclick: async () => { await api("logout", {}); location.reload(); } }, "تسجيل خروج")));
}

async function refresh() {
  clearTimeout(timer);
  try {
    S = await api("state");
    // The list of models changed on the server: read it again and refill what shows it.
    if (MODELS && MODELS.version !== S.modelsVersion) { await loadModels().catch(() => {}); const to = document.getElementById("to"); if (to) fillReply(to); }
    paint();
  } catch (e) { if (e.message === "signed out") return; }
  const quick = S && (S.chat.busy || S.tasks.some((t) => t.status === "running"));
  timer = setTimeout(refresh, document.hidden ? 15000 : quick ? 1500 : 4000);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && S) refresh(); });
async function start() {
  const me = await fetch("/api/me").then((r) => r.json());
  document.title = me.name;
  noLogin = me.open === true;
  if (!me.signedIn) return gate(me.setup);
  frame();
  connectLiveStream();
  refresh();
}
start().catch(() => { $app.replaceChildren(h("p", { class: "boot" }, "السيرفر مش بيرد. حدّث الصفحة بعد لحظات.")); });
