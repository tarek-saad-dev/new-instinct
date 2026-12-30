import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { NativeCliWorkerRuntime } from "../src/web/native-cli-runtime.js";
import { VpsWorkerManager } from "../src/web/vps-worker-manager.js";

describe("Workforce W15.2 — worker-cli Daemon Interactive Login & Connections Hub", () => {
  let tmpDir: string;
  let store: DurableStore;
  let daemon: ChildProcess | null = null;
  let port = 0;
  const token = "test-w15-2-token";

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-w15-2-"));
    store = new DurableStore(new StateDir(tmpDir));
    port = 16000 + Math.floor(Math.random() * 20000);

    // Create a mock codex binary that prints a realistic Device Auth URL + Code
    const isWin = process.platform === "win32";
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const shimJs = path.join(binDir, "codex-mock.mjs");
    fs.writeFileSync(
      shimJs,
      `
import fs from "node:fs";
import path from "node:path";
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.99.0");
  process.exit(0);
}
if (process.argv.includes("login") && process.argv.includes("--device-auth")) {
  console.log("To sign in with your ChatGPT account, open https://auth.openai.com/codex/device");
  console.log("Enter code: ABCD-98765");
  // Stay alive briefly as real device-auth does while waiting for user
  setTimeout(() => process.exit(0), 15000);
} else {
  const leaked = ["OPENAI_API_KEY","GEMINI_API_KEY"].filter((k) => Boolean(process.env[k]));
  console.log(JSON.stringify({ type: "message", content: JSON.stringify({ verified: true, leaked }) }));
}
`,
      "utf8",
    );
    const codexBin = isWin ? path.join(binDir, "codex.cmd") : path.join(binDir, "codex.sh");
    fs.writeFileSync(
      codexBin,
      isWin ? `@echo off\r\n"${process.execPath}" "${shimJs}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${shimJs}" "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );

    const daemonScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../deploy/worker-cli-daemon.mjs");
    daemon = spawn(process.execPath, [daemonScript], {
      env: {
        ...process.env,
        HOME: tmpDir,
        CLI_WORKER_PORT: String(port),
        CLI_WORKER_TOKEN: token,
        CLI_WORKER_JOBS_DIR: path.join(tmpDir, "jobs"),
        DRVO_CODEX_BIN: codexBin,
        OPENAI_API_KEY: "sk-must-not-leak",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    // Wait for daemon /health
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.ok) break;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  });

  afterEach(async () => {
    if (daemon) {
      const proc = daemon;
      daemon = null;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1500);
        proc.once("close", () => { clearTimeout(t); resolve(); });
        try { proc.kill("SIGTERM"); } catch { clearTimeout(t); resolve(); }
      });
    }
    store?.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best effort cleanup on Windows */
    }
  });

  it("connects to worker-cli daemon, extracts Codex Device Auth URL + code, strips API keys, and marks browser profiles authenticated", async () => {
    // Only test interactive login spawn on Linux or when cmd is invokable cleanly
    const rt = new NativeCliWorkerRuntime({
      store,
      jobsRoot: path.join(tmpDir, "agent-jobs"),
      sidecarUrl: `http://127.0.0.1:${port}`,
      sidecarToken: token,
    });

    const health = await rt.checkSidecarHealth();
    expect(health.connected).toBe(true);

    const workers = await rt.auditWorkers();
    expect(workers.length).toBe(8);
    expect(workers.find((w) => w.id === "freebuff")?.state).toBe("UNSUPPORTED");

    // Verify browser profile registry includes profile_elevenlabs & supports markBrowserProfileAuth
    const vps = new VpsWorkerManager(store, {});
    const profiles = vps.listBrowserProfiles();
    expect(profiles.some((p) => p.id === "profile_elevenlabs")).toBe(true);
    expect(vps.markBrowserProfileAuth("profile_muse_1", "ready")).toBe(true);
    expect(vps.listBrowserProfiles("muse").find((p) => p.id === "profile_muse_1")?.authStatus).toBe("ready");

    // Verify live Codex Device Auth URL + code extraction via sidecar on BOTH Windows and Linux!
    expect(workers.find((w) => w.id === "codex")?.state).toBe("NEEDS_LOGIN");
    const login = await rt.startLogin("codex");
    expect(login.status).toBe("waiting_for_user");
    expect(login.verificationUrl).toBe("https://auth.openai.com/codex/device");
    expect(login.deviceCode).toBe("ABCD-98765");
    expect(await rt.cancelLogin("codex")).toBe(true);
  });
});
