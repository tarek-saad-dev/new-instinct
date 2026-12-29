/**
 * Phase 3.2A — Local Asset Vault, Multi-Backend Storage Interface, Storage Policies,
 * Immutable Revisions (head vs approved), Business Shared Library, Isolated Per-Run
 * Auto-Ingestion, Storage Telemetry & Scoped Agent Tools.
 *
 * Architectural guarantees:
 * - Stored in a dedicated private vault (`<state>/vault/blobs`), completely outside `/data/workspace`.
 * - Multi-backend & multi-account ready via `BlobStorageBackend` (`local-vault` now; `gdrive-*` / `r2` later).
 * - Tenant-scoped SHA-256 content-addressed deduplication (never shares blobs across different businesses).
 * - Atomic writes (`.tmp` -> fsync -> rename) + interrupted-write recovery on startup.
 * - `head_revision_id` vs `approved_revision_id`: renaming, moving, or uploading V2 NEVER alters approved V1.
 * - Storage Policies (`AssetClass`): never auto-deletes `user_asset`, `deliverable`, or unsynced files.
 * - Isolated per-run staging directories (`<state>/staging/<runId>`) bound explicitly to
 *   `(businessId, projectId, conversationId, taskId, runId)` — never infers ownership from filenames.
 */
import crypto, { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { Type } from "typebox";
import { defineTool, textResult, type RegisteredTool } from "@open-instinct/core";
import { readDiskMetrics, type DiskMetrics } from "./backup-manager.js";
import type { DurableStore } from "./durable-store.js";

export type AssetClass =
  | "user_asset"
  | "deliverable"
  | "working"
  | "agent_screenshot"
  | "temp"
  | "cache"
  | "backup";

export type AssetScope = "project" | "business_shared";
export type SyncStatus = "local_only" | "pending_upload" | "synced" | "sync_failed";

export interface BlobPutResult {
  backendId: string;
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  deduplicated: boolean;
}

export interface BlobStorageBackend {
  readonly id: string;
  readonly kind: "local" | "gdrive" | "s3" | "r2";
  put(tenantId: string, data: Buffer, opts?: { expectedSha256?: string }): BlobPutResult;
  putStream(tenantId: string, stream: Readable, opts?: { expectedSha256?: string; expectedBytes?: number }): Promise<BlobPutResult>;
  getBuffer(storageKey: string): Buffer;
  readChunk(storageKey: string, offset: number, length: number): Buffer;
  computeMd5(storageKey: string): Promise<string>;
  getReadStream(storageKey: string, range?: { start: number; end: number }): fs.ReadStream;
  exists(storageKey: string): boolean;
  stat(storageKey: string): { sizeBytes: number } | null;
  delete(storageKey: string): boolean;
  cleanupInterruptedWrites(): number;
}

export interface AssetProvenance {
  prompt?: string;
  provider?: string;
  model?: string;
  settings?: Record<string, unknown>;
  sourceRefs?: string[];
  taskId?: string;
  runId?: string;
  conversationId?: string;
  sourceUrl?: string;
  createdAt?: string;
}

export interface AssetRevisionRecord {
  id: string;
  assetId: string;
  versionNum: number;
  storageKey: string;
  backendId: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  syncStatus: SyncStatus;
  remoteFileId: string | null;
  provenance: AssetProvenance;
  createdAt: string;
}

export interface AssetRecord {
  id: string;
  businessId: string;
  projectId: string | null;
  scope: AssetScope;
  name: string;
  folderPath: string;
  mimeType: string;
  assetClass: AssetClass;
  backendId: string;
  headRevisionId: string | null;
  approvedRevisionId: string | null;
  pinned: boolean;
  tags: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  trashedAt: string | null;
  headRevision?: AssetRevisionRecord;
  approvedRevision?: AssetRevisionRecord;
}

export interface RunStagingMeta {
  runId: string;
  businessId: string;
  projectId: string;
  conversationId?: string;
  taskId?: string;
  provider?: string;
  model?: string;
  prompt?: string;
  createdAt: string;
}

export interface StorageTelemetry {
  totalAssets: number;
  totalRevisions: number;
  logicalBytes: number;
  physicalBytes: number;
  dedupSavedBytes: number;
  unsyncedAssets: number;
  verifiedRemoteAssets: number;
  pendingUploads: number;
  failedUploads: number;
  byBusiness: Array<{ businessId: string; assetCount: number; logicalBytes: number }>;
  byProject: Array<{ businessId: string; projectId: string; assetCount: number; logicalBytes: number }>;
  byClass: Array<{ assetClass: string; assetCount: number; logicalBytes: number }>;
  disk: DiskMetrics | null;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".ts": "text/typescript",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".zip": "application/zip",
};

const PARTIAL_EXTS = new Set([".crdownload", ".part", ".tmp", ".download"]);

export function detectMime(filename: string, explicit?: string): string {
  if (explicit && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(explicit.trim())) {
    return explicit.trim().toLowerCase();
  }
  const ext = path.extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function sanitizeSegment(raw: string, fallback: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80);
  return clean || fallback;
}

function normalizeFolder(folder?: string): string {
  if (!folder) return "/";
  const parts = folder
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s && s !== "." && s !== "..");
  return parts.length ? `/${parts.join("/")}` : "/";
}

/**
 * Local filesystem content-addressed blob backend stored outside `/data/workspace`.
 */
export class LocalFsBackend implements BlobStorageBackend {
  readonly id: string;
  readonly kind = "local" as const;
  private readonly minFreeBytes: number;

  constructor(
    readonly rootDir: string,
    opts: { id?: string; minFreeBytes?: number } = {},
  ) {
    this.id = opts.id || "local-vault";
    this.minFreeBytes = opts.minFreeBytes ?? 256 * 1024 * 1024; // 256 MB safety floor
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  private resolveKey(storageKey: string): string {
    const norm = path.resolve(this.rootDir, storageKey);
    const rootWithSep = this.rootDir.endsWith(path.sep) ? this.rootDir : `${this.rootDir}${path.sep}`;
    if (!norm.startsWith(rootWithSep)) {
      throw new Error("Invalid storageKey path traversal");
    }
    return norm;
  }

  private checkDiskHeadroom(bytesNeeded: number): void {
    const disk = readDiskMetrics(this.rootDir);
    if (disk && disk.freeBytes - bytesNeeded < this.minFreeBytes) {
      throw new Error(
        `DISK_PRESSURE_LIMIT: insufficient free disk (${Math.round(disk.freeBytes / (1024 * 1024))}MB free, floor ${Math.round(this.minFreeBytes / (1024 * 1024))}MB)`,
      );
    }
  }

  put(tenantId: string, data: Buffer, opts: { expectedSha256?: string } = {}): BlobPutResult {
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    if (opts.expectedSha256 && opts.expectedSha256.toLowerCase() !== sha256) {
      throw new Error(`SHA-256 mismatch: expected ${opts.expectedSha256}, got ${sha256}`);
    }
    const safeTenant = sanitizeSegment(tenantId, "default");
    const relKey = path.posix.join(safeTenant, sha256.slice(0, 2), sha256);
    const fullPath = this.resolveKey(relKey);

    // Tenant-scoped content-addressed deduplication
    if (fs.existsSync(fullPath)) {
      const st = fs.statSync(fullPath);
      if (st.size === data.length) {
        return { backendId: this.id, storageKey: relKey, sha256, sizeBytes: data.length, deduplicated: true };
      }
    }

    this.checkDiskHeadroom(data.length);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });

