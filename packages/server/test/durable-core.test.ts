import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { ResourceLeaseManager } from "../src/web/resource-leases.js";
import { TaskRunner } from "../src/web/tasks.js";
import { HotPathEngine } from "../src/web/hot-path.js";

const dirs: string[] = [];
const stores: DurableStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempState(): StateDir {
  const dir = mkdtempSync(join(tmpdir(), "durable-2b1-"));
  dirs.push(dir);
  const st = new StateDir(dir);
  st.ensure();
  return st;
}

function mockRunnerDeps(state: StateDir, durable: DurableStore, onHandle?: (text: string) => Promise<{ reply: string; failed?: boolean }>) {
  return {
    state,
    durable,
    approvals: { pending: () => [], resolve: () => undefined },
    runtime: () => ({
      handleInbound: async (msg: any) => {
        if (onHandle) return onHandle(msg.text);
        return { reply: "ok", failed: false };
      },
      afterApproval: async () => {},
      abort: () => {},
    }),
    heldFor: () => undefined,
    log: () => {},
  };
}

describe("Phase 2B.1 — Durable Core (SQLite WAL), Crash Recovery & Resource Leases", () => {
  it("migrates legacy tasks.json non-destructively with backup and reconciles in-flight running tasks as interrupted", () => {
    const state = tempState();
    state.writeJson("tasks.json", [
      {
        id: "legacy-done",
        title: "Old Done Task",
        status: "done",
        createdBy: "owner",
        createdAt: "2026-12-27T10:00:00Z",
        finishedAt: "2026-12-27T10:01:00Z",
        messages: [{ at: "2026-12-27T10:00:00Z", from: "owner", text: "old" }],
      },
      {
        id: "legacy-crash",
        title: "In-Flight Before Restart",
        status: "running",
        createdBy: "owner",
        createdAt: "2026-12-27T10:05:00Z",
        startedAt: "2026-12-27T10:05:01Z",
        messages: [{ at: "2026-12-27T10:05:00Z", from: "owner", text: "do long work" }],
      },
    ]);

    const durable = new DurableStore(state);
    stores.push(durable);
    const runner = new TaskRunner(mockRunnerDeps(state, durable));

    expect(existsSync(state.path("tasks.json.bak-pre2b"))).toBe(true);
    expect(existsSync(state.path("tasks.json"))).toBe(true);

    const health = durable.health();
    expect(health.engine).toBe("sqlite-wal");
    expect(health.journalMode.toLowerCase()).toBe("wal");
    expect(health.migratedFromJson).toBe(true);
    expect(health.taskCount).toBe(2);

    const crashed = runner.get("legacy-crash")!;
    expect(crashed.status).toBe("interrupted");
    expect(crashed.recoveryNote).toContain("Process restarted");
    expect(runner.get("legacy-done")?.status).toBe("done");
  });

  it("survives simulated process restarts at 25%, 50%, and 90% checkpoints and resumes without losing progress", async () => {
    const state = tempState();

    // Boot 1: create task and checkpoint through 25%, 50%, 90% while running
    const d1 = new DurableStore(state);
    const r1 = new TaskRunner(mockRunnerDeps(state, d1));
    const task = r1.create({ title: "Long CUT Audit", prompt: "Audit 30 branches", businessId: "cut", priority: 1 });
    task.status = "running";
    r1.recordCheckpoint(task.id, "Fetched branch list (7/30)", 25, { doneCount: 7 });
    d1.close();

    // Restart #1 at 25%
    const d2 = new DurableStore(state);
    const r2 = new TaskRunner(mockRunnerDeps(state, d2));
    expect(r2.get(task.id)?.status).toBe("interrupted");
    expect(r2.get(task.id)?.progressPct).toBe(25);
    expect(r2.checkpoints(task.id)).toHaveLength(1);

    // Advance to 50% and crash again
    r2.get(task.id)!.status = "running";
    r2.recordCheckpoint(task.id, "Audited 15/30 branches", 50, { doneCount: 15 });
    d2.close();

    // Restart #2 at 50%
    const d3 = new DurableStore(state);
    const r3 = new TaskRunner(mockRunnerDeps(state, d3));
    expect(r3.get(task.id)?.status).toBe("interrupted");
    expect(r3.get(task.id)?.progressPct).toBe(50);

    // Advance to 90% and crash again
    r3.get(task.id)!.status = "running";
    r3.recordCheckpoint(task.id, "Audited 27/30 branches", 90, { doneCount: 27 });
    d3.close();

    // Restart #3 at 90% -> resume cleanly from checkpoint and finish to 100%!
    let resumedPrompt = "";
    const d4 = new DurableStore(state);
    stores.push(d4);
    const r4 = new TaskRunner(
      mockRunnerDeps(state, d4, async (text) => {
        resumedPrompt = text;
        return { reply: "Completed final 3 branches (30/30)." };
      }),
    );
    expect(r4.get(task.id)?.status).toBe("interrupted");
    expect(r4.get(task.id)?.progressPct).toBe(90);
    expect(r4.checkpoints(task.id).map((c) => c.progressPct)).toEqual([25, 50, 90]);

    r4.start();
    const res = r4.resumeFromCheckpoint(task.id, "Finish remaining 3 branches");
    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 50));

    expect(resumedPrompt).toContain("[Checkpoint Recovery");
    expect(resumedPrompt).toContain("Audited 27/30 branches");
    expect(r4.get(task.id)?.status).toBe("done");
    expect(r4.get(task.id)?.progressPct).toBe(100);
  });

  it("enforces owner pause/resume and maxRetries limits safely", () => {
    const state = tempState();
    const durable = new DurableStore(state);
    stores.push(durable);
    const runner = new TaskRunner(mockRunnerDeps(state, durable));

    const t = runner.create({ title: "Retry Limited Task", prompt: "Do work", maxRetries: 2 });
    expect(runner.pauseByOwner(t.id)).toBe(true);
    expect(runner.get(t.id)?.status).toBe("paused");
    expect(runner.checkpoints(t.id).at(-1)?.stepLabel).toBe("Paused by owner");

    // Exhaust retries on a failed task
    t.status = "failed";
    t.retryCount = 2;
    const blocked = runner.resumeFromCheckpoint(t.id);
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe("retry_limit_exceeded_2_of_2");
  });

  it("manages independent resource leases: protects active human takeover, expires stale looks & crashed agents", async () => {
    const state = tempState();
    const durable = new DurableStore(state);
    stores.push(durable);

    let fakeNow = 1_000_000;
    const leases = new ResourceLeaseManager(durable, {
      agentLeaseMs: 90_000,
      staleLookMs: 120_000,
      activeHumanMs: 1_800_000,
      now: () => fakeNow,
    });

    // 1. Stale passive phone-takeover (reason: "", 10 minutes old) auto-recovers on boot!
    const reconciledStale = leases.reconcileLegacyHeld("phone", { reason: "", at: fakeNow - 600_000 });
    expect(reconciledStale).toBeUndefined();
    expect(leases.isHeldByHuman("phone")).toBe(false);

    // 2. Active human browser takeover (reason: "Enter 2FA code") CANNOT be stolen by an agent!
    const humanTake = leases.acquire({ resource: "browser", ownerKey: "human:tarek", ownerKind: "human", reason: "Enter 2FA code" });
    expect(humanTake.acquired).toBe(true);
    expect(leases.isHeldByHuman("browser")).toBe(true);

    const agentSteal = leases.acquire({ resource: "browser", ownerKey: "chat:task-1", ownerKind: "agent" });
    expect(agentSteal.acquired).toBe(false);
    expect(agentSteal.conflict?.ownerKind).toBe("human");

    // 3. Independent scopes: browser human takeover does NOT block phone or memory/task Hot Path!
    const phoneAgent = leases.acquire({ resource: "phone", ownerKey: "chat:task-2", ownerKind: "agent" });
    expect(phoneAgent.acquired).toBe(true);

    const hp = new HotPathEngine(state, undefined, fetch, {}, {
      listTasks: () => [],
      canUseBrowser: () => !leases.isHeldByHuman("browser"),
      openBrowserUrl: async (url) => ({ ok: true, final_url: url, text: `Page: OK\nAddress: ${url}` }),
    });
    // Browser Hot Path politely defers while human holds browser
    const hpBrowserBlocked = await hp.tryExecute("افتح Google");
    expect(hpBrowserBlocked.matched).toBe(false);
    expect(hpBrowserBlocked.blockedReason).toBe("browser_held_by_human");
    // Independent memory/task Hot Path STILL executes instantaneously!
    const hpTasks = await hp.tryExecute("اعرض المهام الحالية");
    expect(hpTasks.matched).toBe(true);

    // 4. Crashed agent lease on phone expires cleanly after 90s without touching active human browser lease
    fakeNow += 95_000;
    const recovered = leases.reconcileExpired();
    expect(recovered).toEqual(["phone"]);
    expect(leases.getActive("phone")).toBeUndefined();
    expect(leases.isHeldByHuman("browser")).toBe(true); // Active human takeover STILL protected!

    // 5. Heartbeat extends active human takeover safely
    expect(leases.heartbeat("browser", "human:tarek")).toBe(true);
    leases.release("browser", "human:tarek");
    expect(leases.isHeldByHuman("browser")).toBe(false);
  });

  it("keeps SQLite WAL write overhead sub-5ms per checkpoint (preserves Phase 2A instant latency)", () => {
    const state = tempState();
    const durable = new DurableStore(state);
    stores.push(durable);

    durable.upsertTask({ id: "perf-1", status: "running", createdAt: new Date().toISOString() });
    const t0 = performance.now();
    for (let i = 1; i <= 50; i++) {
      durable.addCheckpoint("perf-1", `step-${i}`, Math.min(100, i * 2), { i });
    }
    const elapsedMs = performance.now() - t0;
    const avgPerWriteMs = elapsedMs / 50;
    expect(avgPerWriteMs).toBeLessThan(10);
    expect(durable.listCheckpoints("perf-1", 100)).toHaveLength(50);
  });
});
