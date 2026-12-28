import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { BackupManager } from "../src/web/backup-manager.js";
import { TaskRunner } from "../src/web/tasks.js";

const tempDirs: string[] = [];

function mkState(): { dir: string; state: StateDir } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-p30-"));
  tempDirs.push(dir);
  return { dir, state: new StateDir(dir) };
}

function mkRunner(state: StateDir, durable?: DurableStore): TaskRunner {
  return new TaskRunner({
    state,
    durable,
    approvals: { pending: () => [], resolve: () => undefined } as any,
    runtime: () => ({
      handleInbound: async () => ({ reply: "ok" }),
      afterApproval: async () => ({ reply: "ok" }),
      abort: () => false,
    }),
    heldFor: () => undefined,
    log: () => {},
  });
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]! * 1000) / 1000;
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("Phase 3.0 — Data Safety, Zero-Pruning, Backup & Baseline", () => {
  it("persists 1,000+ tasks without destructive MAX_KEPT pruning and supports fast pagination + archive/restore", () => {
    const { state } = mkState();
    const durable = new DurableStore(state);
    try {
      const runner = mkRunner(state, durable);
      const writeLatencies: number[] = [];

      // Insert 1,050 completed tasks (well past old MAX_KEPT=200)
      for (let i = 0; i < 1050; i++) {
        const t0 = performance.now();
        const task = runner.createCompleted({
          title: `Task #${i}`,
          prompt: `Run benchmark task ${i}`,
          reply: `Done ${i}`,
        });
        // Vary businessId on every 5th task
        if (i % 5 === 0) {
          task.businessId = "cut";
          durable.upsertTask(task);
        }
        writeLatencies.push(performance.now() - t0);
      }

      expect(runner.list().length).toBe(1050);
      expect(durable.health().taskCount).toBe(1050);

      // Verify NO full-array tasks.json dual-write happened while DurableStore is active
      expect(fs.existsSync(state.path("tasks.json"))).toBe(false);

      // Verify indexed pagination
      const readLatencies: number[] = [];
      for (let i = 0; i < 20; i++) {
        const t0 = performance.now();
        const page = runner.listPaginated({ limit: 50, offset: i * 50 });
        readLatencies.push(performance.now() - t0);
        expect(page.items.length).toBe(50);
        expect(page.total).toBe(1050);
        expect(page.hasMore).toBe(true);
      }

      const cutPage = runner.listPaginated({ businessId: "cut", limit: 100 });
      expect(cutPage.total).toBe(210);
      expect(cutPage.items.length).toBe(100);

      // Archive & restore without losing data
      const firstId = runner.list()[0]!.id;
      expect(runner.archive(firstId)).toBe(true);
      expect(runner.list().length).toBe(1049);
      expect(runner.list({ includeArchived: true }).length).toBe(1050);
      expect(durable.health().archivedTaskCount).toBe(1);
      expect(runner.restore(firstId)).toBe(true);
      expect(runner.list().length).toBe(1050);
      expect(durable.health().archivedTaskCount).toBe(0);

      const writeP50 = percentile(writeLatencies, 50);
      const writeP95 = percentile(writeLatencies, 95);
      const readP50 = percentile(readLatencies, 50);
      const readP95 = percentile(readLatencies, 95);
      console.log(
        `[Phase 3.0 Bench 1050 tasks] write P50=${writeP50}ms P95=${writeP95}ms | paginated read P50=${readP50}ms P95=${readP95}ms`,
      );
      expect(readP95).toBeLessThan(50);
    } finally {
      durable.close();
    }
  }, 15_000);

  it("migrates legacy tasks.json once with exact parity and never resurrects deleted tasks", () => {
    const { state } = mkState();
    const legacyTasks = Array.from({ length: 12 }, (_, i) => ({
      id: `leg-${i}`,
      title: `Legacy Task ${i}`,
      businessId: i % 2 === 0 ? "cut" : "drvo",
      status: "done",
      createdBy: "owner",
      createdAt: new Date(Date.now() - (20 - i) * 1000).toISOString(),
      finishedAt: new Date().toISOString(),
      messages: [
        { at: new Date().toISOString(), from: "owner", text: `hi ${i}` },
        { at: new Date().toISOString(), from: "agent", text: `ok ${i}` },
      ],
    }));
    state.writeJson("tasks.json", legacyTasks);

    const durable1 = new DurableStore(state);
    try {
      const r1 = mkRunner(state, durable1);
      expect(r1.list().length).toBe(12);
      expect(fs.existsSync(state.path("tasks.json.bak-pre2b"))).toBe(true);
      // Explicitly remove one task
      expect(r1.remove("leg-0")).toBe(true);
      expect(r1.list().length).toBe(11);
    } finally {
      durable1.close();
    }

    // Restart with legacy tasks.json STILL on disk: leg-0 must NOT resurrect!
    const durable2 = new DurableStore(state);
    try {
      const r2 = mkRunner(state, durable2);
      expect(r2.list().length).toBe(11);
      expect(r2.get("leg-0")).toBeUndefined();
      expect(r2.get("leg-1")?.title).toBe("Legacy Task 1");
    } finally {
      durable2.close();
    }
  });

  it("creates encrypted backup via VACUUM INTO, verifies isolated restore parity, and detects tampering", () => {
    const { dir, state } = mkState();
    const durable = new DurableStore(state);
    const backups = new BackupManager(durable, dir, { passphrase: "test-strong-passphrase-32chars!!" });
    try {
      const runner = mkRunner(state, durable);
      const t1 = runner.createCompleted({ title: "CUT Ad", prompt: "Generate ad", reply: "Ready" });
      durable.addCheckpoint(t1.id, "Saved v1", 100, { asset: "cut-v1" });
      state.writeJson("web-chat.json", { key: "chat:main", seq: 1, lines: [{ id: 1, at: new Date().toISOString(), from: "owner", text: "hello" }] });

      const integrity = durable.verifyIntegrity();
      expect(integrity.ok).toBe(true);
      expect(integrity.fts5Supported).toBe(true);

      const res = backups.createBackup({ verify: true, label: "pre-p30" });
      expect(res.ok).toBe(true);
      expect(res.encrypted).toBe(true);
      expect(res.manifest.tableCounts.tasks).toBe(1);
      expect(res.manifest.tableCounts.task_checkpoints).toBe(1);
      expect(res.verification?.ok).toBe(true);
      expect(res.verification?.integrityCheck).toBe("ok");
      expect(res.verification?.foreignKeyErrors).toBe(0);
      expect(res.verification?.checksumMatch).toBe(true);
      expect(res.verification?.parityMatch).toBe(true);

      // Wrong passphrase must fail cleanly
      const wrongPass = backups.verifyBackup(res.path, "wrong-passphrase-123456");
      expect(wrongPass.ok).toBe(false);

      // Tampering with 1 byte must fail AES-GCM auth tag
      const raw = fs.readFileSync(res.path);
      raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
      const tamperedPath = path.join(dir, "tampered.enc");
      fs.writeFileSync(tamperedPath, raw);
      const tampered = backups.verifyBackup(tamperedPath, "test-strong-passphrase-32chars!!");
      expect(tampered.ok).toBe(false);

      // Baseline metrics should report real disk & memory & FTS5
      const baseline = backups.baselineMetrics();
      expect(baseline.fts5Supported).toBe(true);
      expect(baseline.memoryRssMb).toBeGreaterThan(0);
      expect(baseline.disk).not.toBeNull();
      expect(baseline.disk!.totalBytes).toBeGreaterThan(0);
    } finally {
      backups.close();
      durable.close();
    }
  });
});
