/**
 * Phase 2B.3 Adaptive Priority Scheduler (P0-P4 + Aging + Fairness + Admission Control),
 * Durable Subtasks, External Job Suspension, and Per-Task Budgets.
 */
import { randomBytes } from "node:crypto";
import type { DurableStore } from "./durable-store.js";
import type { Task } from "./tasks.js";

export type SubtaskStatus = "pending" | "running" | "done" | "failed" | "blocked" | "waiting_external";

export interface TaskSubtaskRecord {
  id: string;
  taskId: string;
  businessId: string;
  seq: number;
  title: string;
  status: SubtaskStatus;
  externalJobId: string | null;
  resultSummary: string | null;
  errorText: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubtaskProgressSummary {
  total: number;
  done: number;
  failed: number;
  blocked: number;
  waitingExternal: number;
  running: number;
  pending: number;
  progressPct: number;
  aggregateStatus: "pending" | "running" | "waiting" | "done" | "partial_success" | "blocked" | "failed";
}

export interface AdmissionMetrics {
  cpuLoad1m?: number;
  ramUsagePct?: number;
  /** Defer P3/P4 tasks above this CPU load (default 3.2 on 4-vCPU VPS). */
  highCpuLoad?: number;
  /** Defer P3/P4 tasks above this RAM % (default 85%). */
  highRamPct?: number;
}

export interface ScheduleDecision {
  task: Task | undefined;
  effectivePriority?: number;
  deferredCount: number;
  reason: string;
}

/**
 * Selects the next queued task using:
 * 1. Priority P0 (0) .. P4 (4)
 * 2. Priority Aging: every `agingIntervalMs` waiting boosts effective priority by 1 (up to P1)
 * 3. Multi-tenant Fairness: prefers a different businessId than `lastBusinessId` when priorities tie
 * 4. Resource-Aware Admission Control: defers P3/P4 background tasks under high CPU/RAM load
 */
export function pickNextQueuedTask(
  tasks: readonly Task[],
  opts: {
    now?: number;
    agingIntervalMs?: number;
    lastBusinessId?: string;
    admission?: AdmissionMetrics;
  } = {},
): ScheduleDecision {
  const now = opts.now ?? Date.now();
  const agingIntervalMs = Math.max(1000, opts.agingIntervalMs ?? 60_000);
  const queued = tasks.filter((t) => t.status === "queued");
  if (queued.length === 0) return { task: undefined, deferredCount: 0, reason: "queue_empty" };

  const adm = opts.admission;
  const highPressure = Boolean(
    adm &&
      ((typeof adm.cpuLoad1m === "number" && adm.cpuLoad1m >= (adm.highCpuLoad ?? 3.2)) ||
        (typeof adm.ramUsagePct === "number" && adm.ramUsagePct >= (adm.highRamPct ?? 85))),
  );

  let deferredCount = 0;
  const eligible: Array<{ task: Task; effPrio: number; createdMs: number; fairPenalty: number }> = [];

  for (const t of queued) {
    const basePrio = typeof t.priority === "number" ? Math.max(0, Math.min(4, Math.round(t.priority))) : 2;
    const createdMs = Date.parse(t.createdAt) || now;
    const waitedMs = Math.max(0, now - createdMs);
    const boost = basePrio <= 1 ? 0 : Math.floor(waitedMs / agingIntervalMs);
    const effPrio = basePrio === 0 ? 0 : Math.max(1, basePrio - boost);

    // Under high host pressure, admit P0/P1/P2 but defer background P3/P4
    if (highPressure && effPrio >= 3) {
      deferredCount += 1;
      continue;
    }

    const biz = t.businessId || "default";
    const fairPenalty = opts.lastBusinessId && biz === opts.lastBusinessId ? 1 : 0;
    eligible.push({ task: t, effPrio, createdMs, fairPenalty });
  }

  if (eligible.length === 0) {
    return { task: undefined, deferredCount, reason: "deferred_high_resource_pressure" };
  }

  eligible.sort(
    (a, b) => a.effPrio - b.effPrio || a.fairPenalty - b.fairPenalty || a.createdMs - b.createdMs,
  );
  const chosen = eligible[0]!;
  return {
    task: chosen.task,
    effectivePriority: chosen.effPrio,
    deferredCount,
    reason: chosen.fairPenalty === 0 && opts.lastBusinessId ? "priority_with_tenant_fairness" : "priority_aging",
  };
}

/** Checks per-task time & cost budgets cleanly. */
export function checkTaskBudget(
  task: Pick<Task, "startedAt" | "budgetMs" | "budgetUsd" | "spentUsd">,
  nowMs = Date.now(),
): { ok: boolean; reason?: string; elapsedMs: number } {
  const started = task.startedAt ? Date.parse(task.startedAt) : nowMs;
  const elapsedMs = Math.max(0, nowMs - (Number.isFinite(started) ? started : nowMs));
  if (typeof task.budgetMs === "number" && task.budgetMs > 0 && elapsedMs > task.budgetMs) {
    return { ok: false, reason: `time_budget_exceeded_${elapsedMs}ms_gt_${task.budgetMs}ms`, elapsedMs };
  }
  if (
    typeof task.budgetUsd === "number" &&
    task.budgetUsd > 0 &&
    typeof task.spentUsd === "number" &&
    task.spentUsd >= task.budgetUsd
  ) {
    return { ok: false, reason: `cost_budget_exceeded_${task.spentUsd}_gte_${task.budgetUsd}`, elapsedMs };
  }
  return { ok: true, elapsedMs };
}

export class SubtaskStore {
  constructor(private readonly store: DurableStore) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS task_subtasks (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        business_id TEXT NOT NULL DEFAULT 'default',
        seq INTEGER NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        external_job_id TEXT,
        result_summary TEXT,
        error_text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_subtasks_task_seq ON task_subtasks(task_id, seq);
      CREATE INDEX IF NOT EXISTS idx_subtasks_external_job ON task_subtasks(external_job_id);
    `);
  }

  private mapRow(r: Record<string, any>): TaskSubtaskRecord {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      businessId: String(r.business_id),
      seq: Number(r.seq),
      title: String(r.title),
      status: String(r.status) as SubtaskStatus,
      externalJobId: r.external_job_id ? String(r.external_job_id) : null,
      resultSummary: r.result_summary ? String(r.result_summary) : null,
      errorText: r.error_text ? String(r.error_text) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  createBatch(
    taskId: string,
    businessId: string,
    titles: readonly string[],
    nowIso = new Date().toISOString(),
  ): TaskSubtaskRecord[] {
    const prev = this.store.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM task_subtasks WHERE task_id = ?")
      .get(taskId) as { max_seq: number } | undefined;
    let seq = Number(prev?.max_seq ?? 0);

    const ins = this.store.db.prepare(`
      INSERT INTO task_subtasks (
        id, task_id, business_id, seq, title, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
    `);

    const created: TaskSubtaskRecord[] = [];
    this.store.db.exec("BEGIN");
    try {
      for (const rawTitle of titles) {
        seq += 1;
        const id = `sub_${randomBytes(5).toString("hex")}`;
        const title = String(rawTitle || `Item ${seq}`).trim().slice(0, 200);
        ins.run(id, taskId, businessId || "default", seq, title, nowIso, nowIso);
        created.push({
          id,
          taskId,
          businessId: businessId || "default",
          seq,
          title,
          status: "pending",
          externalJobId: null,
          resultSummary: null,
          errorText: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
      this.store.db.exec("COMMIT");
    } catch (err) {
      this.store.db.exec("ROLLBACK");
      throw err;
    }
    return created;
  }

  updateStatus(
    subtaskId: string,
    patch: { status: SubtaskStatus; externalJobId?: string | null; resultSummary?: string; errorText?: string },
    nowIso = new Date().toISOString(),
  ): TaskSubtaskRecord | undefined {
    this.store.db
      .prepare(`
        UPDATE task_subtasks
        SET status = ?,
            external_job_id = COALESCE(?, external_job_id),
            result_summary = COALESCE(?, result_summary),
            error_text = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.status,
        patch.externalJobId ?? null,
        patch.resultSummary ? patch.resultSummary.slice(0, 400) : null,
        patch.errorText ? patch.errorText.slice(0, 300) : null,
        nowIso,
        subtaskId,
      );
    const r = this.store.db.prepare("SELECT * FROM task_subtasks WHERE id = ?").get(subtaskId) as Record<string, any> | undefined;
    return r ? this.mapRow(r) : undefined;
  }

