#!/usr/bin/env node
/**
 * W15.2 — Isolated CLI Worker Sidecar Daemon (`worker-cli` container).
 * Zero external npm dependencies (uses Node 22 built-ins only).
 *
 * Exposes internal-only endpoints authenticated by `CLI_WORKER_TOKEN`:
 * - GET  /health
 * - GET  /workers/audit              (8-state audit for all 8 official CLIs)
 * - POST /workers/run                (isolated per-task execution with API-key stripping)
 * - POST /workers/:id/login/start    (official interactive device-auth / OAuth URL capture)
 * - GET  /workers/:id/login/status   (live login status + verificationUrl + deviceCode)
 * - POST /workers/:id/login/cancel   (cleanly terminates active login session)
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.CLI_WORKER_PORT || 5931);
const TOKEN = (process.env.CLI_WORKER_TOKEN || "").trim();
const HOME_DIR = process.env.HOME || "/home/worker";
const JOBS_ROOT = process.env.CLI_WORKER_JOBS_DIR || "/data/workspace/cli-jobs";
const VERIFIED_FILE = path.join(HOME_DIR, ".instinct-cli-verified.json");
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const LOGIN_TIMEOUT_MS = 10 * 60_000;

fs.mkdirSync(JOBS_ROOT, { recursive: true });

const BLOCKED_API_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "XAI_API_KEY",
  "MOONSHOT_API_KEY",
  "ZAI_API_KEY",
  "MINIMAX_API_KEY",
  "ELEVENLABS_API_KEY",
  "AI_PROVIDERS_KEY",
  "CEREBRAS_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
];

const RATE_LIMIT_RE = /(rate[\s_-]*limit|too many requests|\b429\b|quota|usage limit|hit your limit|throttl)/i;
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripAnsi(s) {
  return String(s || "").replace(ANSI_RE, "");
}

function readVerifiedMap() {
  try {
    return JSON.parse(fs.readFileSync(VERIFIED_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}

function writeVerified(workerId, preview) {
  const map = readVerifiedMap();
  map[workerId] = { verifiedAt: new Date().toISOString(), preview: String(preview || "").slice(0, 180) };
  try {
    fs.writeFileSync(VERIFIED_FILE, JSON.stringify(map, null, 2), { encoding: "utf8", mode: 0o600 });
  } catch {
    /* ignore */
  }
}

function extractJsonLinesText(raw) {
  const texts = [];
  let sessionId = null;
  let rateLimited = RATE_LIMIT_RE.test(raw);
  for (const line of String(raw || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const ev = JSON.parse(t);
      if (typeof ev.session_id === "string") sessionId = ev.session_id;
      if (typeof ev.sessionID === "string") sessionId = ev.sessionID;
      if (ev.type === "rate_limit_event" && ev.rate_limit_info?.status === "rejected") rateLimited = true;
      if (ev.type === "text" && typeof ev.part?.text === "string") texts.push(ev.part.text);
      if (ev.type === "item.completed" && typeof ev.item?.text === "string") texts.push(ev.item.text);
      if (ev.type === "message" && typeof ev.content === "string") texts.push(ev.content);
      if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
        for (const blk of ev.message.content) {
          if (blk?.type === "text" && typeof blk.text === "string") texts.push(blk.text);
        }
      }
      if (typeof ev.result === "string" && ev.type === "result") texts.push(ev.result);
    } catch {
      /* ignore non-JSON line */
    }
  }
  return { text: texts.length ? texts.join("\n").trim() : String(raw || "").trim(), sessionId, rateLimited };
}

