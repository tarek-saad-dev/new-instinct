/**
 * The task board. Tasks are saved before they run, run one at a time in their own
 * conversation, and stop in "waiting" when they need the owner. A task that was running when
 * the process died is marked "interrupted", never replayed on its own: it may already have
 * sent or booked something.
 */
import { randomBytes } from "node:crypto";
import type { Plan, Verdict } from "./brain.js";
import { placesIn, type Place } from "./places.js";
import { Type } from "typebox";
import { defineTool, textResult, type AgentRuntime, type Approval, type ApprovalStore, type InboundMessage, type RegisteredTool, type StateDir } from "@open-instinct/core";

const FILE = "tasks.json";
export type TaskStatus = "queued" | "running" | "waiting" | "done" | "failed" | "cancelled" | "interrupted";
export interface TaskMessage {
  at: string;
  from: "owner" | "agent";
  text: string;
}
export interface Task {
  id: string;
  title: string;
  status: TaskStatus;
  /** Why it is waiting: an approval, the browser, the phone, or an answer. */
  waitingFor?: "approval" | "takeover" | "phone" | "pc" | "answer";
  createdBy: "owner" | "agent";
  /** How it is meant to be done, and what changed on the way. */
  plan?: Plan;
  notes?: string[];
  /** The owner's devices this task may use, named in the order. */
  places?: Place[];
  /** The model that does it; unset: the one in use. */
  model?: string;
  createdAt: string;
  startedAt?: string;
  /** Exact timestamp & latency (ms) when the task executed its first real tool action. */
  firstActionAt?: string;
  firstActionMs?: number;
  finishedAt?: string;
  /** What to send when the queue reaches it. */
  next?: string;
  messages: TaskMessage[];
}

const KEY_PREFIX = "chat:task-";
export const taskKey = (id: string): string => `${KEY_PREFIX}${id}`;
export const taskIdOf = (key: string): string | undefined => (key.startsWith(KEY_PREFIX) ? key.slice(KEY_PREFIX.length) : undefined);
const ACTIVE: ReadonlySet<TaskStatus> = new Set(["queued", "running", "waiting"]);
const MAX_KEPT = 200;

export interface TaskRunnerDeps {
  state: StateDir;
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
  private running: string | undefined;
  private started = false;
  private readonly outcomes = new Map<string, "done" | "failed" | "waiting">();
  private readonly summaries = new Map<string, string>();

  constructor(private readonly deps: TaskRunnerDeps) {
    this.tasks = deps.state.readJson<Task[]>(FILE, []);
    for (const t of this.tasks) if (t.status === "running") t.status = "interrupted";
    this.save();
  }
  private iso(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }
  private save(): void {
    if (this.tasks.length > MAX_KEPT) {
      const drop = new Set(this.tasks.filter((t) => !ACTIVE.has(t.status)).slice(0, this.tasks.length - MAX_KEPT).map((t) => t.id));
      this.tasks = this.tasks.filter((t) => !drop.has(t.id));
    }
    this.deps.state.writeJson(FILE, this.tasks);
  }
  list(): readonly Task[] {
    return this.tasks;
  }
  get(id: string): Task | undefined {
    return this.tasks.find((t) => t.id === id);
  }
  create(input: { title?: string; prompt: string; model?: string; places?: Place[]; createdBy?: Task["createdBy"] }): Task {
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("prompt is required");
    if (this.tasks.filter((t) => t.status === "queued").length >= 50) throw new Error("the queue is full");
    if (input.model) this.deps.checkModel?.(input.model);
    const task: Task = {
      id: randomBytes(5).toString("hex"),
      title: (input.title?.trim() || prompt.split("\n")[0] || "").slice(0, 120),
      status: "queued",
      createdBy: input.createdBy ?? "owner",
      createdAt: this.iso(),
      ...(input.model ? { model: input.model } : {}),
      places: input.places ?? placesIn(`${input.title ?? ""} ${prompt}`),
      next: prompt,
      messages: [{ at: this.iso(), from: "owner", text: prompt }],
    };
    this.tasks.push(task);
    this.save();
    this.kick();
    return task;
  }
  /** Records a task that completed instantaneously on System 0 Hot Path (0 LLM calls). */
  createCompleted(input: { title?: string; prompt: string; reply: string; places?: Place[]; createdBy?: Task["createdBy"] }): Task {
    const prompt = input.prompt.trim();
    const nowIso = this.iso();
    const task: Task = {
      id: randomBytes(5).toString("hex"),
      title: (input.title?.trim() || prompt.split("\n")[0] || "").slice(0, 120),
      status: "done",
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
    this.save();
    this.deps.onSettled?.(task);
    return task;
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
    this.kick();
  }
  stop(): void {
    this.started = false;
  }
  private kick(): void {
    if (!this.started || this.running) return;
    const task = this.tasks.find((t) => t.status === "queued");
    if (!task) return;
    this.running = task.id;
    void this.run(task)
      .catch((err: Error) => this.deps.log(`task ${task.id}: ${err.message}`))
      .finally(() => {
        if (this.running === task.id) this.running = undefined;
        this.kick();
      });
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
    if (this.running === id) this.running = undefined;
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
    this.running ??= id;
    this.save();
  }
  private async run(task: Task): Promise<void> {
    const first = !task.startedAt;
    const text = task.next ?? "Continue.";
    delete task.next;
    delete task.waitingFor;
    task.status = "running";
    task.startedAt ??= this.iso();
    delete task.finishedAt;
    this.save();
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
      this.clocks.delete(task.id);
    }
    if (timedOut) result = { text: "The task ran past its time limit and was stopped.", failed: true };
    this.deps.onIdle?.(key);
    if ((task.status as TaskStatus) === "cancelled") return;
    const finalReply = result.text || this.summaries.get(task.id) || "";
    if (finalReply) task.messages.push({ at: this.iso(), from: "agent", text: finalReply });
    // The owner answered while this turn was still writing: the resumed turn decides.
    if (this.collect.has(task.id)) return this.save();
    const declared = this.outcomes.get(task.id);
    if (result.failed) task.status = "failed";
    else if (this.deps.heldFor(key)) Object.assign(task, { status: "waiting", waitingFor: this.deps.heldFor(key) });
    else if (this.deps.approvals.pending().some((a) => a.conversationKey === key)) Object.assign(task, { status: "waiting", waitingFor: "approval" });
    else if (judged?.kind === "ask" || declared === "waiting") Object.assign(task, { status: "waiting", waitingFor: "answer" });
    else task.status = declared ?? (judged?.kind === "accept" && judged.failed ? "failed" : "done");
    if (!ACTIVE.has(task.status)) task.finishedAt = this.iso();
    this.save();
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
    task.status = "cancelled";
    task.finishedAt = this.iso();
    delete task.next;
    delete task.waitingFor;
    this.save();
    for (const a of this.deps.approvals.pending()) if (a.conversationKey === taskKey(id)) this.deps.approvals.resolve(a.token, false);
    this.deps.runtime().abort(taskKey(id));
    return true;
  }
  remove(id: string): boolean {
    const task = this.get(id);
    if (!task || ACTIVE.has(task.status)) return false;
    this.tasks = this.tasks.filter((t) => t.id !== id);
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
