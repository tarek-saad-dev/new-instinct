#!/usr/bin/env node
/**
 * W15.2 / W15.3 — Isolated CLI Worker Sidecar Daemon (`worker-cli` container).
 * Zero external npm dependencies (uses Node 22 built-ins + python3 PTY on Linux).
 *
 * Exposes internal-only endpoints authenticated by `CLI_WORKER_TOKEN`:
 * - GET  /health
 * - GET  /workers/audit              (8-state audit via independent CLI auth verification)
 * - POST /workers/run                (isolated per-task execution with API-key stripping)
 * - POST /workers/:id/login/start    (official interactive PTY/stdin login + OAuth/Device URL capture)
 * - POST /workers/:id/login/submit   (securely forwards pasted OAuth auth code to active CLI session; never logs codes)
 * - GET  /workers/:id/login/status   (live login status + verificationUrl + deviceCode + acceptsCodeInput)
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
// Order matters: match OSC (\x1B]...\x07 or ST) and CSI (\x1B[...) BEFORE single-char escapes ([@-Z\\-_])
const ANSI_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\^_])/g;

// Lightweight Python3 PTY bridge for Linux containers so interactive CLIs (claude, gemini, agy, etc.)
// see isatty(0)==True, stay alive waiting for pasted auth codes, and accept stdin writes cleanly.
const PYTHON_PTY_BRIDGE = `
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios
cmd = sys.argv[1:]
master, slave = pty.openpty()
# Wide 2000-col PTY prevents terminal line-wrapping of long OAuth authorize URLs!
try:
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 2000, 0, 0))
except Exception:
    pass
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
def forward_term(signum, frame):
    try: proc.terminate()
    except Exception: pass
signal.signal(signal.SIGTERM, forward_term)
stdin_fd = sys.stdin.fileno()
stdin_open = True
try:
    while True:
        rlist = [master] + ([stdin_fd] if stdin_open else [])
        try:
            r, _, _ = select.select(rlist, [], [], 0.25)
        except Exception:
            break
        if master in r:
            try:
                data = os.read(master, 4096)
                if not data: break
                os.write(sys.stdout.fileno(), data)
            except OSError:
                break
        if stdin_open and stdin_fd in r:
            try:
                data = os.read(stdin_fd, 4096)
                if not data:
                    stdin_open = False
                else:
                    os.write(master, data)
            except OSError:
                stdin_open = False
        if proc.poll() is not None:
            # drain remaining output
            while True:
                r2, _, _ = select.select([master], [], [], 0.05)
                if master not in r2: break
                try:
                    data = os.read(master, 4096)
                    if not data: break
                    os.write(sys.stdout.fileno(), data)
                except OSError:
                    break
            break
finally:
    try: os.close(master)
    except Exception: pass
sys.exit(proc.wait() if proc.poll() is None else proc.returncode)
`;

function stripAnsi(s) {
  return String(s || "").replace(ANSI_RE, "");
}

function scrubSecrets(text, secretSet) {
  let out = String(text || "");
  if (secretSet) {
    for (const sec of secretSet) {
      if (sec && sec.length >= 4) {
        out = out.split(sec).join("[REDACTED]");
      }
    }
  }
  // Redact OAuth tokens, JWTs, API keys, and pasted code hashes if echoed by a CLI
  out = out
    .replace(/\b(sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|ya29\.[A-Za-z0-9._-]{16,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,})\b/g, "[REDACTED_TOKEN]")
    .replace(/([?&](?:code|access_token|refresh_token|id_token)=)[^&\s]+/gi, "$1[REDACTED]");
  return out;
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

function readJsonFile(relPath) {
  const p = path.join(HOME_DIR, relPath);
  try {
    const raw = fs.readFileSync(p, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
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
    acceptsCodeInput: false,
    usePtyForLogin: false,
    authFiles: [".codex/auth.json"],
    signInCommand: "codex login --device-auth",
    signInArgs: ["login", "--device-auth"],
    signInGuidance: "افتح الرابط الرسمي بحساب ChatGPT Plus/Pro وأدخل كود التحقق (Device Code) — يُحفظ الدخول تلقائياً بدون API Key.",
    checkAuth: async (spec) => {
      const auth = readJsonFile(".codex/auth.json");
      if (auth && typeof auth === "object") {
        const hasToken = Boolean(
          auth.tokens?.access_token ||
          auth.tokens?.refresh_token ||
          auth.tokens?.id_token ||
          auth.access_token ||
          auth.refresh_token,
        );
        if (hasToken) return { authenticated: true, accountLabel: auth.email || "ChatGPT Subscription" };
      }
      try {
        const { stdout, stderr } = await execFileAsync(spec.bin, ["login", "status"], {
          timeout: 5_000,
          env: sanitizedEnv("subscription_only", spec.extraEnv),
          shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(spec.bin),
        });
        const out = stripAnsi(`${stdout}\n${stderr}`);
        if (/logged in/i.test(out) && !/not logged in/i.test(out)) {
          return { authenticated: true, accountLabel: "ChatGPT Subscription" };
        }
      } catch {
        /* not authenticated */
      }
      return { authenticated: false, accountLabel: "" };
    },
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
    acceptsCodeInput: true,
    usePtyForLogin: true,
    authFiles: [".gemini/oauth_creds.json", ".gemini/antigravity-cli/credentials.json"],
    signInCommand: "GEMINI_FORCE_FILE_STORAGE=true agy",
    signInArgs: [],
    signInGuidance: "افتح رابط Google/Antigravity OAuth الظاهر ثم الصق كود التفويض في الحقل أدناه لإكمال الربط.",
    extraEnv: { GEMINI_FORCE_FILE_STORAGE: "true" },
    checkAuth: async () => {
      const oauth = readJsonFile(".gemini/oauth_creds.json");
      if (oauth && (oauth.access_token || oauth.refresh_token)) {
        return { authenticated: true, accountLabel: oauth.email || "Google Account" };
      }
      const agyCreds = readJsonFile(".gemini/antigravity-cli/credentials.json");
      if (agyCreds && (agyCreds.access_token || agyCreds.refresh_token || agyCreds.token)) {
        return { authenticated: true, accountLabel: agyCreds.email || "Antigravity Account" };
      }
      return { authenticated: false, accountLabel: "" };
    },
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
    acceptsCodeInput: true,
    usePtyForLogin: true,
    // IMPORTANT: NEVER include .claude.json here — Claude writes non-auth preferences there!
    authFiles: [".claude/.credentials.json"],
    signInCommand: "claude auth login",
    signInArgs: ["auth", "login"],
    signInGuidance: "افتح رابط Claude OAuth الرسمي، انسخ كود التفويض (Authentication Code) من الصفحة، والصقه في حقل الكود أدناه.",
    extraEnv: { DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" },
    checkAuth: async (spec) => {
      // Independent verification via official `claude auth status`
      try {
        const { stdout, stderr } = await execFileAsync(spec.bin, ["auth", "status"], {
          timeout: 6_000,
          env: sanitizedEnv("subscription_only", spec.extraEnv),
          shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(spec.bin),
        });
        const raw = stripAnsi(`${stdout}\n${stderr}`).trim();
        try {
          const parsed = JSON.parse(stdout.trim());
          if (parsed && parsed.loggedIn === true) {
            return { authenticated: true, accountLabel: parsed.email || parsed.subscriptionType || "Claude Subscription" };
          }
          if (parsed && parsed.loggedIn === false) {
            return { authenticated: false, accountLabel: "" };
          }
        } catch {
          /* non-JSON output */
        }
        if (/loggedIn["\s:=]+true/i.test(raw) || (/logged in/i.test(raw) && !/not logged in|loggedIn["\s:=]+false/i.test(raw))) {
          return { authenticated: true, accountLabel: "Claude Subscription" };
        }
      } catch {
        /* claude auth status returned non-zero (not logged in) */
      }
      // Fallback: check actual OAuth credentials file (.claude/.credentials.json ONLY)
      const creds = readJsonFile(".claude/.credentials.json");
      if (creds && (creds.claudeAiOauth?.accessToken || creds.claudeAiOauth?.refreshToken)) {
        return { authenticated: true, accountLabel: creds.claudeAiOauth?.subscriptionType || "Claude Subscription" };
      }
      return { authenticated: false, accountLabel: "" };
    },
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
    acceptsCodeInput: true,
    usePtyForLogin: true,
    authFiles: [".local/share/opencode/auth.json"],
    signInCommand: "opencode auth login",
    signInArgs: ["auth", "login"],
    signInGuidance: "افتح رابط التفويض أو الصق كود الربط عند الطلب لتفعيل OpenCode CLI.",
    checkAuth: async () => {
      const auth = readJsonFile(".local/share/opencode/auth.json");
      if (auth && typeof auth === "object" && Object.keys(auth).length > 0) {
        return { authenticated: true, accountLabel: "OpenCode Connected" };
      }
      return { authenticated: false, accountLabel: "" };
    },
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
    acceptsCodeInput: true,
    usePtyForLogin: true,
    authFiles: [".config/kilo/config.json"],
    signInCommand: "kilo auth",
    signInArgs: ["auth"],
    signInGuidance: "اربط حساب Kilo CLI عبر الرابط/الكود لإتاحة التنفيذ بدون API Keys.",
    extraEnv: { KILO_TELEMETRY_LEVEL: "off" },
    checkAuth: async () => {
      const cfg = readJsonFile(".config/kilo/config.json");
      if (cfg && typeof cfg === "object" && Object.keys(cfg).length > 0) {
        return { authenticated: true, accountLabel: "Kilo Connected" };
      }
      return { authenticated: false, accountLabel: "" };
    },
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
    acceptsCodeInput: true,
    usePtyForLogin: true,
    authFiles: [".gemini/oauth_creds.json"],
    signInCommand: "GEMINI_FORCE_FILE_STORAGE=true gemini",
    signInArgs: [],
    signInGuidance: "افتح رابط Google OAuth الرسمي ثم الصق كود التفويض في حقل الكود أدناه لحفظ الجلسة بدون Gemini API Key.",
    extraEnv: { GEMINI_FORCE_FILE_STORAGE: "true" },
    checkAuth: async () => {
      const oauth = readJsonFile(".gemini/oauth_creds.json");
      if (oauth && (oauth.access_token || oauth.refresh_token)) {
        return { authenticated: true, accountLabel: oauth.email || "Google Account" };
      }
      return { authenticated: false, accountLabel: "" };
    },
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
    acceptsCodeInput: false,
    usePtyForLogin: false,
    authFiles: [],
    signInCommand: "freebuff",
    signInArgs: [],
    signInGuidance: "Freebuff أداة TUI تفاعلية؛ غير مدعومة للتشغيل الخلفي الآلي.",
    checkAuth: async () => ({ authenticated: false, accountLabel: "" }),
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
    acceptsCodeInput: false,
    usePtyForLogin: false,
    authFiles: [],
    signInCommand: "ollama pull qwen2.5:3b",
    signInArgs: [],
    signInGuidance: "تشغيل موديلات محلية خفيفة (غير مثبتة حالياً للحفاظ على RAM الـ VPS).",
    checkAuth: async () => ({ authenticated: false, accountLabel: "" }),
    buildExec: ({ prompt, model }) => ({ args: ["run", model || "qwen2.5:3b", prompt] }),
    parseStdout: (raw) => ({ text: String(raw || "").trim(), sessionId: null, rateLimited: false }),
  },
];

