/**
 * W15.3 — Universal Multi-Account Runtime & Session Isolation Engine.
 *
 * Extends existing DurableStore, ResourceLeaseManager, VpsWorkerManager, and
 * NativeCliWorkerRuntime (NO parallel systems, NO extra containers) to cleanly separate:
 *   1. Provider (`runtime_providers`)
 *   2. Account (`runtime_accounts`)
 *   3. Authentication Session (`runtime_account_sessions`)
 *   4. Runtime Instance (`runtime_instances`)
 *   5. Employee (`workforce_employees`, linked via `employee_ids_json`)
 *   6. Task (`tasks`, linked via account-level fencing leases + AssetVault provenance)
 *
 * Hard Guarantees:
 * - Every browser account gets a unique immutable `accountId`, dedicated persistent Chrome
 *   `userDataDir` (`/home/desk/profiles/<accountId>`), isolated download directory
 *   (`/data/workspace/downloads/<accountId>`), dedicated display/VNC/CDP ports, and
 *   account-specific noVNC routing (`/vnc?account=<accountId>`).
 * - Muse #1, #2, #3 (and any account added via UI) NEVER share cookies/localStorage/IndexedDB.
 * - Legacy pre-W15.3 logins (e.g. default Codex `/home/worker/.codex/auth.json` and default
 *   browser `/home/desk/chrome`) are preserved intact without deleting any existing auth state.
 * - Multiple CLI accounts isolate credentials under `/home/worker/accounts/<accountId>`.
 * - Account-level leases use monotonic `fencingToken` values and protect active human takeovers.
 * - Anti-circumvention: RATE_LIMITED accounts are marked honestly and NEVER auto-rotated
 *   to another account to evade provider quotas or restrictions.
 */
import { randomBytes } from "node:crypto";
import type { DurableStore, ResourceLeaseRecord } from "./durable-store.js";
import type { ResourceLeaseManager } from "./resource-leases.js";
import type { NativeCliWorkerId, NativeCliWorkerStatus, WorkerReadinessState } from "./native-cli-runtime.js";

export type RuntimeKind = "browser" | "cli" | "desktop" | "oauth";
export type RuntimeInstanceState = "stopped" | "starting" | "running" | "crashed" | "idle_stopping" | "error";

export interface RuntimeProviderRecord {
  id: string;
  name: string;
  nameAr: string;
  runtimeKind: RuntimeKind;
  authMethod: "device_auth" | "oauth_url" | "novnc_browser" | "desktop_session" | "google_oauth" | "none";
  targetUrl: string;
  cliWorkerId: NativeCliWorkerId | null;
  supportsMultiAccount: boolean;
  notes: string;
}

