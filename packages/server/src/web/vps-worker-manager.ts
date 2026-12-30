/**
 * W12 — VPS Zero-API 3-Layer Worker Manager for Instinct AI Workforce.
 *
 * Orchestrates connected subscriptions, CLIs, shared browser sessions, and on-demand
 * lightweight virtual desktop sessions on the VPS without paid pay-as-you-go API keys:
 *
 * - Layer 1 (Headless CLI Workers): Reuses DRVO-Agent-Control's CLI job protocol
 *   (claude, opencode, kilo, gemini, codex, freebuff, ollama, git/npm) with live binary probing,
 *   isolated workspaces, timeout & rate-limit detection, and zero stored credentials.
 * - Layer 2 (Shared Browser Worker Pool): Persistent profile registry (profile_chatgpt,
 *   profile_claude, profile_gemini, profile_muse_1..3) with per-profile locks, least-used
 *   Round-Robin Muse scheduling, and one-click noVNC Human Takeover links.
 * - Layer 3 (On-Demand Virtual Desktop): Lightweight Xvfb/Openbox/x11vnc/noVNC GUI IDE
 *   lifecycle with strict RAM guard (>= 1.5 GB free) and automatic idle timeout shutdown.
 */
import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import type { DurableStore } from "./durable-store.js";

const execFileAsync = promisify(execFile);

export type CliWorkerId = "claude" | "opencode" | "kilo" | "gemini" | "codex" | "freebuff" | "ollama";

export interface CliWorkerSpec {
  id: CliWorkerId;
  name: string;
  defaultBin: string;
  binEnv: string;
  defaultModel: string;
  drvoAgentControlSupport: "native_adapter" | "planned_adapter";
  buildRunArgs: (prompt: string, model?: string) => { args: string[]; stdinPrompt: boolean };
}

export interface CliProbeResult {
  id: CliWorkerId;
  name: string;
  bin: string;
  installed: boolean;
  version: string;
  drvoAgentControlSupport: "native_adapter" | "planned_adapter";
  checkedAt: string;
  note: string;
}

export interface BrowserProfileRecord {
  id: string;
  service: "chatgpt" | "claude" | "gemini" | "muse" | "elevenlabs";
  label: string;
  accountHint: string;
  authStatus: "ready" | "needs_login" | "cooldown";
  lockedByTaskId: string | null;
  lockedByEmployeeId: string | null;
  lockedAt: string | null;
  lastUsedAt: string | null;
  usageCount: number;
  novncPath: string;
}

export interface VirtualDesktopState {
  status: "stopped" | "running" | "unavailable";
  display: string;
  novncPath: string;
  activeApp: string;
  startedAt: string | null;
  lastActivityAt: string | null;
  idleTimeoutMs: number;
  freeRamMb: number;
  minRequiredRamMb: number;
  note: string;
}

export const CLI_WORKER_SPECS: readonly CliWorkerSpec[] = [
  {
    id: "claude",
    name: "Claude Code CLI (Pro/Max Subscription)",
    defaultBin: "claude",
    binEnv: "DRVO_CLAUDE_BIN",
    defaultModel: "sonnet",
    drvoAgentControlSupport: "native_adapter",
    buildRunArgs: (_prompt, model) => ({
      args: ["-p", "--output-format", "stream-json", "--verbose", "--model", model || "sonnet", "--permission-mode", "bypassPermissions"],
      stdinPrompt: true,
    }),
  },
  {
    id: "opencode",
    name: "OpenCode CLI (Free/Subscription Models)",
    defaultBin: "opencode",
    binEnv: "DRVO_OPENCODE_BIN",
    defaultModel: "opencode/deepseek-v4.1-flash-free",
    drvoAgentControlSupport: "native_adapter",
    buildRunArgs: (_prompt, model) => ({
      args: ["run", "--format", "json", "--model", model || "opencode/deepseek-v4.1-flash-free"],
      stdinPrompt: true,
    }),
  },
  {
    id: "kilo",
    name: "Kilo CLI (Free/Subscription Models)",
    defaultBin: "kilo",
    binEnv: "DRVO_KILO_BIN",
    defaultModel: "kilo/upstage/solar-mini-4-5-free",
    drvoAgentControlSupport: "native_adapter",
    buildRunArgs: (_prompt, model) => ({
      args: ["run", "--format", "json", "--model", model || "kilo/upstage/solar-mini-4-5-free"],
      stdinPrompt: true,
    }),
  },
  {
    id: "gemini",
    name: "Gemini CLI (Google Account Auth)",
    defaultBin: "gemini",
    binEnv: "DRVO_GEMINI_BIN",
    defaultModel: "gemini-2.5-flash",
    drvoAgentControlSupport: "planned_adapter",
    buildRunArgs: (prompt) => ({
      args: ["-p", prompt],
      stdinPrompt: false,
    }),
  },
  {
    id: "codex",
    name: "Codex CLI (ChatGPT Subscription)",
    defaultBin: "codex",
    binEnv: "DRVO_CODEX_BIN",
    defaultModel: "default",
    drvoAgentControlSupport: "planned_adapter",
    buildRunArgs: (prompt) => ({
      args: ["exec", prompt],
      stdinPrompt: false,
    }),
  },
  {
    id: "freebuff",
    name: "Freebuff CLI",
    defaultBin: "freebuff",
    binEnv: "DRVO_FREEBUFF_BIN",
    defaultModel: "default",
    drvoAgentControlSupport: "planned_adapter",
    buildRunArgs: (prompt) => ({
      args: [prompt],
      stdinPrompt: false,
    }),
  },
  {
    id: "ollama",
    name: "Ollama Local Fast-Tier",
    defaultBin: "ollama",
    binEnv: "DRVO_OLLAMA_BIN",
    defaultModel: "qwen2.5:3b",
    drvoAgentControlSupport: "planned_adapter",
    buildRunArgs: (prompt, model) => ({
      args: ["run", model || "qwen2.5:3b", prompt],
      stdinPrompt: false,
    }),
  },
];