function findWorker(id) {
  return WORKERS.find((w) => w.id === id);
}

function sanitizedEnv(policyMode, extraEnv = {}) {
  const env = { ...process.env, HOME: HOME_DIR, BROWSER: "echo", TERM: "xterm-256color", ...extraEnv };
  if (policyMode === "subscription_only") {
    for (const k of BLOCKED_API_KEYS) delete env[k];
  }
  return env;
}

async function verifyAuthStatus(spec) {
  try {
    return await spec.checkAuth(spec);
  } catch {
    return { authenticated: false, accountLabel: "" };
  }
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
      acceptsCodeInput: false,
      accountLabel: "",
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
      acceptsCodeInput: Boolean(spec.acceptsCodeInput),
      accountLabel: "",
      signInCommand: spec.signInCommand,
      signInGuidance: spec.signInGuidance,
      lastVerifiedAt: null,
      lastVerifiedOutputPreview: "",
      lastError: `Binary "${spec.bin}" not installed in worker-cli image.`,
      checkedAt: now,
    };
  }

  // Independent real CLI auth verification (NEVER trusts binary presence or .claude.json alone)
  const authCheck = await verifyAuthStatus(spec);
  let state = authCheck.authenticated ? "AUTHENTICATED" : "NEEDS_LOGIN";
  if (authCheck.authenticated && prevVerified?.verifiedAt) {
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
    acceptsCodeInput: Boolean(spec.acceptsCodeInput),
    accountLabel: authCheck.accountLabel || "",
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

function extractLoginDetails(rawText, authMethod) {
  const raw = String(rawText || "");
  // 1. First extract any complete unwrapped URL inside terminal OSC 8 hyperlinks (\x1B]8;;URL\x07)
  const oscUrls = [];
  const oscRe = /\x1B\]8;;(https:\/\/[^\x07\x1B\s]+)(?:\x07|\x1B\\)/gi;
  let m;
  while ((m = oscRe.exec(raw)) !== null) {
    if (m[1]) oscUrls.push(m[1]);
  }
  const clean = stripAnsi(raw).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, " ");
  const textUrls = clean.match(/https:\/\/[^\s"'<>)\]\x00-\x1F]+/gi) || [];
  const allUrls = [...oscUrls, ...textUrls];
  const preferred =
    allUrls.find((u) => /oauth|authorize|login|device|auth|accounts\.google|claude\.ai/i.test(u)) ||
    allUrls[0] ||
    "";
  const verificationUrl = preferred ? preferred.replace(/[.,;]+$/, "") : "";

  let deviceCode = "";
  if (authMethod === "device_auth") {
    const codeMatch =
      clean.match(/\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/) ||
      clean.match(/(?:code|enter)[:\s]+([A-Z0-9-]{6,12})\b/i);
    deviceCode = codeMatch ? codeMatch[1] : "";
  }
  return { verificationUrl, deviceCode };
}

function spawnLoginProcess(spec) {
  const env = sanitizedEnv("subscription_only", spec.extraEnv);
  if (spec.usePtyForLogin && process.platform !== "win32") {
    return spawn("python3", ["-u", "-c", PYTHON_PTY_BRIDGE, spec.bin, ...spec.signInArgs], {
      cwd: HOME_DIR,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
  return spawn(spec.bin, spec.signInArgs, {
    cwd: HOME_DIR,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(spec.bin),
  });
}

function startLoginSession(spec) {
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
    acceptsCodeInput: Boolean(spec.acceptsCodeInput),
    codeSubmitted: false,
    output: "",
    error: "",
    accountLabel: "",
    startedAt,
    expiresAt,
    child: null,
    timer: null,
    submittedSecrets: new Set(),
  };
  loginSessions.set(spec.id, session);

  const child = spawnLoginProcess(spec);
  session.child = child;

  let rawOutputBuf = "";
  const append = (chunk) => {
    const rawChunk = chunk.toString("utf8");
    rawOutputBuf = (rawOutputBuf + rawChunk).slice(-12000);
    const details = extractLoginDetails(rawOutputBuf, spec.authMethod);
    if (details.verificationUrl && details.verificationUrl.length > session.verificationUrl.length) {
      session.verificationUrl = details.verificationUrl;
    }
    if (details.deviceCode && !session.deviceCode) session.deviceCode = details.deviceCode;
    const rawStr = stripAnsi(rawChunk);
    const scrubbed = scrubSecrets(rawStr, session.submittedSecrets);
    session.output = (session.output + scrubbed).slice(-6000);
  };

  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  child.on("error", (err) => {
    session.status = "failed";
    session.error = err.message;
    session.child = null;
    clearTimeout(session.timer);
  });
  child.on("close", async (code) => {
    clearTimeout(session.timer);
    session.child = null;
    // NEVER blindly mark authenticated on exit code 0 — independently verify real CLI auth!
    const check = await verifyAuthStatus(spec);
    if (check.authenticated) {
      session.status = "authenticated";
      session.accountLabel = check.accountLabel;
      session.error = "";
    } else if (session.status === "waiting_for_user") {
      session.status = "failed";
      session.error =
        code === 0
          ? "انتهى أمر تسجيل الدخول لكن التحقق المستقل أظهر أن الجلسة غير مصدّقة بعد — اضغط «إعادة المحاولة»."
          : `انتهى أمر تسجيل الدخول برمز خطأ (${code}) بدون توثيق صالح.`;
    }
    session.submittedSecrets.clear();
  });

  session.timer = setTimeout(() => {
    if (session.status === "waiting_for_user") {
      session.status = "expired";
      session.error = "انتهت مهلة جلسة تسجيل الدخول (10 دقائق) — اضغط «إعادة المحاولة».";
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      session.submittedSecrets.clear();
    }
  }, LOGIN_TIMEOUT_MS);

  return session;
}

function serializeLoginSession(s) {
  if (!s) {
    return {
      status: "idle",
      verificationUrl: "",
      deviceCode: "",
      acceptsCodeInput: false,
      codeSubmitted: false,
      processAlive: false,
      accountLabel: "",
      recentOutput: "",
      error: "",
    };
  }
  return {
    workerId: s.workerId,
    status: s.status,
    verificationUrl: s.verificationUrl,
    deviceCode: s.deviceCode,
    acceptsCodeInput: Boolean(s.acceptsCodeInput),
    codeSubmitted: Boolean(s.codeSubmitted),
    processAlive: Boolean(s.child && !s.child.killed),
    accountLabel: s.accountLabel || "",
    recentOutput: scrubSecrets(s.output.slice(-1200), s.submittedSecrets),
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
      // Give CLI up to 4 seconds to print its verification URL (and Device Code for device_auth)
      const deadline = Date.now() + 4000;
      while (
        Date.now() < deadline &&
        session.status === "waiting_for_user" &&
        (!session.verificationUrl || (spec.authMethod === "device_auth" && !session.deviceCode))
      ) {
        await new Promise((r) => setTimeout(r, 200));
      }
      return sendJson(res, 200, { ok: true, login: serializeLoginSession(session) });
    }

    // POST /workers/:id/login/submit — securely forwards pasted OAuth auth code to the active CLI session
    if (req.method === "POST" && parts[0] === "workers" && parts[2] === "login" && parts[3] === "submit") {
      const spec = findWorker(parts[1]);
      if (!spec) return sendJson(res, 404, { error: `Unknown worker: ${parts[1]}` });
      const body = await readBody(req);
      const code = String(body.code || "").trim();
      if (!code || code.length < 4 || code.length > 512) {
        return sendJson(res, 400, { error: "كود التفويض غير صالح أو فارغ." });
      }
      const session = loginSessions.get(spec.id);
      if (!session || session.status !== "waiting_for_user" || !session.child || session.child.killed || !session.child.stdin?.writable) {
        return sendJson(res, 409, {
          error: "لا توجد جلسة تسجيل دخول نشطة لهذا المحرك — اضغط «إعادة المحاولة» لبدء جلسة جديدة.",
          login: serializeLoginSession(session),
        });
      }

      // Track secret solely for output scrubbing (NEVER logged, NEVER persisted)
      session.submittedSecrets.add(code);
      session.codeSubmitted = true;
      session.error = "";
      try {
        session.child.stdin.write(`${code}\n`, "utf8");
      } catch (err) {
        return sendJson(res, 500, { error: `تعذر إرسال الكود للجلسة النشطة: ${err instanceof Error ? err.message : String(err)}` });
      }

      // Wait up to 6s for the CLI to exchange the code and write real credentials, then verify independently
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && session.status === "waiting_for_user") {
        const check = await verifyAuthStatus(spec);
        if (check.authenticated) {
          session.status = "authenticated";
          session.accountLabel = check.accountLabel;
          session.error = "";
          break;
        }
        await new Promise((r) => setTimeout(r, 350));
      }

      // Scrub any echoed code from recent output immediately
      session.output = scrubSecrets(session.output, session.submittedSecrets);
      return sendJson(res, 200, { ok: true, login: serializeLoginSession(session) });
    }

    // GET /workers/:id/login/status
    if (req.method === "GET" && parts[0] === "workers" && parts[2] === "login" && parts[3] === "status") {
      const spec = findWorker(parts[1]);
      if (!spec) return sendJson(res, 404, { error: `Unknown worker: ${parts[1]}` });
      const s = loginSessions.get(spec.id);
      if (s && s.status === "waiting_for_user") {
        const check = await verifyAuthStatus(spec);
        if (check.authenticated) {
          s.status = "authenticated";
          s.accountLabel = check.accountLabel;
          s.error = "";
        }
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
        s.child = null;
        s.status = "expired";
        s.error = "تم إلغاء جلسة تسجيل الدخول.";
        s.submittedSecrets.clear();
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
            shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(spec.bin),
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
          stderrExcerpt: scrubSecrets(stripAnsi(result.stderr)).slice(0, 2000),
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
