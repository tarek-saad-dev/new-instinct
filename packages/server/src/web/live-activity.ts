/**
 * Real-Time Execution Activity Tracker & SSE Event Hub for Instinct Dashboard UX.
 *
 * Replaces the opaque "بيكتب…" indicator with a live, step-by-step execution timeline
 * showing exactly what Instinct is doing right now, every model/provider/fallback chosen,
 * every decision & tool action, Vision vs DOM-First mode, and exact duration (ms / TTFT)
 * per step — streamed in real time via SSE (`/api/live/stream`) and saved onto completed replies.
 */
import { randomBytes } from "node:crypto";
import type http from "node:http";

export type LiveStepKind = "classify" | "hot_path" | "llm" | "tool" | "brain" | "guard" | "error";
export type LiveStepStatus = "running" | "done" | "error";

export interface LiveStep {
  id: string;
  seq: number;
  kind: LiveStepKind;
  status: LiveStepStatus;
  title: string;
  detail?: string;
  model?: string;
  provider?: string;
  transport?: string;
  decision?: string;
  fallbackReason?: string;
  visionMode?: "dom_only" | "vision" | "text_only";
  toolsScoped?: string;
  usageRole?: string;
  ttftMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  startedAt: number;
  durationMs?: number;
}

export interface ModelResourceStat {
  key: string;
  provider: string;
  model: string;
  calls: number;
  sharePct: number;
  totalMs: number;
  timePct: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  /** Breakdown of what this model was used for (e.g. {"تحليل بصري": 6, "قرار سريع": 3}). */
  roles: Record<string, number>;
}

export interface LiveResourcesSummary {
  totalSteps: number;
  llmCalls: number;
  toolCalls: number;
  visionCalls: number;
  domOnlyCalls: number;
  browserActions: number;
  fallbacks: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  models: ModelResourceStat[];
}

export interface LiveRun {
  runId: string;
  conversationKey: string;
  status: "running" | "done" | "failed" | "stopped" | "waiting";
  currentPhase: string;
  level?: string;
  hotPath?: boolean;
  startedAt: number;
  finishedAt?: number;
  totalMs?: number;
  resources: LiveResourcesSummary;
  steps: LiveStep[];
}

const TOOL_LABELS_AR: Record<string, { doing: string; done: string }> = {
  browser_open: { doing: "بيفتح موقع في المتصفح", done: "فتح موقع في المتصفح" },
  browser_read: { doing: "بيقرأ محتوى الصفحة", done: "قرأ محتوى الصفحة" },
  browser_click: { doing: "بيضغط على عنصر في الصفحة", done: "ضغط على عنصر" },
  browser_fill: { doing: "بيكتب في حقل بالصفحة", done: "كتب في حقل" },
  browser_key: { doing: "بيضغط مفتاح في المتصفح", done: "ضغط مفتاح" },
  browser_dialog: { doing: "بيتعامل مع نافذة منبثقة", done: "تعامل مع نافذة" },
  computer: { doing: "بينفذ خطوة على الشاشة", done: "نفّذ خطوة على الشاشة" },
  computer_batch: { doing: "بينفذ مجموعة خطوات سريعة", done: "نفّذ مجموعة خطوات" },
  bash: { doing: "بيشغّل أمر في التيرمينال", done: "شغّل أمر تيرمينال" },
  read: { doing: "بيقرأ ملف", done: "قرأ ملف" },
  write: { doing: "بيكتب ملف", done: "كتب ملف" },
  edit: { doing: "بيعدّل ملف", done: "عدّل ملف" },
  web_search: { doing: "بيبحث على الإنترنت", done: "بحث على الإنترنت" },
  fetch_url: { doing: "بيجيب بيانات من رابط", done: "جاب بيانات رابط" },
  memory_read: { doing: "بيقرأ الذاكرة", done: "قرأ الذاكرة" },
  memory_write: { doing: "بيحفظ في الذاكرة", done: "حفظ في الذاكرة" },
  task_create: { doing: "بيحوّل الشغل لمهمة في اللوحة", done: "أضاف مهمة للوحة" },
  task_list: { doing: "بيراجع قائمة المهام", done: "راجع قائمة المهام" },
  task_finish: { doing: "بيقفل المهمة", done: "قفل المهمة" },
  request_takeover: { doing: "بيطلب تدخلك في المتصفح", done: "سلّم المتصفح لك" },
  ask_owner: { doing: "بيسألك قبل ما يكمل", done: "استلم ردك" },
  account_lookup: { doing: "بيدور في مكتبة الحسابات", done: "فحص مكتبة الحسابات" },
  mailbox_create: { doing: "بيعمل إيميل جديد في المكتبة", done: "أنشأ إيميل جديد" },
  mailbox_wait_otp: { doing: "مستني كود التفعيل (OTP) على الإيميل", done: "استلم كود التفعيل (OTP)" },
  account_save: { doing: "بيحفظ الحساب في مكتبة الحسابات", done: "حفظ الحساب في المكتبة" },
};