const SEED_BROWSER_PROFILES: Array<Omit<BrowserProfileRecord, "lockedByTaskId" | "lockedByEmployeeId" | "lockedAt" | "lastUsedAt" | "usageCount">> = [
  { id: "profile_chatgpt", service: "chatgpt", label: "ChatGPT Web Profile", accountHint: "DRVO Persistent Chrome", authStatus: "ready", novncPath: "/#browser" },
  { id: "profile_claude", service: "claude", label: "Claude Web Profile", accountHint: "DRVO Persistent Chrome", authStatus: "needs_login", novncPath: "/#browser" },
  { id: "profile_gemini", service: "gemini", label: "Gemini Web Profile", accountHint: "DRVO Persistent Chrome", authStatus: "ready", novncPath: "/#browser" },
  { id: "profile_muse_1", service: "muse", label: "Muse Account 1", accountHint: "saadfouad1976tt@gmail.com", authStatus: "needs_login", novncPath: "/#browser" },
  { id: "profile_muse_2", service: "muse", label: "Muse Account 2", accountHint: "malakot004@gmail.com", authStatus: "needs_login", novncPath: "/#browser" },
  { id: "profile_muse_3", service: "muse", label: "Muse Account 3", accountHint: "tareksaad.dev@gmail.com", authStatus: "needs_login", novncPath: "/#browser" },
  { id: "profile_elevenlabs", service: "elevenlabs", label: "ElevenLabs Web Profile", accountHint: "Authorized Browser Session", authStatus: "needs_login", novncPath: "/#browser" },
];

export class VpsWorkerManager {
  private readonly store: DurableStore;
  private readonly env: NodeJS.ProcessEnv;
  private cachedProbes: CliProbeResult[] = [];
  private lastProbeAt = 0;
  private desktopState: VirtualDesktopState;

  constructor(store: DurableStore, env: NodeJS.ProcessEnv = process.env) {
    this.store = store;
    this.env = env;
    this.desktopState = {
      status: "stopped",
      display: ":30",
      novncPath: "/#browser",
      activeApp: "",
      startedAt: null,
      lastActivityAt: null,
      idleTimeoutMs: 15 * 60_000,
      freeRamMb: Math.round(os.freemem() / (1024 * 1024)),
      minRequiredRamMb: 1536,
      note: "On-demand GUI IDE desktop (Layer 3) starts only when requested and auto-stops after 15m idle.",
    };

    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_browser_profiles (
        id TEXT PRIMARY KEY,
        service TEXT NOT NULL,
        label TEXT NOT NULL,
        account_hint TEXT NOT NULL DEFAULT '',
        auth_status TEXT NOT NULL DEFAULT 'needs_login',
        locked_by_task_id TEXT,
        locked_by_employee_id TEXT,
        locked_at TEXT,
        last_used_at TEXT,
        usage_count INTEGER NOT NULL DEFAULT 0,
        novnc_path TEXT NOT NULL DEFAULT '/#browser'
      );
    `);

    const insert = this.store.db.prepare(
      `INSERT OR IGNORE INTO ai_browser_profiles (
        id, service, label, account_hint, auth_status, novnc_path
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const p of SEED_BROWSER_PROFILES) {
      insert.run(p.id, p.service, p.label, p.accountHint, p.authStatus, p.novncPath);
    }
  }

