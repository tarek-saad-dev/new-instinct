import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { ActionLedger, buildIdempotencyKey } from "../src/web/action-ledger.js";
import { ResourceLeaseManager } from "../src/web/resource-leases.js";
import { checkTaskBudget, pickNextQueuedTask, SubtaskStore } from "../src/web/long-task-scheduler.js";
import { TaskRunner, type Task } from "../src/web/tasks.js";

const dirs: string[] = [];
const stores: DurableStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempState(): StateDir {
  const dir = mkdtempSync(join(tmpdir(), "phase2b3-"));
  dirs.push(dir);
  const st = new StateDir(dir);
  st.ensure();
  return st;
}

describe("Phase 2B.3 — Adaptive Priority Scheduler, Multi-Company Fairness, External Suspension, 30-Action & 100-Item Durable Stress Tests", () => {
  it("schedules P0-P4 with priority aging, multi-company fairness (CUT/DRVO/Elegant Home), and admission control", () => {
    const baseTime = Date.parse("2026-12-28T09:00:00Z");
    const makeTask = (id: string, businessId: string, priority: number, createdOffsetMs: number): Task => ({
      id,
      title: id,
      businessId,
      priority,
      status: "queued",
      createdBy: "owner",
      createdAt: new Date(baseTime + createdOffsetMs).toISOString(),
      messages: [],
    });

    const tasks = [
      makeTask("t-cut-p3", "cut", 3, 0),
      makeTask("t-drvo-p1", "drvo", 1, 1000),
      makeTask("t-eh-p1", "elegant-home", 1, 2000),
      makeTask("t-cut-p0", "cut", 0, 3000),
    ];

    // 1. P0 owner critical always wins first
    const p0 = pickNextQueuedTask(tasks, { now: baseTime + 5000 });
    expect(p0.task?.id).toBe("t-cut-p0");

    // 2. Between two P1 tasks (drvo & elegant-home), fairness alternates away from lastBusinessId
    const withoutP0 = tasks.filter((t) => t.id !== "t-cut-p0");
    const fairPick = pickNextQueuedTask(withoutP0, { now: baseTime + 5000, lastBusinessId: "drvo" });
    expect(fairPick.task?.id).toBe("t-eh-p1");
    expect(fairPick.reason).toBe("priority_with_tenant_fairness");

    // 3. Priority aging: P3 task waiting 2.5 minutes ages up to P1 (never starves!)
    const agedPick = pickNextQueuedTask([makeTask("t-old-p3", "cut", 3, 0), makeTask("t-new-p2", "drvo", 2, 140_000)], {
      now: baseTime + 150_000,
      agingIntervalMs: 60_000,
    });
    expect(agedPick.task?.id).toBe("t-old-p3");
    expect(agedPick.effectivePriority).toBe(1);

    // 4. Resource-aware admission control: defers P3/P4 under high CPU/RAM load while admitting P0/P1!
    const highLoadDeferred = pickNextQueuedTask([makeTask("t-bg-p4", "cut", 4, 0)], {
      now: baseTime + 1000,
      admission: { cpuLoad1m: 3.8, ramUsagePct: 88 },
    });
    expect(highLoadDeferred.task).toBeUndefined();
    expect(highLoadDeferred.deferredCount).toBe(1);
    expect(highLoadDeferred.reason).toBe("deferred_high_resource_pressure");

    const highLoadP1Admitted = pickNextQueuedTask([makeTask("t-bg-p4", "cut", 4, 0), makeTask("t-live-p1", "drvo", 1, 2000)], {
      now: baseTime + 3000,
      admission: { cpuLoad1m: 3.8, ramUsagePct: 88 },
    });
    expect(highLoadP1Admitted.task?.id).toBe("t-live-p1");
  });

  it("suspends a task waiting on an external job (freeing worker for another company) and resumes cleanly on completion", async () => {
    const state = tempState();
    const durable = new DurableStore(state);
    stores.push(durable);

    const ran: string[] = [];
    const runner = new TaskRunner({
      state,
      durable,
      approvals: { pending: () => [], resolve: () => undefined },
      runtime: () => ({
        handleInbound: async (msg: any) => {
          ran.push(msg.conversationKey);
          return { reply: "finished", failed: false };
        },
        afterApproval: async () => {},
        abort: () => {},
      }),
      heldFor: () => undefined,
      log: () => {},
    });

    const ehTask = runner.create({ title: "Generate Elegant Home Video", prompt: "Render promo video", businessId: "elegant-home", priority: 1 });
    const cutTask = runner.create({ title: "CUT Daily Summary", prompt: "Summarize branches", businessId: "cut", priority: 2 });

    // Suspend Elegant Home task on external video job -> frees worker so CUT task runs immediately!
    expect(runner.suspendForExternalJob(ehTask.id, "kling_job_777", "Waiting on Kling video render")).toBe(true);
    expect(runner.get(ehTask.id)?.status).toBe("waiting");
    expect(runner.get(ehTask.id)?.waitingFor).toBe("external");
    expect(runner.get(ehTask.id)?.externalJobId).toBe("kling_job_777");

    runner.start();
    await new Promise((r) => setTimeout(r, 40));
    expect(runner.get(cutTask.id)?.status).toBe("done");

    // External video job completes -> Elegant Home task resumes and completes!
    expect(runner.completeExternalJob(ehTask.id, { ok: true, summary: "Video URL: https://cdn.example/v777.mp4" })).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(runner.get(ehTask.id)?.status).toBe("done");
    expect(ran.length).toBe(2);
  });

  it("executes a 30-action durable workflow with mid-run crash at step 15/30 and ZERO duplicate side effects on recovery", () => {
    const state = tempState();

    // Run 1: execute steps 1..15, then crash
    const d1 = new DurableStore(state);
    const ledger1 = new ActionLedger(d1);
    const runner1 = new TaskRunner({
      state,
      durable: d1,
      approvals: { pending: () => [], resolve: () => undefined },
      runtime: () => ({ handleInbound: async () => ({ reply: "ok" }), afterApproval: async () => {}, abort: () => {} }),
      heldFor: () => undefined,
      log: () => {},
    });
    const task = runner1.create({ title: "30-Action Multi-Branch Ops", prompt: "Execute 30 ops", businessId: "cut" });
    task.status = "running";

    let externalExecutions = 0;
    for (let step = 1; step <= 15; step++) {
      const k = buildIdempotencyKey({ taskId: task.id, businessId: "cut", toolName: "browser_fill", args: { step } });
      const b = ledger1.beginAction({ idempotencyKey: k, taskId: task.id, businessId: "cut", toolName: "browser_fill", args: { step } });
      if (b.proceed) {
        externalExecutions += 1;
        ledger1.completeAction(k, { ok: true, resultSummary: `step ${step} done` });
        runner1.recordCheckpoint(task.id, `Action ${step}/30`, Math.round((step / 30) * 100), { step });
      }
    }
    d1.close(); // Simulated crash at 50%!

    // Run 2: restart & replay loop 1..30 -> steps 1..15 MUST be skipped by ActionLedger, only 16..30 execute!
    const d2 = new DurableStore(state);
    stores.push(d2);
    const ledger2 = new ActionLedger(d2);
    const runner2 = new TaskRunner({
      state,
      durable: d2,
      approvals: { pending: () => [], resolve: () => undefined },
      runtime: () => ({ handleInbound: async () => ({ reply: "ok" }), afterApproval: async () => {}, abort: () => {} }),
      heldFor: () => undefined,
      log: () => {},
    });
    expect(runner2.get(task.id)?.status).toBe("interrupted");
    expect(runner2.get(task.id)?.progressPct).toBe(50);

    for (let step = 1; step <= 30; step++) {
      const k = buildIdempotencyKey({ taskId: task.id, businessId: "cut", toolName: "browser_fill", args: { step } });
      const b = ledger2.beginAction({ idempotencyKey: k, taskId: task.id, businessId: "cut", toolName: "browser_fill", args: { step } });
      if (b.proceed) {
        externalExecutions += 1;
        ledger2.completeAction(k, { ok: true, resultSummary: `step ${step} done` });
        runner2.recordCheckpoint(task.id, `Action ${step}/30`, Math.round((step / 30) * 100), { step });
      }
    }
    runner2.setAggregateOutcome(task.id, "done", 100);

    expect(externalExecutions).toBe(30); // ZERO duplicates across crash!
    expect(runner2.checkpoints(task.id)).toHaveLength(30);
    expect(runner2.get(task.id)?.status).toBe("done");
  });

  it("processes 100 independent subtasks with explicit partial_success & blocked states and low SQLite WAL growth", () => {
    const state = tempState();
    const durable = new DurableStore(state);
    stores.push(durable);
    const subtasks = new SubtaskStore(durable);
    const runner = new TaskRunner({
      state,
      durable,
      approvals: { pending: () => [], resolve: () => undefined },
      runtime: () => ({ handleInbound: async () => ({ reply: "ok" }), afterApproval: async () => {}, abort: () => {} }),
      heldFor: () => undefined,
      log: () => {},
    });

    const task = runner.create({ title: "100 Product Catalog Items", prompt: "Process 100 SKUs", businessId: "elegant-home" });
    const t0 = performance.now();
    const items = subtasks.createBatch(
      task.id,
      "elegant-home",
      Array.from({ length: 100 }, (_, i) => `SKU-${i + 1}`),
    );
    expect(items).toHaveLength(100);

    // 98 succeed, 2 fail -> explicit partial_success at 98%
    for (let i = 0; i < 100; i++) {
      subtasks.updateStatus(items[i]!.id, i === 41 || i === 87 ? { status: "failed", errorText: "missing_image" } : { status: "done", resultSummary: "ok" });
    }
    const elapsedMs = performance.now() - t0;
    const summary = subtasks.computeProgress(task.id);
    expect(summary.total).toBe(100);
    expect(summary.done).toBe(98);
    expect(summary.failed).toBe(2);
    expect(summary.progressPct).toBe(98);
    expect(summary.aggregateStatus).toBe("partial_success");
    expect(elapsedMs).toBeLessThan(1000);
    expect(durable.health().sizeBytes).toBeLessThan(2 * 1024 * 1024); // < 2MB DB size
  });

  it("validates 1-hour budget tracking and 24-hour multi-company simulated soak stability without lease leaks", () => {
    const state = tempState();
    const durable = new DurableStore(state);
    stores.push(durable);

    let virtualClock = Date.parse("2026-12-28T00:00:00Z");
    const leases = new ResourceLeaseManager(durable, { now: () => virtualClock });

    // 1-hour continuous task check with 60m budget
    const hourTask = {
      startedAt: new Date(virtualClock).toISOString(),
      budgetMs: 60 * 60_000,
      budgetUsd: 5.0,
      spentUsd: 1.2,
    };
    expect(checkTaskBudget(hourTask, virtualClock + 59 * 60_000).ok).toBe(true);
    expect(checkTaskBudget(hourTask, virtualClock + 61 * 60_000).ok).toBe(false);
    expect(checkTaskBudget({ ...hourTask, spentUsd: 5.0 }, virtualClock + 10_000).ok).toBe(false);

    // 24-hour simulated soak: 24 hourly multi-company cycles across CUT, DRVO, Elegant Home
    const businesses = ["cut", "drvo", "elegant-home"];
    for (let hour = 0; hour < 24; hour++) {
      const biz = businesses[hour % businesses.length]!;
      const acq = leases.acquire({ resource: "browser", ownerKey: `chat:task-${biz}-${hour}`, ownerKind: "agent" });
      expect(acq.acquired).toBe(true);
      // Every 6th hour simulate a crashed worker that never released its lease
      if (hour % 6 !== 0) {
        leases.release("browser", `chat:task-${biz}-${hour}`);
      }
      // Advance 1 hour -> crashed agent leases MUST self-expire cleanly!
      virtualClock += 60 * 60_000;
      leases.reconcileExpired();
    }

    expect(leases.getActive("browser")).toBeUndefined();
    expect(durable.health().activeLeaseCount).toBe(0);
  });
});
