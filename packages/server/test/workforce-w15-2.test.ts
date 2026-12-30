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
import { buildPolicyForMode } from "../src/web/workforce-policy.js";

describe("Workforce W15.2 / W15.3 — worker-cli Interactive Device-Auth & OAuth Code-Paste Flow", () => {
  let tmpDir: string;
  let store: DurableStore;
  let daemon: ChildProcess | null = null;
  let port = 0;
  const token = "test-w15-2-token";

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-w15-2-"));
    store = new DurableStore(new StateDir(tmpDir));
    port = 16000 + Math.floor(Math.random() * 20000);

    // Pre-create a non-auth .claude.json file (proves daemon NEVER falsely marks Claude AUTHENTICATED from preferences!)
    fs.writeFileSync(path.join(tmpDir, ".claude.json"), JSON.stringify({ theme: "dark", hasCompletedOnboarding: false }), "utf8");

    const isWin = process.platform === "win32";
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });

    // 1. Mock Codex binary (Device Auth flow)
    const codexJs = path.join(binDir, "codex-mock.mjs");
    fs.writeFileSync(
      codexJs,
      `
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.99.0");
  process.exit(0);
}
if (process.argv.includes("login") && process.argv.includes("--device-auth")) {
  console.log("To sign in with your ChatGPT account, open https://auth.openai.com/codex/device");
  console.log("Enter code: ABCD-98765");
  setTimeout(() => process.exit(0), 15000);
} else if (process.argv.includes("status")) {
  console.log("Not logged in");
  process.exit(1);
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
      isWin ? `@echo off\r\n"${process.execPath}" "${codexJs}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${codexJs}" "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );

    // 2. Mock Claude Code binary (Interactive OAuth URL + paste-code flow + independent `claude auth status`)
    const claudeJs = path.join(binDir, "claude-mock.mjs");
    fs.writeFileSync(
      claudeJs,
      `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const home = process.env.HOME || ".";
const credsPath = path.join(home, ".claude", ".credentials.json");
const args = process.argv.slice(2);

if (args.includes("--version")) {
  console.log("2.1.358 (Claude Code)");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  const ok = fs.existsSync(credsPath);
  console.log(JSON.stringify({ loggedIn: ok, authMethod: ok ? "claude.ai" : "none", subscriptionType: ok ? "pro" : null }));
  process.exit(ok ? 0 : 1);
}
if (args[0] === "auth" && args[1] === "login") {
  console.log("Not logged in. Open this URL in your browser to authenticate:");
  // Emit real terminal OSC 8 hyperlink sequence to verify clean URL extraction!
  console.log("\\x1b]8;;https://claude.ai/oauth/authorize?client_id=test&response_type=code\\x07https://claude.ai/oauth/authorize?client_id=test&response_type=code\\x1b]8;;\\x07");
  console.log("Paste code here if prompted > ");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.once("line", (line) => {
    const pasted = line.trim();
    // Simulate a CLI echoing the pasted code back (daemon MUST scrub it from recentOutput!)
    console.log("Received code: " + pasted);
    if (pasted.startsWith("VALID_CLAUDE_CODE_")) {
      fs.mkdirSync(path.dirname(credsPath), { recursive: true });
      fs.writeFileSync(credsPath, JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-secret-token", subscriptionType: "pro" } }));
      console.log("Login successful!");
      rl.close();
      process.exit(0);
    } else {
      console.log("Invalid code");
      rl.close();
      process.exit(1);
    }
  });
} else if (args.includes("-p")) {
  const leaked = ["ANTHROPIC_API_KEY","OPENAI_API_KEY","GEMINI_API_KEY"].filter((k) => Boolean(process.env[k]));
  console.log(JSON.stringify({ type: "result", result: JSON.stringify({ verified: true, worker: "claude", leaked }) }));
  process.exit(0);
}
`,
      "utf8",
    );
    const claudeBin = isWin ? path.join(binDir, "claude.cmd") : path.join(binDir, "claude.sh");
    fs.writeFileSync(
      claudeBin,
      isWin ? `@echo off\r\n"${process.execPath}" "${claudeJs}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${claudeJs}" "$@"\n`,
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
        DRVO_CLAUDE_BIN: claudeBin,
        OPENAI_API_KEY: "sk-must-not-leak",
        ANTHROPIC_API_KEY: "sk-ant-must-not-leak",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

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

  it("handles Codex Device Auth + Claude OAuth paste-code submission with secret scrubbing & independent auth verification", async () => {
    const rt = new NativeCliWorkerRuntime({
      store,
      jobsRoot: path.join(tmpDir, "agent-jobs"),
      sidecarUrl: `http://127.0.0.1:${port}`,
      sidecarToken: token,
    });

    const health = await rt.checkSidecarHealth();
    expect(health.connected).toBe(true);

    // 1. Even though .claude.json exists, Claude MUST be NEEDS_LOGIN (not falsely AUTHENTICATED!)
    const initialWorkers = await rt.auditWorkers();
    expect(initialWorkers.find((w) => w.id === "codex")?.state).toBe("NEEDS_LOGIN");
    expect(initialWorkers.find((w) => w.id === "claude")?.state).toBe("NEEDS_LOGIN");
    expect(initialWorkers.find((w) => w.id === "freebuff")?.state).toBe("UNSUPPORTED");

    // 2. Codex Device Auth URL + code extraction
    const codexLogin = await rt.startLogin("codex");
    expect(codexLogin.status).toBe("waiting_for_user");
    expect(codexLogin.verificationUrl).toBe("https://auth.openai.com/codex/device");
    expect(codexLogin.deviceCode).toBe("ABCD-98765");
    expect(await rt.cancelLogin("codex")).toBe(true);

    // 3. Claude OAuth interactive login: stays alive, does NOT falsely report authenticated on "Not logged in"
    const claudeLogin = await rt.startLogin("claude");
    expect(claudeLogin.status).toBe("waiting_for_user");
    expect(claudeLogin.acceptsCodeInput).toBe(true);
    expect(claudeLogin.processAlive).toBe(true);
    expect(claudeLogin.verificationUrl).toBe("https://claude.ai/oauth/authorize?client_id=test&response_type=code");

    // 4. Submit pasted OAuth code -> forwarded to active process, scrubbed from output, independently verified!
    const secretCode = "VALID_CLAUDE_CODE_998877#state";
    const submitRes = await rt.submitLoginCode("claude", secretCode);
    expect(submitRes.ok).toBe(true);
    expect(submitRes.login?.status).toBe("authenticated");
    expect(submitRes.login?.recentOutput).not.toContain(secretCode);

    // 5. Independent audit confirms Claude is now AUTHENTICATED
    const postAuthWorkers = await rt.auditWorkers();
    expect(postAuthWorkers.find((w) => w.id === "claude")?.state).toBe("AUTHENTICATED");

    // 6. Real subscription-only task strips ANTHROPIC_API_KEY and upgrades Claude to EXECUTION_VERIFIED
    const job = await rt.runJob({
      workerId: "claude",
      prompt: "Verify Claude subscription execution",
      policy: buildPolicyForMode("subscription_only"),
      cleanupWorkDir: true,
    });
    expect(job.status).toBe("completed");
    const parsedOut = JSON.parse(job.outputText) as { verified: boolean; leaked: string[] };
    expect(parsedOut.verified).toBe(true);
    expect(parsedOut.leaked).toEqual([]);

    const verifiedWorkers = await rt.auditWorkers();
    expect(verifiedWorkers.find((w) => w.id === "claude")?.state).toBe("EXECUTION_VERIFIED");

    // 7. Browser profile registry check
    const vps = new VpsWorkerManager(store, {});
    expect(vps.listBrowserProfiles().some((p) => p.id === "profile_elevenlabs")).toBe(true);
  });
});
