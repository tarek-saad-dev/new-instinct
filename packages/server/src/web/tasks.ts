/**
 * The task board. Tasks are saved before they run, run one at a time in their own
 * conversation, and stop in "waiting" when they need the owner. A task that was running when
 * the process died is marked "interrupted", never replayed on its own: it may already have
 * sent or booked something.
 */
import { randomBytes } from "node:crypto";
import type { Plan, Verdict } from "./brain.js";
import type { DurableStore, TaskCheckpointRecord } from "./durable-store.js";
import { checkTaskBudget, pickNextQueuedTask, type AdmissionMetrics } from "./long-task-scheduler.js";
import { placesIn, type Place } from "./places.js";
import { Type } from "typebox";
import { defineTool, textResult, type AgentRuntime, type Approval, type ApprovalStore, type InboundMessage, type RegisteredTool, type StateDir } from "@open-instinct/core";

const FILE = "tasks.json";
export type TaskStatus = "queued" | "running" | "waiting" | "paused" | "done" | "partial_success" | "blocked" | "failed" | "cancelled" | "interrupted";
export interface TaskMessage {
  at: string;
  from: "owner" | "agent";
  text: string;
}
export interface TaskCheckpointSummary {
  seq: number;
  stepLabel: string;
  progressPct: number;
  at: string;
}
export type DurableWaitState = "WAITING_QUOTA" | "WAITING_PROVIDER" | "WAITING_VISION";
export type TaskWaitingFor =
  | "approval"
  | "takeover"
  | "phone"
  | "pc"
  | "answer"
  | "external"
  | DurableWaitState;
export interface Task {
  id: string;
  title: string;
  businessId?: string;
  /** Project scope ID (Phase 3.1). Defaults to "general". */
  projectId?: string;
  /** Originating conversation ID (Phase 3.1). */
  conversationId?: string;
  /** Priority P0 (0) .. P4 (4). Default 2. */
  priority?: number;
  status: TaskStatus;
  /** Why it is waiting: owner input, device, external job, or durable resource/quota wait. */
  waitingFor?: TaskWaitingFor;
  /** ISO timestamp after which a WAITING_QUOTA / WAITING_PROVIDER / WAITING_VISION task may safely auto-resume. */
  resumeAfterAt?: string;
  /** Human-readable reason for current durable wait state. */
  waitingReason?: string;
  createdBy: "owner" | "agent";
  /** How it is meant to be done, and what changed on the way. */
  plan?: Plan;
  notes?: string[];
  /** The owner's devices this task may use, named in the order. */
  places?: Place[];
  /** The model that does it; unset: the one in use. */
  model?: string;
  /** Durable execution & crash recovery metadata (Phase 2B.1). */
  progressPct?: number;
  checkpoint?: TaskCheckpointSummary;
  retryCount?: number;
  maxRetries?: number;
  workerId?: string;
  heartbeatAt?: string;
  recoveryNote?: string;
  /** External async job tracking & per-task budgets (Phase 2B.3). */
  externalJobId?: string;
  budgetMs?: number;
  budgetUsd?: number;
  spentUsd?: number;
  createdAt: string;
  startedAt?: string;
  /** Exact timestamp & latency (ms) when the task executed its first real tool action. */
  firstActionAt?: string;
  firstActionMs?: number;
  finishedAt?: string;
  /** Soft-archive timestamp (Phase 3.0 — replaces destructive MAX_KEPT=200 pruning). */
  archivedAt?: string;
  /** What to send when the queue reaches it. */
  next?: string;
  messages: TaskMessage[];
}

const KEY_PREFIX = "chat:task-";
export const taskKey = (id: string): string => `${KEY_PREFIX}${id}`;
export const taskIdOf = (key: string): string | undefined => (key.startsWith(KEY_PREFIX) ? key.slice(KEY_PREFIX.length) : undefined);
const ACTIVE: ReadonlySet<TaskStatus> = new Set(["queued", "running", "waiting", "paused"]);

export interface TaskRunnerDeps {
  state: StateDir;
  /** Optional SQLite WAL durable store (Phase 2B.1). Falls back to JSON when omitted. */
  durable?: DurableStore;
  workerId?: string;
  heartbeatIntervalMs?: number;
  agingIntervalMs?: number;
  admissionMetrics?: () => AdmissionMetrics | undefined;
  /** Bounded parallel execution cap (default 1 for sequential compatibility; configurable up to 3). */
  maxConcurrent?: number;
  /** Optional hook returning completed & uncertain Action Ledger summaries for structured checkpoint recovery. */
  ledgerSummaryFor?: (taskId: string) => { completed: string[]; uncertain: string[] };
  approvals: Pick<ApprovalStore, "pending" | "resolve">;
  runtime: () => Pick<AgentRuntime, "handleInbound" | "afterApproval" | "abort">;
  /** Whether the owner holds the browser, the phone or their computer for this conversation. */
  heldFor: (key: string) => "takeover" | "phone" | "pc" | undefined;
  onIdle?: (key: string) => void;
  /** The devices open to the conversation that creates a task. */
  placesFor?: (key: string) => Place[] | undefined;
  /** Before a turn: `order` is what the owner just said, unless they only said to go on. */
  onTurn?: (task: Task, order: string, first: boolean) => Promise<void>;
  /** After a turn, before the owner hears of it. */
  review?: (task: Task, said: string, declared?: string) => Promise<Verdict>;
  /** Throws when a model cannot be used. */
  checkModel?: (spec: string) => void;
  /** Simple L1 tasks can answer directly without an extra task_finish LLM roundtrip. */
  isSimple?: (task: Task) => boolean;
  onSettled?: (task: Task) => void;
  log: (m: string) => void;
  now?: () => Date;
  timeoutMs?: number;
}

