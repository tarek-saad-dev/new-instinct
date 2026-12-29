/**
 * Phase 3.2B — Official Google Drive API v3 Multi-Account Storage Adapter,
 * Durable Background Sync Queue, Resumable Uploads, Smart Cache Eviction/Hydration,
 * and Incremental Two-Way Change Tracking.
 *
 * Zero external dependencies — built on Node 22 native `fetch` and `node:crypto` (AES-256-GCM).
 *
 * Safety & Security invariants:
 * - OAuth tokens & client secrets are encrypted at rest with AES-256-GCM (`secrets/gdrive-tokens.enc`)
 *   and NEVER returned by any HTTP API endpoint.
 * - NEVER evicts the only verified local copy of an asset (`sync_status = 'synced'` + `remote_file_id`
 *   required before local SSD cache eviction).
 * - NEVER propagates destructive external Drive deletions to local assets (records conflict instead).
 * - Respects Storage Policies: only syncs `user_asset`, `deliverable`, and `backup` classes by default;
 *   never pollutes Drive with ephemeral `agent_screenshot` or `temp` files.
 */
import crypto, { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { AssetRevisionRecord, AssetVault, SyncStatus } from "./asset-vault.js";
import { readDiskMetrics, type BackupManager, type RestoreVerificationResult } from "./backup-manager.js";
import type { DurableStore } from "./durable-store.js";

const DEFAULT_OAUTH_BASE = "https://oauth2.googleapis.com";
const DEFAULT_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_DRIVE_API = "https://www.googleapis.com/drive/v3";
const DEFAULT_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";
const DEFAULT_CHUNK_BYTES = 5 * 1024 * 1024; // 5 MiB (multiple of 256 KiB as required by Drive API)

export type DriveAccountStatus = "connected" | "expired" | "disconnected";

export interface DriveAccountPublic {
  id: string;
  label: string;
  email: string;
  displayName: string;
  scope: string;
  rootFolderId: string | null;
  quotaTotalBytes: number;
  quotaUsedBytes: number;
  quotaFreeBytes: number;
  status: DriveAccountStatus;
  lastSyncAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StoredTokenSecret {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
}

interface StoredOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scope: string;
}

export interface SyncQueueItem {
  id: number;
  revisionId: string;
  assetId: string;
  accountId: string;
  businessId: string;
  projectId: string | null;
  status: "pending" | "uploading" | "done" | "failed";
  retryCount: number;
  maxRetries: number;
  bytesUploaded: number;
  totalBytes: number;
  resumableUri: string | null;
  lastError: string | null;
  nextRetryAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DriveSyncSummary {
  configured: boolean;
  accounts: DriveAccountPublic[];
  queue: {
    pending: number;
    uploading: number;
    failed: number;
    done: number;
  };
  cache: {
    maxBytes: number;
    usedBytes: number;
    evictableBytes: number;
    diskFreeBytes: number | null;
    diskPressure: string;
  };
  remoteBackups: Array<{
    filename: string;
    remoteFileId: string;
    sizeBytes: number;
    uploadedAt: string;
    lastRestoreVerifiedAt: string | null;
    lastRestoreOk: boolean | null;
  }>;
  conflictsCount: number;
}

export interface DriveEndpoints {
  oauthBase?: string;
  authUrl?: string;
  driveApi?: string;
  uploadApi?: string;
  chunkBytes?: number;
}

function encryptJson(obj: unknown, key: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from("GDRV1", "ascii"), iv, tag, enc]);
}

function decryptJson<T>(buf: Buffer, key: Buffer): T {
  if (buf.length < 5 + 12 + 16 + 1 || buf.subarray(0, 5).toString("ascii") !== "GDRV1") {
    throw new Error("Invalid encrypted credential file");
  }
  const iv = buf.subarray(5, 17);
  const tag = buf.subarray(17, 33);
  const data = buf.subarray(33);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  return JSON.parse(plain) as T;
}

export class GoogleDriveManager {
  private readonly secretsDir: string;
  private readonly credKey: Buffer;
  private readonly oauthBase: string;
  private readonly authUrl: string;
  private readonly driveApi: string;
  private readonly uploadApi: string;
  private readonly chunkBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly pendingStates = new Map<string, { label: string; scope: string; createdAt: number }>();
  private workerTimer: NodeJS.Timeout | null = null;
  private syncing = false;
  private maxCacheBytes: number;

  constructor(
    private readonly durable: DurableStore,
    private readonly vault: AssetVault,
    stateDir: string,
    opts: {
      endpoints?: DriveEndpoints;
      fetchImpl?: typeof fetch;
      maxCacheGb?: number;
      log?: (m: string) => void;
    } = {},
  ) {
    this.secretsDir = path.join(stateDir, "secrets");
    fs.mkdirSync(this.secretsDir, { recursive: true });
    this.credKey = this.loadOrCreateSecretKey();
    this.oauthBase = opts.endpoints?.oauthBase ?? DEFAULT_OAUTH_BASE;
    this.authUrl = opts.endpoints?.authUrl ?? DEFAULT_AUTH_URL;
    this.driveApi = opts.endpoints?.driveApi ?? DEFAULT_DRIVE_API;
    this.uploadApi = opts.endpoints?.uploadApi ?? DEFAULT_UPLOAD_API;
    this.chunkBytes = Math.max(256 * 1024, opts.endpoints?.chunkBytes ?? DEFAULT_CHUNK_BYTES);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    const gb = Number(opts.maxCacheGb ?? process.env.INSTINCT_VAULT_MAX_GB ?? 10);
    this.maxCacheBytes = Math.max(1, Number.isFinite(gb) ? gb : 10) * 1024 * 1024 * 1024;
    this.initSchema();
  }