export interface RuntimeAccountRecord {
  id: string;
  providerId: string;
  runtimeKind: RuntimeKind;
  displayName: string;
  displayNameAr: string;
  accountHint: string;
  maskedEmail: string;
  verifiedEmail: string;
  targetUrl: string;
  authMethod: RuntimeProviderRecord["authMethod"];
  authState: WorkerReadinessState;
  runtimeState: RuntimeInstanceState;
  profileDir: string;
  downloadDir: string;
  authHomeDir: string;
  isLegacyShared: boolean;
  cdpPort: number | null;
  vncPort: number | null;
  displayNum: number | null;
  installedVersion: string;
  lastExecAt: string | null;
  lastVerifiedAt: string | null;
  lastVerifiedPreview: string;
  lastError: string;
  signInCommand: string;
  signInGuidance: string;
  isEnabled: boolean;
  isDefault: boolean;
  businessIds: string[];
  projectIds: string[];
  employeeIds: string[];
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeAccountSessionRecord {
  id: string;
  accountId: string;
  authMethod: string;
  status: "idle" | "waiting_for_user" | "authenticated" | "failed" | "expired";
  verifiedIdentity: string;
  lastCheckedAt: string | null;
  expiresAt: string | null;
  lastError: string;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeInstanceRecord {
  accountId: string;
  runtimeKind: RuntimeKind;
  host: string;
  displayNum: number | null;
  vncPort: number | null;
  cdpPort: number | null;
  profileDir: string;
  downloadDir: string;
  authHomeDir: string;
  pid: number | null;
  ramMb: number;
  state: RuntimeInstanceState;
  startedAt: string | null;
  lastActivityAt: string | null;
  lastError: string;
}

export interface RuntimeAccountEnriched extends RuntimeAccountRecord {
  novncPath: string;
  vncWsPath: string;
  queueLen: number;
  ramMb: number;
  activeLease: ResourceLeaseRecord | null;
  currentEmployeeId: string | null;
  currentTaskId: string | null;
  session: RuntimeAccountSessionRecord | null;
}

export interface AccountAccessContext {
  businessId?: string;
  projectId?: string;
  employeeId?: string;
}

export interface AccountQueueWaiter {
  waiterId: string;
  accountId: string;
  ownerKey: string;
  employeeId: string;
  taskId: string;
  enqueuedAt: string;
}

export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,48}$/i;

export const SEED_RUNTIME_PROVIDERS: readonly RuntimeProviderRecord[] = [
  { id: "codex", name: "ChatGPT Plus / Codex CLI", nameAr: "ChatGPT Plus (Codex CLI)", runtimeKind: "cli", authMethod: "device_auth", targetUrl: "https://chatgpt.com", cliWorkerId: "codex", supportsMultiAccount: true, notes: "Official OpenAI Codex CLI using ChatGPT subscription auth (zero API keys)." },
  { id: "claude", name: "Claude Pro / Claude Code CLI", nameAr: "Claude Pro (Claude Code)", runtimeKind: "cli", authMethod: "oauth_url", targetUrl: "https://claude.ai", cliWorkerId: "claude", supportsMultiAccount: true, notes: "Official Claude Code CLI using Pro/Max OAuth code paste." },
  { id: "gemini", name: "Gemini Pro / Gemini CLI", nameAr: "Gemini Pro (Gemini CLI)", runtimeKind: "cli", authMethod: "oauth_url", targetUrl: "https://gemini.google.com", cliWorkerId: "gemini", supportsMultiAccount: true, notes: "Official Gemini CLI with Google account OAuth." },
  { id: "antigravity", name: "Antigravity Pro (agy CLI)", nameAr: "Antigravity CLI (agy)", runtimeKind: "cli", authMethod: "oauth_url", targetUrl: "https://antigravity.google", cliWorkerId: "antigravity", supportsMultiAccount: true, notes: "Antigravity headless CLI (`agy -p`)." },
  { id: "opencode", name: "OpenCode CLI", nameAr: "OpenCode CLI", runtimeKind: "cli", authMethod: "oauth_url", targetUrl: "https://opencode.ai", cliWorkerId: "opencode", supportsMultiAccount: true, notes: "OpenCode CLI with isolated per-account auth home." },
  { id: "kilo", name: "Kilo CLI", nameAr: "Kilo CLI", runtimeKind: "cli", authMethod: "oauth_url", targetUrl: "https://kilocode.ai", cliWorkerId: "kilo", supportsMultiAccount: true, notes: "Kilo CLI with isolated per-account config." },
  { id: "freebuff", name: "Freebuff CLI", nameAr: "Freebuff (TUI تفاعلي)", runtimeKind: "cli", authMethod: "none", targetUrl: "", cliWorkerId: "freebuff", supportsMultiAccount: false, notes: "Interactive TUI; headless unattended execution unsupported." },
  { id: "ollama", name: "Ollama Local Models", nameAr: "Ollama (محلي)", runtimeKind: "cli", authMethod: "none", targetUrl: "http://127.0.0.1:11434", cliWorkerId: "ollama", supportsMultiAccount: false, notes: "Optional local model inference." },
  { id: "muse", name: "Muse AI (Browser)", nameAr: "Muse AI (متصفح معزول)", runtimeKind: "browser", authMethod: "novnc_browser", targetUrl: "https://muse.ai", cliWorkerId: null, supportsMultiAccount: true, notes: "Strictly isolated Chromium profile + downloads per Muse account." },
  { id: "chatgpt_web", name: "ChatGPT Web (Browser)", nameAr: "ChatGPT (المتصفح)", runtimeKind: "browser", authMethod: "novnc_browser", targetUrl: "https://chatgpt.com", cliWorkerId: null, supportsMultiAccount: true, notes: "Isolated Chromium browser session for ChatGPT Web." },
  { id: "claude_web", name: "Claude Web (Browser)", nameAr: "Claude (المتصفح)", runtimeKind: "browser", authMethod: "novnc_browser", targetUrl: "https://claude.ai", cliWorkerId: null, supportsMultiAccount: true, notes: "Isolated Chromium browser session for Claude Web." },
  { id: "gemini_web", name: "Gemini Web (Browser)", nameAr: "Gemini (المتصفح)", runtimeKind: "browser", authMethod: "novnc_browser", targetUrl: "https://gemini.google.com", cliWorkerId: null, supportsMultiAccount: true, notes: "Isolated Chromium browser session for Gemini Web." },
  { id: "elevenlabs", name: "ElevenLabs Web (Browser)", nameAr: "ElevenLabs (واجهة الويب)", runtimeKind: "browser", authMethod: "novnc_browser", targetUrl: "https://elevenlabs.io", cliWorkerId: null, supportsMultiAccount: true, notes: "Isolated Chromium browser session for ElevenLabs." },
  { id: "custom_browser", name: "Custom Website (Browser)", nameAr: "موقع مخصص (متصفح معزول)", runtimeKind: "browser", authMethod: "novnc_browser", targetUrl: "https://google.com", cliWorkerId: null, supportsMultiAccount: true, notes: "Generic isolated Chromium profile for any website added via UI." },
  { id: "cursor", name: "Cursor IDE (Desktop / Bridge)", nameAr: "Cursor IDE (سطح مكتب / جسر)", runtimeKind: "desktop", authMethod: "desktop_session", targetUrl: "", cliWorkerId: null, supportsMultiAccount: false, notes: "On-demand Layer 3 Virtual Desktop session (RAM-guarded)." },
  { id: "antigravity_gui", name: "Antigravity IDE (GUI)", nameAr: "Antigravity IDE (واجهة)", runtimeKind: "desktop", authMethod: "desktop_session", targetUrl: "", cliWorkerId: null, supportsMultiAccount: false, notes: "On-demand Layer 3 GUI session." },
  { id: "google_drive", name: "Google Drive Storage (OAuth)", nameAr: "Google Drive (تخزين 5TB)", runtimeKind: "oauth", authMethod: "google_oauth", targetUrl: "https://drive.google.com", cliWorkerId: null, supportsMultiAccount: true, notes: "OAuth storage backend for AssetVault and offsite backups." },
];

export function maskEmailAddress(raw: string): string {
  const t = String(raw || "").trim();
  const at = t.indexOf("@");
  if (at < 0) return t;
  if (at <= 2) return `${t.slice(0, 1)}…${t.slice(at)}`;
  return `${t.slice(0, 3)}…${t.slice(at)}`;
}

function sanitizeJsonArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((v) => String(v ?? "").trim()).filter(Boolean))];
}

function parseJsonArray(raw: unknown): string[] {
  if (!raw) return [];
  try {
    return sanitizeJsonArray(JSON.parse(String(raw)));
  } catch {
    return [];
  }
}

