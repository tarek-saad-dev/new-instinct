/**
 * Phase 2B.1 Durable State Store (Node 22 built-in SQLite WAL — zero external dependencies).
 *
 * Persists tasks, append-only checkpoints, and resource leases in `<state>/instinct-durable.db`
 * with Write-Ahead Logging (WAL) for crash-safe durability and sub-millisecond writes.
 *
 * Migration safety:
 * - Idempotently imports legacy `tasks.json` on first boot (INSERT OR IGNORE).
 * - Creates a one-time backup `tasks.json.bak-pre2b` and NEVER deletes original JSON files.
 * - Callers can dual-write `tasks.json` for effortless rollback.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StateDir } from "@open-instinct/core";

export interface TaskCheckpointRecord {
  id: number;
  taskId: string;
  seq: number;
  stepLabel: string;
  progressPct: number;
  state: Record<string, unknown>;
  createdAt: string;
}

export interface ResourceLeaseRecord {
  resource: string;
  ownerKey: string;
  ownerKind: "agent" | "human";
  reason: string;
  fencingToken?: number;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
  releasedAt: string | null;
}

export interface DurableHealth {
  engine: "sqlite-wal";
  schemaVersion: number;
  dbPath: string;
  journalMode: string;
  sizeBytes: number;
  taskCount: number;
  archivedTaskCount: number;
  checkpointCount: number;
  activeLeaseCount: number;
  migratedFromJson: boolean;
  fts5Supported: boolean;
}

export interface TaskPaginationQuery {
  limit?: number;
  offset?: number;
  businessId?: string;
  projectId?: string;
  status?: string;
  includeArchived?: boolean;
}

export interface TaskPaginationResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

const DB_FILE = "instinct-durable.db";
const SCHEMA_VERSION = 2;

export class DurableStore {
  readonly dbPath: string;
  readonly db: DatabaseSync;
  private closed = false;
  private migratedFromJson = false;
  private fts5Checked: boolean | null = null;

  constructor(private readonly state: StateDir) {
    state.ensure();
    this.dbPath = state.path(DB_FILE);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL DEFAULT 'default',
        priority INTEGER NOT NULL DEFAULT 2,
        status TEXT NOT NULL,
        waiting_for TEXT,
        progress_pct INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 3,
        worker_id TEXT,
        heartbeat_at TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        archived_at TEXT,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_status_priority
        ON tasks(status, priority, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_business
        ON tasks(business_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_created_desc
        ON tasks(created_at DESC);

      CREATE TABLE IF NOT EXISTS task_checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        step_label TEXT NOT NULL,
        progress_pct INTEGER NOT NULL DEFAULT 0,
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_checkpoints_task_seq
        ON task_checkpoints(task_id, seq);

      CREATE TABLE IF NOT EXISTS resource_leases (
        resource TEXT PRIMARY KEY,
        owner_key TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        fencing_token INTEGER NOT NULL DEFAULT 0,
        acquired_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        released_at TEXT
      );
    `);

    // Non-destructive v1 -> v2 column upgrade for existing production DBs
    this.ensureColumn("tasks", "archived_at", "TEXT");
    this.ensureColumn("resource_leases", "fencing_token", "INTEGER NOT NULL DEFAULT 0");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_archived_created ON tasks(archived_at, created_at DESC)");

    this.db
      .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)")
      .run(String(SCHEMA_VERSION));
  }

  private readonly columnCache = new Set<string>();

  hasColumn(table: string, column: string): boolean {
    const key = `${table}.${column}`;
    if (this.columnCache.has(key)) return true;
    const cols = this.db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === column)) {
      this.columnCache.add(key);
      return true;
    }
    return false;
  }

  ensureColumn(table: string, column: string, sqlType: string): boolean {
    if (this.hasColumn(table, column)) return false;
    this.db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${sqlType}`);
    this.columnCache.add(`${table}.${column}`);
    return true;
  }

  isFts5Supported(): boolean {
    if (this.fts5Checked !== null) return this.fts5Checked;
    try {
      const probe = new DatabaseSync(":memory:");
      try {
        probe.exec("CREATE VIRTUAL TABLE _fts5_probe USING fts5(content);");
        this.fts5Checked = true;
      } finally {
        probe.close();
      }
    } catch {
      this.fts5Checked = false;
    }
    return this.fts5Checked;
  }

  /** Atomic online WAL-safe snapshot to a destination path. */
  vacuumInto(destPath: string): void {
    if (this.closed) throw new Error("DurableStore is closed");
    if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
    this.db.prepare("VACUUM INTO ?").run(destPath);
  }

  verifyIntegrity(): {
    ok: boolean;
    integrityCheck: string;
    foreignKeyErrors: number;
    fts5Supported: boolean;
  } {
    const ic = this.db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined;
    const integrityCheck = String(ic?.integrity_check ?? "unknown");
    const fk = this.db.prepare("PRAGMA foreign_key_check").all();
    const fts5Supported = this.isFts5Supported();
    return {
      ok: integrityCheck === "ok" && fk.length === 0,
      integrityCheck,
      foreignKeyErrors: fk.length,
      fts5Supported,
    };
  }

  /**
   * Non-destructive, one-time idempotent migration from legacy `tasks.json` into SQLite WAL.
   * Once marked migrated in `schema_meta`, legacy JSON will NEVER resurrect deleted/archived tasks.
   * Preserves original file + creates a one-time backup `tasks.json.bak-pre2b`.
   */
  migrateLegacyTasksJson<T extends { id: string; status: string; createdAt: string }>(
    legacyFile = "tasks.json",
  ): number {
    const alreadyDone = this.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'tasks_json_migrated_v1'")
      .get() as { value?: string } | undefined;
    if (alreadyDone?.value) return 0;

    const srcPath = this.state.path(legacyFile);
    if (!fs.existsSync(srcPath)) return 0;

    const legacy = this.state.readJson<T[]>(legacyFile, []);
    if (!Array.isArray(legacy) || legacy.length === 0) return 0;

    // One-time reversible backup of legacy JSON before importing
    const bakPath = this.state.path(`${legacyFile}.bak-pre2b`);
    if (!fs.existsSync(bakPath)) {
      try {
        fs.copyFileSync(srcPath, bakPath);
      } catch {
        /* non-fatal */
      }
    }

    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO tasks (
        id, business_id, priority, status, waiting_for, progress_pct,
        retry_count, max_retries, worker_id, heartbeat_at,
        created_at, started_at, finished_at, archived_at, updated_at, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let imported = 0;
    this.db.exec("BEGIN");
    try {
      for (const t of legacy as Array<Record<string, any>>) {
        if (!t || typeof t.id !== "string") continue;
        const r = stmt.run(
          t.id,
          typeof t.businessId === "string" && t.businessId ? t.businessId : "default",
          typeof t.priority === "number" ? t.priority : 2,
          typeof t.status === "string" ? t.status : "done",
          typeof t.waitingFor === "string" ? t.waitingFor : null,
          typeof t.progressPct === "number" ? t.progressPct : t.status === "done" ? 100 : 0,
          typeof t.retryCount === "number" ? t.retryCount : 0,
          typeof t.maxRetries === "number" ? t.maxRetries : 3,
          typeof t.workerId === "string" ? t.workerId : null,
          typeof t.heartbeatAt === "string" ? t.heartbeatAt : null,
          typeof t.createdAt === "string" ? t.createdAt : now,
          typeof t.startedAt === "string" ? t.startedAt : null,
          typeof t.finishedAt === "string" ? t.finishedAt : null,
          typeof t.archivedAt === "string" ? t.archivedAt : null,
          now,
          JSON.stringify(t),
        );
        if (Number(r.changes) > 0) imported += 1;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.migratedFromJson = imported > 0;
    this.db
      .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('migrated_from_json_at', ?)")
      .run(now);
    this.db
      .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('tasks_json_migrated_v1', ?)")
      .run(now);
    return imported;
  }

  listTasksPaginated<T>(query: TaskPaginationQuery = {}): TaskPaginationResult<T> {
    if (this.closed) return { items: [], total: 0, limit: 50, offset: 0, hasMore: false };
    const limit = Math.max(1, Math.min(500, Math.round(query.limit ?? 50)));
    const offset = Math.max(0, Math.round(query.offset ?? 0));
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (!query.includeArchived) {
      where.push("archived_at IS NULL");
    }
    if (query.businessId) {
      where.push("business_id = ?");
      params.push(query.businessId);
    }
    if (query.projectId) {
      where.push("project_id = ?");
      params.push(query.projectId);
    }
    if (query.status) {
      where.push("status = ?");
      params.push(query.status);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM tasks ${whereSql}`)
      .get(...params) as { c: number } | undefined;
    const total = Number(totalRow?.c ?? 0);
    const rows = this.db
      .prepare(`SELECT payload_json FROM tasks ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<{ payload_json: string }>;
    const items: T[] = [];
    for (const r of rows) {
      try {
        items.push(JSON.parse(r.payload_json) as T);
      } catch {
        /* ignore corrupt row */
      }
    }
    return { items, total, limit, offset, hasMore: offset + items.length < total };
  }

  loadAllTasks<T>(): T[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare("SELECT payload_json FROM tasks ORDER BY created_at ASC, rowid ASC")
      .all() as Array<{ payload_json: string }>;
    const out: T[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.payload_json) as T);
      } catch {
        /* ignore corrupt row */
      }
    }
    return out;
  }

  upsertTask(task: Record<string, any>): void {
    if (this.closed) return;
    const now = new Date().toISOString();
    const hasProjectCol = this.hasColumn("tasks", "project_id");
    if (hasProjectCol) {
      this.db
        .prepare(`
          INSERT INTO tasks (
            id, business_id, project_id, conversation_id, priority, status, waiting_for, progress_pct,
            retry_count, max_retries, worker_id, heartbeat_at,
            created_at, started_at, finished_at, archived_at, updated_at, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            business_id = excluded.business_id,
            project_id = excluded.project_id,
            conversation_id = excluded.conversation_id,
            priority = excluded.priority,
            status = excluded.status,
            waiting_for = excluded.waiting_for,
            progress_pct = excluded.progress_pct,
            retry_count = excluded.retry_count,
            max_retries = excluded.max_retries,
            worker_id = excluded.worker_id,
            heartbeat_at = excluded.heartbeat_at,
            started_at = excluded.started_at,
            finished_at = excluded.finished_at,
            archived_at = excluded.archived_at,
            updated_at = excluded.updated_at,
            payload_json = excluded.payload_json
        `)
        .run(
          String(task.id),
          typeof task.businessId === "string" && task.businessId ? task.businessId : "default",
          typeof task.projectId === "string" && task.projectId ? task.projectId : "general",
          typeof task.conversationId === "string" ? task.conversationId : null,
          typeof task.priority === "number" ? task.priority : 2,
          String(task.status ?? "queued"),
          typeof task.waitingFor === "string" ? task.waitingFor : null,
          typeof task.progressPct === "number" ? Math.max(0, Math.min(100, Math.round(task.progressPct))) : task.status === "done" ? 100 : 0,
          typeof task.retryCount === "number" ? task.retryCount : 0,
          typeof task.maxRetries === "number" ? task.maxRetries : 3,
          typeof task.workerId === "string" ? task.workerId : null,
          typeof task.heartbeatAt === "string" ? task.heartbeatAt : null,
          String(task.createdAt ?? now),
          typeof task.startedAt === "string" ? task.startedAt : null,
          typeof task.finishedAt === "string" ? task.finishedAt : null,
          typeof task.archivedAt === "string" ? task.archivedAt : null,
          now,
          JSON.stringify(task),
        );
      return;
    }
    this.db
      .prepare(`
        INSERT INTO tasks (
          id, business_id, priority, status, waiting_for, progress_pct,
          retry_count, max_retries, worker_id, heartbeat_at,
          created_at, started_at, finished_at, archived_at, updated_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          business_id = excluded.business_id,
          priority = excluded.priority,
          status = excluded.status,
          waiting_for = excluded.waiting_for,
          progress_pct = excluded.progress_pct,
          retry_count = excluded.retry_count,
          max_retries = excluded.max_retries,
          worker_id = excluded.worker_id,
          heartbeat_at = excluded.heartbeat_at,
          started_at = excluded.started_at,
          finished_at = excluded.finished_at,
          archived_at = excluded.archived_at,
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json
      `)
      .run(
        String(task.id),
        typeof task.businessId === "string" && task.businessId ? task.businessId : "default",
        typeof task.priority === "number" ? task.priority : 2,
        String(task.status ?? "queued"),
        typeof task.waitingFor === "string" ? task.waitingFor : null,
        typeof task.progressPct === "number" ? Math.max(0, Math.min(100, Math.round(task.progressPct))) : task.status === "done" ? 100 : 0,
        typeof task.retryCount === "number" ? task.retryCount : 0,
        typeof task.maxRetries === "number" ? task.maxRetries : 3,
        typeof task.workerId === "string" ? task.workerId : null,
        typeof task.heartbeatAt === "string" ? task.heartbeatAt : null,
        String(task.createdAt ?? now),
        typeof task.startedAt === "string" ? task.startedAt : null,
        typeof task.finishedAt === "string" ? task.finishedAt : null,
        typeof task.archivedAt === "string" ? task.archivedAt : null,
        now,
        JSON.stringify(task),
      );
  }

  deleteTask(id: string): void {
    if (this.closed) return;
    this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  }

  addCheckpoint(
    taskId: string,
    stepLabel: string,
    progressPct: number,
    state: Record<string, unknown> = {},
    createdAt = new Date().toISOString(),
  ): TaskCheckpointRecord {
    const prev = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM task_checkpoints WHERE task_id = ?")
      .get(taskId) as { max_seq: number } | undefined;
    const seq = Number(prev?.max_seq ?? 0) + 1;
    const pct = Math.max(0, Math.min(100, Math.round(progressPct)));
    const r = this.db
      .prepare(
        "INSERT INTO task_checkpoints (task_id, seq, step_label, progress_pct, state_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(taskId, seq, stepLabel.slice(0, 240), pct, JSON.stringify(state), createdAt);
    return {
      id: Number(r.lastInsertRowid),
      taskId,
      seq,
      stepLabel: stepLabel.slice(0, 240),
      progressPct: pct,
      state,
      createdAt,
    };
  }

  listCheckpoints(taskId: string, limit = 50): TaskCheckpointRecord[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        "SELECT id, task_id, seq, step_label, progress_pct, state_json, created_at FROM task_checkpoints WHERE task_id = ? ORDER BY seq ASC LIMIT ?",
      )
      .all(taskId, limit) as Array<Record<string, any>>;
    return rows.map((r) => ({
      id: Number(r.id),
      taskId: String(r.task_id),
      seq: Number(r.seq),
      stepLabel: String(r.step_label),
      progressPct: Number(r.progress_pct),
      state: (() => {
        try {
          return JSON.parse(String(r.state_json)) as Record<string, unknown>;
        } catch {
          return {};
        }
      })(),
      createdAt: String(r.created_at),
    }));
  }

  latestCheckpoint(taskId: string): TaskCheckpointRecord | undefined {
    if (this.closed) return undefined;
    const r = this.db
      .prepare(
        "SELECT id, task_id, seq, step_label, progress_pct, state_json, created_at FROM task_checkpoints WHERE task_id = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(taskId) as Record<string, any> | undefined;
    if (!r) return undefined;
    return {
      id: Number(r.id),
      taskId: String(r.task_id),
      seq: Number(r.seq),
      stepLabel: String(r.step_label),
      progressPct: Number(r.progress_pct),
      state: (() => {
        try {
          return JSON.parse(String(r.state_json)) as Record<string, unknown>;
        } catch {
          return {};
        }
      })(),
      createdAt: String(r.created_at),
    };
  }

  upsertLease(lease: ResourceLeaseRecord): void {
    if (this.closed) return;
    this.db
      .prepare(`
        INSERT INTO resource_leases (
          resource, owner_key, owner_kind, reason, fencing_token, acquired_at, heartbeat_at, expires_at, released_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(resource) DO UPDATE SET
          owner_key = excluded.owner_key,
          owner_kind = excluded.owner_kind,
          reason = excluded.reason,
          fencing_token = excluded.fencing_token,
          acquired_at = excluded.acquired_at,
          heartbeat_at = excluded.heartbeat_at,
          expires_at = excluded.expires_at,
          released_at = excluded.released_at
      `)
      .run(
        lease.resource,
        lease.ownerKey,
        lease.ownerKind,
        lease.reason,
        Number(lease.fencingToken ?? 0),
        lease.acquiredAt,
        lease.heartbeatAt,
        lease.expiresAt,
        lease.releasedAt,
      );
  }

  getLease(resource: string): ResourceLeaseRecord | undefined {
    if (this.closed) return undefined;
    const r = this.db
      .prepare("SELECT * FROM resource_leases WHERE resource = ?")
      .get(resource) as Record<string, any> | undefined;
    if (!r) return undefined;
    return {
      resource: String(r.resource),
      ownerKey: String(r.owner_key),
      ownerKind: r.owner_kind === "human" ? "human" : "agent",
      reason: String(r.reason ?? ""),
      fencingToken: Number(r.fencing_token ?? 0),
      acquiredAt: String(r.acquired_at),
      heartbeatAt: String(r.heartbeat_at),
      expiresAt: String(r.expires_at),
      releasedAt: r.released_at ? String(r.released_at) : null,
    };
  }

  listLeases(): ResourceLeaseRecord[] {
    if (this.closed) return [];
    const rows = this.db.prepare("SELECT * FROM resource_leases ORDER BY resource ASC").all() as Array<Record<string, any>>;
    return rows.map((r) => ({
      resource: String(r.resource),
      ownerKey: String(r.owner_key),
      ownerKind: r.owner_kind === "human" ? "human" : "agent",
      reason: String(r.reason ?? ""),
      fencingToken: Number(r.fencing_token ?? 0),
      acquiredAt: String(r.acquired_at),
      heartbeatAt: String(r.heartbeat_at),
      expiresAt: String(r.expires_at),
      releasedAt: r.released_at ? String(r.released_at) : null,
    }));
  }

  health(): DurableHealth {
    const modeRow = this.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
    const taskCount = Number((this.db.prepare("SELECT COUNT(*) AS c FROM tasks").get() as { c: number })?.c ?? 0);
    const archivedTaskCount = Number(
      (this.db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE archived_at IS NOT NULL").get() as { c: number })?.c ?? 0,
    );
    const checkpointCount = Number(
      (this.db.prepare("SELECT COUNT(*) AS c FROM task_checkpoints").get() as { c: number })?.c ?? 0,
    );
    const nowIso = new Date().toISOString();
    const activeLeaseCount = Number(
      (
        this.db
          .prepare("SELECT COUNT(*) AS c FROM resource_leases WHERE released_at IS NULL AND expires_at > ?")
          .get(nowIso) as { c: number }
      )?.c ?? 0,
    );
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(this.dbPath).size;
      const walPath = `${this.dbPath}-wal`;
      if (fs.existsSync(walPath)) sizeBytes += fs.statSync(walPath).size;
    } catch {
      /* ignore */
    }
    return {
      engine: "sqlite-wal",
      schemaVersion: SCHEMA_VERSION,
      dbPath: this.dbPath,
      journalMode: String(modeRow?.journal_mode ?? "unknown"),
      sizeBytes,
      taskCount,
      archivedTaskCount,
      checkpointCount,
      activeLeaseCount,
      migratedFromJson: this.migratedFromJson,
      fts5Supported: this.isFts5Supported(),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    } catch {
      /* ignore */
    }
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}
