/**
 * W15.1B — Managed Native CLI Worker Runtime for Instinct AI Workforce.
 *
 * Executes official subscription-authenticated CLI tools (prioritizing Codex CLI
 * and Antigravity CLI, plus Claude Code, OpenCode, Kilo, Gemini CLI, Freebuff, Ollama)
 * inside bounded, isolated per-task working directories with:
 * - Strict 8-state readiness model (NEVER confuses binary installation with EXECUTION_VERIFIED!)
 * - Subprocess API-key stripping under subscription_only policy
 * - Durable SQLite job ledger, leasing, restart recovery, cancellation, timeouts, 4 MB output cap
 * - Streaming stdout/stderr progress events & rate-limit detection
 * - Adaptive Admission Control (max 2 concurrent CLI jobs, auto-throttled on pressure)
 * - Assisted official sign-in instructions (zero token extraction or credential sharing)
 * - Transparent sidecar bridge to isolated `worker-cli` container (`INSTINCT_CLI_WORKER_URL`)
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DurableStore } from "./durable-store.js";
import {
  AdaptiveAdmissionController,
  sanitizeEnvForPolicy,
  type WorkforceExecutionPolicy,
} from "./workforce-policy.js";

const execFileAsync = promisify(execFile);

export type WorkerReadinessState =
  | "NOT_INSTALLED"
  | "INSTALLED"
  | "NEEDS_LOGIN"
  | "AUTHENTICATED"
  | "EXECUTION_VERIFIED"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  | "UNSUPPORTED";

export type NativeCliWorkerId =
  | "codex"
  | "antigravity"
  | "claude"
  | "opencode"
  | "kilo"
  | "gemini"
  | "freebuff"
  | "ollama";

export interface NativeCliWorkerConfig {
  id: NativeCliWorkerId;
  name: string;
  priority: number;
  defaultBin: string;
  binEnv: string;
  defaultModel: string;
  executionLayer: string;
  authConfigPaths: string[];
  signInCommand: string;
  signInGuidance: string;
  headlessSupported: boolean;
  structuredOutputFlag: string;
  extraEnv?: Record<string, string>;
  buildExec: (opts: { prompt: string; model?: string; outputSchemaPath?: string; outputFilePath?: string }) => {
    args: string[];
    stdinPrompt?: string;
  };
  parseStdout: (raw: string) => { text: string; sessionId?: string; rateLimited?: boolean };
}

export interface NativeCliWorkerStatus {
  id: NativeCliWorkerId;
  accountId?: string;
  authHomeDir?: string;
  accountLabel?: string;
  name: string;
  priority: number;
  bin: string;
  state: WorkerReadinessState;
  version: string;
  executionLayer: string;
  headlessSupported: boolean;
  signInCommand: string;
  signInGuidance: string;
  lastVerifiedAt: string | null;
  lastVerifiedOutputPreview: string;
  lastError: string;
  checkedAt: string;
}

export interface CliJobRecord {
  id: string;
  workerId: NativeCliWorkerId;
  accountId?: string;
  taskId: string | null;
  employeeId: string | null;
  policyMode: string;
  apiKeysStripped: boolean;
  workDir: string;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted" | "rate_limited" | "timed_out";
  outputText: string;
  stderrExcerpt: string;
  exitCode: number | null;
  sessionId: string | null;
  durationMs: number;
  createdAt: string;
  finishedAt: string | null;
}

const RATE_LIMIT_RE = /(rate[\s_-]*limit|too many requests|\b429\b|quota|usage limit|hit your limit|throttl)/i;
const AUTH_ERROR_RE = /(not logged in|please log in|authentication required|unauthorized|401|login required|no credentials|sign in)/i;

function extractJsonLinesText(raw: string): { text: string; sessionId?: string; rateLimited: boolean } {
  const texts: string[] = [];
  let resultText = "";
  let sessionId: string | undefined;
  let rateLimited = false;
  let sawJson = false;
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const ev = JSON.parse(t) as Record<string, any>;
      sawJson = true;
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
      if (typeof ev.result === "string" && ev.type === "result") resultText = ev.result;
      if (typeof ev.response === "string" && !resultText) resultText = ev.response;
    } catch {
      /* non-JSON line */
    }
  }
  if (!sawJson && raw.trim().startsWith("{")) {
    try {
      const obj = JSON.parse(raw.trim()) as Record<string, any>;
      if (typeof obj.response === "string") resultText = obj.response;
      else if (typeof obj.result === "string") resultText = obj.result;
    } catch {
      /* ignore */
    }
  }
  const finalText = resultText || (texts.length ? texts.join("\n").trim() : raw.trim());
  if (!sawJson && !finalText && RATE_LIMIT_RE.test(raw)) rateLimited = true;
  return {
    text: finalText,
    ...(sessionId ? { sessionId } : {}),
    rateLimited,
  };
}