export function describeToolAction(tool: string, args?: unknown): { doing: string; done: string; detail?: string } {
  const base = TOOL_LABELS_AR[tool] ?? { doing: `بينفذ ${tool}`, done: `نفّذ ${tool}` };
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  let detail: string | undefined;
  if (typeof a.url === "string" && a.url.trim()) detail = a.url.trim().slice(0, 120);
  else if (typeof a.text === "string" && a.text.trim()) detail = `"${a.text.trim().slice(0, 80)}"`;
  else if (typeof a.query === "string" && a.query.trim()) detail = `"${a.query.trim().slice(0, 80)}"`;
  else if (typeof a.command === "string" && a.command.trim()) detail = a.command.trim().slice(0, 90);
  else if (typeof a.path === "string" && a.path.trim()) detail = a.path.trim().slice(0, 90);
  else if (typeof a.ref === "number") detail = `عنصر [${a.ref}]`;
  else if (typeof a.action === "string") detail = a.action;
  else if (typeof a.title === "string") detail = a.title.slice(0, 80);
  return { ...base, ...(detail ? { detail } : {}) };
}

export function cleanToolResultPreview(raw?: string): string | undefined {
  const s = String(raw || "").trim();
  if (!s) return undefined;
  // Format raw desktopd screenshot JSON cleanly instead of dumping JSON blobs
  if (s.startsWith("{") && s.includes('"format"') && s.includes('"width"')) {
    try {
      const j = JSON.parse(s) as { width?: number; height?: number; timing_ms?: number };
      if (j.width && j.height) {
        return `لقطة شاشة ${j.width}×${j.height}${j.timing_ms ? ` (${j.timing_ms}ms)` : ""}`;
      }
    } catch {
      /* fall through */
    }
  }
  const pageMatch = /Page:\s*([^\n\r]{1,90})/i.exec(s);
  const addrMatch = /Address:\s*(https?:\/\/\S{1,90})/i.exec(s);
  if (pageMatch) {
    return `${pageMatch[1]!.trim()}${addrMatch ? ` — ${addrMatch[1]}` : ""}`.slice(0, 140);
  }
  return s.replace(/<\/?untrusted[^>]*>/gi, "").replace(/\s+/g, " ").trim().slice(0, 140) || undefined;
}

function emptyResources(): LiveResourcesSummary {
  return {
    totalSteps: 0,
    llmCalls: 0,
    toolCalls: 0,
    visionCalls: 0,
    domOnlyCalls: 0,
    browserActions: 0,
    fallbacks: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    models: [],
  };
}

export class LiveActivityTracker {
  private readonly active = new Map<string, LiveRun>();
  private readonly recent = new Map<string, LiveRun>();
  private readonly pendingToolStep = new Map<string, string>();
  private readonly countedSteps = new Map<string, Set<string>>();
  private readonly modelAcc = new Map<string, Map<string, Omit<ModelResourceStat, "sharePct" | "timePct">>>();
  private readonly clients = new Set<http.ServerResponse>();

  /** Registers an SSE client for real-time execution pushes (<50ms UI updates). */
  subscribe(res: http.ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();
    this.clients.add(res);
    this.writeEvent(res, "snapshot", this.allActive());
    const ping = setInterval(() => {
      if (res.writableEnded) return;
      try {
        res.write(": ping\n\n");
      } catch {
        this.clients.delete(res);
      }
    }, 20_000);
    ping.unref?.();
    res.on("close", () => {
      clearInterval(ping);
      this.clients.delete(res);
    });
  }