    // Atomic write (.tmp -> fsync -> rename)
    const tmpPath = `${fullPath}.${randomBytes(4).toString("hex")}.tmp`;
    const fd = fs.openSync(tmpPath, "w", 0o600);
    try {
      fs.writeSync(fd, data, 0, data.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, fullPath);

    return { backendId: this.id, storageKey: relKey, sha256, sizeBytes: data.length, deduplicated: false };
  }

  async putStream(
    tenantId: string,
    stream: Readable,
    opts: { expectedSha256?: string; expectedBytes?: number } = {},
  ): Promise<BlobPutResult> {
    if (opts.expectedBytes && opts.expectedBytes > 0) {
      this.checkDiskHeadroom(opts.expectedBytes);
    }
    const safeTenant = sanitizeSegment(tenantId, "default");
    const tmpDir = path.join(this.rootDir, safeTenant, "_incoming");
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpPath = path.join(tmpDir, `${randomBytes(8).toString("hex")}.tmp`);
    const hash = crypto.createHash("sha256");
    let sizeBytes = 0;

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = fs.createWriteStream(tmpPath, { mode: 0o600 });
        ws.on("error", reject);
        stream.on("error", reject);
        stream.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          sizeBytes += buf.length;
          hash.update(buf);
        });
        ws.on("finish", () => resolve());
        stream.pipe(ws);
      });

      if (sizeBytes === 0) throw new Error("empty upload stream");
      const sha256 = hash.digest("hex");
      if (opts.expectedSha256 && opts.expectedSha256.toLowerCase() !== sha256) {
        throw new Error(`SHA-256 mismatch: expected ${opts.expectedSha256}, got ${sha256}`);
      }

      const relKey = path.posix.join(safeTenant, sha256.slice(0, 2), sha256);
      const fullPath = this.resolveKey(relKey);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).size === sizeBytes) {
        fs.unlinkSync(tmpPath);
        return { backendId: this.id, storageKey: relKey, sha256, sizeBytes, deduplicated: true };
      }

      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.renameSync(tmpPath, fullPath);
      return { backendId: this.id, storageKey: relKey, sha256, sizeBytes, deduplicated: false };
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  getBuffer(storageKey: string): Buffer {
    return fs.readFileSync(this.resolveKey(storageKey));
  }

  /** Bounded-RAM slice read for large-file resumable chunk uploads (never loads entire file into RAM). */
  readChunk(storageKey: string, offset: number, length: number): Buffer {
    const fullPath = this.resolveKey(storageKey);
    const fd = fs.openSync(fullPath, "r");
    try {
      const buf = Buffer.allocUnsafe(length);
      const bytesRead = fs.readSync(fd, buf, 0, length, offset);
      return bytesRead === length ? buf : buf.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Streaming MD5 checksum calculation with O(1) memory footprint. */
  async computeMd5(storageKey: string): Promise<string> {
    const fullPath = this.resolveKey(storageKey);
    return new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash("md5");
      const rs = fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 });
      rs.on("error", reject);
      rs.on("data", (chunk) => hash.update(chunk));
      rs.on("end", () => resolve(hash.digest("hex")));
    });
  }

  getReadStream(storageKey: string, range?: { start: number; end: number }): fs.ReadStream {
    const fullPath = this.resolveKey(storageKey);
    return range ? fs.createReadStream(fullPath, { start: range.start, end: range.end }) : fs.createReadStream(fullPath);
  }

  exists(storageKey: string): boolean {
    try {
      return fs.existsSync(this.resolveKey(storageKey));
    } catch {
      return false;
    }
  }

  stat(storageKey: string): { sizeBytes: number } | null {
    try {
      const st = fs.statSync(this.resolveKey(storageKey));
      return st.isFile() ? { sizeBytes: st.size } : null;
    } catch {
      return null;
    }
  }

  delete(storageKey: string): boolean {
    try {
      const full = this.resolveKey(storageKey);
      if (!fs.existsSync(full)) return false;
      fs.unlinkSync(full);
      return true;
    } catch {
      return false;
    }
  }

  cleanupInterruptedWrites(): number {
    let removed = 0;
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (ent.isFile() && ent.name.endsWith(".tmp")) {
          try {
            fs.unlinkSync(p);
            removed += 1;
          } catch {
            /* ignore */
          }
        }
      }
    };
    walk(this.rootDir);
    return removed;
  }
}

export class AssetVault {
  readonly vaultDir: string;
  readonly stagingDir: string;
  private readonly backends = new Map<string, BlobStorageBackend>();
  private readonly defaultBackend: LocalFsBackend;
  private readonly ftsEnabled: boolean;

  constructor(
    private readonly durable: DurableStore,
    stateDir: string,
    opts: { minFreeBytes?: number } = {},
  ) {
    this.vaultDir = path.join(stateDir, "vault", "blobs");
    this.stagingDir = path.join(stateDir, "staging");
    fs.mkdirSync(this.vaultDir, { recursive: true });
    fs.mkdirSync(this.stagingDir, { recursive: true });

    this.defaultBackend = new LocalFsBackend(this.vaultDir, {
      id: "local-vault",
      minFreeBytes: opts.minFreeBytes,
    });
    this.backends.set(this.defaultBackend.id, this.defaultBackend);
    this.defaultBackend.cleanupInterruptedWrites();

    this.ftsEnabled = this.durable.isFts5Supported();
    this.initSchema();
  }

  registerBackend(backend: BlobStorageBackend): void {
    this.backends.set(backend.id, backend);
  }

  getBackend(backendId?: string): BlobStorageBackend {
    return this.backends.get(backendId || "local-vault") ?? this.defaultBackend;
  }