export const NATIVE_CLI_WORKERS: readonly NativeCliWorkerConfig[] = [
  {
    id: "codex",
    name: "OpenAI Codex CLI (ChatGPT Subscription)",
    priority: 1,
    defaultBin: "codex",
    binEnv: "DRVO_CODEX_BIN",
    defaultModel: "default",
    executionLayer: "vps_cli_codex",
    authConfigPaths: [".codex/auth.json", ".codex/config.toml"],
    signInCommand: "codex login --device-auth",
    signInGuidance: "Run `codex login --device-auth` inside the persistent worker-cli container, open the printed verification URL on any browser, sign in with your ChatGPT account, and enter the one-time device code. Credentials persist in ~/.codex/auth.json (no API key needed).",
    headlessSupported: true,
    structuredOutputFlag: "--output-schema",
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
    defaultBin: "agy",
    binEnv: "DRVO_AGY_BIN",
    defaultModel: "default",
    executionLayer: "vps_cli_antigravity",
    authConfigPaths: [".gemini/antigravity-cli/settings.json", ".gemini/oauth_creds.json"],
    signInCommand: "GEMINI_FORCE_FILE_STORAGE=true agy",
    signInGuidance: "Run `GEMINI_FORCE_FILE_STORAGE=true agy` inside the persistent worker-cli container over SSH; follow the printed remote authorization URL in your browser to sign in with your Google/Antigravity account. Headless tasks then execute via `agy -p` without needing a GUI.",
    headlessSupported: true,
    structuredOutputFlag: "prompt-json",
    extraEnv: { GEMINI_FORCE_FILE_STORAGE: "true", GEMINI_CLI_TRUST_WORKSPACE: "true" },
    buildExec: ({ prompt }) => ({ args: ["-p", prompt] }),
    parseStdout: (raw) => ({ text: raw.trim(), rateLimited: RATE_LIMIT_RE.test(raw) }),
  },
  {
    id: "claude",
    name: "Claude Code CLI (Pro/Max Subscription)",
    priority: 3,
    defaultBin: "claude",
    binEnv: "DRVO_CLAUDE_BIN",
    defaultModel: "sonnet",
    executionLayer: "vps_cli_claude",
    authConfigPaths: [".claude/.credentials.json", ".claude.json"],
    signInCommand: "claude auth login",
    signInGuidance: "Run `claude auth login` inside the persistent worker-cli container and complete the Claude Pro/Max OAuth login. Verify with `claude auth status`.",
    headlessSupported: true,
    structuredOutputFlag: "--output-format stream-json",
    extraEnv: { DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" },
    buildExec: ({ prompt, model }) => ({
      args: ["-p", "--output-format", "stream-json", "--verbose", "--model", model || "sonnet", "--permission-mode", "dontAsk"],
      stdinPrompt: prompt,
    }),
    parseStdout: extractJsonLinesText,
  },
  {
    id: "opencode",
    name: "OpenCode CLI (DRVO-Agent-Control Protocol)",
    priority: 4,
    defaultBin: "opencode",
    binEnv: "DRVO_OPENCODE_BIN",
    defaultModel: "opencode/deepseek-v4.1-flash-free",
    executionLayer: "vps_cli_opencode",
    authConfigPaths: [".local/share/opencode/auth.json"],
    signInCommand: "opencode auth login",
    signInGuidance: "Install `opencode-ai` in worker-cli container; built-in free models work standalone or connect an account via `opencode auth login`.",
    headlessSupported: true,
    structuredOutputFlag: "--format json",
    buildExec: ({ prompt, model }) => ({
      args: ["run", "--format", "json", "--model", model || "opencode/deepseek-v4.1-flash-free", prompt],
    }),
    parseStdout: extractJsonLinesText,
  },
  {
    id: "kilo",
    name: "Kilo CLI (DRVO-Agent-Control Protocol)",
    priority: 5,
    defaultBin: "kilo",
    binEnv: "DRVO_KILO_BIN",
    defaultModel: "kilo/upstage/solar-mini-4-5-free",
    executionLayer: "vps_cli_kilo",
    authConfigPaths: [".config/kilo/config.json"],
    signInCommand: "kilo auth",
    signInGuidance: "Install `@kilocode/cli` in worker-cli container and configure via `kilo auth`.",
    headlessSupported: true,
    structuredOutputFlag: "--format json",
    extraEnv: { KILO_TELEMETRY_LEVEL: "off" },
    buildExec: ({ prompt, model }) => ({
      args: ["run", "--format", "json", "--model", model || "kilo/upstage/solar-mini-4-5-free", prompt],
    }),
    parseStdout: extractJsonLinesText,
  },
  {
    id: "gemini",
    name: "Gemini CLI (Google Account OAuth)",
    priority: 6,
    defaultBin: "gemini",
    binEnv: "DRVO_GEMINI_BIN",
    defaultModel: "gemini-2.5-flash",
    executionLayer: "vps_cli_gemini",
    authConfigPaths: [".gemini/oauth_creds.json"],
    signInCommand: "GEMINI_FORCE_FILE_STORAGE=true gemini",
    signInGuidance: "Run `GEMINI_FORCE_FILE_STORAGE=true gemini` inside worker-cli with SSH port forwarding (`-L 8080:localhost:8080`) and choose 'Login with Google'.",
    headlessSupported: true,
    structuredOutputFlag: "--output-format json",
    extraEnv: { GEMINI_FORCE_FILE_STORAGE: "true", GEMINI_CLI_TRUST_WORKSPACE: "true" },
    buildExec: ({ prompt }) => ({ args: ["-p", prompt, "--output-format", "json"] }),
    parseStdout: extractJsonLinesText,
  },
  {
    id: "freebuff",
    name: "Freebuff CLI (Experimental)",
    priority: 7,
    defaultBin: "freebuff",
    binEnv: "DRVO_FREEBUFF_BIN",
    defaultModel: "default",
    executionLayer: "vps_cli_freebuff",
    authConfigPaths: [".config/freebuff"],
    signInCommand: "freebuff",
    signInGuidance: "Freebuff is primarily an interactive ad/token-funded TUI; unattended headless scripting support is limited.",
    headlessSupported: false,
    structuredOutputFlag: "none",
    buildExec: ({ prompt }) => ({ args: [prompt] }),
    parseStdout: (raw) => ({ text: raw.trim(), rateLimited: RATE_LIMIT_RE.test(raw) }),
  },
  {
    id: "ollama",
    name: "Ollama Local Models",
    priority: 8,
    defaultBin: "ollama",
    binEnv: "DRVO_OLLAMA_BIN",
    defaultModel: "qwen2.5:3b",
    executionLayer: "vps_local_ollama",
    authConfigPaths: [],
    signInCommand: "ollama pull qwen2.5:3b",
    signInGuidance: "Optional local inference (not installed yet per VPS resource limits).",
    headlessSupported: true,
    structuredOutputFlag: "prompt-json",
    buildExec: ({ prompt, model }) => ({ args: ["run", model || "qwen2.5:3b", prompt] }),
    parseStdout: (raw) => ({ text: raw.trim(), rateLimited: false }),
  },
];

export interface CliLoginStatus {
  workerId: NativeCliWorkerId;
  status: "idle" | "waiting_for_user" | "authenticated" | "failed" | "expired";
  verificationUrl: string;
  deviceCode: string;
  acceptsCodeInput?: boolean;
  codeSubmitted?: boolean;
  processAlive?: boolean;
  accountLabel?: string;
  recentOutput: string;
  error: string;
  startedAt?: string;
  expiresAt?: string;
}

export interface NativeCliRuntimeDeps {
  store: DurableStore;
  jobsRoot: string;
  env?: NodeJS.ProcessEnv;
  admission?: AdaptiveAdmissionController;
  sidecarUrl?: string;
  sidecarToken?: string;
  fetchImpl?: typeof fetch;
  spawnImpl?: typeof spawn;
  onProgress?: (ev: { jobId: string; workerId: NativeCliWorkerId; stream: "stdout" | "stderr"; chunk: string }) => void;
}

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export class NativeCliWorkerRuntime {
  private readonly store: DurableStore;
  private readonly jobsRoot: string;
  private readonly env: NodeJS.ProcessEnv;
  readonly admission: AdaptiveAdmissionController;
  private readonly sidecarUrl?: string;
  private readonly sidecarToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly spawnImpl: typeof spawn;
  private readonly onProgress?: NativeCliRuntimeDeps["onProgress"];
  private readonly runningProcs = new Map<string, { child: ChildProcess; cancelled: boolean }>();

  constructor(deps: NativeCliRuntimeDeps) {
    this.store = deps.store;
    this.jobsRoot = deps.jobsRoot;
    this.env = deps.env ?? process.env;
    this.admission = deps.admission ?? new AdaptiveAdmissionController();
    this.sidecarUrl = (deps.sidecarUrl || this.env.INSTINCT_CLI_WORKER_URL || "").trim().replace(/\/+$/, "") || undefined;
    this.sidecarToken = (deps.sidecarToken || this.env.CLI_WORKER_TOKEN || "").trim() || undefined;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.spawnImpl = deps.spawnImpl ?? spawn;
    this.onProgress = deps.onProgress;

    fs.mkdirSync(this.jobsRoot, { recursive: true });

    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_cli_worker_states (
        worker_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '',
        last_verified_at TEXT,
        last_verified_preview TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        checked_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ai_cli_worker_jobs (
        id TEXT PRIMARY KEY,
        worker_id TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        task_id TEXT,
        employee_id TEXT,
        policy_mode TEXT NOT NULL,
        api_keys_stripped INTEGER NOT NULL DEFAULT 1,
        work_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        output_text TEXT NOT NULL DEFAULT '',
        stderr_excerpt TEXT NOT NULL DEFAULT '',
        exit_code INTEGER,
        session_id TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
    `);
    this.store.ensureColumn("ai_cli_worker_jobs", "account_id", "TEXT NOT NULL DEFAULT 'default'");

    // Restart recovery: reconcile any jobs orphaned in 'running' state after a crash/restart
    this.store.db
      .prepare("UPDATE ai_cli_worker_jobs SET status = 'interrupted', finished_at = ? WHERE status = 'running'")
      .run(new Date().toISOString());
  }

  getSpec(id: NativeCliWorkerId): NativeCliWorkerConfig {
    const found = NATIVE_CLI_WORKERS.find((w) => w.id === id);
    if (!found) throw new Error(`Unknown native CLI worker: ${id}`);
    return found;
  }

  private persistedState(id: NativeCliWorkerId): Record<string, any> | undefined {
    return this.store.db.prepare("SELECT * FROM ai_cli_worker_states WHERE worker_id = ?").get(id) as Record<string, any> | undefined;
  }

  private saveState(
    id: NativeCliWorkerId,
    patch: { state: WorkerReadinessState; version?: string; lastVerifiedAt?: string | null; lastVerifiedPreview?: string; lastError?: string },
  ): void {
    const prev = this.persistedState(id);
    const now = new Date().toISOString();
    this.store.db
      .prepare(
        `INSERT INTO ai_cli_worker_states (worker_id, state, version, last_verified_at, last_verified_preview, last_error, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(worker_id) DO UPDATE SET
           state = excluded.state,
           version = excluded.version,
           last_verified_at = COALESCE(excluded.last_verified_at, ai_cli_worker_states.last_verified_at),
           last_verified_preview = CASE WHEN excluded.last_verified_preview != '' THEN excluded.last_verified_preview ELSE ai_cli_worker_states.last_verified_preview END,
           last_error = excluded.last_error,
           checked_at = excluded.checked_at`,
      )
      .run(
        id,
        patch.state,
        patch.version ?? String(prev?.version || ""),
        patch.lastVerifiedAt ?? (prev?.last_verified_at ? String(prev.last_verified_at) : null),
        patch.lastVerifiedPreview ?? String(prev?.last_verified_preview || ""),
        patch.lastError ?? "",
        now,
      );
  }

  /**
   * Probes all 8 native CLI workers and assigns strict 8-state readiness.
   * NEVER upgrades a worker to EXECUTION_VERIFIED merely because the binary exists!
   */
  async auditWorkers(): Promise<NativeCliWorkerStatus[]> {
    // If isolated worker-cli sidecar is configured, query its authoritative probe endpoint first
    if (this.sidecarUrl) {
      try {
        const res = await this.fetchImpl(`${this.sidecarUrl}/workers/audit`, {
          headers: this.sidecarToken ? { "x-worker-token": this.sidecarToken } : {},
          signal: AbortSignal.timeout(8_000),
        });
        if (res.ok) {
          const data = (await res.json()) as { workers?: NativeCliWorkerStatus[] };
          if (Array.isArray(data.workers) && data.workers.length > 0) {
            for (const w of data.workers) {
              this.saveState(w.id, {
                state: w.state,
                version: w.version,
                lastVerifiedAt: w.lastVerifiedAt,
                lastVerifiedPreview: w.lastVerifiedOutputPreview,
                lastError: w.lastError,
              });
            }
            return data.workers;
          }
        }
      } catch {
        /* fall through to local host probe */
      }
    }

    const home = this.env.HOME || os.homedir();
    const now = new Date().toISOString();

    return Promise.all(
      NATIVE_CLI_WORKERS.map(async (spec): Promise<NativeCliWorkerStatus> => {
        const bin = this.env[spec.binEnv]?.trim() || spec.defaultBin;
        const prev = this.persistedState(spec.id);

        if (!spec.headlessSupported) {
          const st: WorkerReadinessState = "UNSUPPORTED";
          this.saveState(spec.id, { state: st, lastError: spec.signInGuidance });
          return {
            id: spec.id,
            name: spec.name,
            priority: spec.priority,
            bin,
            state: st,
            version: "",
            executionLayer: spec.executionLayer,
            headlessSupported: false,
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
          const { stdout, stderr } = await execFileAsync(bin, ["--version"], {
            timeout: 3_500,
            windowsHide: true,
            shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(bin),
          });
          version = `${stdout || stderr || ""}`.trim().split(/\r?\n/)[0]?.slice(0, 80) || "installed";
          installed = true;
        } catch {
          installed = false;
        }

        if (!installed) {
          this.saveState(spec.id, { state: "NOT_INSTALLED", version: "", lastError: `Binary "${bin}" not installed.` });
          return {
            id: spec.id,
            name: spec.name,
            priority: spec.priority,
            bin,
            state: "NOT_INSTALLED",
            version: "",
            executionLayer: spec.executionLayer,
            headlessSupported: true,
            signInCommand: spec.signInCommand,
            signInGuidance: spec.signInGuidance,
            lastVerifiedAt: null,
            lastVerifiedOutputPreview: "",
            lastError: `Binary "${bin}" not installed.`,
            checkedAt: now,
          };
        }

        // Check persistent official auth config presence (never reads/exposes token contents!)
        const hasAuthFile =
          spec.authConfigPaths.length === 0 ||
          spec.authConfigPaths.some((rel) => fs.existsSync(path.join(home, rel)));

        let state: WorkerReadinessState = hasAuthFile ? "AUTHENTICATED" : "NEEDS_LOGIN";

        // Preserve EXECUTION_VERIFIED ONLY if previously verified with real output AND still authenticated
        if (hasAuthFile && prev?.state === "EXECUTION_VERIFIED" && prev?.last_verified_at) {
          state = "EXECUTION_VERIFIED";
        } else if (prev?.state === "RATE_LIMITED") {
          state = "RATE_LIMITED";
        }

        this.saveState(spec.id, { state, version, lastError: state === "NEEDS_LOGIN" ? spec.signInGuidance : "" });

        return {
          id: spec.id,
          name: spec.name,
          priority: spec.priority,
          bin,
          state,
          version,
          executionLayer: spec.executionLayer,
          headlessSupported: true,
          signInCommand: spec.signInCommand,
          signInGuidance: spec.signInGuidance,
          lastVerifiedAt: prev?.last_verified_at ? String(prev.last_verified_at) : null,
          lastVerifiedOutputPreview: String(prev?.last_verified_preview || ""),
          lastError: state === "NEEDS_LOGIN" ? spec.signInGuidance : "",
          checkedAt: now,
        };
      }),
    );
  }

  /**
   * Runs a real bounded CLI job inside an isolated per-task workspace directory,
   * stripping all inference API keys when policy forbids API keys.
   */
  async auditAccountWorkers(pairs: Array<{ workerId: NativeCliWorkerId; accountId: string }>): Promise<NativeCliWorkerStatus[]> {
    if (!pairs.length) return [];
    if (this.sidecarUrl) {
      try {
        const qs = pairs.map((p) => `${encodeURIComponent(p.workerId)}:${encodeURIComponent(p.accountId || "default")}`).join(",");
        const res = await this.fetchImpl(`${this.sidecarUrl}/workers/accounts/audit?accounts=${qs}`, {
          headers: this.sidecarToken ? { "x-worker-token": this.sidecarToken } : {},
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const data = (await res.json()) as { accounts?: NativeCliWorkerStatus[] };
          if (Array.isArray(data.accounts)) return data.accounts;
        }
      } catch {
        /* fall through to empty */
      }
    }
    return [];
  }

  async runJob(input: {
    workerId: NativeCliWorkerId;
    accountId?: string;
    prompt: string;
    policy: WorkforceExecutionPolicy;
    model?: string;
    taskId?: string;
    employeeId?: string;
    workDir?: string;
    outputSchema?: Record<string, unknown>;
    timeoutMs?: number;
    cleanupWorkDir?: boolean;
  }): Promise<CliJobRecord> {
    const spec = this.getSpec(input.workerId);
    const accountId = (input.accountId || "default").trim() || "default";
    const admission = this.admission.tryAcquire("cliJobs");
    if (!admission.admitted) {
      throw new Error(admission.reason);
    }

    const jobId = `clij_${randomBytes(5).toString("hex")}`;
    const createdAt = new Date().toISOString();
    const isolatedDir = input.workDir ? path.resolve(input.workDir) : path.join(this.jobsRoot, accountId, jobId, "work");
    fs.mkdirSync(isolatedDir, { recursive: true });
    const apiKeysStripped = !input.policy.allowPaidModelApiKeys && !input.policy.allowFreeModelApiKeys;

    this.store.db
      .prepare(
        `INSERT INTO ai_cli_worker_jobs (
          id, worker_id, account_id, task_id, employee_id, policy_mode, api_keys_stripped,
          work_dir, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(jobId, spec.id, accountId, input.taskId ?? null, input.employeeId ?? null, input.policy.mode, apiKeysStripped ? 1 : 0, isolatedDir, createdAt);

    const t0 = Date.now();
    try {
      // Delegate to isolated worker-cli sidecar if configured
      if (this.sidecarUrl) {
        const res = await this.fetchImpl(`${this.sidecarUrl}/workers/run`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(this.sidecarToken ? { "x-worker-token": this.sidecarToken } : {}),
          },
          body: JSON.stringify({
            jobId,
            workerId: spec.id,
            accountId,
            prompt: input.prompt,
            model: input.model || spec.defaultModel,
            policyMode: input.policy.mode,
            outputSchema: input.outputSchema,
            timeoutMs: input.timeoutMs ?? 180_000,
          }),
          signal: AbortSignal.timeout((input.timeoutMs ?? 180_000) + 10_000),
        });
        const data = (await res.json()) as Partial<CliJobRecord> & { error?: string };
        const finishedAt = new Date().toISOString();
        const durationMs = Math.max(1, Date.now() - t0);
        const status = data.status || (res.ok ? "completed" : "failed");
        const outputText = String(data.outputText || "");
        const stderrExcerpt = String(data.stderrExcerpt || data.error || "").slice(0, 2000);
        this.finalizeJob(jobId, spec.id, {
          status,
          outputText,
          stderrExcerpt,
          exitCode: data.exitCode ?? (res.ok ? 0 : 1),
          sessionId: data.sessionId ?? null,
          durationMs,
          finishedAt,
        });
        return this.getJob(jobId)!;
      }

      // Local isolated subprocess execution
      let schemaPath: string | undefined;
      let outputFilePath: string | undefined;
      if (input.outputSchema && spec.id === "codex") {
        schemaPath = path.join(path.dirname(isolatedDir), "output-schema.json");
        outputFilePath = path.join(path.dirname(isolatedDir), "final-output.json");
        fs.writeFileSync(schemaPath, JSON.stringify(input.outputSchema, null, 2), "utf8");
      }

      const bin = this.env[spec.binEnv]?.trim() || spec.defaultBin;
      const execSpec = spec.buildExec({
        prompt: input.prompt,
        model: input.model || spec.defaultModel,
        outputSchemaPath: schemaPath,
        outputFilePath,
      });
      const baseHome = this.env.HOME || os.homedir();
      const accountHome = accountId === "default" ? baseHome : path.join(baseHome, "accounts", accountId);
      if (accountId !== "default") fs.mkdirSync(accountHome, { recursive: true });
      const childEnv: NodeJS.ProcessEnv = {
        ...sanitizeEnvForPolicy(this.env, input.policy),
        HOME: accountHome,
        CODEX_HOME: path.join(accountHome, ".codex"),
        CLAUDE_CONFIG_DIR: path.join(accountHome, ".claude"),
        ...(spec.extraEnv ?? {}),
      };

      const timeoutMs = Math.max(5_000, Math.min(600_000, input.timeoutMs ?? 180_000));
      const result = await new Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; cancelled: boolean }>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let settled = false;

        const child = this.spawnImpl(bin, execSpec.args, {
          cwd: isolatedDir,
          env: childEnv,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(bin),
        });
        const entry = { child, cancelled: false };
        this.runningProcs.set(jobId, entry);

        const timer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill("SIGTERM");
          } catch {
            /* ignore */
          }
        }, timeoutMs);

        child.stdout?.on("data", (chunk: Buffer) => {
          const s = chunk.toString("utf8");
          if (Buffer.byteLength(stdout, "utf8") < MAX_OUTPUT_BYTES) stdout += s;
          this.onProgress?.({ jobId, workerId: spec.id, stream: "stdout", chunk: s.slice(0, 400) });
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          const s = chunk.toString("utf8");
          if (stderr.length < 4000) stderr += s;
          this.onProgress?.({ jobId, workerId: spec.id, stream: "stderr", chunk: s.slice(0, 400) });
        });

        child.on("error", (err) => {
          clearTimeout(timer);
          this.runningProcs.delete(jobId);
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          this.runningProcs.delete(jobId);
          if (!settled) {
            settled = true;
            resolve({ stdout, stderr, exitCode: code, timedOut, cancelled: entry.cancelled });
          }
        });

        if (execSpec.stdinPrompt !== undefined) {
          child.stdin?.write(execSpec.stdinPrompt, "utf8");
        }
        child.stdin?.end();
      });

      const parsed = spec.parseStdout(result.stdout);
      let finalText = parsed.text;
      if (outputFilePath && fs.existsSync(outputFilePath)) {
        const fileOut = fs.readFileSync(outputFilePath, "utf8").trim();
        if (fileOut) finalText = fileOut;
      }

      const combinedErr = `${result.stderr}\n${result.stdout}`.slice(0, 4000);
      let status: CliJobRecord["status"] = "completed";
      if (result.cancelled) status = "cancelled";
      else if (result.timedOut) status = "timed_out";
      else if (parsed.rateLimited || ((result.exitCode !== 0 || !finalText) && RATE_LIMIT_RE.test(result.stderr))) status = "rate_limited";
      else if (result.exitCode !== 0 || !finalText) status = "failed";

      const durationMs = Math.max(1, Date.now() - t0);
      const finishedAt = new Date().toISOString();

      this.finalizeJob(jobId, spec.id, {
        status,
        outputText: finalText,
        stderrExcerpt: result.stderr.slice(0, 2000),
        exitCode: result.exitCode,
        sessionId: parsed.sessionId ?? null,
        durationMs,
        finishedAt,
        authFailed: status === "failed" && AUTH_ERROR_RE.test(combinedErr),
      });

      return this.getJob(jobId)!;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.finalizeJob(jobId, spec.id, {
        status: "failed",
        outputText: "",
        stderrExcerpt: msg.slice(0, 2000),
        exitCode: -1,
        sessionId: null,
        durationMs: Math.max(1, Date.now() - t0),
        finishedAt: new Date().toISOString(),
      });
      return this.getJob(jobId)!;
    } finally {
      this.admission.release("cliJobs");
      if (input.cleanupWorkDir && !input.workDir) {
        try {
          fs.rmSync(path.join(this.jobsRoot, jobId), { recursive: true, force: true });
        } catch {
          /* best effort cleanup */
        }
      }
    }
  }

  private finalizeJob(
    jobId: string,
    workerId: NativeCliWorkerId,
    info: {
      status: CliJobRecord["status"];
      outputText: string;
      stderrExcerpt: string;
      exitCode: number | null;
      sessionId: string | null;
      durationMs: number;
      finishedAt: string;
      authFailed?: boolean;
    },
  ): void {
    this.store.db
      .prepare(
        `UPDATE ai_cli_worker_jobs
         SET status = ?, output_text = ?, stderr_excerpt = ?, exit_code = ?, session_id = ?, duration_ms = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        info.status,
        info.outputText,
        info.stderrExcerpt,
        info.exitCode,
        info.sessionId,
        info.durationMs,
        info.finishedAt,
        jobId,
      );

    // Update worker readiness strictly based on REAL execution evidence!
    if (info.status === "completed" && info.outputText.trim().length > 0) {
      this.saveState(workerId, {
        state: "EXECUTION_VERIFIED",
        lastVerifiedAt: info.finishedAt,
        lastVerifiedPreview: info.outputText.slice(0, 180),
        lastError: "",
      });
    } else if (info.status === "rate_limited") {
      this.saveState(workerId, { state: "RATE_LIMITED", lastError: info.stderrExcerpt.slice(0, 200) });
    } else if (info.authFailed) {
      this.saveState(workerId, { state: "NEEDS_LOGIN", lastError: info.stderrExcerpt.slice(0, 200) });
    }
  }

  cancelJob(jobId: string): boolean {
    const running = this.runningProcs.get(jobId);
    if (!running) return false;
    running.cancelled = true;
    try {
      running.child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    return true;
  }

  getJob(jobId: string): CliJobRecord | undefined {
    const r = this.store.db.prepare("SELECT * FROM ai_cli_worker_jobs WHERE id = ?").get(jobId) as Record<string, any> | undefined;
    if (!r) return undefined;
    return {
      id: String(r.id),
      workerId: String(r.worker_id) as NativeCliWorkerId,
      accountId: r.account_id ? String(r.account_id) : "default",
      taskId: r.task_id ? String(r.task_id) : null,
      employeeId: r.employee_id ? String(r.employee_id) : null,
      policyMode: String(r.policy_mode),
      apiKeysStripped: Number(r.api_keys_stripped) === 1,
      workDir: String(r.work_dir),
      status: String(r.status) as CliJobRecord["status"],
      outputText: String(r.output_text || ""),
      stderrExcerpt: String(r.stderr_excerpt || ""),
      exitCode: r.exit_code !== null && r.exit_code !== undefined ? Number(r.exit_code) : null,
      sessionId: r.session_id ? String(r.session_id) : null,
      durationMs: Number(r.duration_ms ?? 0),
      createdAt: String(r.created_at),
      finishedAt: r.finished_at ? String(r.finished_at) : null,
    };
  }

  listRecentJobs(limit = 30): CliJobRecord[] {
    const rows = this.store.db
      .prepare("SELECT id FROM ai_cli_worker_jobs ORDER BY created_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(100, limit))) as Array<{ id: string }>;
    return rows.map((r) => this.getJob(r.id)!).filter(Boolean);
  }

  /** Checks live connectivity to the isolated worker-cli sidecar container. */
  async checkSidecarHealth(): Promise<{ connected: boolean; url: string; freeRamMb?: number; activeLogins?: number; error?: string }> {
    if (!this.sidecarUrl) {
      return { connected: false, url: "", error: "INSTINCT_CLI_WORKER_URL not configured" };
    }
    try {
      const res = await this.fetchImpl(`${this.sidecarUrl}/health`, { signal: AbortSignal.timeout(4_000) });
      if (!res.ok) return { connected: false, url: this.sidecarUrl, error: `HTTP ${res.status}` };
      const data = (await res.json()) as { ok?: boolean; freeRamMb?: number; activeLogins?: number };
      return {
        connected: Boolean(data.ok),
        url: this.sidecarUrl,
        freeRamMb: data.freeRamMb,
        activeLogins: data.activeLogins,
      };
    } catch (err) {
      return { connected: false, url: this.sidecarUrl, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** W15.2 / W15.3 / W15.5: Starts official interactive CLI login (device-auth / OAuth URL) via worker-cli sidecar (account-isolated). */
  async startLogin(workerId: NativeCliWorkerId, accountId = "default", provider?: string): Promise<CliLoginStatus> {
    if (!this.sidecarUrl) {
      return {
        workerId,
        status: "failed",
        verificationUrl: "",
        deviceCode: "",
        recentOutput: "",
        error: "worker-cli sidecar is not connected (INSTINCT_CLI_WORKER_URL not configured).",
      };
    }
    const res = await this.fetchImpl(`${this.sidecarUrl}/workers/${encodeURIComponent(workerId)}/login/start`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.sidecarToken ? { "x-worker-token": this.sidecarToken } : {}),
      },
      body: JSON.stringify({ accountId: accountId || "default", ...(provider ? { provider } : {}) }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json()) as { ok?: boolean; login?: CliLoginStatus; error?: string };
    if (!res.ok || !data.login) {
      return {
        workerId,
        status: "failed",
        verificationUrl: "",
        deviceCode: "",
        recentOutput: "",
        error: data.error || `Login start failed (HTTP ${res.status})`,
      };
    }
    return data.login;
  }

  /** W15.2 / W15.3: Polls live CLI login session state (account-isolated). */
  async getLoginStatus(workerId: NativeCliWorkerId, accountId = "default"): Promise<CliLoginStatus> {
    if (!this.sidecarUrl) {
      return { workerId, status: "idle", verificationUrl: "", deviceCode: "", recentOutput: "", error: "" };
    }
    const q = accountId && accountId !== "default" ? `?accountId=${encodeURIComponent(accountId)}` : "";
    const res = await this.fetchImpl(`${this.sidecarUrl}/workers/${encodeURIComponent(workerId)}/login/status${q}`, {
      headers: this.sidecarToken ? { "x-worker-token": this.sidecarToken } : {},
      signal: AbortSignal.timeout(6_000),
    });
    const data = (await res.json()) as { ok?: boolean; login?: CliLoginStatus; error?: string };
    return (
      data.login ?? {
        workerId,
        status: "idle",
        verificationUrl: "",
        deviceCode: "",
        recentOutput: "",
        error: data.error || "",
      }
    );
  }

  /** W15.3: Securely forwards pasted OAuth auth code to active CLI session (account-isolated, never logs code). */
  async submitLoginCode(workerId: NativeCliWorkerId, code: string, accountId = "default"): Promise<{ ok: boolean; login?: CliLoginStatus; error?: string }> {
    if (!this.sidecarUrl) {
      return { ok: false, error: "worker-cli sidecar is not connected." };
    }
    const clean = code.trim();
    if (!clean) return { ok: false, error: "Authentication code is required." };
    const res = await this.fetchImpl(`${this.sidecarUrl}/workers/${encodeURIComponent(workerId)}/login/submit`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.sidecarToken ? { "x-worker-token": this.sidecarToken } : {}),
      },
      body: JSON.stringify({ code: clean, accountId: accountId || "default" }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json()) as { ok?: boolean; login?: CliLoginStatus; error?: string };
    return {
      ok: Boolean(res.ok && data.ok !== false),
      login: data.login,
      error: data.error,
    };
  }

  /** W15.2 / W15.3: Cancels an active CLI login process cleanly (account-isolated). */
  async cancelLogin(workerId: NativeCliWorkerId, accountId = "default"): Promise<boolean> {
    if (!this.sidecarUrl) return false;
    try {
      const res = await this.fetchImpl(`${this.sidecarUrl}/workers/${encodeURIComponent(workerId)}/login/cancel`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.sidecarToken ? { "x-worker-token": this.sidecarToken } : {}),
        },
        body: JSON.stringify({ accountId: accountId || "default" }),
        signal: AbortSignal.timeout(5_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}