  private writeEvent(res: http.ServerResponse, event: string, data: unknown): void {
    if (res.writableEnded) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      this.clients.delete(res);
    }
  }

  private broadcast(key: string): void {
    if (this.clients.size === 0) return;
    const payload = { key, run: this.active.get(key) ?? this.recent.get(key) ?? null };
    for (const res of this.clients) {
      this.writeEvent(res, "activity", payload);
    }
  }

  allActive(): Record<string, LiveRun> {
    const out: Record<string, LiveRun> = {};
    for (const [k, v] of this.active.entries()) out[k] = v;
    return out;
  }

  get(key: string): LiveRun | undefined {
    return this.active.get(key);
  }

  getLast(key: string): LiveRun | undefined {
    return this.active.get(key) ?? this.recent.get(key);
  }

  /** Starts a fresh tracked run for a chat message or task turn. */
  startRun(key: string, initialPhase = "بيحلل الطلب ويختار أسرع مسار…", level?: string): LiveRun {
    const run: LiveRun = {
      runId: randomBytes(4).toString("hex"),
      conversationKey: key,
      status: "running",
      currentPhase: initialPhase,
      ...(level ? { level } : {}),
      startedAt: Date.now(),
      resources: emptyResources(),
      steps: [],
    };
    this.active.set(key, run);
    this.pendingToolStep.delete(key);
    this.countedSteps.set(key, new Set());
    this.modelAcc.set(key, new Map());
    this.broadcast(key);
    return run;
  }

  private ensureRun(key: string): LiveRun {
    return this.active.get(key) ?? this.startRun(key);
  }

  private recomputeResourceShares(key: string, run: LiveRun): void {
    const map = this.modelAcc.get(key);
    if (!map) return;
    const list = [...map.values()];
    const totalCalls = list.reduce((a, b) => a + b.calls, 0);
    const totalTime = list.reduce((a, b) => a + b.totalMs, 0);
    run.resources.models = list
      .sort((a, b) => b.calls - a.calls || b.totalMs - a.totalMs)
      .map((m) => ({
        ...m,
        sharePct: totalCalls > 0 ? Math.round((m.calls / totalCalls) * 100) : 0,
        timePct: totalTime > 0 ? Math.round((m.totalMs / totalTime) * 100) : 0,
      }));
  }

  private accountStepOnce(key: string, run: LiveRun, step: LiveStep): void {
    if (step.status === "running") return;
    let counted = this.countedSteps.get(key);
    if (!counted) {
      counted = new Set();
      this.countedSteps.set(key, counted);
    }
    if (counted.has(step.id)) return;
    counted.add(step.id);

    run.resources.totalSteps += 1;
    if (step.kind === "tool") {
      run.resources.toolCalls += 1;
      if (/متصفح|صفحة|شاشة|عنصر|حقل|مفتاح/.test(step.title)) run.resources.browserActions += 1;
      return;
    }
    if (step.kind === "llm" || step.kind === "brain" || step.kind === "hot_path") {
      if (step.kind !== "hot_path") run.resources.llmCalls += 1;
      if (step.visionMode === "vision") run.resources.visionCalls += 1;
      else if (step.visionMode === "dom_only") run.resources.domOnlyCalls += 1;
      if (step.fallbackReason) run.resources.fallbacks += 1;
      const tIn = step.tokensIn ?? 0;
      const tOut = step.tokensOut ?? 0;
      const cost = step.costUsd ?? 0;
      run.resources.tokensIn += tIn;
      run.resources.tokensOut += tOut;
      run.resources.costUsd = Number((run.resources.costUsd + cost).toFixed(6));

      const provider = step.provider || (step.kind === "hot_path" ? "system-0" : "gateway");
      const model = step.model || provider;
      const mKey = provider === model ? model : `${provider}/${model}`;
      let map = this.modelAcc.get(key);
      if (!map) {
        map = new Map();
        this.modelAcc.set(key, map);
      }
      const acc = map.get(mKey) ?? {
        key: mKey,
        provider,
        model,
        calls: 0,
        totalMs: 0,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        roles: {},
      };
      acc.calls += 1;
      acc.totalMs += Math.max(0, step.durationMs ?? 0);
      acc.tokensIn += tIn;
      acc.tokensOut += tOut;
      acc.costUsd = Number((acc.costUsd + cost).toFixed(6));
      const roleLabel =
        step.usageRole ||
        (step.kind === "hot_path"
          ? "تنفيذ فوري"
          : step.kind === "brain"
            ? "تخطيط/مراجعة"
            : step.visionMode === "vision"
              ? "تحليل بصري"
              : step.visionMode === "dom_only"
                ? "تحليل DOM"
                : "قرار سريع");
      acc.roles[roleLabel] = (acc.roles[roleLabel] ?? 0) + 1;
      map.set(mKey, acc);
      this.recomputeResourceShares(key, run);
    }
  }

  /** Appends a new step (running or already done) and pushes to SSE clients immediately. */
  addStep(
    key: string,
    input: Omit<LiveStep, "id" | "seq" | "startedAt"> & { startedAt?: number; phase?: string },
  ): LiveStep {
    const run = this.ensureRun(key);
    const step: LiveStep = {
      id: randomBytes(3).toString("hex"),
      seq: run.steps.length + 1,
      kind: input.kind,
      status: input.status,
      title: input.title,
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.transport ? { transport: input.transport } : {}),
      ...(input.decision ? { decision: input.decision } : {}),
      ...(input.fallbackReason ? { fallbackReason: input.fallbackReason } : {}),
      ...(input.visionMode ? { visionMode: input.visionMode } : {}),
      ...(input.toolsScoped ? { toolsScoped: input.toolsScoped } : {}),
      ...(input.usageRole ? { usageRole: input.usageRole } : {}),
      ...(input.ttftMs !== undefined ? { ttftMs: input.ttftMs } : {}),
      ...(input.tokensIn !== undefined ? { tokensIn: input.tokensIn } : {}),
      ...(input.tokensOut !== undefined ? { tokensOut: input.tokensOut } : {}),
      ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}),
      startedAt: input.startedAt ?? Date.now(),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    };
    run.steps.push(step);
    if (run.steps.length > 80) run.steps = run.steps.slice(-80);
    this.accountStepOnce(key, run, step);
    if (input.phase) run.currentPhase = input.phase;
    else if (step.status === "running") run.currentPhase = `${step.title}${step.detail ? ` — ${step.detail}` : ""}…`;
    this.broadcast(key);
    return step;
  }

  /** Updates an in-flight step (e.g. when provider headers arrive or when a model/tool finishes). */
  updateStep(
    key: string,
    stepId: string,
    patch: Partial<Omit<LiveStep, "id" | "seq" | "startedAt">> & { phase?: string },
  ): LiveStep | undefined {
    const run = this.active.get(key) ?? this.recent.get(key);
    if (!run) return undefined;
    const step = run.steps.find((s) => s.id === stepId);
    if (!step) return undefined;
    const { phase, ...rest } = patch;
    Object.assign(step, rest);
    if (step.status !== "running" && step.durationMs === undefined) {
      step.durationMs = Math.max(0, Date.now() - step.startedAt);
    }
    this.accountStepOnce(key, run, step);
    if (phase) run.currentPhase = phase;
    this.broadcast(key);
    return step;
  }

  /** Marks a tool as currently executing (triggered right when LLM emits a toolCall). */
  startTool(key: string, tool: string, args?: unknown): LiveStep {
    const desc = describeToolAction(tool, args);
    const step = this.addStep(key, {
      kind: "tool",
      status: "running",
      title: desc.doing,
      ...(desc.detail ? { detail: desc.detail } : {}),
      phase: `${desc.doing}${desc.detail ? ` (${desc.detail})` : ""}…`,
    });
    this.pendingToolStep.set(key, step.id);
    return step;
  }

  /** Completes the running tool step (or appends one if started outside LLM flow) with exact timing. */
  finishTool(key: string, tool: string, args: unknown, isError: boolean, resultPreview?: string): LiveStep {
    const desc = describeToolAction(tool, args);
    const cleanPreview = cleanToolResultPreview(resultPreview);
    const pendingId = this.pendingToolStep.get(key);
    this.pendingToolStep.delete(key);

    if (pendingId) {
      const updated = this.updateStep(key, pendingId, {
        status: isError ? "error" : "done",
        title: isError ? `فشل: ${desc.done}` : desc.done,
        ...(cleanPreview ? { decision: cleanPreview } : {}),
        phase: isError ? `تعثر في ${desc.done}، بيحاول حل بديل…` : `خلّص ${desc.done}، بيقرر الخطوة الجاية…`,
      });
      if (updated) return updated;
    }

    return this.addStep(key, {
      kind: "tool",
      status: isError ? "error" : "done",
      title: isError ? `فشل: ${desc.done}` : desc.done,
      ...(desc.detail ? { detail: desc.detail } : {}),
      ...(cleanPreview ? { decision: cleanPreview } : {}),
      durationMs: 0,
      phase: isError ? `تعثر في ${desc.done}…` : `خلّص ${desc.done}، بيقرر الخطوة الجاية…`,
    });
  }

  /** Records an instant System 0 Hot Path run (0 LLM calls). */
  recordHotPath(key: string, title: string, detail: string, ms: number): LiveRun {
    const now = Date.now();
    const run: LiveRun = {
      runId: randomBytes(4).toString("hex"),
      conversationKey: key,
      status: "done",
      currentPhase: `تنفيذ فوري (Hot Path ⚡ — ${ms}ms)`,
      level: "L0",
      hotPath: true,
      startedAt: now - ms,
      finishedAt: now,
      totalMs: ms,
      resources: {
        totalSteps: 1,
        llmCalls: 0,
        toolCalls: 1,
        visionCalls: 0,
        domOnlyCalls: 0,
        browserActions: 0,
        fallbacks: 0,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        models: [
          {
            key: "system-0/hot-path",
            provider: "system-0",
            model: "hot-path",
            calls: 1,
            sharePct: 100,
            totalMs: ms,
            timePct: 100,
            tokensIn: 0,
            tokensOut: 0,
            costUsd: 0,
            roles: { "تنفيذ فوري": 1 },
          },
        ],
      },
      steps: [
        {
          id: randomBytes(3).toString("hex"),
          seq: 1,
          kind: "hot_path",
          status: "done",
          title: `تنفيذ فوري: ${title}`,
          detail,
          provider: "system-0",
          model: "hot-path",
          transport: "hot-path",
          decision: "0 استدعاءات AI",
          startedAt: now - ms,
          durationMs: ms,
        },
      ],
    };
    this.recent.set(key, run);
    this.active.delete(key);
    this.broadcast(key);
    return run;
  }

  /** Finalizes the active run and returns an immutable snapshot to attach to the agent's reply. */
  finishRun(key: string, status: "done" | "failed" | "stopped" | "waiting" = "done"): LiveRun | undefined {
    const run = this.active.get(key);
    if (!run) return this.recent.get(key);
    const now = Date.now();
    run.status = status;
    run.finishedAt = now;
    run.totalMs = Math.max(0, now - run.startedAt);
    run.currentPhase =
      status === "done"
        ? `تم في ${(run.totalMs / 1000).toFixed(1)}s`
        : status === "stopped"
          ? "تم الإيقاف"
          : status === "waiting"
            ? "مستنيك تكمل"
            : "انتهى بخطأ";
    // Close any lingering running steps gracefully
    for (const s of run.steps) {
      if (s.status === "running") {
        s.status = status === "failed" ? "error" : "done";
        s.durationMs = Math.max(0, now - s.startedAt);
        this.accountStepOnce(key, run, s);
      }
    }
    this.active.delete(key);
    this.pendingToolStep.delete(key);
    this.countedSteps.delete(key);
    this.modelAcc.delete(key);
    this.recent.set(key, run);
    if (this.recent.size > 40) this.recent.delete(this.recent.keys().next().value!);
    this.broadcast(key);
    return run;
  }

  /** Finds the single currently running conversation key (used by StreamFn hooks when key isn't in options). */
  currentRunningKey(): string | undefined {
    let latest: LiveRun | undefined;
    for (const run of this.active.values()) {
      if (!latest || run.startedAt > latest.startedAt) latest = run;
    }
    return latest?.conversationKey;
  }

  close(): void {
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
  }
}