  private loadOrCreateSecretKey(): Buffer {
    const keyFile = path.join(this.secretsDir, ".gdrive-master.key");
    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, "utf8").trim();
      if (hex.length === 64) return Buffer.from(hex, "hex");
    }
    const raw = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, raw.toString("hex"), { mode: 0o600 });
    return raw;
  }

  private initSchema(): void {
    this.durable.db.exec(`
      CREATE TABLE IF NOT EXISTS gdrive_accounts (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL DEFAULT 'Primary',
        email TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL,
        root_folder_id TEXT,
        change_page_token TEXT,
        quota_total_bytes INTEGER NOT NULL DEFAULT 0,
        quota_used_bytes INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'connected',
        last_sync_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gdrive_folders (
        account_id TEXT NOT NULL,
        folder_path TEXT NOT NULL,
        drive_folder_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (account_id, folder_path),
        FOREIGN KEY (account_id) REFERENCES gdrive_accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS gdrive_sync_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        revision_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        business_id TEXT NOT NULL,
        project_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 6,
        bytes_uploaded INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        resumable_uri TEXT,
        last_error TEXT,
        next_retry_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(revision_id, account_id)
      );

      CREATE INDEX IF NOT EXISTS idx_gdrive_queue_status
        ON gdrive_sync_queue(status, next_retry_at);

      CREATE TABLE IF NOT EXISTS gdrive_conflicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        asset_id TEXT,
        remote_file_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}',
        resolved_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gdrive_backups (
        filename TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        remote_file_id TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        md5_checksum TEXT,
        uploaded_at TEXT NOT NULL,
        last_restore_verified_at TEXT,
        last_restore_ok INTEGER
      );
    `);

    // Recover any interrupted 'uploading' jobs back to 'pending' on restart
    this.durable.db
      .prepare("UPDATE gdrive_sync_queue SET status = 'pending', updated_at = ? WHERE status = 'uploading'")
      .run(new Date().toISOString());
  }

  // ────────────────────── OAuth Config & Encrypted Tokens ──────────────────────

  private oauthConfigPath(): string {
    return path.join(this.secretsDir, "gdrive-oauth.enc");
  }

  private tokensFilePath(): string {
    return path.join(this.secretsDir, "gdrive-tokens.enc");
  }

  saveOAuthConfig(cfg: { clientId: string; clientSecret: string; redirectUri: string; scope?: string }): void {
    const clean: StoredOAuthConfig = {
      clientId: cfg.clientId.trim(),
      clientSecret: cfg.clientSecret.trim(),
      redirectUri: cfg.redirectUri.trim(),
      scope:
        cfg.scope?.trim() ||
        "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email",
    };
    if (!clean.clientId || !clean.clientSecret || !clean.redirectUri) {
      throw new Error("clientId, clientSecret, and redirectUri are required");
    }
    const tmp = `${this.oauthConfigPath()}.tmp`;
    fs.writeFileSync(tmp, encryptJson(clean, this.credKey), { mode: 0o600 });
    fs.renameSync(tmp, this.oauthConfigPath());
  }

  private loadOAuthConfig(): StoredOAuthConfig | null {
    const envClientId = process.env.GOOGLE_DRIVE_CLIENT_ID?.trim();
    const envSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
    const envRedirect = process.env.GOOGLE_DRIVE_REDIRECT_URI?.trim();
    if (envClientId && envSecret && envRedirect) {
      return {
        clientId: envClientId,
        clientSecret: envSecret,
        redirectUri: envRedirect,
        scope:
          process.env.GOOGLE_DRIVE_SCOPE?.trim() ||
          "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email",
      };
    }
    if (!fs.existsSync(this.oauthConfigPath())) return null;
    try {
      return decryptJson<StoredOAuthConfig>(fs.readFileSync(this.oauthConfigPath()), this.credKey);
    } catch {
      return null;
    }
  }

  isConfigured(): boolean {
    return this.loadOAuthConfig() !== null;
  }

  private loadTokenMap(): Record<string, StoredTokenSecret> {
    if (!fs.existsSync(this.tokensFilePath())) return {};
    try {
      return decryptJson<Record<string, StoredTokenSecret>>(fs.readFileSync(this.tokensFilePath()), this.credKey);
    } catch {
      return {};
    }
  }

  private saveTokenMap(map: Record<string, StoredTokenSecret>): void {
    const tmp = `${this.tokensFilePath()}.tmp`;
    fs.writeFileSync(tmp, encryptJson(map, this.credKey), { mode: 0o600 });
    fs.renameSync(tmp, this.tokensFilePath());
  }

  /** Generates a least-privilege OAuth 2.0 authorization URL with CSRF state. */
  buildAuthUrl(opts: { label?: string; fullDriveScope?: boolean } = {}): { url: string; state: string; scope: string } {
    const cfg = this.loadOAuthConfig();
    if (!cfg) throw new Error("Google Drive OAuth is not configured yet. Save Client ID & Secret first.");
    const state = randomBytes(16).toString("hex");
    const scope = opts.fullDriveScope
      ? "https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/userinfo.email"
      : cfg.scope;
    this.pendingStates.set(state, { label: opts.label?.trim() || "Primary", scope, createdAt: Date.now() });
    // Prune stale states older than 15m
    const cutoff = Date.now() - 15 * 60_000;
    for (const [k, v] of this.pendingStates) {
      if (v.createdAt < cutoff) this.pendingStates.delete(k);
    }
    const u = new URL(this.authUrl);
    u.searchParams.set("client_id", cfg.clientId);
    u.searchParams.set("redirect_uri", cfg.redirectUri);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("scope", scope);
    u.searchParams.set("access_type", "offline");
    u.searchParams.set("prompt", "consent");
    u.searchParams.set("state", state);
    return { url: u.toString(), state, scope };
  }

  /** Completes OAuth 2.0 callback, verifies actual account identity & storage quota, and creates Instinct Workspace root. */
  async completeOAuthCallback(code: string, state: string): Promise<DriveAccountPublic> {
    const pending = this.pendingStates.get(state);
    if (!pending) throw new Error("Invalid or expired OAuth state");
    this.pendingStates.delete(state);

    const cfg = this.loadOAuthConfig();
    if (!cfg) throw new Error("Google Drive OAuth not configured");

    const tokenRes = await this.fetchImpl(`${this.oauthBase}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        redirect_uri: cfg.redirectUri,
        grant_type: "authorization_code",
      }),
    });
    if (!tokenRes.ok) {
      throw new Error(`OAuth token exchange failed (${tokenRes.status}): ${await tokenRes.text()}`);
    }
    const tok = (await tokenRes.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };
    if (!tok.access_token) throw new Error("No access_token returned by Google OAuth");

    // Verify actual account identity & storage quota via Drive about.get
    const aboutRes = await this.fetchImpl(
      `${this.driveApi}/about?fields=user(emailAddress,displayName),storageQuota(limit,usage,usageInDrive)`,
      { headers: { authorization: `Bearer ${tok.access_token}` } },
    );
    if (!aboutRes.ok) {
      throw new Error(`Drive about.get failed (${aboutRes.status})`);
    }
    const about = (await aboutRes.json()) as {
      user?: { emailAddress?: string; displayName?: string };
      storageQuota?: { limit?: string; usage?: string };
    };
    const email = about.user?.emailAddress || `gdrive-${randomBytes(3).toString("hex")}`;
    const displayName = about.user?.displayName || email;
    const quotaTotal = Number(about.storageQuota?.limit ?? 0);
    const quotaUsed = Number(about.storageQuota?.usage ?? 0);

    const existing = this.durable.db
      .prepare("SELECT id FROM gdrive_accounts WHERE email = ?")
      .get(email) as { id?: string } | undefined;
    const accountId = existing?.id || `gdrive-${randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();

    // Save encrypted tokens
    const tokenMap = this.loadTokenMap();
    const prevRefresh = tokenMap[accountId]?.refreshToken;
    tokenMap[accountId] = {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token || prevRefresh || "",
      expiresAt: Date.now() + Math.max(60, Number(tok.expires_in ?? 3500) - 60) * 1000,
    };
    this.saveTokenMap(tokenMap);

    this.durable.db
      .prepare(`
        INSERT INTO gdrive_accounts (
          id, label, email, display_name, scope, quota_total_bytes, quota_used_bytes, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'connected', ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          label = excluded.label,
          display_name = excluded.display_name,
          scope = excluded.scope,
          quota_total_bytes = excluded.quota_total_bytes,
          quota_used_bytes = excluded.quota_used_bytes,
          status = 'connected',
          last_error = NULL,
          updated_at = excluded.updated_at
      `)
      .run(accountId, pending.label, email, displayName, tok.scope || pending.scope, quotaTotal, quotaUsed, now, now);

    // Ensure dedicated `Instinct Workspace` root folder + initial change token
    const rootFolderId = await this.ensureFolder(accountId, "/Instinct Workspace");
    this.durable.db
      .prepare("UPDATE gdrive_accounts SET root_folder_id = ?, updated_at = ? WHERE id = ?")
      .run(rootFolderId, new Date().toISOString(), accountId);

    try {
      const startTokRes = await this.authedFetch(accountId, `${this.driveApi}/changes/startPageToken`);
      if (startTokRes.ok) {
        const st = (await startTokRes.json()) as { startPageToken?: string };
        if (st.startPageToken) {
          this.durable.db
            .prepare("UPDATE gdrive_accounts SET change_page_token = ? WHERE id = ?")
            .run(st.startPageToken, accountId);
        }
      }
    } catch {
      /* non-fatal */
    }

    return this.getAccount(accountId)!;
  }

  private async getValidAccessToken(accountId: string): Promise<string> {
    const tokenMap = this.loadTokenMap();
    const rec = tokenMap[accountId];
    if (!rec) {
      this.markAccountError(accountId, "disconnected", "Account tokens not found; reconnect required.");
      throw new Error("Drive account disconnected");
    }
    if (rec.accessToken && Date.now() < rec.expiresAt) {
      return rec.accessToken;
    }
    if (!rec.refreshToken) {
      this.markAccountError(accountId, "expired", "Missing refresh token; reconnect required.");
      throw new Error("Drive token expired");
    }
    const cfg = this.loadOAuthConfig();
    if (!cfg) throw new Error("Drive OAuth config missing");

    const res = await this.fetchImpl(`${this.oauthBase}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        refresh_token: rec.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      if (res.status === 400 || res.status === 401) {
        this.markAccountError(accountId, "expired", `OAuth refresh failed (${res.status}): reconnect required.`);
      }
      throw new Error(`OAuth token refresh failed (${res.status}): ${body}`);
    }
    const data = (await res.json()) as { access_token: string; expires_in?: number };
    tokenMap[accountId] = {
      ...rec,
      accessToken: data.access_token,
      expiresAt: Date.now() + Math.max(60, Number(data.expires_in ?? 3500) - 60) * 1000,
    };
    this.saveTokenMap(tokenMap);
    return data.access_token;
  }

  private markAccountError(accountId: string, status: DriveAccountStatus, error: string): void {
    this.durable.db
      .prepare("UPDATE gdrive_accounts SET status = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .run(status, error.slice(0, 300), new Date().toISOString(), accountId);
  }

  private async authedFetch(accountId: string, url: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getValidAccessToken(accountId);
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    const res = await this.fetchImpl(url, { ...init, headers });
    if (res.status === 401) {
      // Force one token refresh retry
      const map = this.loadTokenMap();
      if (map[accountId]) {
        map[accountId]!.expiresAt = 0;
        this.saveTokenMap(map);
      }
      const fresh = await this.getValidAccessToken(accountId);
      headers.set("authorization", `Bearer ${fresh}`);
      return this.fetchImpl(url, { ...init, headers });
    }
    return res;
  }

  // ────────────────────── Accounts & Quota ──────────────────────

  private mapAccount(r: Record<string, any>): DriveAccountPublic {
    const total = Number(r.quota_total_bytes ?? 0);
    const used = Number(r.quota_used_bytes ?? 0);
    return {
      id: String(r.id),
      label: String(r.label || "Primary"),
      email: String(r.email),
      displayName: String(r.display_name || r.email),
      scope: String(r.scope || ""),
      rootFolderId: r.root_folder_id ? String(r.root_folder_id) : null,
      quotaTotalBytes: total,
      quotaUsedBytes: used,
      quotaFreeBytes: Math.max(0, total - used),
      status: (r.status || "disconnected") as DriveAccountStatus,
      lastSyncAt: r.last_sync_at ? String(r.last_sync_at) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listAccounts(): DriveAccountPublic[] {
    const rows = this.durable.db
      .prepare("SELECT * FROM gdrive_accounts ORDER BY created_at ASC")
      .all() as Array<Record<string, any>>;
    return rows.map((r) => this.mapAccount(r));
  }

  getAccount(accountId: string): DriveAccountPublic | undefined {
    const r = this.durable.db
      .prepare("SELECT * FROM gdrive_accounts WHERE id = ?")
      .get(accountId) as Record<string, any> | undefined;
    return r ? this.mapAccount(r) : undefined;
  }

  getDefaultAccount(): DriveAccountPublic | undefined {
    return this.listAccounts().find((a) => a.status === "connected");
  }

  disconnectAccount(accountId: string): boolean {
    const tokenMap = this.loadTokenMap();
    delete tokenMap[accountId];
    this.saveTokenMap(tokenMap);
    const r = this.durable.db
      .prepare("UPDATE gdrive_accounts SET status = 'disconnected', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), accountId);
    return Number(r.changes) > 0;
  }

  async refreshQuota(accountId: string): Promise<DriveAccountPublic | undefined> {
    const res = await this.authedFetch(accountId, `${this.driveApi}/about?fields=storageQuota(limit,usage)`);
    if (!res.ok) return this.getAccount(accountId);
    const data = (await res.json()) as { storageQuota?: { limit?: string; usage?: string } };
    const total = Number(data.storageQuota?.limit ?? 0);
    const used = Number(data.storageQuota?.usage ?? 0);
    this.durable.db
      .prepare("UPDATE gdrive_accounts SET quota_total_bytes = ?, quota_used_bytes = ?, status = 'connected', last_error = NULL, updated_at = ? WHERE id = ?")
      .run(total, used, new Date().toISOString(), accountId);
    return this.getAccount(accountId);
  }

  // ────────────────────── Automatic Folder Hierarchy ──────────────────────

  /**
   * Ensures a virtual folder path like `/Instinct Workspace/CUT/Marketing/Images` exists on Drive,
   * caching each level in `gdrive_folders` to prevent duplicate folders.
   */
  async ensureFolder(accountId: string, folderPath: string): Promise<string> {
    const segments = folderPath
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);
    let currentPath = "";
    let parentId: string | null = null;

    for (const seg of segments) {
      currentPath = `${currentPath}/${seg}`;
      const cached = this.durable.db
        .prepare("SELECT drive_folder_id FROM gdrive_folders WHERE account_id = ? AND folder_path = ?")
        .get(accountId, currentPath) as { drive_folder_id?: string } | undefined;
      if (cached?.drive_folder_id) {
        parentId = cached.drive_folder_id;
        continue;
      }

      // Check if folder already exists under parentId
      const safeName = seg.replace(/'/g, "\\'");
      const q = [
        `mimeType='${DRIVE_FOLDER_MIME}'`,
        `name='${safeName}'`,
        "trashed=false",
        ...(parentId ? [`'${parentId}' in parents`] : []),
      ].join(" and ");
      const listRes = await this.authedFetch(
        accountId,
        `${this.driveApi}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`,
      );
      let folderId: string | undefined;
      if (listRes.ok) {
        const listed = (await listRes.json()) as { files?: Array<{ id: string }> };
        folderId = listed.files?.[0]?.id;
      }

      if (!folderId) {
        const createRes = await this.authedFetch(accountId, `${this.driveApi}/files?fields=id`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: seg,
            mimeType: DRIVE_FOLDER_MIME,
            ...(parentId ? { parents: [parentId] } : {}),
          }),
        });
        if (!createRes.ok) {
          throw new Error(`Failed to create Drive folder ${currentPath} (${createRes.status})`);
        }
        const created = (await createRes.json()) as { id: string };
        folderId = created.id;
      }

      this.durable.db
        .prepare("INSERT OR REPLACE INTO gdrive_folders (account_id, folder_path, drive_folder_id, created_at) VALUES (?, ?, ?, ?)")
        .run(accountId, currentPath, folderId, new Date().toISOString());
      parentId = folderId;
    }

    if (!parentId) throw new Error("Empty folder path");
    return parentId;
  }

  // ────────────────────── Durable Background Sync Queue ──────────────────────

  /**
   * Enqueues an asset revision for background upload to Google Drive.
   * Respects Storage Policies: skips ephemeral `agent_screenshot` and `temp` classes.
   */
  enqueueRevision(revisionId: string, accountId?: string): SyncQueueItem | null {
    const rev = this.vault.getRevision(revisionId);
    if (!rev) return null;
    const asset = this.vault.getAsset(rev.assetId);
    if (!asset) return null;
    if (asset.assetClass === "agent_screenshot" || asset.assetClass === "temp" || asset.assetClass === "cache") {
      return null;
    }

    const acct = accountId ? this.getAccount(accountId) : this.getDefaultAccount();
    if (!acct || acct.status !== "connected") return null;

    const now = new Date().toISOString();
    this.durable.db
      .prepare(`
        INSERT INTO gdrive_sync_queue (
          revision_id, asset_id, account_id, business_id, project_id,
          status, total_bytes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)
        ON CONFLICT(revision_id, account_id) DO NOTHING
      `)
      .run(rev.id, asset.id, acct.id, asset.businessId, asset.projectId, rev.sizeBytes, now, now);

    this.updateRevisionSyncStatus(rev.id, "pending_upload", null);
    const row = this.durable.db
      .prepare("SELECT * FROM gdrive_sync_queue WHERE revision_id = ? AND account_id = ?")
      .get(rev.id, acct.id) as Record<string, any> | undefined;
    return row ? this.mapQueueItem(row) : null;
  }

  private updateRevisionSyncStatus(revisionId: string, status: SyncStatus, remoteFileId: string | null): void {
    this.durable.db
      .prepare("UPDATE asset_revisions SET sync_status = ?, remote_file_id = COALESCE(?, remote_file_id) WHERE id = ?")
      .run(status, remoteFileId, revisionId);
  }

  private mapQueueItem(r: Record<string, any>): SyncQueueItem {
    return {
      id: Number(r.id),
      revisionId: String(r.revision_id),
      assetId: String(r.asset_id),
      accountId: String(r.account_id),
      businessId: String(r.business_id),
      projectId: r.project_id ? String(r.project_id) : null,
      status: String(r.status) as SyncQueueItem["status"],
      retryCount: Number(r.retry_count ?? 0),
      maxRetries: Number(r.max_retries ?? 6),
      bytesUploaded: Number(r.bytes_uploaded ?? 0),
      totalBytes: Number(r.total_bytes ?? 0),
      resumableUri: r.resumable_uri ? String(r.resumable_uri) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      nextRetryAt: r.next_retry_at ? String(r.next_retry_at) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listQueue(status?: SyncQueueItem["status"], limit = 50): SyncQueueItem[] {
    const rows = status
      ? (this.durable.db
          .prepare("SELECT * FROM gdrive_sync_queue WHERE status = ? ORDER BY id ASC LIMIT ?")
          .all(status, limit) as Array<Record<string, any>>)
      : (this.durable.db
          .prepare("SELECT * FROM gdrive_sync_queue ORDER BY id DESC LIMIT ?")
          .all(limit) as Array<Record<string, any>>);
    return rows.map((r) => this.mapQueueItem(r));
  }

  retryFailed(): number {
    const r = this.durable.db
      .prepare("UPDATE gdrive_sync_queue SET status = 'pending', retry_count = 0, next_retry_at = NULL, last_error = NULL, updated_at = ? WHERE status = 'failed'")
      .run(new Date().toISOString());
    return Number(r.changes);
  }

  /**
   * Processes due items in the durable sync queue using Google Drive's official
   * upload protocols (`uploadType=multipart` for <= chunkBytes, `uploadType=resumable` for larger files).
   */
  async processSyncQueue(maxItems = 5, opts: { force?: boolean } = {}): Promise<{ processed: number; succeeded: number; failed: number }> {
    if (this.syncing) return { processed: 0, succeeded: 0, failed: 0 };
    this.syncing = true;
    let processed = 0;
    let succeeded = 0;
    let failed = 0;
    try {
      if (opts.force) {
        this.durable.db
          .prepare("UPDATE gdrive_sync_queue SET next_retry_at = NULL, resumable_uri = NULL, bytes_uploaded = 0 WHERE status = 'pending'")
          .run();
      }
      const nowIso = new Date().toISOString();
      const due = this.durable.db
        .prepare(`
          SELECT * FROM gdrive_sync_queue
          WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
          ORDER BY id ASC LIMIT ?
        `)
        .all(nowIso, maxItems) as Array<Record<string, any>>;

      for (const row of due) {
        const item = this.mapQueueItem(row);
        processed += 1;
        this.durable.db
          .prepare("UPDATE gdrive_sync_queue SET status = 'uploading', updated_at = ? WHERE id = ?")
          .run(new Date().toISOString(), item.id);
        try {
          await this.uploadItemResumable(item);
          succeeded += 1;
        } catch (err) {
          failed += 1;
          const cause = err instanceof Error && (err as any).cause ? ` [cause: ${String((err as any).cause?.code || (err as any).cause?.message || (err as any).cause)}]` : "";
          const msg = `${err instanceof Error ? err.message : String(err)}${cause}`;
          const nextRetry = item.retryCount + 1;
          const isPermanent = nextRetry >= item.maxRetries;
          const backoffMs = Math.min(30 * 60_000, Math.pow(2, nextRetry) * 5_000);
          this.durable.db
            .prepare(`
              UPDATE gdrive_sync_queue SET
                status = ?, retry_count = ?, last_error = ?, next_retry_at = ?, updated_at = ?
              WHERE id = ?
            `)
            .run(
              isPermanent ? "failed" : "pending",
              nextRetry,
              msg.slice(0, 400),
              isPermanent ? null : new Date(Date.now() + backoffMs).toISOString(),
              new Date().toISOString(),
              item.id,
            );
          this.updateRevisionSyncStatus(item.revisionId, isPermanent ? "sync_failed" : "pending_upload", null);
        }
      }
      return { processed, succeeded, failed };
    } finally {
      this.syncing = false;
    }
  }

  private async uploadItemResumable(item: SyncQueueItem): Promise<void> {
    const rev = this.vault.getRevision(item.revisionId);
    if (!rev) throw new Error(`Revision not found: ${item.revisionId}`);
    const asset = this.vault.getAsset(item.assetId);
    if (!asset) throw new Error(`Asset not found: ${item.assetId}`);
    const backend = this.vault.getBackend(rev.backendId);
    const st = backend.stat(rev.storageKey);
    if (!st) throw new Error(`Local blob missing for revision ${rev.id}`);
    const totalSize = st.sizeBytes;

    // Check Drive quota headroom before uploading
    const acct = this.getAccount(item.accountId);
    if (acct && acct.quotaTotalBytes > 0 && acct.quotaFreeBytes < totalSize) {
      throw new Error("DRIVE_QUOTA_EXHAUSTED: insufficient Google Drive storage quota");
    }

    // 1. Initiate or resume resumable upload session
    let sessionUri = item.resumableUri;
    let offset = item.bytesUploaded;

    if (!sessionUri) {
      const folderSegments = [
        "Instinct Workspace",
        asset.businessId,
        asset.scope === "business_shared" ? "Shared Library" : asset.projectId || "General",
        ...asset.folderPath.split("/").filter(Boolean),
      ];
      const parentFolderId = await this.ensureFolder(item.accountId, `/${folderSegments.join("/")}`);
      const initRes = await this.authedFetch(
        item.accountId,
        `${this.uploadApi}/files?uploadType=resumable&fields=id,size,md5Checksum`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=UTF-8",
            "x-upload-content-type": rev.mimeType,
            "x-upload-content-length": String(totalSize),
          },
          body: JSON.stringify({
            name: `${asset.name}`,
            parents: [parentFolderId],
            appProperties: {
              instinctAssetId: asset.id,
              instinctRevisionId: rev.id,
              instinctSha256: rev.sha256,
              instinctBusinessId: asset.businessId,
            },
          }),
        },
      );
      if (!initRes.ok) {
        throw new Error(`Resumable upload init failed (${initRes.status}): ${await initRes.text()}`);
      }
      sessionUri = initRes.headers.get("location");
      if (!sessionUri) throw new Error("Google Drive did not return resumable Location header");
      offset = 0;
      this.durable.db
        .prepare("UPDATE gdrive_sync_queue SET resumable_uri = ?, bytes_uploaded = 0, updated_at = ? WHERE id = ?")
        .run(sessionUri, new Date().toISOString(), item.id);
    }

    // 2. Upload bounded chunks via readChunk() (O(1) RAM even for 500MB–1GB videos!)
    let remoteMeta: { id?: string; size?: string; md5Checksum?: string } | null = null;
    while (offset < totalSize) {
      const chunkLen = Math.min(this.chunkBytes, totalSize - offset);
      const end = offset + chunkLen;
      const chunk = backend.readChunk(rev.storageKey, offset, chunkLen);
      const putHeaders: Record<string, string> = {
        "content-type": rev.mimeType,
      };
      if (totalSize > this.chunkBytes || offset > 0) {
        putHeaders["content-range"] = `bytes ${offset}-${end - 1}/${totalSize}`;
      }
      const putRes = await this.fetchImpl(sessionUri, {
        method: "PUT",
        headers: putHeaders,
        body: new Uint8Array(chunk),
      });

      if (putRes.status === 308) {
        const range = putRes.headers.get("range");
        const m = range && /bytes=0-(\d+)/.exec(range);
        offset = m ? Number(m[1]) + 1 : end;
        this.durable.db
          .prepare("UPDATE gdrive_sync_queue SET bytes_uploaded = ?, updated_at = ? WHERE id = ?")
          .run(offset, new Date().toISOString(), item.id);
        continue;
      }

      if (putRes.status === 200 || putRes.status === 201) {
        remoteMeta = (await putRes.json()) as { id?: string; size?: string; md5Checksum?: string };
        offset = totalSize;
        break;
      }

      if (putRes.status === 404 || putRes.status === 410) {
        this.durable.db
          .prepare("UPDATE gdrive_sync_queue SET resumable_uri = NULL, bytes_uploaded = 0, updated_at = ? WHERE id = ?")
          .run(new Date().toISOString(), item.id);
      }

      throw new Error(`Chunk upload failed at offset ${offset} (${putRes.status}): ${await putRes.text()}`);
    }

    if (!remoteMeta?.id) throw new Error("Drive upload completed without remote file ID");

    // 3. Verify integrity using streaming MD5 (O(1) RAM) before marking synced!
    if (remoteMeta.size && Number(remoteMeta.size) !== totalSize) {
      throw new Error(`Remote size mismatch: expected ${totalSize}, got ${remoteMeta.size}`);
    }
    if (remoteMeta.md5Checksum) {
      const localMd5 = await backend.computeMd5(rev.storageKey);
      if (localMd5 !== remoteMeta.md5Checksum.toLowerCase()) {
        throw new Error(`Remote MD5 mismatch: expected ${localMd5}, got ${remoteMeta.md5Checksum}`);
      }
    }

    const now = new Date().toISOString();
    this.updateRevisionSyncStatus(rev.id, "synced", remoteMeta.id);
    this.durable.db
      .prepare("UPDATE gdrive_sync_queue SET status = 'done', bytes_uploaded = ?, last_error = NULL, updated_at = ? WHERE id = ?")
      .run(totalSize, now, item.id);
    this.durable.db
      .prepare("UPDATE gdrive_accounts SET last_sync_at = ?, last_error = NULL, updated_at = ? WHERE id = ?")
      .run(now, now, item.accountId);
  }

  // ────────────────────── Smart Cache Eviction & Cold->Hot Hydration ──────────────────────

  /**
   * Evicts oldest synced local blobs when cache exceeds `maxCacheBytes`.
   * SAFETY GUARANTEE: NEVER evicts any blob that is NOT `sync_status = 'synced'` with a valid
   * `remote_file_id`, and NEVER evicts pinned assets!
   */
  evictLocalCache(targetMaxBytes = this.maxCacheBytes): { evictedBlobs: number; freedBytes: number } {
    const rows = this.durable.db
      .prepare(`
        SELECT r.id, r.storage_key, r.backend_id, r.size_bytes, r.remote_file_id, a.pinned, a.updated_at
        FROM asset_revisions r
        JOIN assets a ON a.id = r.asset_id
        WHERE r.sync_status = 'synced' AND r.remote_file_id IS NOT NULL
        ORDER BY a.updated_at ASC
      `)
      .all() as Array<Record<string, any>>;

    const backend = this.vault.getBackend("local-vault");
    let currentLocalBytes = 0;
    const present: Array<{ storageKey: string; sizeBytes: number; pinned: boolean }> = [];
    const seenKeys = new Set<string>();

    for (const r of rows) {
      const key = String(r.storage_key);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      if (backend.exists(key)) {
        const sizeBytes = Number(r.size_bytes ?? 0);
        currentLocalBytes += sizeBytes;
        present.push({ storageKey: key, sizeBytes, pinned: Number(r.pinned ?? 0) === 1 });
      }
    }

    let evictedBlobs = 0;
    let freedBytes = 0;
    for (const item of present) {
      if (currentLocalBytes <= targetMaxBytes) break;
      if (item.pinned) continue;
      // Ensure NO unsynced revision shares this physical storage_key!
      const unsyncedRef = this.durable.db
        .prepare("SELECT COUNT(*) AS c FROM asset_revisions WHERE storage_key = ? AND (sync_status != 'synced' OR remote_file_id IS NULL)")
        .get(item.storageKey) as { c: number };
      if (Number(unsyncedRef?.c ?? 0) > 0) continue;

      if (backend.delete(item.storageKey)) {
        currentLocalBytes -= item.sizeBytes;
        evictedBlobs += 1;
        freedBytes += item.sizeBytes;
      }
    }
    return { evictedBlobs, freedBytes };
  }

  /**
   * Cold -> Hot streaming hydration: streams a synced revision from Google Drive directly
   * into local cache in O(1) RAM, verifying exact SHA-256 integrity against SQLite.
   */
  async hydrateRevisionToLocal(revision: AssetRevisionRecord, accountId?: string): Promise<void> {
    const backend = this.vault.getBackend(revision.backendId);
    if (backend.exists(revision.storageKey)) return;
    if (!revision.remoteFileId) {
      throw new Error(`Blob missing locally and no remoteFileId recorded for revision ${revision.id}`);
    }
    const acct = accountId ? this.getAccount(accountId) : this.getDefaultAccount();
    if (!acct) throw new Error("No connected Google Drive account to download cold asset");

    const res = await this.authedFetch(acct.id, `${this.driveApi}/files/${encodeURIComponent(revision.remoteFileId)}?alt=media`);
    if (!res.ok || !res.body) {
      throw new Error(`Drive download failed (${res.status}) for ${revision.remoteFileId}`);
    }
    const asset = this.vault.getAsset(revision.assetId);
    const nodeStream = Readable.fromWeb(res.body as any);
    await backend.putStream(asset?.businessId || "default", nodeStream, {
      expectedSha256: revision.sha256,
      expectedBytes: revision.sizeBytes,
    });
  }

  /** Backward-compatible buffer hydration helper. */
  async hydrateRevision(revision: AssetRevisionRecord, accountId?: string): Promise<Buffer> {
    await this.hydrateRevisionToLocal(revision, accountId);
    return this.vault.getBackend(revision.backendId).getBuffer(revision.storageKey);
  }

  /**
   * Direct Smart Streaming for Cold large media: proxies an exact HTTP `Range` request
   * straight to Google Drive without downloading the entire 100MB–1GB file to VPS disk!
   */
  async proxyRemoteRange(
    revision: AssetRevisionRecord,
    rangeHeader: string,
    accountId?: string,
  ): Promise<Response> {
    if (!revision.remoteFileId) throw new Error("No remoteFileId for range proxy");
    const acct = accountId ? this.getAccount(accountId) : this.getDefaultAccount();
    if (!acct) throw new Error("No connected Google Drive account");
    return this.authedFetch(acct.id, `${this.driveApi}/files/${encodeURIComponent(revision.remoteFileId)}?alt=media`, {
      headers: { range: rangeHeader },
    });
  }

  // ────────────────────── Encrypted Offsite Backups on Drive ──────────────────────

  /**
   * Uploads an encrypted `.enc` database backup to `Instinct Workspace/Backups` and verifies
   * remote size & MD5 checksum.
   */
  async uploadBackupToDrive(
    backupPath: string,
    filename: string,
    accountId?: string,
  ): Promise<{ ok: true; remoteFileId: string; sizeBytes: number; md5: string } | null> {
    const acct = accountId ? this.getAccount(accountId) : this.getDefaultAccount();
    if (!acct || acct.status !== "connected") return null;
    if (!fs.existsSync(backupPath)) throw new Error(`Backup file missing: ${backupPath}`);

    const data = fs.readFileSync(backupPath);
    const localMd5 = crypto.createHash("md5").update(data).digest("hex");
    const backupsFolderId = await this.ensureFolder(acct.id, "/Instinct Workspace/Backups");

    const initRes = await this.authedFetch(
      acct.id,
      `${this.uploadApi}/files?uploadType=resumable&fields=id,size,md5Checksum`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "x-upload-content-type": "application/octet-stream",
          "x-upload-content-length": String(data.length),
        },
        body: JSON.stringify({
          name: filename,
          parents: [backupsFolderId],
          appProperties: { instinctBackup: "true" },
        }),
      },
    );
    if (!initRes.ok) throw new Error(`Backup Drive init failed (${initRes.status})`);
    const sessionUri = initRes.headers.get("location");
    if (!sessionUri) throw new Error("Missing resumable Location for backup upload");

    const putRes = await this.fetchImpl(sessionUri, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(data),
    });
    if (!putRes.ok) throw new Error(`Backup Drive PUT failed (${putRes.status}): ${await putRes.text()}`);
    const meta = (await putRes.json()) as { id?: string; size?: string; md5Checksum?: string };
    if (!meta.id) throw new Error("No remoteFileId returned for Drive backup");
    if (meta.size && Number(meta.size) !== data.length) throw new Error("Remote backup size mismatch");
    if (meta.md5Checksum && meta.md5Checksum.toLowerCase() !== localMd5) throw new Error("Remote backup MD5 mismatch");

    this.durable.db
      .prepare(`
        INSERT OR REPLACE INTO gdrive_backups (filename, account_id, remote_file_id, size_bytes, md5_checksum, uploaded_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(filename, acct.id, meta.id, data.length, localMd5, new Date().toISOString());

    return { ok: true, remoteFileId: meta.id, sizeBytes: data.length, md5: localMd5 };
  }

  /**
   * Downloads an encrypted backup from Google Drive into an isolated temp directory,
   * runs full AES-256-GCM decrypt + SQLite integrity_check + foreign_key_check + parity verify,
   * and cleans up the temp directory automatically.
   */
  async verifyRemoteBackupRestore(
    filename: string,
    backupManager: BackupManager,
  ): Promise<RestoreVerificationResult & { remoteFileId?: string }> {
    const row = this.durable.db
      .prepare("SELECT * FROM gdrive_backups WHERE filename = ?")
      .get(filename) as Record<string, any> | undefined;
    if (!row?.remote_file_id) {
      return {
        ok: false,
        integrityCheck: "not_uploaded",
        foreignKeyErrors: -1,
        checksumMatch: false,
        parityMatch: false,
        tableCounts: {},
        expectedCounts: {},
        durationMs: 0,
        error: "Backup has not been uploaded to Google Drive yet",
      };
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-remote-bkp-"));
    try {
      const res = await this.authedFetch(
        String(row.account_id),
        `${this.driveApi}/files/${encodeURIComponent(String(row.remote_file_id))}?alt=media`,
      );
      if (!res.ok) throw new Error(`Remote backup download failed (${res.status})`);
      const buf = Buffer.from(await res.arrayBuffer());
      const tmpPath = path.join(tmpDir, filename);
      fs.writeFileSync(tmpPath, buf);

      const verification = backupManager.verifyBackup(tmpPath);
      this.durable.db
        .prepare("UPDATE gdrive_backups SET last_restore_verified_at = ?, last_restore_ok = ? WHERE filename = ?")
        .run(new Date().toISOString(), verification.ok ? 1 : 0, filename);
      return { ...verification, remoteFileId: String(row.remote_file_id) };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // ────────────────────── Incremental Two-Way Change Tracking ──────────────────────

  /**
   * Polls Google Drive `changes.list` incrementally.
   * - Updates asset name if renamed externally on Drive without losing `asset_id`.
   * - Records a conflict if a tracked file was deleted/trashed externally — NEVER auto-deletes local assets!
   */
  async pollRemoteChanges(accountId: string): Promise<{ processed: number; renamed: number; conflicts: number }> {
    const row = this.durable.db
      .prepare("SELECT change_page_token FROM gdrive_accounts WHERE id = ?")
      .get(accountId) as { change_page_token?: string } | undefined;
    const pageToken = row?.change_page_token;
    if (!pageToken) return { processed: 0, renamed: 0, conflicts: 0 };

    const res = await this.authedFetch(
      accountId,
      `${this.driveApi}/changes?pageToken=${encodeURIComponent(pageToken)}&fields=newStartPageToken,changes(fileId,removed,file(id,name,trashed))`,
    );
    if (!res.ok) return { processed: 0, renamed: 0, conflicts: 0 };

    const data = (await res.json()) as {
      newStartPageToken?: string;
      changes?: Array<{ fileId: string; removed?: boolean; file?: { id: string; name?: string; trashed?: boolean } }>;
    };

    let processed = 0;
    let renamed = 0;
    let conflicts = 0;

    for (const ch of data.changes ?? []) {
      processed += 1;
      const revRow = this.durable.db
        .prepare("SELECT asset_id FROM asset_revisions WHERE remote_file_id = ? LIMIT 1")
        .get(ch.fileId) as { asset_id?: string } | undefined;
      if (!revRow?.asset_id) continue;

      if (ch.removed || ch.file?.trashed) {
        // NEVER propagate destructive delete — record conflict for owner review!
        this.durable.db
          .prepare("INSERT INTO gdrive_conflicts (account_id, asset_id, remote_file_id, kind, detail_json, created_at) VALUES (?, ?, ?, 'remote_deleted', ?, ?)")
          .run(accountId, revRow.asset_id, ch.fileId, JSON.stringify(ch), new Date().toISOString());
        conflicts += 1;
      } else if (ch.file?.name) {
        const asset = this.vault.getAsset(revRow.asset_id);
        if (asset && asset.name !== ch.file.name) {
          this.vault.renameOrMove(asset.id, { name: ch.file.name });
          renamed += 1;
        }
      }
    }

    if (data.newStartPageToken) {
      this.durable.db
        .prepare("UPDATE gdrive_accounts SET change_page_token = ?, last_sync_at = ?, updated_at = ? WHERE id = ?")
        .run(data.newStartPageToken, new Date().toISOString(), new Date().toISOString(), accountId);
    }
    return { processed, renamed, conflicts };
  }

  // ────────────────────── Summary & Background Loop ──────────────────────

  summary(): DriveSyncSummary {
    const accounts = this.listAccounts();
    const qRows = this.durable.db
      .prepare("SELECT status, COUNT(*) AS c FROM gdrive_sync_queue GROUP BY status")
      .all() as Array<{ status: string; c: number }>;
    const qMap = Object.fromEntries(qRows.map((r) => [r.status, Number(r.c)]));
    const conflictsCount = Number(
      (this.durable.db.prepare("SELECT COUNT(*) AS c FROM gdrive_conflicts WHERE resolved_at IS NULL").get() as { c: number })?.c ?? 0,
    );
    const tel = this.vault.telemetry();
    const syncedRow = this.durable.db
      .prepare("SELECT COALESCE(SUM(size_bytes), 0) AS b FROM asset_revisions WHERE sync_status = 'synced' AND remote_file_id IS NOT NULL")
      .get() as { b: number };
    const disk = readDiskMetrics(this.vault.vaultDir);

    const remoteBackups = (
      this.durable.db
        .prepare("SELECT * FROM gdrive_backups ORDER BY uploaded_at DESC LIMIT 10")
        .all() as Array<Record<string, any>>
    ).map((r) => ({
      filename: String(r.filename),
      remoteFileId: String(r.remote_file_id),
      sizeBytes: Number(r.size_bytes ?? 0),
      uploadedAt: String(r.uploaded_at),
      lastRestoreVerifiedAt: r.last_restore_verified_at ? String(r.last_restore_verified_at) : null,
      lastRestoreOk: r.last_restore_ok === null || r.last_restore_ok === undefined ? null : Number(r.last_restore_ok) === 1,
    }));

    return {
      configured: this.isConfigured(),
      accounts,
      queue: {
        pending: qMap.pending ?? 0,
        uploading: qMap.uploading ?? 0,
        failed: qMap.failed ?? 0,
        done: qMap.done ?? 0,
      },
      cache: {
        maxBytes: this.maxCacheBytes,
        usedBytes: tel.physicalBytes,
        evictableBytes: Number(syncedRow?.b ?? 0),
        diskFreeBytes: disk?.freeBytes ?? null,
        diskPressure: disk?.pressure ?? "unknown",
      },
      remoteBackups,
      conflictsCount,
    };
  }

  startBackgroundWorker(intervalMs = 15_000): void {
    if (this.workerTimer) return;
    this.workerTimer = setInterval(() => {
      if (this.getDefaultAccount()) {
        void this.processSyncQueue(3)
          .then(() => {
            const disk = readDiskMetrics(this.vault.vaultDir);
            if (disk && disk.pressure !== "ok") {
              // Automatic Cloud Offloading when VPS disk is >= 80% used (only evicts synced, unpinned blobs!)
              this.evictLocalCache(Math.min(this.maxCacheBytes, 512 * 1024 * 1024));
            }
          })
          .catch(() => {});
      }
    }, intervalMs);
    this.workerTimer.unref?.();
  }

  stop(): void {
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
  }
}
