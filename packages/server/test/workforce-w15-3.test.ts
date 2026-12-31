import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { ResourceLeaseManager } from "../src/web/resource-leases.js";
import { MultiAccountRuntime } from "../src/web/multi-account-runtime.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-w15-3-"));
  const state = new StateDir(dir);
  const durable = new DurableStore(state);
  const leases = new ResourceLeaseManager(durable);
  const ma = new MultiAccountRuntime(durable, leases);
  return {
    dir,
    state,
    durable,
    leases,
    ma,
    cleanup() {
      durable.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

describe("Instinct W15.3 — Universal Multi-Account Runtime & Session Isolation", () => {
  it("isolates Muse #1, #2, #3 (unique profileDir, downloadDir, vncWsPath) while preserving legacy default auth", () => {
    const env = makeEnv();
    try {
      const m1 = env.ma.getAccount("profile_muse_1")!;
      const m2 = env.ma.getAccount("profile_muse_2")!;
      const m3 = env.ma.getAccount("profile_muse_3")!;
      expect(m1 && m2 && m3).toBeTruthy();
      expect(m1.isLegacyShared).toBe(false);
      expect(m2.isLegacyShared).toBe(false);
      expect(m3.isLegacyShared).toBe(false);
      expect(new Set([m1.profileDir, m2.profileDir, m3.profileDir]).size).toBe(3);
      expect(new Set([m1.downloadDir, m2.downloadDir, m3.downloadDir]).size).toBe(3);
      const e1 = env.ma.enrichAccount(m1);
      const e2 = env.ma.enrichAccount(m2);
      expect(e1.vncWsPath).toBe("/vnc?account=profile_muse_1");
      expect(e2.vncWsPath).toBe("/vnc?account=profile_muse_2");
      expect(e1.vncWsPath).not.toBe(e2.vncWsPath);
      // Default Codex preserves legacy /home/worker dir
      const codex = env.ma.getAccount("codex")!;
      expect(codex.authHomeDir).toBe("/home/worker");
      // Legacy shared web profile preserved honestly
      const cg = env.ma.getAccount("profile_chatgpt")!;
      expect(cg.isLegacyShared).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it("supports dynamic CRUD (4th Muse account & 2nd CLI account) with scoped business/project/employee access", () => {
    const env = makeEnv();
    try {
      const m4 = env.ma.createAccount({
        providerId: "muse",
        displayName: "Muse Account 4",
        accountHint: "fourth.user@gmail.com",
        businessIds: ["cut"],
        projectIds: ["reels"],
        employeeIds: ["emp_creative"],
      });
      expect(m4.isDefault).toBe(false);
      expect(m4.isLegacyShared).toBe(false);
      expect(m4.maskedEmail).toBe("fou…@gmail.com");
      expect(m4.profileDir).toBe(`/home/desk/profiles/${m4.id}`);
      expect(m4.downloadDir).toBe(`/data/workspace/downloads/${m4.id}`);

      const c2 = env.ma.createAccount({
        providerId: "codex",
        displayName: "Codex Account 2",
        accountHint: "team2@company.com",
      });
      expect(c2.authHomeDir).toBe(`/home/worker/accounts/${c2.id}`);
      expect(c2.authHomeDir).not.toBe("/home/worker");

      const renamed = env.ma.updateAccount(m4.id, { displayNameAr: "Muse #4 Renamed", isEnabled: false });
      expect(renamed.displayNameAr).toBe("Muse #4 Renamed");
      expect(renamed.isEnabled).toBe(false);
      expect(renamed.profileDir).toBe(m4.profileDir); // immutable!

      // Access control strictly enforced
      expect(
        env.ma.canEmployeeAccessAccount(renamed, { businessId: "cut", projectId: "reels", employeeId: "emp_creative" }).allowed,
      ).toBe(false);

      env.ma.updateAccount(m4.id, { isEnabled: true });
      expect(
        env.ma.canEmployeeAccessAccount(env.ma.getAccount(m4.id)!, { businessId: "cut", projectId: "reels", employeeId: "emp_creative" }).allowed,
      ).toBe(true);
      expect(
        env.ma.canEmployeeAccessAccount(env.ma.getAccount(m4.id)!, { businessId: "other", projectId: "reels", employeeId: "emp_creative" }).allowed,
      ).toBe(false);

      // Safe delete refuses default account
      expect(env.ma.deleteAccount("codex").deleted).toBe(false);
      // Safe delete succeeds for unleased custom account
      expect(env.ma.deleteAccount(m4.id).deleted).toBe(true);
      expect(env.ma.getAccount(m4.id)).toBeUndefined();
    } finally {
      env.cleanup();
    }
  });

  it("enforces account-level fencing leases, FIFO wait queue, human takeover protection & anti-rotation", () => {
    const env = makeEnv();
    try {
      const a1 = env.ma.acquireAccountLease({ accountId: "profile_muse_1", employeeId: "emp_1", taskId: "task_1" });
      expect(a1.acquired).toBe(true);
      expect(a1.fencingToken ?? 0).toBeGreaterThanOrEqual(1);

      // Concurrent agent request queues cleanly without preempting emp_1
      const a2 = env.ma.acquireAccountLease({ accountId: "profile_muse_1", employeeId: "emp_2", taskId: "task_2" });
      expect(a2.acquired).toBe(false);
      expect(a2.queuePosition).toBe(1);

      // Meanwhile Muse #2 is completely independent!
      const m2 = env.ma.acquireAccountLease({ accountId: "profile_muse_2", employeeId: "emp_2", taskId: "task_2" });
      expect(m2.acquired).toBe(true);

      // Delete refused while leased
      const custom = env.ma.createAccount({ providerId: "muse", displayName: "Temp Muse" });
      const cl = env.ma.acquireAccountLease({ accountId: custom.id, employeeId: "emp_1", taskId: "t_x" });
      expect(cl.acquired).toBe(true);
      expect(env.ma.deleteAccount(custom.id).deleted).toBe(false);

      // Human takeover preempts agent and increments fencingToken!
      const tk = env.ma.acquireHumanTakeover("profile_muse_1", "Manual Muse login");
      expect(tk.acquired).toBe(true);
      expect(tk.fencingToken).toBeGreaterThan(a1.fencingToken!);

      // Stale worker with old fencingToken fails verification and cannot release human takeover
      expect(env.leases.verifyFence("account:profile_muse_1", "emp:emp_1|task:task_1", a1.fencingToken!)).toBe(false);
      expect(env.ma.releaseAccountLease("profile_muse_1", "emp_1", "task_1", a1.fencingToken)).toBe(false);

      // Anti-circumvention: marking rate limited keeps account explicitly RATE_LIMITED
      const rl = env.ma.markRateLimited("profile_muse_1", "429 quota exceeded");
      expect(rl.authState).toBe("RATE_LIMITED");
      expect(rl.lastError).toMatch(/no automatic account rotation/i);
    } finally {
      env.cleanup();
    }
  });

  it("isolates two CLI accounts under separate HOME directories inside worker-cli daemon", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-cli-iso-"));
    const tmpJobs = path.join(tmpHome, "jobs");
    const daemonPath = path.join(REPO_ROOT, "deploy", "worker-cli-daemon.mjs");
    const port = 15931 + Math.floor(Math.random() * 500);
    const token = "test-w15-3-token";

    // Seed default Codex auth ONLY in HOME_DIR (NOT in cli_codex_second)
    const defCodexDir = path.join(tmpHome, ".codex");
    fs.mkdirSync(defCodexDir, { recursive: true });
    fs.writeFileSync(
      path.join(defCodexDir, "auth.json"),
      JSON.stringify({ tokens: { access_token: "fake-default-tok" }, email: "owner@example.com" }),
    );

    // Seed a mock codex binary that prints --version cleanly
    const mockBinDir = path.join(tmpHome, "bin");
    fs.mkdirSync(mockBinDir, { recursive: true });
    const isWin = process.platform === "win32";
    const mockCodex = path.join(mockBinDir, isWin ? "mock-codex.cmd" : "mock-codex");
    fs.writeFileSync(
      mockCodex,
      isWin
        ? "@echo off\r\nif \"%1\"==\"--version\" echo codex-cli 0.180.0\r\nif \"%1\"==\"login\" exit /b 1\r\n"
        : "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'codex-cli 0.180.0'; fi\nif [ \"$1\" = \"login\" ]; then exit 1; fi\n",
    );
    if (!isWin) fs.chmodSync(mockCodex, 0o755);

    const proc = spawn(process.execPath, [daemonPath], {
      env: {
        ...process.env,
        HOME: tmpHome,
        CLI_WORKER_PORT: String(port),
        CLI_WORKER_TOKEN: token,
        CLI_WORKER_JOBS_DIR: tmpJobs,
        DRVO_CODEX_BIN: mockCodex,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      let ready = false;
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/health`);
          if (r.ok) { ready = true; break; }
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(ready).toBe(true);

      const res = await fetch(`http://127.0.0.1:${port}/workers/accounts/audit?accounts=codex:default,codex:cli_codex_second`, {
        headers: { "x-worker-token": token },
      });
      expect(res.ok).toBe(true);
      const data = (await res.json()) as { accounts: Array<Record<string, any>> };
      const def = data.accounts.find((a) => a.accountId === "default")!;
      const second = data.accounts.find((a) => a.accountId === "cli_codex_second")!;

      expect(def.state).toBe("AUTHENTICATED");
      expect(def.accountLabel).toBe("owner@example.com");
      expect(second.state).toBe("NEEDS_LOGIN"); // strictly isolated — does NOT see default's auth.json!
      expect(String(second.authHomeDir)).toContain("cli_codex_second");
      expect(def.authHomeDir).not.toBe(second.authHomeDir);
    } finally {
      const closed = new Promise<void>((resolve) => proc.once("close", () => resolve()));
      proc.kill("SIGTERM");
      await closed;
      fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
