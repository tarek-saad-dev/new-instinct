import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

describe("W15.6 — Antigravity Auth Isolation, Stale-Relink Guard & Auth Failure Downgrade", () => {
  it("never marks antigravity authenticated from Gemini CLI's .gemini/oauth_creds.json, guards relink against stale files, and downgrades on auth failure", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-w15-6-"));
    const tmpJobs = path.join(tmpHome, "jobs");
    const binDir = path.join(tmpHome, "bin");
    fs.mkdirSync(binDir, { recursive: true });

    // Seed Gemini CLI credentials ONLY (must NOT authenticate antigravity!)
    const geminiDir = path.join(tmpHome, ".gemini");
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(
      path.join(geminiDir, "oauth_creds.json"),
      JSON.stringify({ access_token: "gemini_only_tok", email: "user@example.com" }),
    );

    const mockAgyJs = path.join(binDir, "mock-agy.mjs");
    fs.writeFileSync(
      mockAgyJs,
      `const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.6.7"); process.exit(0); }
if (args[0] === "-p") {
  console.error("Error: authentication required. Run 'agy login' or 'agy' to log in, then retry.");
  process.exit(1);
}
console.log("You are currently not signed in.");
console.log("INSTINCT_AUTH_URL=https://accounts.google.com/o/oauth2/auth?client_id=test");
setTimeout(() => process.exit(0), 2000);
`,
    );
    const isWin = process.platform === "win32";
    const mockAgyBin = path.join(binDir, isWin ? "mock-agy.cmd" : "mock-agy");
    fs.writeFileSync(
      mockAgyBin,
      isWin
        ? `@echo off\r\n"${process.execPath}" "${mockAgyJs}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${mockAgyJs}" "$@"\n`,
    );
    if (!isWin) fs.chmodSync(mockAgyBin, 0o755);

    const daemonPort = 16500 + Math.floor(Math.random() * 400);
    const token = "test-w15-6-tok";
    const daemon = spawn(process.execPath, [path.join(REPO_ROOT, "deploy", "worker-cli-daemon.mjs")], {
      env: {
        ...process.env,
        HOME: tmpHome,
        CLI_WORKER_PORT: String(daemonPort),
        CLI_WORKER_TOKEN: token,
        CLI_WORKER_JOBS_DIR: tmpJobs,
        DRVO_AGY_BIN: mockAgyBin,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const headers = { "content-type": "application/json", "x-worker-token": token };

    try {
      let ready = false;
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${daemonPort}/health`);
          if (r.ok) { ready = true; break; }
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(ready).toBe(true);

      // 1. With ONLY Gemini's oauth_creds.json, antigravity MUST be NEEDS_LOGIN (not AUTHENTICATED!)
      const audit1 = (await (await fetch(`http://127.0.0.1:${daemonPort}/workers/audit`, { headers })).json()) as {
        workers: Array<Record<string, any>>;
      };
      const agy1 = audit1.workers.find((w) => w.id === "antigravity");
      expect(agy1?.state).toBe("NEEDS_LOGIN");
      expect(agy1?.accountLabel).toBe("");

      // 2. Starting relink when antigravity DOES have its own creds file must NOT prematurely return "authenticated"
      const agyCredsDir = path.join(geminiDir, "antigravity-cli");
      fs.mkdirSync(agyCredsDir, { recursive: true });
      const agyCredsPath = path.join(agyCredsDir, "credentials.json");
      fs.writeFileSync(agyCredsPath, JSON.stringify({ access_token: "stale_agy_tok", email: "old@example.com" }));

      const audit2 = (await (await fetch(`http://127.0.0.1:${daemonPort}/workers/audit`, { headers })).json()) as {
        workers: Array<Record<string, any>>;
      };
      expect(audit2.workers.find((w) => w.id === "antigravity")?.state).toBe("AUTHENTICATED");

      const startRes = (await (
        await fetch(`http://127.0.0.1:${daemonPort}/workers/antigravity/login/start`, {
          method: "POST",
          headers,
          body: "{}",
        })
      ).json()) as { ok: boolean; login: Record<string, any> };
      expect(startRes.ok).toBe(true);
      expect(startRes.login.status).toBe("waiting_for_user");

      const statusRes = (await (
        await fetch(`http://127.0.0.1:${daemonPort}/workers/antigravity/login/status`, { headers })
      ).json()) as { ok: boolean; login: Record<string, any> };
      expect(statusRes.login.status).toBe("waiting_for_user");

      await fetch(`http://127.0.0.1:${daemonPort}/workers/antigravity/login/cancel`, {
        method: "POST",
        headers,
        body: "{}",
      });

      // 3. If a run fails with "authentication required", audit must immediately downgrade to NEEDS_LOGIN
      await fetch(`http://127.0.0.1:${daemonPort}/workers/run`, {
        method: "POST",
        headers,
        body: JSON.stringify({ workerId: "antigravity", prompt: "ping" }),
      });
      const audit3 = (await (await fetch(`http://127.0.0.1:${daemonPort}/workers/audit`, { headers })).json()) as {
        workers: Array<Record<string, any>>;
      };
      const agy3 = audit3.workers.find((w) => w.id === "antigravity");
      expect(agy3?.state).toBe("NEEDS_LOGIN");
      expect(String(agy3?.lastError || "")).toMatch(/authentication required/i);
    } finally {
      const closed = new Promise<void>((resolve) => daemon.once("close", () => resolve()));
      daemon.kill("SIGTERM");
      await closed;
      await new Promise((r) => setTimeout(r, 200));
      try {
        fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
      } catch {
        /* best effort on Windows if child shell still exiting */
      }
    }
  });
});