  list(taskId: string): TaskSubtaskRecord[] {
    const rows = this.store.db
      .prepare("SELECT * FROM task_subtasks WHERE task_id = ? ORDER BY seq ASC")
      .all(taskId) as Array<Record<string, any>>;
    return rows.map((r) => this.mapRow(r));
  }

  computeProgress(taskId: string): SubtaskProgressSummary {
    const items = this.list(taskId);
    const total = items.length;
    if (total === 0) {
      return { total: 0, done: 0, failed: 0, blocked: 0, waitingExternal: 0, running: 0, pending: 0, progressPct: 0, aggregateStatus: "pending" };
    }
    let done = 0;
    let failed = 0;
    let blocked = 0;
    let waitingExternal = 0;
    let running = 0;
    let pending = 0;
    for (const it of items) {
      if (it.status === "done") done++;
      else if (it.status === "failed") failed++;
      else if (it.status === "blocked") blocked++;
      else if (it.status === "waiting_external") waitingExternal++;
      else if (it.status === "running") running++;
      else pending++;
    }
    const completedUnits = done + failed;
    const progressPct = Math.round((done / total) * 100);

    let aggregateStatus: SubtaskProgressSummary["aggregateStatus"] = "running";
    if (done === total) aggregateStatus = "done";
    else if (failed === total) aggregateStatus = "failed";
    else if (blocked > 0 && running === 0 && pending === 0) aggregateStatus = "blocked";
    else if (waitingExternal > 0 && running === 0 && pending === 0) aggregateStatus = "waiting";
    else if (completedUnits === total && done > 0 && failed > 0) aggregateStatus = "partial_success";
    else if (pending === total) aggregateStatus = "pending";

    return { total, done, failed, blocked, waitingExternal, running, pending, progressPct, aggregateStatus };
  }
}