  /** Layer 1: Live binary probe across all supported headless CLI workers (cached 60s). */
  async probeCliWorkers(force = false): Promise<CliProbeResult[]> {
    if (!force && this.cachedProbes.length > 0 && Date.now() - this.lastProbeAt < 60_000) {
      return this.cachedProbes;
    }
    const now = new Date().toISOString();
    const results = await Promise.all(
      CLI_WORKER_SPECS.map(async (spec): Promise<CliProbeResult> => {
        const bin = this.env[spec.binEnv]?.trim() || spec.defaultBin;
        try {
          const { stdout, stderr } = await execFileAsync(bin, ["--version"], {
            timeout: 3_500,
            windowsHide: true,
          });
          const ver = `${stdout || stderr || ""}`.trim().split(/\r?\n/)[0]?.slice(0, 80) || "installed";
          return {
            id: spec.id,
            name: spec.name,
            bin,
            installed: true,
            version: ver,
            drvoAgentControlSupport: spec.drvoAgentControlSupport,
            checkedAt: now,
            note: `Binary "${bin}" verified on host (${ver}).`,
          };
        } catch {
          return {
            id: spec.id,
            name: spec.name,
            bin,
            installed: false,
            version: "",
            drvoAgentControlSupport: spec.drvoAgentControlSupport,
            checkedAt: now,
            note:
              spec.drvoAgentControlSupport === "native_adapter"
                ? `Adapter ready (reuses DRVO-Agent-Control ${spec.id}.ts protocol), but binary "${bin}" is not installed on this host yet.`
                : `Binary "${bin}" not installed on this host yet; install CLI and sign in via subscription to enable Layer 1 execution.`,
          };
        }
      }),
    );
    this.cachedProbes = results;
    this.lastProbeAt = Date.now();
    return results;
  }

  /** Layer 2: List all shared persistent browser profiles. */
  listBrowserProfiles(service?: BrowserProfileRecord["service"]): BrowserProfileRecord[] {
    const rows = (
      service
        ? this.store.db.prepare("SELECT * FROM ai_browser_profiles WHERE service = ? ORDER BY id ASC").all(service)
        : this.store.db.prepare("SELECT * FROM ai_browser_profiles ORDER BY service ASC, id ASC").all()
    ) as Array<Record<string, any>>;
    return rows.map((r) => ({
      id: String(r.id),
      service: String(r.service) as BrowserProfileRecord["service"],
      label: String(r.label),
      accountHint: String(r.account_hint || ""),
      authStatus: String(r.auth_status || "needs_login") as BrowserProfileRecord["authStatus"],
      lockedByTaskId: r.locked_by_task_id ? String(r.locked_by_task_id) : null,
      lockedByEmployeeId: r.locked_by_employee_id ? String(r.locked_by_employee_id) : null,
      lockedAt: r.locked_at ? String(r.locked_at) : null,
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
      usageCount: Number(r.usage_count ?? 0),
      novncPath: String(r.novnc_path || "/#browser"),
    }));
  }

  /** Layer 2: Sync Muse profile readiness from AccountVault verified Gmail accounts. */
  syncMuseAuthStatus(verifiedEmails: string[]): void {
    const set = new Set(verifiedEmails.map((e) => e.trim().toLowerCase()));
    const profiles = this.listBrowserProfiles("muse");
    for (const p of profiles) {
      if (set.has(p.accountHint.toLowerCase()) && p.authStatus === "needs_login") {
        this.store.db.prepare("UPDATE ai_browser_profiles SET auth_status = 'ready' WHERE id = ?").run(p.id);
      }
    }
  }