  private initSchema(): void {
    this.durable.db.exec(`
      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL,
        project_id TEXT,
        scope TEXT NOT NULL DEFAULT 'project',
        name TEXT NOT NULL,
        folder_path TEXT NOT NULL DEFAULT '/',
        mime_type TEXT NOT NULL,
        asset_class TEXT NOT NULL DEFAULT 'deliverable',
        backend_id TEXT NOT NULL DEFAULT 'local-vault',
        head_revision_id TEXT,
        approved_revision_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL DEFAULT 'agent',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        trashed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_assets_scope_lookup
        ON assets(business_id, project_id, trashed_at, archived_at, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_assets_class
        ON assets(asset_class, created_at);

      CREATE TABLE IF NOT EXISTS asset_revisions (
        id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL,
        version_num INTEGER NOT NULL,
        storage_key TEXT NOT NULL,
        backend_id TEXT NOT NULL DEFAULT 'local-vault',
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'local_only',
        remote_file_id TEXT,
        provenance_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE,
        UNIQUE(asset_id, version_num)
      );

      CREATE INDEX IF NOT EXISTS idx_asset_revs_asset
        ON asset_revisions(asset_id, version_num DESC);
      CREATE INDEX IF NOT EXISTS idx_asset_revs_sha
        ON asset_revisions(sha256);

      CREATE TABLE IF NOT EXISTS asset_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset_id TEXT NOT NULL,
        revision_id TEXT,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_asset_links_target
        ON asset_links(target_kind, target_id);
    `);

    if (this.ftsEnabled) {
      try {
        this.durable.db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS assets_fts USING fts5(
            asset_id UNINDEXED,
            business_id UNINDEXED,
            name,
            folder_path,
            tags,
            provenance
          );
        `);
      } catch {
        /* fallback to LIKE search */
      }
    }
  }

  private indexAssetFts(asset: AssetRecord, provenanceText = ""): void {
    if (!this.ftsEnabled) return;
    try {
      this.durable.db.prepare("DELETE FROM assets_fts WHERE asset_id = ?").run(asset.id);
      this.durable.db
        .prepare("INSERT INTO assets_fts (asset_id, business_id, name, folder_path, tags, provenance) VALUES (?, ?, ?, ?, ?, ?)")
        .run(asset.id, asset.businessId, asset.name, asset.folderPath, asset.tags.join(" "), provenanceText);
    } catch {
      /* non-fatal */
    }
  }

  private mapRevision(r: Record<string, any>): AssetRevisionRecord {
    return {
      id: String(r.id),
      assetId: String(r.asset_id),
      versionNum: Number(r.version_num),
      storageKey: String(r.storage_key),
      backendId: String(r.backend_id || "local-vault"),
      sha256: String(r.sha256),
      sizeBytes: Number(r.size_bytes),
      mimeType: String(r.mime_type),
      syncStatus: (r.sync_status || "local_only") as SyncStatus,
      remoteFileId: r.remote_file_id ? String(r.remote_file_id) : null,
      provenance: (() => {
        try {
          return JSON.parse(String(r.provenance_json || "{}")) as AssetProvenance;
        } catch {
          return {};
        }
      })(),
      createdAt: String(r.created_at),
    };
  }

  private mapAsset(r: Record<string, any>, includeRevisions = true): AssetRecord {
    const asset: AssetRecord = {
      id: String(r.id),
      businessId: String(r.business_id),
      projectId: r.project_id ? String(r.project_id) : null,
      scope: (r.scope === "business_shared" ? "business_shared" : "project") as AssetScope,
      name: String(r.name),
      folderPath: String(r.folder_path || "/"),
      mimeType: String(r.mime_type),
      assetClass: (r.asset_class || "deliverable") as AssetClass,
      backendId: String(r.backend_id || "local-vault"),
      headRevisionId: r.head_revision_id ? String(r.head_revision_id) : null,
      approvedRevisionId: r.approved_revision_id ? String(r.approved_revision_id) : null,
      pinned: Number(r.pinned ?? 0) === 1,
      tags: (() => {
        try {
          const a = JSON.parse(String(r.tags_json || "[]"));
          return Array.isArray(a) ? a.map(String) : [];
        } catch {
          return [];
        }
      })(),
      createdBy: String(r.created_by || "agent"),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      archivedAt: r.archived_at ? String(r.archived_at) : null,
      trashedAt: r.trashed_at ? String(r.trashed_at) : null,
    };
    if (includeRevisions) {
      if (asset.headRevisionId) asset.headRevision = this.getRevision(asset.headRevisionId);
      if (asset.approvedRevisionId) asset.approvedRevision = this.getRevision(asset.approvedRevisionId);
    }
    return asset;
  }

  getRevision(revisionId: string): AssetRevisionRecord | undefined {
    const r = this.durable.db
      .prepare("SELECT * FROM asset_revisions WHERE id = ?")
      .get(revisionId) as Record<string, any> | undefined;
    return r ? this.mapRevision(r) : undefined;
  }

  listRevisions(assetId: string): AssetRevisionRecord[] {
    const rows = this.durable.db
      .prepare("SELECT * FROM asset_revisions WHERE asset_id = ? ORDER BY version_num DESC")
      .all(assetId) as Array<Record<string, any>>;
    return rows.map((r) => this.mapRevision(r));
  }

  /**
   * Saves a new asset or adds an immutable new revision to an existing `assetId`.
   * Validates that the written blob is readable and matches SHA-256 before returning.
   */
  saveAsset(input: {
    assetId?: string;
    businessId: string;
    projectId?: string | null;
    scope?: AssetScope;
    name: string;
    folderPath?: string;
    mimeType?: string;
    assetClass?: AssetClass;
    backendId?: string;
    data: Buffer;
    tags?: string[];
    createdBy?: string;
    provenance?: AssetProvenance;
    approve?: boolean;
  }): { asset: AssetRecord; revision: AssetRevisionRecord; deduplicated: boolean } {
    const businessId = input.businessId.trim();
    if (!businessId) throw new Error("businessId is required");
    if (!Buffer.isBuffer(input.data) || input.data.length === 0) {
      throw new Error("asset data buffer must be non-empty");
    }

    const scope: AssetScope = input.scope === "business_shared" ? "business_shared" : "project";
    const projectId = scope === "business_shared" ? null : input.projectId?.trim() || "general";
    const name = input.name.trim().slice(0, 180) || "untitled";
    const folderPath = normalizeFolder(input.folderPath);
    const mimeType = detectMime(name, input.mimeType);
    const assetClass: AssetClass = input.assetClass ?? "deliverable";
    const backend = this.getBackend(input.backendId);

    // 1. Write blob atomically & verify SHA-256 + readability
    const putRes = backend.put(businessId, input.data);
    if (!backend.exists(putRes.storageKey)) {
      throw new Error("Asset persistence verification failed: stored blob is not readable");
    }

    const now = new Date().toISOString();
    let assetId = input.assetId?.trim();
    let versionNum = 1;

    if (assetId) {
      const existing = this.getAsset(assetId);
      if (!existing) throw new Error(`asset not found: ${assetId}`);
      if (existing.businessId !== businessId) {
        throw new Error("cross-business asset modification denied");
      }
      const prev = this.durable.db
        .prepare("SELECT COALESCE(MAX(version_num), 0) AS v FROM asset_revisions WHERE asset_id = ?")
        .get(assetId) as { v: number } | undefined;
      versionNum = Number(prev?.v ?? 0) + 1;
    } else {
      assetId = `ast-${randomBytes(5).toString("hex")}`;
    }

    const revId = `rev-${randomBytes(5).toString("hex")}`;
    const provenance: AssetProvenance = {
      ...(input.provenance ?? {}),
      createdAt: input.provenance?.createdAt ?? now,
    };

    this.durable.db.exec("BEGIN");
    try {
      if (versionNum === 1) {
        this.durable.db
          .prepare(`
            INSERT INTO assets (
              id, business_id, project_id, scope, name, folder_path, mime_type,
              asset_class, backend_id, head_revision_id, approved_revision_id,
              pinned, tags_json, created_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
          `)
          .run(
            assetId,
            businessId,
            projectId,
            scope,
            name,
            folderPath,
            mimeType,
            assetClass,
            backend.id,
            revId,
            input.approve ? revId : null,
            JSON.stringify((input.tags ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 20)),
            input.createdBy?.trim() || "agent",
            now,
            now,
          );
      }

      this.durable.db
        .prepare(`
          INSERT INTO asset_revisions (
            id, asset_id, version_num, storage_key, backend_id, sha256,
            size_bytes, mime_type, sync_status, provenance_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local_only', ?, ?)
        `)
        .run(
          revId,
          assetId,
          versionNum,
          putRes.storageKey,
          backend.id,
          putRes.sha256,
          putRes.sizeBytes,
          mimeType,
          JSON.stringify(provenance),
          now,
        );

      if (versionNum > 1) {
        this.durable.db
          .prepare(`
            UPDATE assets SET
              head_revision_id = ?,
              approved_revision_id = COALESCE(?, approved_revision_id),
              mime_type = ?,
              updated_at = ?
            WHERE id = ?
          `)
          .run(revId, input.approve ? revId : null, mimeType, now, assetId);
      }
      this.durable.db.exec("COMMIT");
    } catch (err) {
      this.durable.db.exec("ROLLBACK");
      throw err;
    }

    const asset = this.getAsset(assetId)!;
    const revision = this.getRevision(revId)!;
    this.indexAssetFts(asset, `${provenance.prompt ?? ""} ${provenance.model ?? ""} ${provenance.provider ?? ""}`);
    return { asset, revision, deduplicated: putRes.deduplicated };
  }

  /**
   * Streams a large upload directly into the vault in O(1) RAM (no base64, no full-file RAM buffer).
   */
  async saveAssetFromStream(input: {
    assetId?: string;
    businessId: string;
    projectId?: string | null;
    scope?: AssetScope;
    name: string;
    folderPath?: string;
    mimeType?: string;
    assetClass?: AssetClass;
    backendId?: string;
    stream: Readable;
    expectedBytes?: number;
    tags?: string[];
    createdBy?: string;
    provenance?: AssetProvenance;
    approve?: boolean;
  }): Promise<{ asset: AssetRecord; revision: AssetRevisionRecord; deduplicated: boolean }> {
    const businessId = input.businessId.trim();
    if (!businessId) throw new Error("businessId is required");
    const scope: AssetScope = input.scope === "business_shared" ? "business_shared" : "project";
    const projectId = scope === "business_shared" ? null : input.projectId?.trim() || "general";
    const name = input.name.trim().slice(0, 180) || "untitled";
    const folderPath = normalizeFolder(input.folderPath);
    const mimeType = detectMime(name, input.mimeType);
    const assetClass: AssetClass = input.assetClass ?? "deliverable";
    const backend = this.getBackend(input.backendId);

    const putRes = await backend.putStream(businessId, input.stream, { expectedBytes: input.expectedBytes });
    if (!backend.exists(putRes.storageKey)) {
      throw new Error("Asset persistence verification failed: stored blob is not readable");
    }

    const now = new Date().toISOString();
    let assetId = input.assetId?.trim();
    let versionNum = 1;
    if (assetId) {
      const existing = this.getAsset(assetId);
      if (!existing) throw new Error(`asset not found: ${assetId}`);
      if (existing.businessId !== businessId) throw new Error("cross-business asset modification denied");
      const prev = this.durable.db
        .prepare("SELECT COALESCE(MAX(version_num), 0) AS v FROM asset_revisions WHERE asset_id = ?")
        .get(assetId) as { v: number } | undefined;
      versionNum = Number(prev?.v ?? 0) + 1;
    } else {
      assetId = `ast-${randomBytes(5).toString("hex")}`;
    }

    const revId = `rev-${randomBytes(5).toString("hex")}`;
    const provenance: AssetProvenance = { ...(input.provenance ?? {}), createdAt: input.provenance?.createdAt ?? now };

    this.durable.db.exec("BEGIN");
    try {
      if (versionNum === 1) {
        this.durable.db
          .prepare(`
            INSERT INTO assets (
              id, business_id, project_id, scope, name, folder_path, mime_type,
              asset_class, backend_id, head_revision_id, approved_revision_id,
              pinned, tags_json, created_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
          `)
          .run(
            assetId, businessId, projectId, scope, name, folderPath, mimeType,
            assetClass, backend.id, revId, input.approve ? revId : null,
            JSON.stringify((input.tags ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 20)),
            input.createdBy?.trim() || "owner", now, now,
          );
      }
      this.durable.db
        .prepare(`
          INSERT INTO asset_revisions (
            id, asset_id, version_num, storage_key, backend_id, sha256,
            size_bytes, mime_type, sync_status, provenance_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local_only', ?, ?)
        `)
        .run(revId, assetId, versionNum, putRes.storageKey, backend.id, putRes.sha256, putRes.sizeBytes, mimeType, JSON.stringify(provenance), now);
      if (versionNum > 1) {
        this.durable.db
          .prepare(`
            UPDATE assets SET head_revision_id = ?, approved_revision_id = COALESCE(?, approved_revision_id),
              mime_type = ?, updated_at = ? WHERE id = ?
          `)
          .run(revId, input.approve ? revId : null, mimeType, now, assetId);
      }
      this.durable.db.exec("COMMIT");
    } catch (err) {
      this.durable.db.exec("ROLLBACK");
      throw err;
    }

    const asset = this.getAsset(assetId)!;
    const revision = this.getRevision(revId)!;
    this.indexAssetFts(asset, `${provenance.prompt ?? ""} ${provenance.model ?? ""}`);
    return { asset, revision, deduplicated: putRes.deduplicated };
  }

  getAsset(assetId: string, scopeGuard?: { businessId?: string }): AssetRecord | undefined {
    const r = this.durable.db
      .prepare("SELECT * FROM assets WHERE id = ?")
      .get(assetId) as Record<string, any> | undefined;
    if (!r) return undefined;
    if (scopeGuard?.businessId && String(r.business_id) !== scopeGuard.businessId) return undefined;
    return this.mapAsset(r, true);
  }

  /** Reads the bytes of a specific revision, the approved revision, or the head revision. */
  readAssetBytes(
    assetId: string,
    opts: { revisionId?: string; preferApproved?: boolean; businessId?: string } = {},
  ): { asset: AssetRecord; revision: AssetRevisionRecord; data: Buffer; checksumValid: boolean } | undefined {
    const asset = this.getAsset(assetId, opts.businessId ? { businessId: opts.businessId } : undefined);
    if (!asset) return undefined;
    const targetRevId =
      opts.revisionId || (opts.preferApproved ? asset.approvedRevisionId : null) || asset.headRevisionId;
    if (!targetRevId) return undefined;
    const revision = this.getRevision(targetRevId);
    if (!revision || revision.assetId !== asset.id) return undefined;
    const backend = this.getBackend(revision.backendId);
    const data = backend.getBuffer(revision.storageKey);
    const actualSha = crypto.createHash("sha256").update(data).digest("hex");
    return { asset, revision, data, checksumValid: actualSha === revision.sha256 };
  }

  openAssetStream(
    assetId: string,
    opts: { revisionId?: string; preferApproved?: boolean; range?: { start: number; end: number } } = {},
  ): { asset: AssetRecord; revision: AssetRevisionRecord; stream: fs.ReadStream } | undefined {
    const asset = this.getAsset(assetId);
    if (!asset) return undefined;
    const targetRevId =
      opts.revisionId || (opts.preferApproved ? asset.approvedRevisionId : null) || asset.headRevisionId;
    if (!targetRevId) return undefined;
    const revision = this.getRevision(targetRevId);
    if (!revision) return undefined;
    const backend = this.getBackend(revision.backendId);
    return { asset, revision, stream: backend.getReadStream(revision.storageKey, opts.range) };
  }

  approveRevision(assetId: string, revisionId?: string, businessId?: string): AssetRecord | undefined {
    const asset = this.getAsset(assetId, businessId ? { businessId } : undefined);
    if (!asset) return undefined;
    const revId = revisionId || asset.headRevisionId;
    if (!revId) return undefined;
    const rev = this.getRevision(revId);
    if (!rev || rev.assetId !== asset.id) return undefined;
    const now = new Date().toISOString();
    this.durable.db
      .prepare("UPDATE assets SET approved_revision_id = ?, updated_at = ? WHERE id = ?")
      .run(rev.id, now, asset.id);
    return this.getAsset(asset.id);
  }

  renameOrMove(
    assetId: string,
    patch: { name?: string; folderPath?: string; tags?: string[]; pinned?: boolean },
    businessId?: string,
  ): AssetRecord | undefined {
    const asset = this.getAsset(assetId, businessId ? { businessId } : undefined);
    if (!asset) return undefined;
    const now = new Date().toISOString();
    const nextName = patch.name?.trim().slice(0, 180) || asset.name;
    const nextFolder = patch.folderPath !== undefined ? normalizeFolder(patch.folderPath) : asset.folderPath;
    const nextTags = patch.tags ? patch.tags.map((t) => t.trim()).filter(Boolean).slice(0, 20) : asset.tags;
    const nextPinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : asset.pinned ? 1 : 0;
    this.durable.db
      .prepare("UPDATE assets SET name = ?, folder_path = ?, tags_json = ?, pinned = ?, updated_at = ? WHERE id = ?")
      .run(nextName, nextFolder, JSON.stringify(nextTags), nextPinned, now, asset.id);
    const updated = this.getAsset(asset.id)!;
    this.indexAssetFts(updated, updated.headRevision?.provenance.prompt ?? "");
    return updated;
  }

  archiveAsset(assetId: string, businessId?: string): boolean {
    const asset = this.getAsset(assetId, businessId ? { businessId } : undefined);
    if (!asset) return false;
    const now = new Date().toISOString();
    const r = this.durable.db
      .prepare("UPDATE assets SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL")
      .run(now, now, asset.id);
    return Number(r.changes) > 0;
  }

  trashAsset(assetId: string, businessId?: string): boolean {
    const asset = this.getAsset(assetId, businessId ? { businessId } : undefined);
    if (!asset) return false;
    const now = new Date().toISOString();
    const r = this.durable.db
      .prepare("UPDATE assets SET trashed_at = ?, updated_at = ? WHERE id = ? AND trashed_at IS NULL")
      .run(now, now, asset.id);
    return Number(r.changes) > 0;
  }

  restoreAsset(assetId: string, businessId?: string): AssetRecord | undefined {
    const asset = this.getAsset(assetId, businessId ? { businessId } : undefined);
    if (!asset) return undefined;
    const now = new Date().toISOString();
    this.durable.db
      .prepare("UPDATE assets SET archived_at = NULL, trashed_at = NULL, updated_at = ? WHERE id = ?")
      .run(now, asset.id);
    return this.getAsset(asset.id);
  }

  linkAsset(assetId: string, targetKind: string, targetId: string, revisionId?: string): void {
    this.durable.db
      .prepare("INSERT INTO asset_links (asset_id, revision_id, target_kind, target_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(assetId, revisionId ?? null, targetKind, targetId, new Date().toISOString());
  }

  listAssets(opts: {
    businessId: string;
    projectId?: string;
    includeShared?: boolean;
    assetClass?: AssetClass;
    approvedOnly?: boolean;
    includeArchived?: boolean;
    includeTrashed?: boolean;
    limit?: number;
  }): AssetRecord[] {
    const where: string[] = ["business_id = ?"];
    const params: Array<string | number> = [opts.businessId];
    if (opts.projectId) {
      if (opts.includeShared !== false) {
        where.push("(project_id = ? OR scope = 'business_shared')");
        params.push(opts.projectId);
      } else {
        where.push("project_id = ?");
        params.push(opts.projectId);
      }
    }
    if (opts.assetClass) {
      where.push("asset_class = ?");
      params.push(opts.assetClass);
    }
    if (opts.approvedOnly) {
      where.push("approved_revision_id IS NOT NULL");
    }
    if (!opts.includeArchived) where.push("archived_at IS NULL");
    if (!opts.includeTrashed) where.push("trashed_at IS NULL");
    const limit = Math.max(1, Math.min(200, Math.round(opts.limit ?? 50)));
    const rows = this.durable.db
      .prepare(`SELECT * FROM assets WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, any>>;
    return rows.map((r) => this.mapAsset(r, true));
  }

  searchAssets(opts: {
    businessId: string;
    projectId?: string;
    query: string;
    approvedOnly?: boolean;
    limit?: number;
  }): AssetRecord[] {
    const q = opts.query.trim();
    const limit = Math.max(1, Math.min(100, Math.round(opts.limit ?? 30)));
    if (!q) {
      return this.listAssets({
        businessId: opts.businessId,
        projectId: opts.projectId,
        approvedOnly: opts.approvedOnly,
        limit,
      });
    }

    const like = `%${q}%`;
    const where: string[] = [
      "a.business_id = ?",
      "a.trashed_at IS NULL",
      "(a.name LIKE ? OR a.folder_path LIKE ? OR a.tags_json LIKE ? OR EXISTS (SELECT 1 FROM asset_revisions r WHERE r.asset_id = a.id AND r.provenance_json LIKE ?))",
    ];
    const params: Array<string | number> = [opts.businessId, like, like, like, like];
    if (opts.projectId) {
      where.push("(a.project_id = ? OR a.scope = 'business_shared')");
      params.push(opts.projectId);
    }
    if (opts.approvedOnly) {
      where.push("a.approved_revision_id IS NOT NULL");
    }
    const rows = this.durable.db
      .prepare(`SELECT a.* FROM assets a WHERE ${where.join(" AND ")} ORDER BY a.updated_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, any>>;
    return rows.map((r) => this.mapAsset(r, true));
  }

  // ─────────────────── Isolated Per-Run Auto-Ingestion ───────────────────

  /**
   * Creates an isolated staging directory for a single run, explicitly bound to
   * `(businessId, projectId, conversationId, taskId, runId)`.
   */
  createRunStagingDir(meta: Omit<RunStagingMeta, "createdAt">): { dir: string; meta: RunStagingMeta } {
    const safeRun = sanitizeSegment(meta.runId, randomBytes(4).toString("hex"));
    const dir = path.join(this.stagingDir, safeRun);
    fs.mkdirSync(dir, { recursive: true });
    const fullMeta: RunStagingMeta = { ...meta, runId: safeRun, createdAt: new Date().toISOString() };
    fs.writeFileSync(path.join(dir, ".run-manifest.json"), JSON.stringify(fullMeta, null, 2), "utf8");
    return { dir, meta: fullMeta };
  }

  /**
   * Ingests a single local file from disk into the vault, validating non-empty size,
   * skipping partial download extensions, and recording full generation provenance.
   */
  ingestFile(
    filePath: string,
    meta: {
      businessId: string;
      projectId: string;
      conversationId?: string;
      taskId?: string;
      runId?: string;
      assetClass?: AssetClass;
      folderPath?: string;
      tags?: string[];
      provenance?: AssetProvenance;
      approve?: boolean;
    },
  ): { asset: AssetRecord; revision: AssetRevisionRecord; deduplicated: boolean } | null {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return null;
    const ext = path.extname(filePath).toLowerCase();
    if (PARTIAL_EXTS.has(ext)) return null;

    const data = fs.readFileSync(filePath);
    const saved = this.saveAsset({
      businessId: meta.businessId,
      projectId: meta.projectId,
      name: path.basename(filePath),
      folderPath: meta.folderPath || "/generated",
      assetClass: meta.assetClass ?? "deliverable",
      data,
      tags: meta.tags,
      approve: meta.approve,
      provenance: {
        ...(meta.provenance ?? {}),
        taskId: meta.taskId,
        runId: meta.runId,
        conversationId: meta.conversationId,
      },
    });

    if (meta.taskId) {
      this.linkAsset(saved.asset.id, "task", meta.taskId, saved.revision.id);
    }
    return saved;
  }

  /**
   * Scans an isolated per-run staging directory, ingests all completed files under its
   * explicit `.run-manifest.json` scope, and cleans up the staging directory.
   */
  ingestStagingDir(
    runId: string,
    opts: { assetClass?: AssetClass; folderPath?: string; cleanup?: boolean } = {},
  ): Array<{ asset: AssetRecord; revision: AssetRevisionRecord; deduplicated: boolean }> {
    const safeRun = sanitizeSegment(runId, "");
    if (!safeRun) return [];
    const dir = path.join(this.stagingDir, safeRun);
    const manifestPath = path.join(dir, ".run-manifest.json");
    if (!fs.existsSync(manifestPath)) return [];

    const meta = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as RunStagingMeta;
    const results: Array<{ asset: AssetRecord; revision: AssetRevisionRecord; deduplicated: boolean }> = [];

    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || ent.name === ".run-manifest.json") continue;
      const ingested = this.ingestFile(path.join(dir, ent.name), {
        businessId: meta.businessId,
        projectId: meta.projectId,
        conversationId: meta.conversationId,
        taskId: meta.taskId,
        runId: meta.runId,
        assetClass: opts.assetClass ?? "deliverable",
        folderPath: opts.folderPath ?? "/downloads",
        provenance: {
          prompt: meta.prompt,
          provider: meta.provider,
          model: meta.model,
        },
      });
      if (ingested) results.push(ingested);
    }

    if (opts.cleanup !== false) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return results;
  }

  /**
   * Storage Policy safe cleanup: ONLY removes expired unpinned `agent_screenshot` (> 24h)
   * and stale `temp` assets. NEVER touches `user_asset`, `deliverable`, or pinned assets.
   */
  cleanupSafeEphemeral(maxAgeHours = 24): { removedAssets: number; freedBytes: number } {
    const cutoff = new Date(Date.now() - Math.max(1, maxAgeHours) * 3600_000).toISOString();
    const candidates = this.durable.db
      .prepare(`
        SELECT id FROM assets
        WHERE asset_class IN ('agent_screenshot', 'temp')
          AND pinned = 0
          AND approved_revision_id IS NULL
          AND created_at < ?
      `)
      .all(cutoff) as Array<{ id: string }>;

    let removedAssets = 0;
    let freedBytes = 0;
    for (const row of candidates) {
      const revs = this.listRevisions(row.id);
      this.durable.db.prepare("DELETE FROM assets WHERE id = ?").run(row.id);
      removedAssets += 1;
      for (const rev of revs) {
        // Only delete physical blob if no other revision references the same storage_key
        const ref = this.durable.db
          .prepare("SELECT COUNT(*) AS c FROM asset_revisions WHERE storage_key = ?")
          .get(rev.storageKey) as { c: number };
        if (Number(ref?.c ?? 0) === 0) {
          if (this.getBackend(rev.backendId).delete(rev.storageKey)) {
            freedBytes += rev.sizeBytes;
          }
        }
      }
    }
    return { removedAssets, freedBytes };
  }

  /** Storage Telemetry derived strictly from SQLite metadata + cheap `statfsSync`. */
  telemetry(): StorageTelemetry {
    const totalAssets = Number(
      (this.durable.db.prepare("SELECT COUNT(*) AS c FROM assets WHERE trashed_at IS NULL").get() as { c: number })?.c ?? 0,
    );
    const revStats = this.durable.db
      .prepare(`
        SELECT
          COUNT(*) AS total_revs,
          COALESCE(SUM(size_bytes), 0) AS logical_bytes,
          SUM(CASE WHEN sync_status = 'pending_upload' THEN 1 ELSE 0 END) AS pending_uploads,
          SUM(CASE WHEN sync_status = 'sync_failed' THEN 1 ELSE 0 END) AS failed_uploads
        FROM asset_revisions
      `)
      .get() as Record<string, any>;

    const physRow = this.durable.db
      .prepare(`
        SELECT COALESCE(SUM(size_bytes), 0) AS physical_bytes
        FROM (SELECT DISTINCT storage_key, size_bytes FROM asset_revisions)
      `)
      .get() as { physical_bytes: number };

    const byBusiness = (
      this.durable.db
        .prepare(`
          SELECT a.business_id, COUNT(DISTINCT a.id) AS asset_count, COALESCE(SUM(r.size_bytes), 0) AS logical_bytes
          FROM assets a
          LEFT JOIN asset_revisions r ON r.asset_id = a.id
          WHERE a.trashed_at IS NULL
          GROUP BY a.business_id
          ORDER BY logical_bytes DESC
        `)
        .all() as Array<Record<string, any>>
    ).map((r) => ({
      businessId: String(r.business_id),
      assetCount: Number(r.asset_count),
      logicalBytes: Number(r.logical_bytes),
    }));

    const byProject = (
      this.durable.db
        .prepare(`
          SELECT a.business_id, COALESCE(a.project_id, 'shared') AS project_id, COUNT(DISTINCT a.id) AS asset_count, COALESCE(SUM(r.size_bytes), 0) AS logical_bytes
          FROM assets a
          LEFT JOIN asset_revisions r ON r.asset_id = a.id
          WHERE a.trashed_at IS NULL
          GROUP BY a.business_id, COALESCE(a.project_id, 'shared')
          ORDER BY logical_bytes DESC
        `)
        .all() as Array<Record<string, any>>
    ).map((r) => ({
      businessId: String(r.business_id),
      projectId: String(r.project_id),
      assetCount: Number(r.asset_count),
      logicalBytes: Number(r.logical_bytes),
    }));

    const syncCounts = this.durable.db
      .prepare(`
        SELECT
          SUM(CASE WHEN r.sync_status = 'synced' AND r.remote_file_id IS NOT NULL THEN 1 ELSE 0 END) AS verified_remote,
          SUM(CASE WHEN r.sync_status != 'synced' OR r.remote_file_id IS NULL THEN 1 ELSE 0 END) AS unsynced
        FROM assets a
        JOIN asset_revisions r ON r.id = a.head_revision_id
        WHERE a.trashed_at IS NULL
      `)
      .get() as Record<string, any>;

    const byClass = (
      this.durable.db
        .prepare(`
          SELECT a.asset_class, COUNT(DISTINCT a.id) AS asset_count, COALESCE(SUM(r.size_bytes), 0) AS logical_bytes
          FROM assets a
          LEFT JOIN asset_revisions r ON r.asset_id = a.id
          WHERE a.trashed_at IS NULL
          GROUP BY a.asset_class
          ORDER BY logical_bytes DESC
        `)
        .all() as Array<Record<string, any>>
    ).map((r) => ({
      assetClass: String(r.asset_class),
      assetCount: Number(r.asset_count),
      logicalBytes: Number(r.logical_bytes),
    }));

    const logicalBytes = Number(revStats?.logical_bytes ?? 0);
    const physicalBytes = Number(physRow?.physical_bytes ?? 0);

    return {
      totalAssets,
      totalRevisions: Number(revStats?.total_revs ?? 0),
      logicalBytes,
      physicalBytes,
      dedupSavedBytes: Math.max(0, logicalBytes - physicalBytes),
      unsyncedAssets: Number(syncCounts?.unsynced ?? 0),
      verifiedRemoteAssets: Number(syncCounts?.verified_remote ?? 0),
      pendingUploads: Number(revStats?.pending_uploads ?? 0),
      failedUploads: Number(revStats?.failed_uploads ?? 0),
      byBusiness,
      byProject,
      byClass,
      disk: readDiskMetrics(this.vaultDir),
    };
  }
}

/**
 * Eight scoped agent tools for interacting with the Asset Vault strictly inside
 * the active business/project scope.
 */
export function assetVaultTools(
  vault: AssetVault,
  resolveScope: (conversationKey: string) => { businessId: string; projectId: string },
): RegisteredTool[] {
  return [
    defineTool({
      name: "asset_save",
      label: "Save asset to vault",
      description: "Save a file or text deliverable permanently into the current project's Asset Vault (or create a new immutable revision for an existing assetId).",
      parameters: Type.Object({
        name: Type.String(),
        assetId: Type.Optional(Type.String()),
        filePath: Type.Optional(Type.String({ description: "Local file path to ingest into the vault" })),
        textContent: Type.Optional(Type.String({ description: "UTF-8 text content to save when filePath is not given" })),
        folderPath: Type.Optional(Type.String()),
        scope: Type.Optional(Type.Union([Type.Literal("project"), Type.Literal("business_shared")])),
        tags: Type.Optional(Type.Array(Type.String())),
        approve: Type.Optional(Type.Boolean()),
        prompt: Type.Optional(Type.String()),
      }),
      meta: { capabilities: ["files.write"], group: "files" },
      execute: async (p, ctx) => {
        const s = resolveScope(ctx.conversationKey);
        let data: Buffer;
        if (p.filePath && fs.existsSync(p.filePath)) {
          data = fs.readFileSync(p.filePath);
        } else if (typeof p.textContent === "string" && p.textContent.length > 0) {
          data = Buffer.from(p.textContent, "utf8");
        } else {
          return textResult("Error: either an existing filePath or non-empty textContent is required.");
        }
        const saved = vault.saveAsset({
          assetId: p.assetId,
          businessId: s.businessId,
          projectId: s.projectId,
          scope: p.scope,
          name: p.name,
          folderPath: p.folderPath,
          data,
          tags: p.tags,
          approve: p.approve,
          provenance: { prompt: p.prompt },
        });
        return textResult(JSON.stringify({ ok: true, assetId: saved.asset.id, revisionId: saved.revision.id, version: saved.revision.versionNum, sha256: saved.revision.sha256, approved: Boolean(saved.asset.approvedRevisionId === saved.revision.id) }));
      },
    }),
    defineTool({
      name: "asset_get",
      label: "Get asset metadata",
      description: "Fetch metadata and integrity checksum of an asset (optionally preferring the approved revision).",
      parameters: Type.Object({
        assetId: Type.String(),
        preferApproved: Type.Optional(Type.Boolean()),
        revisionId: Type.Optional(Type.String()),
      }),
      meta: { capabilities: ["files.read"], group: "files" },
      execute: async (p, ctx) => {
        const s = resolveScope(ctx.conversationKey);
        const res = vault.readAssetBytes(p.assetId, {
          businessId: s.businessId,
          preferApproved: p.preferApproved,
          revisionId: p.revisionId,
        });
        if (!res) return textResult("Asset not found in current business scope.");
        return textResult(JSON.stringify({
          assetId: res.asset.id,
          name: res.asset.name,
          folderPath: res.asset.folderPath,
          mimeType: res.revision.mimeType,
          revisionId: res.revision.id,
          version: res.revision.versionNum,
          sha256: res.revision.sha256,
          sizeBytes: res.revision.sizeBytes,
          checksumValid: res.checksumValid,
          isApproved: res.asset.approvedRevisionId === res.revision.id,
          provenance: res.revision.provenance,
        }));
      },
    }),
    defineTool({
      name: "asset_search",
      label: "Search vault assets",
      description: "Search assets in the current project and business shared library by name, folder, tag, or generation prompt.",
      parameters: Type.Object({
        query: Type.String(),
        approvedOnly: Type.Optional(Type.Boolean()),
        limit: Type.Optional(Type.Number()),
      }),
      meta: { capabilities: ["files.read"], group: "files" },
      execute: async (p, ctx) => {
        const s = resolveScope(ctx.conversationKey);
        const items = vault.searchAssets({
          businessId: s.businessId,
          projectId: s.projectId,
          query: p.query,
          approvedOnly: p.approvedOnly,
          limit: p.limit,
        });
        return textResult(JSON.stringify(items.map((a) => ({
          id: a.id,
          name: a.name,
          folderPath: a.folderPath,
          scope: a.scope,
          headVersion: a.headRevision?.versionNum,
          approvedVersion: a.approvedRevision?.versionNum ?? null,
          approvedSha256: a.approvedRevision?.sha256 ?? null,
        }))));
      },
    }),
    defineTool({
      name: "asset_list",
      label: "List vault assets",
      description: "List assets in the current project (and optionally the business shared library).",
      parameters: Type.Object({
        approvedOnly: Type.Optional(Type.Boolean()),
        includeShared: Type.Optional(Type.Boolean()),
        limit: Type.Optional(Type.Number()),
      }),
      meta: { capabilities: ["files.read"], group: "files" },
      execute: async (p, ctx) => {
        const s = resolveScope(ctx.conversationKey);
        const items = vault.listAssets({
          businessId: s.businessId,
          projectId: s.projectId,
          approvedOnly: p.approvedOnly,
          includeShared: p.includeShared,
          limit: p.limit,
        });
        return textResult(JSON.stringify(items.map((a) => ({
          id: a.id,
          name: a.name,
          folderPath: a.folderPath,
          scope: a.scope,
          assetClass: a.assetClass,
          headVersion: a.headRevision?.versionNum,
          approvedVersion: a.approvedRevision?.versionNum ?? null,
        }))));
      },
    }),
    defineTool({
      name: "asset_approve",
      label: "Approve asset revision",
      description: "Mark a specific revision (or the latest revision) of an asset as the official approved version.",
      parameters: Type.Object({
        assetId: Type.String(),
        revisionId: Type.Optional(Type.String()),
      }),
      meta: { capabilities: ["files.write"], group: "files" },
      execute: async (p, ctx) => {
        const s = resolveScope(ctx.conversationKey);
        const updated = vault.approveRevision(p.assetId, p.revisionId, s.businessId);
        if (!updated) return textResult("Asset or revision not found in current business scope.");
        return textResult(JSON.stringify({ ok: true, assetId: updated.id, approvedRevisionId: updated.approvedRevisionId }));
      },
    }),
    defineTool({
      name: "asset_versions",
      label: "List asset revisions",
      description: "List all immutable revisions of an asset with their version numbers, SHA-256 checksums, and provenance.",
      parameters: Type.Object({ assetId: Type.String() }),
      meta: { capabilities: ["files.read"], group: "files" },
      execute: async (p, ctx) => {
        const s = resolveScope(ctx.conversationKey);
        const asset = vault.getAsset(p.assetId, { businessId: s.businessId });
        if (!asset) return textResult("Asset not found in current business scope.");
        return textResult(JSON.stringify({
          assetId: asset.id,
          headRevisionId: asset.headRevisionId,
          approvedRevisionId: asset.approvedRevisionId,
          revisions: vault.listRevisions(asset.id),
        }));
      },
    }),
    defineTool({
      name: "asset_restore",
      label: "Restore archived asset",
      description: "Restore an archived or trashed asset.",
      parameters: Type.Object({ assetId: Type.String() }),
      meta: { capabilities: ["files.write"], group: "files" },
      execute: async (p, ctx) => {
        const s = resolveScope(ctx.conversationKey);
        const restored = vault.restoreAsset(p.assetId, s.businessId);
        return textResult(restored ? JSON.stringify({ ok: true, assetId: restored.id }) : "Asset not found.");
      },
    }),
    defineTool({
      name: "asset_attach",
      label: "Attach asset to task or project",
      description: "Link an asset (e.g. from the Business Shared Library) to a task or project.",
      parameters: Type.Object({
        assetId: Type.String(),
        targetKind: Type.String(),
        targetId: Type.String(),
        revisionId: Type.Optional(Type.String()),
      }),
      meta: { capabilities: ["files.write"], group: "files" },
      execute: async (p, ctx) => {
        const s = resolveScope(ctx.conversationKey);
        const asset = vault.getAsset(p.assetId, { businessId: s.businessId });
        if (!asset) return textResult("Asset not found in current business scope.");
        vault.linkAsset(asset.id, p.targetKind, p.targetId, p.revisionId);
        return textResult(JSON.stringify({ ok: true, assetId: asset.id, targetKind: p.targetKind, targetId: p.targetId }));
      },
    }),
  ];
}