export class TaskRunner {
  private tasks: Task[];
  private readonly runningIds = new Set<string>();
  private readonly maxConcurrent: number;
  private readonly resumeTimers = new Map<string, NodeJS.Timeout>();
  private lastBusinessId: string | undefined;
  private started = false;
  private readonly workerId: string;
  private readonly outcomes = new Map<string, "done" | "failed" | "waiting">();
  private readonly summaries = new Map<string, string>();

  constructor(private readonly deps: TaskRunnerDeps) {
    this.workerId = deps.workerId ?? `worker-${process.pid}-${randomBytes(3).toString("hex")}`;
    this.maxConcurrent = Math.max(1, Math.min(4, Math.round(deps.maxConcurrent ?? 1)));
    if (deps.durable) {
      deps.durable.migrateLegacyTasksJson<Task>(FILE);
      this.tasks = deps.durable.loadAllTasks<Task>();
    } else {
      this.tasks = deps.state.readJson<Task[]>(FILE, []);
    }
    let recovered = 0;
    for (const t of this.tasks) {
      if (t.status === "running") {
        t.status = "interrupted";
        delete t.workerId;
        const cp = deps.durable?.latestCheckpoint(t.id) ?? t.checkpoint;
        t.recoveryNote = cp
          ? `Process restarted while running at checkpoint #${cp.seq} (${cp.stepLabel}, ${cp.progressPct}%). Safe to resume from checkpoint without repeating prior external actions.`
          : "Process restarted while running before first checkpoint. Verify state before resuming.";
        recovered += 1;
      }
    }
    if (recovered > 0) {
      deps.log(`durable recovery: marked ${recovered} in-flight task(s) as interrupted with checkpoint state preserved`);
      for (const t of this.tasks) {
        if (t.status === "interrupted") this.save(t);
      }
    }
  }
  private iso(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }
  private save(touched?: Task): void {
    // Phase 3.0: Zero destructive pruning! SQLite WAL is the primary source of truth.
    // Legacy tasks.json is only written when running without DurableStore (e.g. unit tests).
    if (this.deps.durable) {
      if (touched) {
        this.deps.durable.upsertTask(touched);
      } else {
        this.deps.durable.db.exec("BEGIN");
        try {
          for (const t of this.tasks) this.deps.durable.upsertTask(t);
          this.deps.durable.db.exec("COMMIT");
        } catch (err) {
          this.deps.durable.db.exec("ROLLBACK");
          throw err;
        }
      }
      return;
    }
    this.deps.state.writeJson(FILE, this.tasks);
  }
  list(opts?: { includeArchived?: boolean }): readonly Task[] {
    if (opts?.includeArchived) return this.tasks;
    return this.tasks.filter((t) => !t.archivedAt);
  }
  listPaginated(opts?: {
    limit?: number;
    offset?: number;
    businessId?: string;
    projectId?: string;
    status?: string;
    includeArchived?: boolean;
  }): { items: Task[]; total: number; limit: number; offset: number; hasMore: boolean } {
    if (this.deps.durable) {
      return this.deps.durable.listTasksPaginated<Task>(opts);
    }
    const limit = Math.max(1, Math.min(500, Math.round(opts?.limit ?? 50)));
    const offset = Math.max(0, Math.round(opts?.offset ?? 0));
    const filtered = this.tasks
      .filter((t) => (opts?.includeArchived ? true : !t.archivedAt))
      .filter((t) => (opts?.businessId ? (t.businessId || "default") === opts.businessId : true))
      .filter((t) => (opts?.projectId ? (t.projectId || "general") === opts.projectId : true))
      .filter((t) => (opts?.status ? t.status === opts.status : true))
      .slice()
      .reverse();
    const items = filtered.slice(offset, offset + limit);
    return { items, total: filtered.length, limit, offset, hasMore: offset + items.length < filtered.length };
  }
  archive(id: string): boolean {
    const t = this.get(id);
    if (!t || ACTIVE.has(t.status)) return false;
    t.archivedAt = this.iso();
    this.save(t);
    return true;
  }
  restore(id: string): boolean {
    const t = this.get(id);
    if (!t || !t.archivedAt) return false;
    delete t.archivedAt;
    this.save(t);
    return true;
  }
  get(id: string): Task | undefined {
    return this.tasks.find((t) => t.id === id);
  }
  checkpoints(id: string): TaskCheckpointRecord[] {
    return this.deps.durable?.listCheckpoints(id) ?? [];
  }
  create(input: {
    title?: string;
    prompt: string;
    model?: string;
    places?: Place[];
    createdBy?: Task["createdBy"];
    businessId?: string;
    projectId?: string;
    conversationId?: string;
    priority?: number;
    maxRetries?: number;
    budgetMs?: number;
    budgetUsd?: number;
  }): Task {
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("prompt is required");
    if (this.tasks.filter((t) => t.status === "queued").length >= 50) throw new Error("the queue is full");
    if (input.model) this.deps.checkModel?.(input.model);
    const task: Task = {
      id: randomBytes(5).toString("hex"),
      title: (input.title?.trim() || prompt.split("\n")[0] || "").slice(0, 120),
      businessId: input.businessId?.trim() || "default",
      projectId: input.projectId?.trim() || "general",
      ...(input.conversationId?.trim() ? { conversationId: input.conversationId.trim() } : {}),
      priority: typeof input.priority === "number" ? Math.max(0, Math.min(4, Math.round(input.priority))) : 2,
      status: "queued",
      createdBy: input.createdBy ?? "owner",
      progressPct: 0,
      retryCount: 0,
      maxRetries: typeof input.maxRetries === "number" ? Math.max(0, Math.min(10, Math.round(input.maxRetries))) : 3,
      ...(typeof input.budgetMs === "number" && input.budgetMs > 0 ? { budgetMs: input.budgetMs } : {}),
      ...(typeof input.budgetUsd === "number" && input.budgetUsd > 0 ? { budgetUsd: input.budgetUsd } : {}),
      createdAt: this.iso(),
      ...(input.model ? { model: input.model } : {}),
      places: input.places ?? placesIn(`${input.title ?? ""} ${prompt}`),
      next: prompt,
      messages: [{ at: this.iso(), from: "owner", text: prompt }],
    };
    this.tasks.push(task);
    this.save(task);
    this.kick();
    return task;
  }
  /** Records a task that completed instantaneously on System 0 Hot Path (0 LLM calls). */
  createCompleted(input: {
    title?: string;
    prompt: string;
    reply: string;
    places?: Place[];
    createdBy?: Task["createdBy"];
    businessId?: string;
    projectId?: string;
    conversationId?: string;
  }): Task {
    const prompt = input.prompt.trim();
    const nowIso = this.iso();
    const task: Task = {
      id: randomBytes(5).toString("hex"),
      title: (input.title?.trim() || prompt.split("\n")[0] || "").slice(0, 120),
      businessId: input.businessId?.trim() || "default",
      projectId: input.projectId?.trim() || "general",
      ...(input.conversationId?.trim() ? { conversationId: input.conversationId.trim() } : {}),
      priority: 1,
      status: "done",
      progressPct: 100,
      createdBy: input.createdBy ?? "owner",
      createdAt: nowIso,
      startedAt: nowIso,
      firstActionAt: nowIso,
      firstActionMs: 0,
      finishedAt: nowIso,
      places: input.places ?? placesIn(`${input.title ?? ""} ${prompt}`),
      messages: [
        { at: nowIso, from: "owner", text: prompt },
        { at: nowIso, from: "agent", text: input.reply },
      ],
    };
    this.tasks.push(task);
    this.save(task);
    this.deps.onSettled?.(task);
    return task;
  }
  /** Persists an append-only durable checkpoint for crash recovery and accurate progress reporting. */
  recordCheckpoint(
    id: string,
    stepLabel: string,
    progressPct?: number,
    state: Record<string, unknown> = {},
  ): TaskCheckpointRecord | undefined {
    const task = this.get(id);
    if (!task) return undefined;
    const nowIso = this.iso();
    const nextPct =
      progressPct !== undefined
        ? Math.max(0, Math.min(100, Math.round(progressPct)))
        : Math.min(95, (task.progressPct ?? 0) + 10);
    const cp = this.deps.durable
      ? this.deps.durable.addCheckpoint(id, stepLabel, nextPct, state, nowIso)
      : {
          id: 0,
          taskId: id,
          seq: (task.checkpoint?.seq ?? 0) + 1,
          stepLabel: stepLabel.slice(0, 240),
          progressPct: nextPct,
          state,
          createdAt: nowIso,
        };
    task.progressPct = cp.progressPct;
    task.heartbeatAt = nowIso;
    task.checkpoint = { seq: cp.seq, stepLabel: cp.stepLabel, progressPct: cp.progressPct, at: cp.createdAt };
    this.save(task);
    return cp;
  }
  /** Explicitly pauses a queued or running task while preserving its durable checkpoint state. */
  pauseByOwner(id: string): boolean {
    const task = this.get(id);
    if (!task || (task.status !== "queued" && task.status !== "running" && task.status !== "waiting")) return false;
    const wasRunning = task.status === "running";
    task.status = "paused";
    delete task.workerId;
    this.recordCheckpoint(id, "Paused by owner", task.progressPct ?? 0, { paused: true });
    if (wasRunning) {
      this.deps.runtime().abort(taskKey(id));
      this.runningIds.delete(id);
      this.kick();
    }
    return true;
  }
  /** Safely resumes an interrupted, paused, waiting-resource, or failed task from its last verified checkpoint. */
  resumeFromCheckpoint(id: string, note?: string): { ok: boolean; task?: Task; reason?: string } {
    const task = this.get(id);
    if (!task) return { ok: false, reason: "not_found" };
    const isDurableWait =
      task.status === "waiting" &&
      (task.waitingFor === "WAITING_QUOTA" || task.waitingFor === "WAITING_PROVIDER" || task.waitingFor === "WAITING_VISION");
    if (task.status !== "interrupted" && task.status !== "paused" && task.status !== "failed" && !isDurableWait) {
      return { ok: false, reason: `cannot_resume_status_${task.status}` };
    }
    const maxRetries = task.maxRetries ?? 3;
    const retries = task.retryCount ?? 0;
    if (task.status === "failed" && retries >= maxRetries) {
      return { ok: false, reason: `retry_limit_exceeded_${retries}_of_${maxRetries}` };
    }
    if (task.status === "failed" || task.status === "interrupted") {
      task.retryCount = retries + 1;
    }
    const pendingTimer = this.resumeTimers.get(id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.resumeTimers.delete(id);
    }
    const cps = this.checkpoints(id);
    const completedSummary = cps.length
      ? cps
          .slice(-8)
          .map((c) => `#${c.seq} (${c.progressPct}%): ${c.stepLabel}`)
          .join("\n")
      : task.checkpoint
        ? `#${task.checkpoint.seq} (${task.checkpoint.progressPct}%): ${task.checkpoint.stepLabel}`
        : "(no prior checkpoints recorded)";
    const ledgerInfo = this.deps.ledgerSummaryFor?.(id);
    const ledgerSection =
      ledgerInfo && (ledgerInfo.completed.length > 0 || ledgerInfo.uncertain.length > 0)
        ? `\nVerified completed actions (DO NOT repeat):\n${ledgerInfo.completed.join("\n") || "(none)"}\n` +
          (ledgerInfo.uncertain.length > 0
            ? `UNCERTAIN external actions (reconcile external state BEFORE retrying):\n${ledgerInfo.uncertain.join("\n")}\n`
            : "")
        : "";
    const resumePrompt =
      `[Checkpoint Recovery — attempt ${task.retryCount ?? 0}/${maxRetries}]\n` +
      `Previously completed steps (DO NOT repeat already-succeeded external actions):\n${completedSummary}${ledgerSection}\n` +
      `${note ? `Note: ${note}\n` : ""}` +
      `Verify current state and continue strictly from the next unfinished step.`;
    delete task.recoveryNote;
    delete task.resumeAfterAt;
    delete task.waitingReason;
    this.resume(id, resumePrompt, note || "↻ Resume from checkpoint");
    return { ok: true, task };
  }
  /** Records exact internal Time-to-First-Action when a task completes its first real tool call. */
  noteFirstAction(id: string): void {
    const task = this.get(id);
    if (!task || task.firstActionAt) return;
    const nowIso = this.iso();
    task.firstActionAt = nowIso;
    const origin = task.startedAt ? Date.parse(task.startedAt) : Date.parse(task.createdAt);
    if (Number.isFinite(origin)) {
      task.firstActionMs = Math.max(0, Date.parse(nowIso) - origin);
    }
    this.save();
  }
  /** Give a task another model, from its next turn. An empty spec: the one in use. */
  setModel(id: string, spec: string): boolean {
    const task = this.get(id);
    if (!task || task.status === "running") return false;
    if (spec) this.deps.checkModel?.(spec);
    if (spec) task.model = spec;
    else delete task.model;
    this.save();
    return true;
  }
  start(): void {
    this.started = true;
    // Re-arm auto-resume timers for any durable WAITING_QUOTA / WAITING_PROVIDER tasks loaded on boot
    for (const t of this.tasks) {
      if (
        t.status === "waiting" &&
        (t.waitingFor === "WAITING_QUOTA" || t.waitingFor === "WAITING_PROVIDER") &&
        t.resumeAfterAt
      ) {
        const delayMs = Math.max(100, Date.parse(t.resumeAfterAt) - (this.deps.now?.() ?? new Date()).getTime());
        this.scheduleResourceResume(t.id, t.waitingFor, delayMs);
      }
    }
    this.kick();
  }
  stop(): void {
    this.started = false;
    for (const timer of this.resumeTimers.values()) clearTimeout(timer);
    this.resumeTimers.clear();
  }
  private scheduleResourceResume(id: string, kind: DurableWaitState, delayMs: number): void {
    const prev = this.resumeTimers.get(id);
    if (prev) clearTimeout(prev);
    const clampedMs = Math.max(50, Math.min(30 * 60_000, delayMs));
    const timer = setTimeout(() => {
      this.resumeTimers.delete(id);
      const t = this.get(id);
      if (!t || t.status !== "waiting" || t.waitingFor !== kind) return;
      this.resumeFromCheckpoint(id, `Auto-resumed after ${kind} recovery`);
    }, clampedMs);
    timer.unref?.();
    this.resumeTimers.set(id, timer);
  }
  /**
   * Durable Quota / Provider / Vision Waiting (Phase 2B.5):
   * Persists a structured checkpoint, frees worker slot & device leases immediately,
   * never claims false success, and schedules safe auto-resume when quota recovers.
   */
  suspendForResourceWait(
    id: string,
    kind: DurableWaitState,
    opts: { retryAfterSec?: number; reason: string; autoResume?: boolean },
  ): boolean {
    const task = this.get(id);
    if (!task || (task.status !== "running" && task.status !== "queued")) return false;
    const wasRunning = task.status === "running";
    const nowMs = (this.deps.now?.() ?? new Date()).getTime();
    const retryMs =
      typeof opts.retryAfterSec === "number" && opts.retryAfterSec > 0
        ? Math.round(opts.retryAfterSec * 1000)
        : kind === "WAITING_QUOTA"
          ? 60_000
          : kind === "WAITING_PROVIDER"
            ? 30_000
            : 0;
    const resumeAfterAt = retryMs > 0 ? new Date(nowMs + retryMs).toISOString() : undefined;

    task.status = "waiting";
    task.waitingFor = kind;
    task.waitingReason = opts.reason.slice(0, 260);
    if (resumeAfterAt) task.resumeAfterAt = resumeAfterAt;
    else delete task.resumeAfterAt;
    delete task.workerId;

    this.recordCheckpoint(id, `${kind}: ${opts.reason.slice(0, 140)}`, task.progressPct ?? 0, {
      waitingState: kind,
      ...(resumeAfterAt ? { resumeAfterAt } : {}),
      reason: opts.reason.slice(0, 260),
    });

    if (wasRunning) {
      this.clocks.get(id)?.pause();
      this.runningIds.delete(id);
      this.deps.onIdle?.(taskKey(id));
      this.kick();
    }

    // WAITING_QUOTA & WAITING_PROVIDER auto-resume safely after Retry-After;
    // WAITING_VISION only auto-resumes when explicitly given a retry window & autoResume !== false.
    const shouldAutoResume =
      opts.autoResume !== undefined ? opts.autoResume : kind !== "WAITING_VISION" && retryMs > 0;
    if (shouldAutoResume && retryMs > 0) {
      this.scheduleResourceResume(id, kind, retryMs);
    }
    this.deps.onSettled?.(task);
    return true;
  }
  /** Suspends a running/queued task while waiting for an external async job (frees worker slot immediately!). */
  suspendForExternalJob(id: string, externalJobId: string, note?: string): boolean {
    const task = this.get(id);
    if (!task || (task.status !== "running" && task.status !== "queued")) return false;
    const wasRunning = task.status === "running";
    task.status = "waiting";
    task.waitingFor = "external";
    task.externalJobId = externalJobId;
    delete task.workerId;
    this.recordCheckpoint(id, note || `Waiting for external job ${externalJobId}`, task.progressPct ?? 0, {
      externalJobId,
      suspended: true,
    });
    if (wasRunning) {
      this.clocks.get(id)?.pause();
      this.runningIds.delete(id);
      this.deps.onIdle?.(taskKey(id));
      this.kick();
    }
    return true;
  }
  /** Resumes a suspended task once its external async job finishes cleanly. */
  completeExternalJob(id: string, outcome: { ok: boolean; summary: string }): boolean {
    const task = this.get(id);
    if (!task || task.status !== "waiting" || task.waitingFor !== "external") return false;
    const jobId = task.externalJobId || "external";
    delete task.externalJobId;
    this.recordCheckpoint(id, `External job ${jobId} ${outcome.ok ? "succeeded" : "failed"}`, Math.min(95, (task.progressPct ?? 0) + 15), {
      externalJobId: jobId,
      ok: outcome.ok,
    });
    this.resume(
      id,
      `[External Job Completed: ${jobId}]\nStatus: ${outcome.ok ? "SUCCESS" : "FAILED"}\nResult: ${outcome.summary}\nContinue from this verified result without restarting.`,
      `External job ${jobId}: ${outcome.ok ? "✓" : "✗"}`,
    );
    return true;
  }
  /** Explicitly updates a task's status (e.g. partial_success or blocked) with progress. */
  setAggregateOutcome(id: string, status: "done" | "partial_success" | "blocked" | "failed", progressPct: number, note?: string): boolean {
    const task = this.get(id);
    if (!task) return false;
    task.status = status;
    task.progressPct = Math.max(0, Math.min(100, Math.round(progressPct)));
    if (note) task.recoveryNote = note;
    if (!ACTIVE.has(status)) task.finishedAt = this.iso();
    this.save(task);
    return true;
  }
  private kick(): void {
    if (!this.started) return;
    while (this.runningIds.size < this.maxConcurrent) {
      const picked = pickNextQueuedTask(this.tasks, {
        now: (this.deps.now?.() ?? new Date()).getTime(),
        ...(this.deps.agingIntervalMs ? { agingIntervalMs: this.deps.agingIntervalMs } : {}),
        ...(this.lastBusinessId ? { lastBusinessId: this.lastBusinessId } : {}),
        ...(this.deps.admissionMetrics ? { admission: this.deps.admissionMetrics() } : {}),
      });
      const task = picked.task;
      if (!task) return;
      const budgetCheck = checkTaskBudget(task, (this.deps.now?.() ?? new Date()).getTime());
      if (!budgetCheck.ok) {
        task.status = "blocked";
        task.recoveryNote = budgetCheck.reason;
        task.finishedAt = this.iso();
        this.save(task);
        continue;
      }
      // Prevent two device-bound (browser/pc/phone) tasks from colliding on shared UI screens
      const needsDevice = Boolean(task.places && task.places.length > 0);
      if (needsDevice && this.runningIds.size > 0) {
        const anotherUsesDevice = [...this.runningIds].some((rid) => {
          const rt = this.get(rid);
          return Boolean(rt?.places && rt.places.length > 0);
        });
        if (anotherUsesDevice) return;
      }
      task.status = "running";
      this.runningIds.add(task.id);
      this.lastBusinessId = task.businessId || "default";
      void this.run(task)
        .catch((err: Error) => this.deps.log(`task ${task.id}: ${err.message}`))
        .finally(() => {
          this.runningIds.delete(task.id);
          this.kick();
        });
    }
  }
  private readonly clocks = new Map<string, { pause: () => void; go: () => void }>();
  /** The running turn waits for the owner: show it, stop its clock, and let the next task start. */
  pause(id: string, waitingFor: NonNullable<Task["waitingFor"]>, text?: string): void {
    const task = this.get(id);
    if (!task || task.status !== "running") return;
    this.clocks.get(id)?.pause();
    Object.assign(task, { status: "waiting", waitingFor });
    if (text) task.messages.push({ at: this.iso(), from: "agent", text });
    this.save();
    this.deps.onSettled?.(task);
    this.runningIds.delete(id);
    this.kick();
  }
  /** The same turn goes on. */
  unpause(id: string, shown?: string): void {
    const task = this.get(id);
    if (!task || task.status !== "waiting") return;
    this.clocks.get(id)?.go();
    task.status = "running";
    delete task.waitingFor;
    if (shown) task.messages.push({ at: this.iso(), from: "owner", text: shown });
    this.runningIds.add(id);
    this.save();
  }
  private async run(task: Task): Promise<void> {
    const first = !task.startedAt;
    const text = task.next ?? "Continue.";
    delete task.next;
    delete task.waitingFor;
    task.status = "running";
    task.workerId = this.workerId;
    task.heartbeatAt = this.iso();
    task.startedAt ??= this.iso();
    delete task.finishedAt;
    this.save(task);
    await this.guarded(task, async () => {
      await this.deps.onTurn?.(task, text, first);
      const simple = first && this.deps.isSimple?.(task) === true;
      const msg: InboundMessage = {
        id: `web:${randomBytes(12).toString("hex")}`,
        channel: "chat",
        conversationKey: taskKey(task.id),
        from: "owner",
        text: first
          ? simple
            ? `${text}\n\n[This is background task ${task.id} from the task board. Answer directly once finished; only call task_finish if it failed or needs the owner.]`
            : `${text}\n\n[This is background task ${task.id} from the task board. Work until it is finished, then call task_finish.]`
          : text,
        replyRef: {},
        receivedAt: this.iso(),
        source: "task",
      };
      const r = await this.deps.runtime().handleInbound(msg, { waitForCompletion: true });
      return { text: r.reply ?? "", failed: r.failed === true };
    });
  }
  /** Run one turn of a task, then decide where the task stands. */
  private async guarded(task: Task, turn: () => Promise<{ text: string; failed: boolean }>): Promise<void> {
    const key = taskKey(task.id);
    this.outcomes.delete(task.id);
    this.summaries.delete(task.id);
    let timedOut = false;
    // Time spent waiting for the owner does not count.
    let left = this.deps.timeoutMs ?? 45 * 60 * 1000;
    let since = Date.now();
    let timer: NodeJS.Timeout;
    const go = (): void => {
      since = Date.now();
      timer = setTimeout(() => {
        timedOut = true;
        this.deps.runtime().abort(key);
      }, left);
    };
    go();
    this.clocks.set(task.id, { go, pause: () => { clearTimeout(timer); left = Math.max(1000, left - (Date.now() - since)); } });
    const hbInterval = this.deps.heartbeatIntervalMs ?? 15_000;
    const hbTimer = setInterval(() => {
      if (task.status === "running") {
        task.heartbeatAt = this.iso();
        this.save(task);
      }
    }, hbInterval);
    hbTimer.unref?.();
    let result: { text: string; failed: boolean };
    let judged: Verdict | undefined;
    try {
      result = await turn();
      // Not finished, or a question the agent can settle itself: go on without the owner.
      while (this.deps.review && !result.failed && !timedOut && (task.status as TaskStatus) === "running" && !this.collect.has(task.id) && !this.deps.heldFor(key) && !this.deps.approvals.pending().some((a) => a.conversationKey === key)) {
        judged = await this.deps.review(task, result.text, this.outcomes.get(task.id));
        if (judged.kind !== "go" || timedOut || (task.status as TaskStatus) !== "running") break;
        this.outcomes.delete(task.id);
        const r = await this.deps.runtime().handleInbound(
          { id: `web:${randomBytes(12).toString("hex")}`, channel: "chat", conversationKey: key, from: "owner", text: judged.text, replyRef: {}, receivedAt: this.iso(), source: "task" },
          { waitForCompletion: true },
        );
        result = { text: r.reply ?? "", failed: r.failed === true };
      }
    } catch (err) {
      result = { text: (err as Error).message, failed: true };
    } finally {
      clearTimeout(timer!);
      clearInterval(hbTimer);
      this.clocks.delete(task.id);
    }
    if (timedOut) result = { text: "The task ran past its time limit and was stopped.", failed: true };
    this.deps.onIdle?.(key);
    if ((task.status as TaskStatus) === "cancelled" || (task.status as TaskStatus) === "paused") return;
    // Detect durable quota / vision / provider wait conditions before marking a task failed!
    if (result.failed) {
      const errText = result.text || "";
      const retryMatch = /retry[_-]?after[=:\s]+(\d+)/i.exec(errText);
      const retryAfterSec = retryMatch ? Number(retryMatch[1]) : undefined;
      if (/WAITING_VISION|vision_quota_exhausted|vision_unavailable/i.test(errText)) {
        this.suspendForResourceWait(task.id, "WAITING_VISION", {
          reason: errText.slice(0, 200),
          ...(retryAfterSec ? { retryAfterSec } : {}),
          autoResume: false,
        });
        return;
      }
      if (/WAITING_QUOTA|quota_exhausted|\b429\b|rate.?limit|resource.?exhausted/i.test(errText)) {
        this.suspendForResourceWait(task.id, "WAITING_QUOTA", {
          reason: errText.slice(0, 200),
          retryAfterSec: retryAfterSec || 60,
          autoResume: true,
        });
        return;
      }
      if (/WAITING_PROVIDER|all_providers_failed|\b503\b/i.test(errText)) {
        this.suspendForResourceWait(task.id, "WAITING_PROVIDER", {
          reason: errText.slice(0, 200),
          retryAfterSec: retryAfterSec || 30,
          autoResume: true,
        });
        return;
      }
    }
    delete task.workerId;
    const finalReply = result.text || this.summaries.get(task.id) || "";
    if (finalReply) task.messages.push({ at: this.iso(), from: "agent", text: finalReply });
    // The owner answered while this turn was still writing: the resumed turn decides.
    if (this.collect.has(task.id)) return this.save(task);
    const declared = this.outcomes.get(task.id);
    if (result.failed) task.status = "failed";
    else if (this.deps.heldFor(key)) Object.assign(task, { status: "waiting", waitingFor: this.deps.heldFor(key) });
    else if (this.deps.approvals.pending().some((a) => a.conversationKey === key)) Object.assign(task, { status: "waiting", waitingFor: "approval" });
    else if (judged?.kind === "ask" || declared === "waiting") Object.assign(task, { status: "waiting", waitingFor: "answer" });
    else task.status = declared ?? (judged?.kind === "accept" && judged.failed ? "failed" : "done");
    if (task.status === "done") task.progressPct = 100;
    if (!ACTIVE.has(task.status)) task.finishedAt = this.iso();
    this.save(task);
    this.deps.onSettled?.(task);
  }
  /** The owner wrote to a task, or finished a browser step: put it back in the queue. */
  resume(id: string, text: string, shown = text): Task | undefined {
    const task = this.get(id);
    if (!task || task.status === "running") return undefined;
    task.messages.push({ at: this.iso(), from: "owner", text: shown });
    task.next = task.next ? `${task.next}\n\n${text}` : text;
    task.status = "queued";
    delete task.waitingFor;
    delete task.finishedAt;
    this.save();
    this.kick();
    return task;
  }
  /** When this task was last given or continued. */
  orderedAt(id: string): number {
    const task = this.get(id);
    const last = task?.messages.filter((m) => m.from === "owner").at(-1);
    return last ? Date.parse(last.at) : 0;
  }
  setPlan(id: string, plan: Plan, note: string): void {
    const task = this.get(id);
    if (!task) return;
    task.plan = plan;
    if (note) task.notes = [...(task.notes ?? []), note].slice(-8);
    this.save();
  }
  /** A newer order took what this task was waiting for; it goes on when the owner says so. */
  displaced(id: string, text: string): void {
    const task = this.get(id);
    // A turn that is still open ends by itself and must not look finished.
    if (this.clocks.has(id)) this.outcomes.set(id, "waiting");
    if (!task || task.status !== "waiting") return;
    task.waitingFor = "answer";
    task.messages.push({ at: this.iso(), from: "agent", text });
    this.save();
  }
  /** The owner answered an approval this task was waiting on. */
  settled(id: string, approval: Approval, approved: boolean): Promise<void> {
    const work = (this.settling.get(id) ?? Promise.resolve()).then(() => this.settleOne(id, approval, approved)).catch((err: Error) => this.deps.log(`task ${id}: ${err.message}`));
    this.settling.set(id, work);
    return work;
  }
  /** Two answers for one task are taken in turn. */
  private readonly settling = new Map<string, Promise<void>>();
  private async settleOne(id: string, approval: Approval, approved: boolean): Promise<void> {
    const task = this.get(id);
    if (!task || task.status === "cancelled") return;
    task.status = "running";
    delete task.waitingFor;
    this.save();
    let reply = "";
    this.collect.set(id, (t) => (reply = t));
    try {
      await this.guarded(task, async () => {
        try {
          await this.deps.runtime().afterApproval(approval, approved);
        } finally {
          // From here this turn owns the outcome, not the one that raised the question.
          this.collect.delete(id);
        }
        return { text: reply, failed: false };
      });
    } finally {
      this.collect.delete(id);
    }
  }
  /** Tasks being resumed after an approval, and where their reply goes. */
  private readonly collect = new Map<string, (t: string) => void>();
  /** A reply that finished outside a request (the runtime's onChatReply). */
  onReply(id: string, text: string): void {
    const push = this.collect.get(id);
    if (push) return push(text);
    const task = this.get(id);
    if (!task) return;
    task.messages.push({ at: this.iso(), from: "agent", text });
    this.save();
  }
  cancel(id: string): boolean {
    const task = this.get(id);
    if (!task || !ACTIVE.has(task.status)) return false;
    const t = this.resumeTimers.get(id);
    if (t) {
      clearTimeout(t);
      this.resumeTimers.delete(id);
    }
    this.runningIds.delete(id);
    task.status = "cancelled";
    task.finishedAt = this.iso();
    delete task.next;
    delete task.waitingFor;
    delete task.resumeAfterAt;
    delete task.waitingReason;
    this.save();
    for (const a of this.deps.approvals.pending()) if (a.conversationKey === taskKey(id)) this.deps.approvals.resolve(a.token, false);
    this.deps.runtime().abort(taskKey(id));
    return true;
  }
  remove(id: string): boolean {
    const task = this.get(id);
    if (!task || ACTIVE.has(task.status)) return false;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.deps.durable?.deleteTask(id);
    this.save();
    return true;
  }