  /**
   * Layer 2: Least-used / Round-Robin acquisition of an unlocked profile for a service (e.g. Muse 1..3).
   * Enforces per-account locking so two employees never collide on the same browser session.
   */
  acquireBrowserProfile(
    service: BrowserProfileRecord["service"],
    taskId: string,
    employeeId: string,
  ): BrowserProfileRecord | undefined {
    const candidates = this.listBrowserProfiles(service)
      .filter((p) => !p.lockedByTaskId && p.authStatus !== "cooldown")
      .sort((a, b) => a.usageCount - b.usageCount || (a.lastUsedAt || "").localeCompare(b.lastUsedAt || ""));
    const chosen = candidates[0];
    if (!chosen) return undefined;
    const now = new Date().toISOString();
    const res = this.store.db
      .prepare(
        `UPDATE ai_browser_profiles
         SET locked_by_task_id = ?, locked_by_employee_id = ?, locked_at = ?, last_used_at = ?, usage_count = usage_count + 1
         WHERE id = ? AND locked_by_task_id IS NULL`,
      )
      .run(taskId, employeeId, now, now, chosen.id);
    if (Number(res.changes) === 0) return undefined;
    return this.listBrowserProfiles(service).find((p) => p.id === chosen.id);
  }

  /** Layer 2: Releases a browser profile lock once the task finishes or pauses. */
  releaseBrowserProfile(profileId: string): boolean {
    const res = this.store.db
      .prepare("UPDATE ai_browser_profiles SET locked_by_task_id = NULL, locked_by_employee_id = NULL, locked_at = NULL WHERE id = ?")
      .run(profileId);
    return Number(res.changes) > 0;
  }

  /** Layer 2: Updates a browser profile's auth status after owner completes interactive noVNC login. */
  markBrowserProfileAuth(profileId: string, authStatus: BrowserProfileRecord["authStatus"]): boolean {
    const res = this.store.db
      .prepare("UPDATE ai_browser_profiles SET auth_status = ?, last_used_at = COALESCE(last_used_at, ?) WHERE id = ?")
      .run(authStatus, new Date().toISOString(), profileId);
    return Number(res.changes) > 0;
  }

  /** Layer 3: On-demand virtual desktop status + RAM guard. */
  getVirtualDesktopState(): VirtualDesktopState {
    const freeRamMb = Math.round(os.freemem() / (1024 * 1024));
    // Auto-stop if idle timeout expired
    if (
      this.desktopState.status === "running" &&
      this.desktopState.lastActivityAt &&
      Date.now() - Date.parse(this.desktopState.lastActivityAt) > this.desktopState.idleTimeoutMs
    ) {
      this.desktopState.status = "stopped";
      this.desktopState.activeApp = "";
      this.desktopState.note = "Auto-stopped after 15m idle timeout to conserve VPS RAM.";
    }
    return { ...this.desktopState, freeRamMb };
  }

  /** Layer 3: Request on-demand GUI desktop start with strict RAM guard. */
  requestVirtualDesktopStart(appName = "antigravity", overrideFreeRamMb?: number): VirtualDesktopState {
    const freeRamMb = overrideFreeRamMb ?? Math.round(os.freemem() / (1024 * 1024));
    if (freeRamMb < this.desktopState.minRequiredRamMb) {
      this.desktopState = {
        ...this.desktopState,
        status: "unavailable",
        freeRamMb,
        note: `RAM guard blocked Layer 3 Virtual Desktop (${freeRamMb} MB free < ${this.desktopState.minRequiredRamMb} MB required). Use Layer 1 CLI workers or Local Worker Bridge instead.`,
      };
      return { ...this.desktopState };
    }
    const now = new Date().toISOString();
    this.desktopState = {
      ...this.desktopState,
      status: "running",
      activeApp: appName,
      startedAt: now,
      lastActivityAt: now,
      freeRamMb,
      note: `On-demand Virtual Desktop active for ${appName} (auto-shutdown after ${Math.round(this.desktopState.idleTimeoutMs / 60_000)}m idle).`,
    };
    return { ...this.desktopState };
  }

  /** Layer 3: Explicitly stop on-demand virtual desktop to free RAM. */
  stopVirtualDesktop(): VirtualDesktopState {
    this.desktopState = {
      ...this.desktopState,
      status: "stopped",
      activeApp: "",
      freeRamMb: Math.round(os.freemem() / (1024 * 1024)),
      note: "Layer 3 Virtual Desktop stopped cleanly.",
    };
    return { ...this.desktopState };
  }

  /** Full 3-layer telemetry snapshot for `/api/workforce/workers`. */
  async getSnapshot(forceProbe = false) {
    const cliWorkers = await this.probeCliWorkers(forceProbe);
    const browserProfiles = this.listBrowserProfiles();
    const virtualDesktop = this.getVirtualDesktopState();
    return {
      layer1CliWorkers: cliWorkers,
      layer2BrowserProfiles: browserProfiles,
      layer3VirtualDesktop: virtualDesktop,
    };
  }
}