function parseJsonObj(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function buildIsolatedPaths(runtimeKind: RuntimeKind, accountId: string, isLegacyShared: boolean, isDefaultCli: boolean): {
  profileDir: string;
  downloadDir: string;
  authHomeDir: string;
} {
  if (runtimeKind === "browser") {
    if (isLegacyShared) {
      return {
        profileDir: "/home/desk/chrome",
        downloadDir: `/data/workspace/downloads/${accountId}`,
        authHomeDir: "",
      };
    }
    return {
      profileDir: `/home/desk/profiles/${accountId}`,
      downloadDir: `/data/workspace/downloads/${accountId}`,
      authHomeDir: "",
    };
  }
  if (runtimeKind === "cli") {
    return {
      profileDir: "",
      downloadDir: `/data/workspace/cli-downloads/${accountId}`,
      authHomeDir: isDefaultCli ? "/home/worker" : `/home/worker/accounts/${accountId}`,
    };
  }
  return { profileDir: "", downloadDir: `/data/workspace/downloads/${accountId}`, authHomeDir: "" };
}

export function accountLeaseKey(accountId: string): string {
  return `account:${accountId}`;
}

export class MultiAccountRuntime {
  private readonly store: DurableStore;
  private readonly leases: ResourceLeaseManager;
  private readonly queues = new Map<string, AccountQueueWaiter[]>();

  constructor(store: DurableStore, leases: ResourceLeaseManager) {
    this.store = store;
    this.leases = leases;
    this.ensureSchema();
    this.seedProviders();
    this.seedLegacyAccounts();
  }

  private ensureSchema(): void {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        runtime_kind TEXT NOT NULL,
        auth_method TEXT NOT NULL,
        target_url TEXT NOT NULL DEFAULT '',
        cli_worker_id TEXT,
        supports_multi_account INTEGER NOT NULL DEFAULT 1,
        notes TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS runtime_accounts (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        runtime_kind TEXT NOT NULL,
        display_name TEXT NOT NULL,
        display_name_ar TEXT NOT NULL,
        account_hint TEXT NOT NULL DEFAULT '',
        masked_email TEXT NOT NULL DEFAULT '',
        verified_email TEXT NOT NULL DEFAULT '',
        target_url TEXT NOT NULL DEFAULT '',
        auth_method TEXT NOT NULL,
        auth_state TEXT NOT NULL DEFAULT 'NEEDS_LOGIN',
        runtime_state TEXT NOT NULL DEFAULT 'stopped',
        profile_dir TEXT NOT NULL DEFAULT '',
        download_dir TEXT NOT NULL DEFAULT '',
        auth_home_dir TEXT NOT NULL DEFAULT '',
        is_legacy_shared INTEGER NOT NULL DEFAULT 0,
        cdp_port INTEGER,
        vnc_port INTEGER,
        display_num INTEGER,
        installed_version TEXT NOT NULL DEFAULT '',
        last_exec_at TEXT,
        last_verified_at TEXT,
        last_verified_preview TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        sign_in_command TEXT NOT NULL DEFAULT '',
        sign_in_guidance TEXT NOT NULL DEFAULT '',
        is_enabled INTEGER NOT NULL DEFAULT 1,
        is_default INTEGER NOT NULL DEFAULT 0,
        business_ids_json TEXT NOT NULL DEFAULT '[]',
        project_ids_json TEXT NOT NULL DEFAULT '[]',
        employee_ids_json TEXT NOT NULL DEFAULT '[]',
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (provider_id) REFERENCES runtime_providers(id)
      );

      CREATE INDEX IF NOT EXISTS idx_runtime_accounts_provider ON runtime_accounts(provider_id, runtime_kind);
      CREATE INDEX IF NOT EXISTS idx_runtime_accounts_enabled ON runtime_accounts(is_enabled, runtime_kind);

      CREATE TABLE IF NOT EXISTS runtime_account_sessions (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL UNIQUE,
        auth_method TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'idle',
        verified_identity TEXT NOT NULL DEFAULT '',
        last_checked_at TEXT,
        expires_at TEXT,
        last_error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES runtime_accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS runtime_instances (
        account_id TEXT PRIMARY KEY,
        runtime_kind TEXT NOT NULL,
        host TEXT NOT NULL DEFAULT 'desktop',
        display_num INTEGER,
        vnc_port INTEGER,
        cdp_port INTEGER,
        profile_dir TEXT NOT NULL DEFAULT '',
        download_dir TEXT NOT NULL DEFAULT '',
        auth_home_dir TEXT NOT NULL DEFAULT '',
        pid INTEGER,
        ram_mb INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'stopped',
        started_at TEXT,
        last_activity_at TEXT,
        last_error TEXT NOT NULL DEFAULT '',
        FOREIGN KEY (account_id) REFERENCES runtime_accounts(id) ON DELETE CASCADE
      );
    `);
  }

  private seedProviders(): void {
    const stmt = this.store.db.prepare(`
      INSERT INTO runtime_providers (id, name, name_ar, runtime_kind, auth_method, target_url, cli_worker_id, supports_multi_account, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        name_ar = excluded.name_ar,
        runtime_kind = excluded.runtime_kind,
        auth_method = excluded.auth_method,
        target_url = excluded.target_url,
        cli_worker_id = excluded.cli_worker_id,
        supports_multi_account = excluded.supports_multi_account,
        notes = excluded.notes
    `);
    for (const p of SEED_RUNTIME_PROVIDERS) {
      stmt.run(p.id, p.name, p.nameAr, p.runtimeKind, p.authMethod, p.targetUrl, p.cliWorkerId, p.supportsMultiAccount ? 1 : 0, p.notes);
    }
  }

  /**
   * Non-destructive idempotent seeding preserving ALL existing logins & auth dirs:
   * - Default CLI accounts keep `/home/worker` (preserves live authenticated Codex CLI session!).
   * - Muse #1, #2, #3 are upgraded to STRICTLY ISOLATED browser profiles (`/home/desk/profiles/profile_muse_1..3`)
   *   and isolated download dirs (`/data/workspace/downloads/profile_muse_1..3`)!
   * - Legacy ChatGPT/Claude/Gemini web profiles keep `/home/desk/chrome` (`isLegacyShared = true`) so
   *   existing authenticated browser sessions keep working without forced re-login.
   */
  private seedLegacyAccounts(): void {
    const now = new Date().toISOString();
    const seeds: Array<{
      id: string;
      providerId: string;
      displayName: string;
      displayNameAr: string;
      accountHint?: string;
      isDefault?: boolean;
      isLegacyShared?: boolean;
      targetUrl?: string;
      authState?: WorkerReadinessState;
    }> = [
      // Layer 1: Default CLI accounts (preserve /home/worker auth state!)
      { id: "codex", providerId: "codex", displayName: "ChatGPT Plus / Codex CLI", displayNameAr: "ChatGPT Plus (Codex CLI)", isDefault: true },
      { id: "claude", providerId: "claude", displayName: "Claude Pro / Claude Code CLI", displayNameAr: "Claude Pro (Claude Code)", isDefault: true },
      { id: "gemini", providerId: "gemini", displayName: "Gemini Pro / Gemini CLI", displayNameAr: "Gemini Pro (Gemini CLI)", isDefault: true },
      { id: "antigravity", providerId: "antigravity", displayName: "Antigravity Pro (agy CLI)", displayNameAr: "Antigravity CLI (agy)", isDefault: true },
      { id: "opencode", providerId: "opencode", displayName: "OpenCode CLI", displayNameAr: "OpenCode CLI", isDefault: true },
      { id: "kilo", providerId: "kilo", displayName: "Kilo CLI", displayNameAr: "Kilo CLI", isDefault: true },
      { id: "freebuff", providerId: "freebuff", displayName: "Freebuff CLI", displayNameAr: "Freebuff (TUI تفاعلي)", isDefault: true, authState: "UNSUPPORTED" },
      // Layer 2: Strictly isolated Muse accounts (NEVER share cookies/storage/downloads!)
      { id: "profile_muse_1", providerId: "muse", displayName: "Muse Account 1", displayNameAr: "حساب Muse #1 (معزول)", accountHint: "saadfouad1976tt@gmail.com", isLegacyShared: false },
      { id: "profile_muse_2", providerId: "muse", displayName: "Muse Account 2", displayNameAr: "حساب Muse #2 (معزول)", accountHint: "malakot004@gmail.com", isLegacyShared: false },
      { id: "profile_muse_3", providerId: "muse", displayName: "Muse Account 3", displayNameAr: "حساب Muse #3 (معزول)", accountHint: "tareksaad.dev@gmail.com", isLegacyShared: false },
      // Other browser accounts (preserve legacy shared /home/desk/chrome login state honestly)
      { id: "profile_elevenlabs", providerId: "elevenlabs", displayName: "ElevenLabs Web", displayNameAr: "ElevenLabs (واجهة الويب)", isLegacyShared: false },
      { id: "profile_chatgpt", providerId: "chatgpt_web", displayName: "ChatGPT Web", displayNameAr: "ChatGPT (المتصفح)", accountHint: "DRVO Persistent Chrome", isDefault: true, isLegacyShared: true },
      { id: "profile_claude", providerId: "claude_web", displayName: "Claude Web", displayNameAr: "Claude (المتصفح)", accountHint: "DRVO Persistent Chrome", isDefault: true, isLegacyShared: true },
      { id: "profile_gemini", providerId: "gemini_web", displayName: "Gemini Web", displayNameAr: "Gemini (المتصفح)", accountHint: "DRVO Persistent Chrome", isDefault: true, isLegacyShared: true },
      // Layer 3: Desktop & OAuth
      { id: "cursor", providerId: "cursor", displayName: "Cursor IDE (Desktop / Bridge)", displayNameAr: "Cursor IDE (سطح مكتب / جسر)", isDefault: true },
      { id: "antigravity-gui", providerId: "antigravity_gui", displayName: "Antigravity IDE (GUI)", displayNameAr: "Antigravity IDE (واجهة)", isDefault: true },
      { id: "google_drive", providerId: "google_drive", displayName: "Google Drive Storage (OAuth)", displayNameAr: "Google Drive (تخزين 5TB)", isDefault: true },
    ];

    const insertAccount = this.store.db.prepare(`
      INSERT OR IGNORE INTO runtime_accounts (
        id, provider_id, runtime_kind, display_name, display_name_ar, account_hint, masked_email,
        target_url, auth_method, auth_state, runtime_state, profile_dir, download_dir, auth_home_dir,
        is_legacy_shared, sign_in_guidance, is_enabled, is_default, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stopped', ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `);
    const insertSession = this.store.db.prepare(`
      INSERT OR IGNORE INTO runtime_account_sessions (
        id, account_id, auth_method, status, created_at, updated_at
      ) VALUES (?, ?, ?, 'idle', ?, ?)
    `);
    const insertInstance = this.store.db.prepare(`
      INSERT OR IGNORE INTO runtime_instances (
        account_id, runtime_kind, host, profile_dir, download_dir, auth_home_dir, state
      ) VALUES (?, ?, ?, ?, ?, ?, 'stopped')
    `);

    for (const s of seeds) {
      const prov = this.getProvider(s.providerId);
      if (!prov) continue;
      const isLegacyShared = Boolean(s.isLegacyShared);
      const isDefault = Boolean(s.isDefault);
      const paths = buildIsolatedPaths(prov.runtimeKind, s.id, isLegacyShared, isDefault);
      const hint = s.accountHint || "";
      const masked = hint.includes("@") ? maskEmailAddress(hint) : hint;
      const guidance =
        prov.runtimeKind === "browser"
          ? isLegacyShared
            ? "جلسة افتراضية محفوظة (Legacy Chrome) — تعمل مباشرة بدون إعادة تسجيل دخول."
            : "جلسة Chromium معزولة بالكامل (Cookies + Storage + Downloads مستقلة) — افتح noVNC وسجّل الدخول لهذا الحساب فقط."
          : prov.notes;

      insertAccount.run(
        s.id,
        prov.id,
        prov.runtimeKind,
        s.displayName,
        s.displayNameAr,
        hint,
        masked,
        s.targetUrl || prov.targetUrl,
        prov.authMethod,
        s.authState || "NEEDS_LOGIN",
        paths.profileDir,
        paths.downloadDir,
        paths.authHomeDir,
        isLegacyShared ? 1 : 0,
        guidance,
        isDefault ? 1 : 0,
        now,
        now,
      );
      insertSession.run(`sess_${s.id}`, s.id, prov.authMethod, now, now);
      insertInstance.run(
        s.id,
        prov.runtimeKind,
        prov.runtimeKind === "cli" ? "worker-cli" : prov.runtimeKind === "browser" ? "desktop" : "server",
        paths.profileDir,
        paths.downloadDir,
        paths.authHomeDir,
      );
    }

    // One-time safety migration: preserve existing ai_browser_profiles hints/statuses without deleting rows!
    try {
      const legacyProfiles = this.store.db.prepare("SELECT * FROM ai_browser_profiles").all() as Array<Record<string, any>>;
      for (const p of legacyProfiles) {
        const pid = String(p.id);
        const existing = this.getAccount(pid);
        if (!existing) continue;
        // Never blindly trust legacy shared Muse labels as isolated authenticated proof!
        // Only migrate legacy auth status for non-Muse legacy-shared profiles.
        if (existing.isLegacyShared && p.auth_status === "ready" && existing.authState === "NEEDS_LOGIN") {
          this.store.db
            .prepare("UPDATE runtime_accounts SET auth_state = 'AUTHENTICATED', last_verified_at = COALESCE(last_verified_at, ?), updated_at = ? WHERE id = ?")
            .run(p.last_used_at || now, now, pid);
        }
        if (p.account_hint && !existing.accountHint) {
          const hint = String(p.account_hint);
          this.store.db
            .prepare("UPDATE runtime_accounts SET account_hint = ?, masked_email = ?, updated_at = ? WHERE id = ?")
            .run(hint, hint.includes("@") ? maskEmailAddress(hint) : hint, now, pid);
        }
      }
    } catch {
      /* ai_browser_profiles may not exist in isolated unit tests */
    }
  }

  listProviders(): RuntimeProviderRecord[] {
    const rows = this.store.db.prepare("SELECT * FROM runtime_providers ORDER BY runtime_kind ASC, id ASC").all() as Array<Record<string, any>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      nameAr: String(r.name_ar),
      runtimeKind: String(r.runtime_kind) as RuntimeKind,
      authMethod: String(r.auth_method) as RuntimeProviderRecord["authMethod"],
      targetUrl: String(r.target_url || ""),
      cliWorkerId: r.cli_worker_id ? (String(r.cli_worker_id) as NativeCliWorkerId) : null,
      supportsMultiAccount: Number(r.supports_multi_account) === 1,
      notes: String(r.notes || ""),
    }));
  }

  getProvider(id: string): RuntimeProviderRecord | undefined {
    const r = this.store.db.prepare("SELECT * FROM runtime_providers WHERE id = ?").get(id) as Record<string, any> | undefined;
    if (!r) return undefined;
    return {
      id: String(r.id),
      name: String(r.name),
      nameAr: String(r.name_ar),
      runtimeKind: String(r.runtime_kind) as RuntimeKind,
      authMethod: String(r.auth_method) as RuntimeProviderRecord["authMethod"],
      targetUrl: String(r.target_url || ""),
      cliWorkerId: r.cli_worker_id ? (String(r.cli_worker_id) as NativeCliWorkerId) : null,
      supportsMultiAccount: Number(r.supports_multi_account) === 1,
      notes: String(r.notes || ""),
    };
  }

  private mapAccount(r: Record<string, any>): RuntimeAccountRecord {
    return {
      id: String(r.id),
      providerId: String(r.provider_id),
      runtimeKind: String(r.runtime_kind) as RuntimeKind,
      displayName: String(r.display_name),
      displayNameAr: String(r.display_name_ar),
      accountHint: String(r.account_hint || ""),
      maskedEmail: String(r.masked_email || ""),
      verifiedEmail: String(r.verified_email || ""),
      targetUrl: String(r.target_url || ""),
      authMethod: String(r.auth_method) as RuntimeProviderRecord["authMethod"],
      authState: String(r.auth_state || "NEEDS_LOGIN") as WorkerReadinessState,
      runtimeState: String(r.runtime_state || "stopped") as RuntimeInstanceState,
      profileDir: String(r.profile_dir || ""),
      downloadDir: String(r.download_dir || ""),
      authHomeDir: String(r.auth_home_dir || ""),
      isLegacyShared: Number(r.is_legacy_shared) === 1,
      cdpPort: r.cdp_port !== null && r.cdp_port !== undefined ? Number(r.cdp_port) : null,
      vncPort: r.vnc_port !== null && r.vnc_port !== undefined ? Number(r.vnc_port) : null,
      displayNum: r.display_num !== null && r.display_num !== undefined ? Number(r.display_num) : null,
      installedVersion: String(r.installed_version || ""),
      lastExecAt: r.last_exec_at ? String(r.last_exec_at) : null,
      lastVerifiedAt: r.last_verified_at ? String(r.last_verified_at) : null,
      lastVerifiedPreview: String(r.last_verified_preview || ""),
      lastError: String(r.last_error || ""),
      signInCommand: String(r.sign_in_command || ""),
      signInGuidance: String(r.sign_in_guidance || ""),
      isEnabled: Number(r.is_enabled) === 1,
      isDefault: Number(r.is_default) === 1,
      businessIds: parseJsonArray(r.business_ids_json),
      projectIds: parseJsonArray(r.project_ids_json),
      employeeIds: parseJsonArray(r.employee_ids_json),
      config: parseJsonObj(r.config_json),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  getAccount(id: string): RuntimeAccountRecord | undefined {
    const r = this.store.db.prepare("SELECT * FROM runtime_accounts WHERE id = ?").get(id) as Record<string, any> | undefined;
    return r ? this.mapAccount(r) : undefined;
  }

  getSession(accountId: string): RuntimeAccountSessionRecord | null {
    const r = this.store.db.prepare("SELECT * FROM runtime_account_sessions WHERE account_id = ?").get(accountId) as Record<string, any> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      authMethod: String(r.auth_method || ""),
      status: String(r.status || "idle") as RuntimeAccountSessionRecord["status"],
      verifiedIdentity: String(r.verified_identity || ""),
      lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : null,
      expiresAt: r.expires_at ? String(r.expires_at) : null,
      lastError: String(r.last_error || ""),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  getInstance(accountId: string): RuntimeInstanceRecord | null {
    const r = this.store.db.prepare("SELECT * FROM runtime_instances WHERE account_id = ?").get(accountId) as Record<string, any> | undefined;
    if (!r) return null;
    return {
      accountId: String(r.account_id),
      runtimeKind: String(r.runtime_kind) as RuntimeKind,
      host: String(r.host || ""),
      displayNum: r.display_num !== null && r.display_num !== undefined ? Number(r.display_num) : null,
      vncPort: r.vnc_port !== null && r.vnc_port !== undefined ? Number(r.vnc_port) : null,
      cdpPort: r.cdp_port !== null && r.cdp_port !== undefined ? Number(r.cdp_port) : null,
      profileDir: String(r.profile_dir || ""),
      downloadDir: String(r.download_dir || ""),
      authHomeDir: String(r.auth_home_dir || ""),
      pid: r.pid !== null && r.pid !== undefined ? Number(r.pid) : null,
      ramMb: Number(r.ram_mb ?? 0),
      state: String(r.state || "stopped") as RuntimeInstanceState,
      startedAt: r.started_at ? String(r.started_at) : null,
      lastActivityAt: r.last_activity_at ? String(r.last_activity_at) : null,
      lastError: String(r.last_error || ""),
    };
  }

  listAccounts(filter: { providerId?: string; runtimeKind?: RuntimeKind; includeDisabled?: boolean } = {}): RuntimeAccountEnriched[] {
    const clauses: string[] = [];
    const params: any[] = [];
    if (filter.providerId) {
      clauses.push("provider_id = ?");
      params.push(filter.providerId);
    }
    if (filter.runtimeKind) {
      clauses.push("runtime_kind = ?");
      params.push(filter.runtimeKind);
    }
    if (filter.includeDisabled === false) {
      clauses.push("is_enabled = 1");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.store.db
      .prepare(`SELECT * FROM runtime_accounts ${where} ORDER BY runtime_kind ASC, is_default DESC, created_at ASC`)
      .all(...params) as Array<Record<string, any>>;

    return rows.map((r) => this.enrichAccount(this.mapAccount(r)));
  }

  enrichAccount(acc: RuntimeAccountRecord): RuntimeAccountEnriched {
    const lease = this.leases.getActive(accountLeaseKey(acc.id)) ?? null;
    const inst = this.getInstance(acc.id);
    const session = this.getSession(acc.id);
    let currentEmployeeId: string | null = null;
    let currentTaskId: string | null = null;
    if (lease && lease.ownerKind === "agent") {
      const m = /^emp:([^|]+)\|task:(.+)$/.exec(lease.ownerKey);
      if (m) {
        currentEmployeeId = m[1] || null;
        currentTaskId = m[2] || null;
      } else {
        currentEmployeeId = lease.ownerKey;
      }
    }
    return {
      ...acc,
      runtimeState: inst?.state ?? acc.runtimeState,
      cdpPort: inst?.cdpPort ?? acc.cdpPort,
      vncPort: inst?.vncPort ?? acc.vncPort,
      displayNum: inst?.displayNum ?? acc.displayNum,
      novncPath: acc.runtimeKind === "browser" ? `/#browser?account=${encodeURIComponent(acc.id)}` : "/#browser",
      vncWsPath: acc.runtimeKind === "browser" && !acc.isLegacyShared ? `/vnc?account=${encodeURIComponent(acc.id)}` : "/vnc",
      queueLen: (this.queues.get(acc.id) ?? []).length,
      ramMb: inst?.ramMb ?? 0,
      activeLease: lease,
      currentEmployeeId,
      currentTaskId,
      session,
    };
  }

  /** Dynamically adds a brand-new isolated account without any source code changes. */
  createAccount(input: {
    id?: string;
    providerId: string;
    displayName: string;
    displayNameAr?: string;
    accountHint?: string;
    targetUrl?: string;
    businessIds?: string[];
    projectIds?: string[];
    employeeIds?: string[];
    config?: Record<string, unknown>;
  }): RuntimeAccountEnriched {
    const prov = this.getProvider(input.providerId);
    if (!prov) throw new Error(`Unknown provider: ${input.providerId}`);
    if (!prov.supportsMultiAccount) {
      throw new Error(`Provider "${prov.id}" does not support adding extra accounts.`);
    }
    const rawName = String(input.displayName || "").trim();
    if (!rawName) throw new Error("displayName is required");

    let accountId = String(input.id || "").trim();
    if (!accountId) {
      const slug = prov.id.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 12) || "acc";
      accountId = `${prov.runtimeKind === "browser" ? "acc" : "cli"}_${slug}_${randomBytes(3).toString("hex")}`;
    }
    if (!ACCOUNT_ID_RE.test(accountId)) {
      throw new Error("Invalid account ID format (use letters, numbers, _, -; length 2-49).");
    }
    if (this.getAccount(accountId)) {
      throw new Error(`Account ID already exists: ${accountId}`);
    }

    const now = new Date().toISOString();
    const paths = buildIsolatedPaths(prov.runtimeKind, accountId, false, false);
    const hint = String(input.accountHint || "").trim();
    const masked = hint.includes("@") ? maskEmailAddress(hint) : hint;
    const guidance =
      prov.runtimeKind === "browser"
        ? "جلسة Chromium معزولة بالكامل (Cookies + Storage + Downloads مستقلة) — افتح noVNC وسجّل الدخول لهذا الحساب فقط."
        : prov.notes;

    this.store.db
      .prepare(`
        INSERT INTO runtime_accounts (
          id, provider_id, runtime_kind, display_name, display_name_ar, account_hint, masked_email,
          target_url, auth_method, auth_state, runtime_state, profile_dir, download_dir, auth_home_dir,
          is_legacy_shared, sign_in_guidance, is_enabled, is_default,
          business_ids_json, project_ids_json, employee_ids_json, config_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEEDS_LOGIN', 'stopped', ?, ?, ?, 0, ?, 1, 0, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        accountId,
        prov.id,
        prov.runtimeKind,
        rawName.slice(0, 80),
        String(input.displayNameAr || rawName).trim().slice(0, 80),
        hint.slice(0, 160),
        masked.slice(0, 160),
        String(input.targetUrl || prov.targetUrl).trim().slice(0, 300),
        prov.authMethod,
        paths.profileDir,
        paths.downloadDir,
        paths.authHomeDir,
        guidance,
        JSON.stringify(sanitizeJsonArray(input.businessIds)),
        JSON.stringify(sanitizeJsonArray(input.projectIds)),
        JSON.stringify(sanitizeJsonArray(input.employeeIds)),
        JSON.stringify(input.config && typeof input.config === "object" ? input.config : {}),
        now,
        now,
      );

    this.store.db
      .prepare("INSERT INTO runtime_account_sessions (id, account_id, auth_method, status, created_at, updated_at) VALUES (?, ?, ?, 'idle', ?, ?)")
      .run(`sess_${accountId}`, accountId, prov.authMethod, now, now);

    this.store.db
      .prepare("INSERT INTO runtime_instances (account_id, runtime_kind, host, profile_dir, download_dir, auth_home_dir, state) VALUES (?, ?, ?, ?, ?, ?, 'stopped')")
      .run(
        accountId,
        prov.runtimeKind,
        prov.runtimeKind === "cli" ? "worker-cli" : prov.runtimeKind === "browser" ? "desktop" : "server",
        paths.profileDir,
        paths.downloadDir,
        paths.authHomeDir,
      );

    return this.enrichAccount(this.getAccount(accountId)!);
  }

  /** Updates mutable account settings (rename, hint, target URL, enable/disable, access assignments). Immutable ID & isolation dirs never change. */
  updateAccount(
    accountId: string,
    patch: {
      displayName?: string;
      displayNameAr?: string;
      accountHint?: string;
      targetUrl?: string;
      isEnabled?: boolean;
      businessIds?: string[];
      projectIds?: string[];
      employeeIds?: string[];
      config?: Record<string, unknown>;
      authState?: WorkerReadinessState;
      verifiedEmail?: string;
      lastVerifiedAt?: string | null;
      lastVerifiedPreview?: string;
      lastError?: string;
    },
  ): RuntimeAccountEnriched {
    const cur = this.getAccount(accountId);
    if (!cur) throw new Error(`Account not found: ${accountId}`);
    const now = new Date().toISOString();
    const nextHint = patch.accountHint !== undefined ? patch.accountHint.trim().slice(0, 160) : cur.accountHint;
    const nextVerified = patch.verifiedEmail !== undefined ? patch.verifiedEmail.trim().slice(0, 160) : cur.verifiedEmail;
    const nextMasked = nextVerified ? maskEmailAddress(nextVerified) : nextHint.includes("@") ? maskEmailAddress(nextHint) : nextHint;

    this.store.db
      .prepare(`
        UPDATE runtime_accounts SET
          display_name = ?,
          display_name_ar = ?,
          account_hint = ?,
          verified_email = ?,
          masked_email = ?,
          target_url = ?,
          is_enabled = ?,
          business_ids_json = ?,
          project_ids_json = ?,
          employee_ids_json = ?,
          config_json = ?,
          auth_state = ?,
          last_verified_at = ?,
          last_verified_preview = ?,
          last_error = ?,
          updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.displayName !== undefined ? patch.displayName.trim().slice(0, 80) : cur.displayName,
        patch.displayNameAr !== undefined ? patch.displayNameAr.trim().slice(0, 80) : cur.displayNameAr,
        nextHint,
        nextVerified,
        nextMasked,
        patch.targetUrl !== undefined ? patch.targetUrl.trim().slice(0, 300) : cur.targetUrl,
        patch.isEnabled !== undefined ? (patch.isEnabled ? 1 : 0) : cur.isEnabled ? 1 : 0,
        patch.businessIds !== undefined ? JSON.stringify(sanitizeJsonArray(patch.businessIds)) : JSON.stringify(cur.businessIds),
        patch.projectIds !== undefined ? JSON.stringify(sanitizeJsonArray(patch.projectIds)) : JSON.stringify(cur.projectIds),
        patch.employeeIds !== undefined ? JSON.stringify(sanitizeJsonArray(patch.employeeIds)) : JSON.stringify(cur.employeeIds),
        patch.config !== undefined ? JSON.stringify(patch.config) : JSON.stringify(cur.config),
        patch.authState ?? cur.authState,
        patch.lastVerifiedAt !== undefined ? patch.lastVerifiedAt : cur.lastVerifiedAt,
        patch.lastVerifiedPreview !== undefined ? patch.lastVerifiedPreview.slice(0, 200) : cur.lastVerifiedPreview,
        patch.lastError !== undefined ? patch.lastError.slice(0, 300) : cur.lastError,
        now,
        accountId,
      );

    return this.enrichAccount(this.getAccount(accountId)!);
  }

  /** Deletes an account safely (refuses if an active lease or human takeover holds it, unless force=true). */
  deleteAccount(accountId: string, opts: { force?: boolean } = {}): { deleted: boolean; error?: string } {
    const acc = this.getAccount(accountId);
    if (!acc) return { deleted: false, error: "account not found" };
    if (acc.isDefault && !opts.force) {
      return { deleted: false, error: "Cannot delete a default system account; disable it instead." };
    }
    const active = this.leases.getActive(accountLeaseKey(accountId));
    if (active && !opts.force) {
      return { deleted: false, error: `Account is currently leased by ${active.ownerKey} (fencingToken=${active.fencingToken ?? 0}).` };
    }
    if (active && opts.force) {
      this.leases.release(accountLeaseKey(accountId));
    }
    this.queues.delete(accountId);
    this.store.db.prepare("DELETE FROM runtime_accounts WHERE id = ?").run(accountId);
    return { deleted: true };
  }

  /**
   * Enforces business/project/employee access isolation.
   * Empty assignment arrays mean unrestricted within the workspace; populated arrays strictly enforce membership.
   */
  canEmployeeAccessAccount(account: RuntimeAccountRecord, ctx: AccountAccessContext): { allowed: boolean; reason?: string } {
    if (!account.isEnabled) {
      return { allowed: false, reason: `Account ${account.id} is disabled.` };
    }
    if (account.businessIds.length > 0 && (!ctx.businessId || !account.businessIds.includes(ctx.businessId))) {
      return { allowed: false, reason: `Account ${account.id} is restricted to businesses: ${account.businessIds.join(", ")}.` };
    }
    if (account.projectIds.length > 0 && (!ctx.projectId || !account.projectIds.includes(ctx.projectId))) {
      return { allowed: false, reason: `Account ${account.id} is restricted to projects: ${account.projectIds.join(", ")}.` };
    }
    if (account.employeeIds.length > 0 && (!ctx.employeeId || !account.employeeIds.includes(ctx.employeeId))) {
      return { allowed: false, reason: `Account ${account.id} is restricted to employees: ${account.employeeIds.join(", ")}.` };
    }
    return { allowed: true };
  }

  /**
   * Acquires an exclusive account-level lease with monotonic fencingToken.
   * Enforces access control, disabled check, human-takeover protection, and FIFO wait-queue tracking.
   */
  acquireAccountLease(input: {
    accountId: string;
    employeeId: string;
    taskId: string;
    businessId?: string;
    projectId?: string;
    ttlMs?: number;
  }): { acquired: boolean; lease?: ResourceLeaseRecord; fencingToken?: number; queuePosition?: number; reason?: string } {
    const acc = this.getAccount(input.accountId);
    if (!acc) return { acquired: false, reason: `Account not found: ${input.accountId}` };

    const access = this.canEmployeeAccessAccount(acc, {
      businessId: input.businessId,
      projectId: input.projectId,
      employeeId: input.employeeId,
    });
    if (!access.allowed) return { acquired: false, reason: access.reason };

    const ownerKey = `emp:${input.employeeId}|task:${input.taskId}`;
    const res = this.leases.acquire({
      resource: accountLeaseKey(input.accountId),
      ownerKey,
      ownerKind: "agent",
      reason: `task:${input.taskId}`,
      ttlMs: input.ttlMs,
    });

    if (res.acquired) {
      // Remove from wait queue if previously queued
      const q = this.queues.get(input.accountId);
      if (q) {
        const next = q.filter((w) => w.ownerKey !== ownerKey);
        if (next.length) this.queues.set(input.accountId, next);
        else this.queues.delete(input.accountId);
      }
      return { acquired: true, lease: res.lease, fencingToken: Number(res.lease.fencingToken ?? 0) };
    }

    // Track FIFO queue position cleanly without preempting active lease or human takeover!
    const q = this.queues.get(input.accountId) ?? [];
    let idx = q.findIndex((w) => w.ownerKey === ownerKey);
    if (idx < 0) {
      q.push({
        waiterId: `wq_${randomBytes(4).toString("hex")}`,
        accountId: input.accountId,
        ownerKey,
        employeeId: input.employeeId,
        taskId: input.taskId,
        enqueuedAt: new Date().toISOString(),
      });
      this.queues.set(input.accountId, q);
      idx = q.length - 1;
    }
    return {
      acquired: false,
      lease: res.conflict,
      queuePosition: idx + 1,
      reason:
        res.conflict?.ownerKind === "human"
          ? `Account ${input.accountId} is currently held by owner human takeover (${res.conflict.reason || "manual session"}).`
          : `Account ${input.accountId} is busy (held by ${res.conflict?.ownerKey}). Queued at position #${idx + 1}.`,
    };
  }

  heartbeatAccountLease(accountId: string, employeeId: string, taskId: string, fencingToken: number, ttlMs?: number): boolean {
    const ownerKey = `emp:${employeeId}|task:${taskId}`;
    return this.leases.heartbeat(accountLeaseKey(accountId), ownerKey, ttlMs, fencingToken);
  }

  releaseAccountLease(accountId: string, employeeId: string, taskId: string, fencingToken?: number): boolean {
    const ownerKey = `emp:${employeeId}|task:${taskId}`;
    return this.leases.release(accountLeaseKey(accountId), ownerKey, fencingToken);
  }

  acquireHumanTakeover(accountId: string, reason = "Interactive login"): { acquired: boolean; lease: ResourceLeaseRecord; fencingToken: number } {
    const acc = this.getAccount(accountId);
    if (!acc) throw new Error(`Account not found: ${accountId}`);
    const res = this.leases.acquire({
      resource: accountLeaseKey(accountId),
      ownerKey: `human:${accountId}`,
      ownerKind: "human",
      reason: reason.slice(0, 200),
    });
    return { acquired: res.acquired, lease: res.lease, fencingToken: Number(res.lease.fencingToken ?? 0) };
  }

  releaseHumanTakeover(accountId: string): boolean {
    return this.leases.release(accountLeaseKey(accountId), `human:${accountId}`);
  }

  /**
   * Anti-circumvention policy: marks an account RATE_LIMITED and returns explicitly
   * WITHOUT rotating to another account to evade provider quotas/rate limits!
   */
  markRateLimited(accountId: string, reason: string): RuntimeAccountEnriched {
    const updated = this.updateAccount(accountId, {
      authState: "RATE_LIMITED",
      lastError: `Rate limited (no automatic account rotation): ${reason.slice(0, 220)}`,
    });
    return updated;
  }

  /** Syncs runtime instance telemetry from `desktopd.py` `/runtimes` without fabricating state. */
  syncRuntimeInstance(
    accountId: string,
    patch: {
      state: RuntimeInstanceState;
      displayNum?: number | null;
      vncPort?: number | null;
      cdpPort?: number | null;
      pid?: number | null;
      ramMb?: number;
      startedAt?: string | null;
      lastActivityAt?: string | null;
      lastError?: string;
    },
  ): void {
    const acc = this.getAccount(accountId);
    if (!acc) return;
    const prev = this.getInstance(accountId);
    const now = new Date().toISOString();
    this.store.db
      .prepare(`
        INSERT INTO runtime_instances (
          account_id, runtime_kind, host, display_num, vnc_port, cdp_port,
          profile_dir, download_dir, auth_home_dir, pid, ram_mb, state, started_at, last_activity_at, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          display_num = excluded.display_num,
          vnc_port = excluded.vnc_port,
          cdp_port = excluded.cdp_port,
          pid = excluded.pid,
          ram_mb = excluded.ram_mb,
          state = excluded.state,
          started_at = excluded.started_at,
          last_activity_at = excluded.last_activity_at,
          last_error = excluded.last_error
      `)
      .run(
        accountId,
        acc.runtimeKind,
        acc.runtimeKind === "cli" ? "worker-cli" : "desktop",
        patch.displayNum !== undefined ? patch.displayNum : prev?.displayNum ?? null,
        patch.vncPort !== undefined ? patch.vncPort : prev?.vncPort ?? null,
        patch.cdpPort !== undefined ? patch.cdpPort : prev?.cdpPort ?? null,
        acc.profileDir,
        acc.downloadDir,
        acc.authHomeDir,
        patch.pid !== undefined ? patch.pid : prev?.pid ?? null,
        patch.ramMb !== undefined ? patch.ramMb : prev?.ramMb ?? 0,
        patch.state,
        patch.startedAt !== undefined ? patch.startedAt : prev?.startedAt ?? null,
        patch.lastActivityAt !== undefined ? patch.lastActivityAt : now,
        patch.lastError !== undefined ? patch.lastError.slice(0, 300) : "",
      );
    this.store.db
      .prepare("UPDATE runtime_accounts SET runtime_state = ?, display_num = ?, vnc_port = ?, cdp_port = ?, updated_at = ? WHERE id = ?")
      .run(
        patch.state,
        patch.displayNum !== undefined ? patch.displayNum : acc.displayNum,
        patch.vncPort !== undefined ? patch.vncPort : acc.vncPort,
        patch.cdpPort !== undefined ? patch.cdpPort : acc.cdpPort,
        now,
        accountId,
      );
  }

  /** Updates separated auth session status cleanly (never accepts raw tokens/passwords). */
  updateSession(
    accountId: string,
    patch: {
      status: RuntimeAccountSessionRecord["status"];
      verifiedIdentity?: string;
      expiresAt?: string | null;
      lastError?: string;
    },
  ): void {
    const acc = this.getAccount(accountId);
    if (!acc) return;
    const now = new Date().toISOString();
    this.store.db
      .prepare(`
        INSERT INTO runtime_account_sessions (
          id, account_id, auth_method, status, verified_identity, last_checked_at, expires_at, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          status = excluded.status,
          verified_identity = CASE WHEN excluded.verified_identity != '' THEN excluded.verified_identity ELSE runtime_account_sessions.verified_identity END,
          last_checked_at = excluded.last_checked_at,
          expires_at = excluded.expires_at,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at
      `)
      .run(
        `sess_${accountId}`,
        accountId,
        acc.authMethod,
        patch.status,
        (patch.verifiedIdentity || "").slice(0, 160),
        now,
        patch.expiresAt ?? null,
        (patch.lastError || "").slice(0, 300),
        now,
        now,
      );
    if (patch.verifiedIdentity) {
      this.updateAccount(accountId, {
        verifiedEmail: patch.verifiedIdentity,
        lastVerifiedAt: now,
        lastError: patch.lastError || "",
      });
    }
  }

  /** Syncs authoritative CLI worker audit statuses into default (and matching accountId) records. */
  syncCliAuditStatuses(statuses: Array<NativeCliWorkerStatus & { accountId?: string; accountLabel?: string }>): void {
    const now = new Date().toISOString();
    for (const st of statuses) {
      const targetId = st.accountId && st.accountId !== "default" ? st.accountId : st.id;
      const acc = this.getAccount(targetId);
      if (!acc) continue;
      this.store.db
        .prepare(`
          UPDATE runtime_accounts SET
            auth_state = ?,
            installed_version = ?,
            sign_in_command = ?,
            sign_in_guidance = ?,
            last_verified_at = COALESCE(?, last_verified_at),
            last_verified_preview = CASE WHEN ? != '' THEN ? ELSE last_verified_preview END,
            last_error = ?,
            verified_email = CASE WHEN ? = 'NEEDS_LOGIN' THEN '' WHEN ? != '' THEN ? ELSE verified_email END,
            masked_email = CASE WHEN ? = 'NEEDS_LOGIN' THEN '' WHEN ? != '' THEN ? ELSE masked_email END,
            updated_at = ?
          WHERE id = ?
        `)
        .run(
          st.state,
          st.version || "",
          st.signInCommand || "",
          st.signInGuidance || "",
          st.lastVerifiedAt || null,
          st.lastVerifiedOutputPreview || "",
          (st.lastVerifiedOutputPreview || "").slice(0, 200),
          (st.lastError || "").slice(0, 300),
          st.state,
          st.accountLabel || "",
          (st.accountLabel || "").slice(0, 160),
          st.state,
          st.accountLabel || "",
          st.accountLabel && st.accountLabel.includes("@") ? maskEmailAddress(st.accountLabel) : (st.accountLabel || "").slice(0, 160),
          now,
          targetId,
        );
      this.updateSession(targetId, {
        status:
          st.state === "AUTHENTICATED" || st.state === "EXECUTION_VERIFIED"
            ? "authenticated"
            : st.state === "NEEDS_LOGIN"
              ? "idle"
              : "failed",
        verifiedIdentity: st.accountLabel || "",
        lastError: st.state === "NEEDS_LOGIN" ? "" : st.lastError || "",
      });
    }
  }
}