const WORKERS = [
  {
    id: "codex",
    name: "OpenAI Codex CLI (ChatGPT Subscription)",
    priority: 1,
    bin: process.env.DRVO_CODEX_BIN || "codex",
    executionLayer: "vps_cli_codex",
    headlessSupported: true,
    authMethod: "device_auth",
    authFiles: [".codex/auth.json"],
    signInCommand: "codex login --device-auth",
    signInArgs: ["login", "--device-auth"],
    signInGuidance: "افتح الرابط الرسمي بحساب ChatGPT Plus/Pro وأدخل كود التحقق (Device Code) — يُحفظ الدخول تلقائياً بدون API Key.",
    buildExec: ({ prompt, outputSchemaPath, outputFilePath }) => {
      const args = ["exec", "--json", "--skip-git-repo-check"];
      if (outputSchemaPath) args.push("--output-schema", outputSchemaPath);
      if (outputFilePath) args.push("-o", outputFilePath);
      args.push(prompt);
      return { args };
    },
    parseStdout: extractJsonLinesText,
  },
  {
    id: "antigravity",
    name: "Antigravity CLI (agy Headless)",
    priority: 2,
    bin: process.env.DRVO_AGY_BIN || "agy",
    executionLayer: "vps_cli_antigravity",
    headlessSupported: true,
    authMethod: "oauth_url",
    authFiles: [".gemini/antigravity-cli/settings.json", ".gemini/oauth_creds.json"],
    signInCommand: "GEMINI_FORCE_FILE_STORAGE=true agy",
    signInArgs: [],
    signInGuidance: "افتح رابط Google/Antigravity OAuth الظاهر لإكمال التفويض على الـ VPS.",
    extraEnv: { GEMINI_FORCE_FILE_STORAGE: "true" },
    buildExec: ({ prompt }) => ({ args: ["-p", prompt] }),
    parseStdout: (raw) => ({ text: String(raw || "").trim(), sessionId: null, rateLimited: RATE_LIMIT_RE.test(raw) }),
  },
  {
    id: "claude",
    name: "Claude Code CLI (Pro/Max Subscription)",
    priority: 3,
    bin: process.env.DRVO_CLAUDE_BIN || "claude",
    executionLayer: "vps_cli_claude",
    headlessSupported: true,
    authMethod: "oauth_url",
    authFiles: [".claude/.credentials.json", ".claude.json"],
    signInCommand: "claude auth login",
    signInArgs: ["auth", "login"],
    signInGuidance: "افتح رابط Claude OAuth الرسمي لتسجيل الدخول باشتراك Claude Pro/Max.",
    extraEnv: { DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" },
    buildExec: ({ prompt, model }) => ({
      args: ["-p", "--output-format", "stream-json", "--verbose", "--model", model || "sonnet", "--permission-mode", "dontAsk"],
      stdinPrompt: prompt,
    }),
    parseStdout: extractJsonLinesText,
  },
  {
    id: "opencode",
    name: "OpenCode CLI",
    priority: 4,
    bin: process.env.DRVO_OPENCODE_BIN || "opencode",
    executionLayer: "vps_cli_opencode",
    headlessSupported: true,
    authMethod: "oauth_url",
    authFiles: [".local/share/opencode/auth.json"],
    signInCommand: "opencode auth login",
    signInArgs: ["auth", "login"],
    signInGuidance: "يدعم OpenCode الموديلات المجانية المدمجة أو ربط حسابك عبر opencode auth login.",
    buildExec: ({ prompt, model }) => ({
      args: ["run", "--standalone", "--format", "json", "--model", model || "opencode/deepseek-v4.1-flash-free"],
      stdinPrompt: prompt,
    }),
    parseStdout: extractJsonLinesText,
  },
  {
    id: "kilo",
    name: "Kilo CLI",
    priority: 5,
    bin: process.env.DRVO_KILO_BIN || "kilo",
    executionLayer: "vps_cli_kilo",
    headlessSupported: true,
    authMethod: "oauth_url",
    authFiles: [".config/kilo/config.json"],
    signInCommand: "kilo auth",
    signInArgs: ["auth"],
    signInGuidance: "اربط حساب Kilo CLI لإتاحة التنفيذ بدون API Keys.",
    extraEnv: { KILO_TELEMETRY_LEVEL: "off" },
    buildExec: ({ prompt, model }) => ({
      args: ["run", "--format", "json", "--model", model || "kilo/upstage/solar-mini-4-5-free"],
      stdinPrompt: prompt,
    }),
    parseStdout: extractJsonLinesText,
  },
  {
    id: "gemini",
    name: "Gemini CLI (Google Account OAuth)",
    priority: 6,
    bin: process.env.DRVO_GEMINI_BIN || "gemini",
    executionLayer: "vps_cli_gemini",
    headlessSupported: true,
    authMethod: "oauth_url",
    authFiles: [".gemini/oauth_creds.json"],
    signInCommand: "GEMINI_FORCE_FILE_STORAGE=true gemini",
    signInArgs: [],
    signInGuidance: "افتح رابط Google OAuth الرسمي لحفظ جلسة حسابك الشخصي بدون Gemini API Key.",
    extraEnv: { GEMINI_FORCE_FILE_STORAGE: "true" },
    buildExec: ({ prompt }) => ({ args: ["-p", prompt, "--output-format", "json"] }),
    parseStdout: extractJsonLinesText,
  },
  {
    id: "freebuff",
    name: "Freebuff CLI (Interactive TUI)",
    priority: 7,
    bin: process.env.DRVO_FREEBUFF_BIN || "freebuff",
    executionLayer: "vps_cli_freebuff",
    headlessSupported: false,
    authMethod: "none",
    authFiles: [],
    signInCommand: "freebuff",
    signInArgs: [],
    signInGuidance: "Freebuff أداة TUI تفاعلية؛ غير مدعومة للتشغيل الخلفي الآلي.",
    buildExec: ({ prompt }) => ({ args: [prompt] }),
    parseStdout: (raw) => ({ text: String(raw || "").trim(), sessionId: null, rateLimited: false }),
  },
  {
    id: "ollama",
    name: "Ollama Local Inference",
    priority: 8,
    bin: process.env.DRVO_OLLAMA_BIN || "ollama",
    executionLayer: "vps_local_ollama",
    headlessSupported: true,
    authMethod: "none",
    authFiles: [],
    signInCommand: "ollama pull qwen2.5:3b",
    signInArgs: [],
    signInGuidance: "تشغيل موديلات محلية خفيفة (غير مثبتة حالياً للحفاظ على RAM الـ VPS).",
    buildExec: ({ prompt, model }) => ({ args: ["run", model || "qwen2.5:3b", prompt] }),
    parseStdout: (raw) => ({ text: String(raw || "").trim(), sessionId: null, rateLimited: false }),
  },
];

function findWorker(id) {
  return WORKERS.find((w) => w.id === id);
}

function sanitizedEnv(policyMode, extraEnv = {}) {
  const env = { ...process.env, HOME: HOME_DIR, BROWSER: "echo", ...extraEnv };
  if (policyMode === "subscription_only") {
    for (const k of BLOCKED_API_KEYS) delete env[k];
  }
  return env;
}

function hasAuthFiles(spec) {
  if (!spec.authFiles.length) return false;
  return spec.authFiles.some((rel) => {
    const p = path.join(HOME_DIR, rel);
    try {
      const st = fs.statSync(p);
      return st.isFile() && st.size > 2;
    } catch {
      return false;
    }
  });
}

async function probeWorker(spec) {
  const now = new Date().toISOString();
  const verifiedMap = readVerifiedMap();
  const prevVerified = verifiedMap[spec.id];

  if (!spec.headlessSupported) {
    return {
      id: spec.id,
      name: spec.name,
      priority: spec.priority,
      bin: spec.bin,
      state: "UNSUPPORTED",
      version: "",
      executionLayer: spec.executionLayer,
      headlessSupported: false,
      authMethod: spec.authMethod,
      signInCommand: spec.signInCommand,
      signInGuidance: spec.signInGuidance,
      lastVerifiedAt: null,
      lastVerifiedOutputPreview: "",
      lastError: spec.signInGuidance,
      checkedAt: now,
    };
  }

  let version = "";
  let installed = false;
  try {
    const { stdout, stderr } = await execFileAsync(spec.bin, ["--version"], {
      timeout: 5_000,
      env: sanitizedEnv("subscription_only", spec.extraEnv),
      shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(spec.bin),
    });
    version = `${stdout || stderr || ""}`.trim().split(/\r?\n/)[0]?.slice(0, 80) || "installed";
    installed = true;
  } catch {
    installed = false;
  }

  if (!installed) {
    return {
      id: spec.id,
      name: spec.name,
      priority: spec.priority,
      bin: spec.bin,
      state: "NOT_INSTALLED",
      version: "",
      executionLayer: spec.executionLayer,
      headlessSupported: true,
      authMethod: spec.authMethod,
      signInCommand: spec.signInCommand,
      signInGuidance: spec.signInGuidance,
      lastVerifiedAt: null,
      lastVerifiedOutputPreview: "",
      lastError: `Binary "${spec.bin}" not installed in worker-cli image.`,
      checkedAt: now,
    };
  }

  const authed = hasAuthFiles(spec);
  let state = authed ? "AUTHENTICATED" : "NEEDS_LOGIN";
  if (authed && prevVerified?.verifiedAt) {
    state = "EXECUTION_VERIFIED";
  }

  return {
    id: spec.id,
    name: spec.name,
    priority: spec.priority,
    bin: spec.bin,
    state,
    version,
    executionLayer: spec.executionLayer,
    headlessSupported: true,
    authMethod: spec.authMethod,
    signInCommand: spec.signInCommand,
    signInGuidance: spec.signInGuidance,
    lastVerifiedAt: prevVerified?.verifiedAt || null,
    lastVerifiedOutputPreview: prevVerified?.preview || "",
    lastError: state === "NEEDS_LOGIN" ? spec.signInGuidance : "",
    checkedAt: now,
  };
}

// Active interactive login sessions (keyed by workerId)
const loginSessions = new Map();

function extractLoginDetails(text) {
  const clean = stripAnsi(text);
  const urlMatch = clean.match(/https:\/\/[^\s"'<>)\]]+/i);
  // Matches typical device auth codes like ABCD-12345, WXYZ-1234, or 8-char uppercase alphanumeric after "code"
  const codeMatch =
    clean.match(/\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/) ||
    clean.match(/(?:code|enter)[:\s]+([A-Z0-9-]{6,12})\b/i);
  return {
    verificationUrl: urlMatch ? urlMatch[0].replace(/[.,;]+$/, "") : "",
    deviceCode: codeMatch ? codeMatch[1] : "",
  };
}

function startLoginSession(spec) {
  // Terminate any prior login session for this worker
  const prev = loginSessions.get(spec.id);
  if (prev?.child) {
    try {
      prev.child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    clearTimeout(prev.timer);
  }

  const startedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + LOGIN_TIMEOUT_MS).toISOString();
  const session = {
    workerId: spec.id,
    status: "waiting_for_user",
    verificationUrl: "",
    deviceCode: "",
    output: "",
    error: "",
    startedAt,
    expiresAt,
    child: null,
    timer: null,
  };
  loginSessions.set(spec.id, session);

  const child = spawn(spec.bin, spec.signInArgs, {
    cwd: HOME_DIR,
    env: sanitizedEnv("subscription_only", spec.extraEnv),
    stdio: ["pipe", "pipe", "pipe"],
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(spec.bin),
  });
  session.child = child;

  const append = (chunk) => {
    const s = stripAnsi(chunk.toString("utf8"));
    session.output = (session.output + s).slice(-6000);
    const details = extractLoginDetails(session.output);
    if (details.verificationUrl && !session.verificationUrl) session.verificationUrl = details.verificationUrl;
    if (details.deviceCode && !session.deviceCode) session.deviceCode = details.deviceCode;
    if (/successfully logged in|logged in|authenticated|login successful/i.test(session.output) || hasAuthFiles(spec)) {
      session.status = "authenticated";
    }
  };

  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  child.on("error", (err) => {
    session.status = "failed";
    session.error = err.message;
    clearTimeout(session.timer);
  });
  child.on("close", (code) => {
    clearTimeout(session.timer);
    session.child = null;
    if (hasAuthFiles(spec) || code === 0) {
      session.status = "authenticated";
    } else if (session.status === "waiting_for_user") {
      session.status = "failed";
      session.error = `Login exited with code ${code}`;
    }
  });

  session.timer = setTimeout(() => {
    if (session.status === "waiting_for_user") {
      session.status = "expired";
      session.error = "Login session timed out after 10 minutes.";
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
  }, LOGIN_TIMEOUT_MS);

  return session;
}

function serializeLoginSession(s) {
  if (!s) return { status: "idle", verificationUrl: "", deviceCode: "", recentOutput: "", error: "" };
  return {
    workerId: s.workerId,
    status: s.status,
    verificationUrl: s.verificationUrl,
    deviceCode: s.deviceCode,
    recentOutput: s.output.slice(-1200),
    error: s.error,
    startedAt: s.startedAt,
    expiresAt: s.expiresAt,
  };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2 * 1024 * 1024) throw new Error("body_too_large");
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const parts = url.pathname.replace(/^\/+|\/+$/g, "").split("/");

    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        service: "instinct-worker-cli",
        freeRamMb: Math.round(os.freemem() / (1024 * 1024)),
        activeLogins: [...loginSessions.values()].filter((s) => s.status === "waiting_for_user").length,
      });
    }

    if (TOKEN && req.headers["x-worker-token"] !== TOKEN) {
      return sendJson(res, 401, { error: "unauthorized" });
    }

    if (req.method === "GET" && url.pathname === "/workers/audit") {
      const workers = await Promise.all(WORKERS.map((w) => probeWorker(w)));
      return sendJson(res, 200, { ok: true, workers });
    }

    // POST /workers/:id/login/start
    if (req.method === "POST" && parts[0] === "workers" && parts[2] === "login" && parts[3] === "start") {
      const spec = findWorker(parts[1]);
      if (!spec) return sendJson(res, 404, { error: `Unknown worker: ${parts[1]}` });
      const probe = await probeWorker(spec);
      if (probe.state === "NOT_INSTALLED" || probe.state === "UNSUPPORTED") {
        return sendJson(res, 400, { error: probe.lastError || `Worker ${spec.id} is ${probe.state}`, state: probe.state });
      }
      const session = startLoginSession(spec);
      // Give CLI up to 3.5 seconds to print its verification URL + Device Code cleanly on first response!
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline && session.status === "waiting_for_user" && (!session.verificationUrl || (spec.authMethod === "device_auth" && !session.deviceCode))) {
        await new Promise((r) => setTimeout(r, 200));
      }
      return sendJson(res, 200, { ok: true, login: serializeLoginSession(session) });
    }

    // GET /workers/:id/login/status
    if (req.method === "GET" && parts[0] === "workers" && parts[2] === "login" && parts[3] === "status") {
      const spec = findWorker(parts[1]);
      if (!spec) return sendJson(res, 404, { error: `Unknown worker: ${parts[1]}` });
      const s = loginSessions.get(spec.id);
      if (s && s.status === "waiting_for_user" && hasAuthFiles(spec)) {
        s.status = "authenticated";
      }
      return sendJson(res, 200, { ok: true, login: serializeLoginSession(s) });
    }

    // POST /workers/:id/login/cancel
    if (req.method === "POST" && parts[0] === "workers" && parts[2] === "login" && parts[3] === "cancel") {
      const s = loginSessions.get(parts[1]);
      if (s?.child) {
        try {
          s.child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
        clearTimeout(s.timer);
        s.status = "expired";
        s.error = "Cancelled by owner";
      }
      return sendJson(res, 200, { ok: true });
    }

    // POST /workers/run
    if (req.method === "POST" && url.pathname === "/workers/run") {
      const body = await readBody(req);
      const spec = findWorker(String(body.workerId || "").trim());
      const prompt = String(body.prompt || "");
      if (!spec || !prompt) return sendJson(res, 400, { error: "workerId and prompt are required" });

      const jobId = String(body.jobId || `clij_${randomBytes(5).toString("hex")}`);
      const policyMode = String(body.policyMode || "subscription_only");
      const timeoutMs = Math.max(5_000, Math.min(600_000, Number(body.timeoutMs || 180_000)));
      const jobDir = path.join(JOBS_ROOT, jobId);
      const workDir = path.join(jobDir, "work");
      fs.mkdirSync(workDir, { recursive: true });

      let outputSchemaPath;
      let outputFilePath;
      if (body.outputSchema && typeof body.outputSchema === "object" && spec.id === "codex") {
        outputSchemaPath = path.join(jobDir, "schema.json");
        outputFilePath = path.join(jobDir, "final-output.json");
        fs.writeFileSync(outputSchemaPath, JSON.stringify(body.outputSchema, null, 2), "utf8");
      }

      const execSpec = spec.buildExec({
        prompt,
        model: typeof body.model === "string" ? body.model : undefined,
        outputSchemaPath,
        outputFilePath,
      });
      const t0 = Date.now();
      const childEnv = sanitizedEnv(policyMode, spec.extraEnv);

      try {
        const result = await new Promise((resolve, reject) => {
          let stdout = "";
          let stderr = "";
          let timedOut = false;
          const child = spawn(spec.bin, execSpec.args, {
            cwd: workDir,
            env: childEnv,
            stdio: ["pipe", "pipe", "pipe"],
          });
          const timer = setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGTERM");
            } catch {
              /* ignore */
            }
          }, timeoutMs);
          child.stdout?.on("data", (c) => {
            if (Buffer.byteLength(stdout, "utf8") < MAX_OUTPUT_BYTES) stdout += c.toString("utf8");
          });
          child.stderr?.on("data", (c) => {
            if (stderr.length < 4000) stderr += c.toString("utf8");
          });
          child.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ stdout, stderr, exitCode: code, timedOut });
          });
          if (execSpec.stdinPrompt !== undefined) child.stdin?.write(execSpec.stdinPrompt, "utf8");
          child.stdin?.end();
        });

        const parsed = spec.parseStdout(result.stdout);
        let outputText = parsed.text;
        if (outputFilePath && fs.existsSync(outputFilePath)) {
          const fo = fs.readFileSync(outputFilePath, "utf8").trim();
          if (fo) outputText = fo;
        }
        let status = "completed";
        if (result.timedOut) status = "timed_out";
        else if (parsed.rateLimited || RATE_LIMIT_RE.test(result.stderr)) status = "rate_limited";
        else if (result.exitCode !== 0 || !outputText) status = "failed";

        if (status === "completed" && outputText.trim().length > 0) {
          writeVerified(spec.id, outputText);
        }

        return sendJson(res, status === "completed" ? 200 : 500, {
          id: jobId,
          workerId: spec.id,
          status,
          outputText,
          stderrExcerpt: stripAnsi(result.stderr).slice(0, 2000),
          exitCode: result.exitCode,
          sessionId: parsed.sessionId,
          durationMs: Math.max(1, Date.now() - t0),
        });
      } finally {
        try {
          fs.rmSync(jobDir, { recursive: true, force: true });
        } catch {
          /* best effort cleanup */
        }
      }
    }

    return sendJson(res, 404, { error: "not_found" });
  } catch (err) {
    return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[worker-cli] listening on 0.0.0.0:${PORT} (home=${HOME_DIR}, jobs=${JOBS_ROOT})`);
});
