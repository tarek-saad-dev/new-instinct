import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

describe("W15.5 — CLI Login Auto-Advance, Kilo auth login & Loopback Callback Relay", () => {
  it("invokes `kilo auth login`, auto-advances interactive menu to capture OAuth URL, and relays localhost callback URLs", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-w15-5-"));
    const tmpJobs = path.join(tmpHome, "jobs");
    const binDir = path.join(tmpHome, "bin");
    fs.mkdirSync(binDir, { recursive: true });

    // Start a mock loopback OAuth callback server (simulating Gemini CLI listening on localhost:<cbPort>)
    let receivedCode = "";
    const cbServer = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      receivedCode = u.searchParams.get("code") || "";
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve) => cbServer.listen(0, "127.0.0.1", resolve));
    const cbPort = (cbServer.address() as { port: number }).port;

    // Mock `kilo` binary written as a tiny Node script so it behaves identically on Windows & Linux!
    const mockKiloJs = path.join(binDir, "mock-kilo.mjs");
    fs.writeFileSync(
      mockKiloJs,
      `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("kilo 7.11.3"); process.exit(0); }
if (args[0] === "auth" && args[1] === "login") {
  console.log("Select provider:\\n> 1. Kilo Default\\n↑/↓ to select");
  process.stdin.resume();
  process.stdin.once("data", () => {
    console.log("INSTINCT_AUTH_URL=https://kilo.ai/oauth/device?state=abc123");
    const authDir = path.join(process.env.HOME || "", ".local", "share", "kilo");
    fs.mkdirSync(authDir, { recursive: true });
    // Wait for loopback callback completion or second stdin
    const check = setInterval(() => {
      if (fs.existsSync(path.join(authDir, "done.flag"))) {
        fs.writeFileSync(path.join(authDir, "auth.json"), JSON.stringify({ connected: true }));
        clearInterval(check);
        process.exit(0);
      }
    }, 100);
    setTimeout(() => { clearInterval(check); process.exit(0); }, 10000);
  });
} else {
  console.error("invalid args:", args.join(" "));
  process.exit(1);
}
`,
    );
    const isWin = process.platform === "win32";
    const mockKiloBin = path.join(binDir, isWin ? "mock-kilo.cmd" : "mock-kilo");
    fs.writeFileSync(
      mockKiloBin,
      isWin
        ? `@echo off\r\n"${process.execPath}" "${mockKiloJs}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${mockKiloJs}" "$@"\n`,
    );
    if (!isWin) fs.chmodSync(mockKiloBin, 0o755);

    const daemonPort = 16000 + Math.floor(Math.random() * 500);
    const token = "test-w15-5-tok";
    const daemon = spawn(process.execPath, [path.join(REPO_ROOT, "deploy", "worker-cli-daemon.mjs")], {
      env: {
        ...process.env,
        HOME: tmpHome,
        CLI_WORKER_PORT: String(daemonPort),
        CLI_WORKER_TOKEN: token,
        CLI_WORKER_JOBS_DIR: tmpJobs,
        DRVO_KILO_BIN: mockKiloBin,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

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

      const startRes = await fetch(`http://127.0.0.1:${daemonPort}/workers/kilo/login/start`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-worker-token": token },
        body: "{}",
      });
      expect(startRes.status).toBe(200);
      const startJson = (await startRes.json()) as { ok: boolean; login: Record<string, any> };
      expect(startJson.ok).toBe(true);
      expect(startJson.login.verificationUrl).toBe("https://kilo.ai/oauth/device?state=abc123");
      expect(startJson.login.status).toBe("waiting_for_user");

      // Test loopback callback URL relay (no SSH port forwarding needed!)
      const flagDir = path.join(tmpHome, ".local", "share", "kilo");
      fs.mkdirSync(flagDir, { recursive: true });
      fs.writeFileSync(path.join(flagDir, "done.flag"), "1");

      const submitRes = await fetch(`http://127.0.0.1:${daemonPort}/workers/kilo/login/submit`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-worker-token": token },
        body: JSON.stringify({ code: `http://localhost:${cbPort}/oauth2callback?code=SECRET_CB_CODE_999&state=xyz` }),
      });
      expect(submitRes.status).toBe(200);
      expect(receivedCode).toBe("SECRET_CB_CODE_999");

      const submitJson = (await submitRes.json()) as { ok: boolean; login: Record<string, any> };
      expect(submitJson.login.status).toBe("authenticated");
      // Secret MUST be scrubbed from recentOutput
      expect(String(submitJson.login.recentOutput || "")).not.toContain("SECRET_CB_CODE_999");
    } finally {
      const closed = new Promise<void>((resolve) => daemon.once("close", () => resolve()));
      daemon.kill("SIGTERM");
      await closed;
      cbServer.close();
      fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