  tools(): RegisteredTool[] {
    const meta = { capabilities: ["schedule.manage" as const], group: "schedule" as const };
    return [
      defineTool({
        name: "task_create",
        label: "Create task",
        description:
          "Put work on the owner's task board. It runs in the background, one task at a time, with its own context. Use it for anything longer than about a minute: " +
          "browser work, research, several items. The prompt must stand alone, because the task does not see this conversation, and say where to work when the owner named their phone or computer. Then tell the owner it is on the board.",
        parameters: Type.Object({ title: Type.String({ maxLength: 120 }), prompt: Type.String(), model: Type.Optional(Type.String({ description: "which model does it, from the list in your instructions; leave out unless the owner named one or another clearly fits better" })) }),
        meta: { ...meta, describe: (a) => `task: ${(a as { title?: string }).title ?? ""}` },
        execute: async ({ title, prompt, model }, ctx) => {
          if (taskIdOf(ctx.conversationKey)) return textResult("You are already inside a task. Do the work here instead of creating another one.");
          const places = this.deps.placesFor?.(ctx.conversationKey);
          const t = this.create({ title, prompt, ...(model ? { model } : {}), ...(places ? { places } : {}), createdBy: "agent" });
          return textResult(`Queued as ${t.id}. It works by itself and its result reaches the owner in this chat when it is finished. Do not wait for it or look it up: end your turn now with one short sentence.`);
        },
      }),
      defineTool({
        name: "task_list",
        label: "List tasks",
        description: "The task board: each task's id, title, status and latest message.",
        parameters: Type.Object({}),
        meta: { ...meta, describe: () => "task list" },
        execute: async () =>
          textResult(this.tasks.slice(-30).map((t) => `${t.id} [${t.status}${t.waitingFor ? `: ${t.waitingFor}` : ""}] ${t.title} — ${t.messages.at(-1)?.text.slice(0, 200) ?? ""}`).join("\n") || "The board is empty."),
      }),
      defineTool({
        name: "task_finish",
        label: "Finish task",
        description:
          "Inside a background task: say how it stands, right before your final message. done: finished and verified. failed: could not be done. " +
          "waiting: you need an answer from the owner; ask the question in your final message.",
        parameters: Type.Object({
          outcome: Type.Unsafe<"done" | "failed" | "waiting">({ type: "string", enum: ["done", "failed", "waiting"] }),
          summary: Type.Optional(Type.String({ description: "Optional concise final answer for the owner" })),
        }),
        meta: { ...meta, describe: (a) => `task ${(a as { outcome?: string }).outcome ?? ""}` },
        execute: async ({ outcome, summary }, ctx) => {
          const id = taskIdOf(ctx.conversationKey);
          if (!id) return textResult("This conversation is not a task; just answer.");
          this.outcomes.set(id, outcome);
          if (summary?.trim()) this.summaries.set(id, summary.trim());
          return textResult(summary?.trim() ? "Noted. Return your final message now." : "Noted. Now write the final message for the owner.");
        },
      }),
    ];
  }
}
