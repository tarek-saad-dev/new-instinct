/**
 * Phase 3.1 — Projects, Business Scopes, Multi-Chat & Project State Foundation.
 *
 * Persists directly inside `DurableStore`'s SQLite WAL database (zero extra DBs/services):
 * - `businesses`: Personal workspace + company scopes (CUT, DRVO, Elegant Home, Casher, ...)
 * - `projects`: Project-centric workspaces with structured state (goal, stage, status,
 *   approved decisions, rejected approaches, blockers, next actions, default_backend_id, revision)
 * - `conversations` & `conversation_messages`: Multiple independent chats per project,
 *   migrating legacy `web-chat.json` once without losing history
 * - `project_events` & `project_read_cursors`: Append-only event stream powering "إيه الجديد النهارده؟"
 */
import { randomBytes } from "node:crypto";
import type { StateDir } from "@open-instinct/core";
import type { DurableStore } from "./durable-store.js";
import type { LiveRun } from "./live-activity.js";

export type ProjectStatus = "active" | "waiting" | "paused" | "completed" | "archived";

export interface BusinessRecord {
  id: string;
  name: string;
  slug: string;
  color: string;
  icon: string;
  defaultBackendId: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface ProjectDecision {
  id: string;
  text: string;
  by: string;
  at: string;
}

export interface ProjectRecord {
  id: string;
  businessId: string;
  name: string;
  slug: string;
  icon: string;
  goal: string;
  stage: string;
  status: ProjectStatus;
  statusSummary: string;
  latestResult: string;
  blockers: string[];
  nextActions: string[];
  approvedDecisions: ProjectDecision[];
  rejectedApproaches: string[];
  defaultBackendId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface ConversationRecord {
  id: string;
  projectId: string;
  businessId: string;
  title: string;
  conversationKey: string;
  lastMessageAt: string | null;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface ConversationMessage {
  id: number;
  conversationId: string;
  seq: number;
  from: "owner" | "agent" | "notice";
  text: string;
  with?: "chatgpt";
  trace?: LiveRun;
  at: string;
}

export interface ProjectEventRecord {
  id: number;
  projectId: string;
  businessId: string;
  kind: string;
  title: string;
  detail: Record<string, unknown>;
  actor: string;
  createdAt: string;
}

export const DEFAULT_BUSINESS_ID = "personal";
export const DEFAULT_PROJECT_ID = "general";
export const DEFAULT_CONVERSATION_ID = "conv-main";
export const DEFAULT_CONVERSATION_KEY = "chat:main";

function slugify(input: string, fallback: string): string {
  const s = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || fallback;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export class ProjectStore {
  constructor(private readonly durable: DurableStore) {
    this.initSchema();
    this.ensureDefaults();
  }

  private initSchema(): void {
    this.durable.db.exec(`
      CREATE TABLE IF NOT EXISTS businesses (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '#10b981',
        icon TEXT NOT NULL DEFAULT '🏢',
        default_backend_id TEXT NOT NULL DEFAULT 'local-vault',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL,
        name TEXT NOT NULL,
        slug TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT '📁',
        goal TEXT NOT NULL DEFAULT '',
        stage TEXT NOT NULL DEFAULT 'planning',
        status TEXT NOT NULL DEFAULT 'active',
        status_summary TEXT NOT NULL DEFAULT '',
        latest_result TEXT NOT NULL DEFAULT '',
        blockers_json TEXT NOT NULL DEFAULT '[]',
        next_actions_json TEXT NOT NULL DEFAULT '[]',
        approved_decisions_json TEXT NOT NULL DEFAULT '[]',
        rejected_approaches_json TEXT NOT NULL DEFAULT '[]',
        default_backend_id TEXT NOT NULL DEFAULT 'local-vault',
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        FOREIGN KEY (business_id) REFERENCES businesses(id)
      );

      CREATE INDEX IF NOT EXISTS idx_projects_business_status
        ON projects(business_id, status, archived_at);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        business_id TEXT NOT NULL,
        title TEXT NOT NULL,
        conversation_key TEXT NOT NULL UNIQUE,
        last_message_at TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        FOREIGN KEY (project_id) REFERENCES projects(id)
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_project
        ON conversations(project_id, archived_at, updated_at DESC);

      CREATE TABLE IF NOT EXISTS conversation_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        sender TEXT NOT NULL,
        text TEXT NOT NULL,
        other_model TEXT,
        trace_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_conv_messages_conv_seq
        ON conversation_messages(conversation_id, seq ASC);

      CREATE TABLE IF NOT EXISTS project_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        business_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}',
        actor TEXT NOT NULL DEFAULT 'system',
        created_at TEXT NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_events_proj_id
        ON project_events(project_id, id DESC);

      CREATE TABLE IF NOT EXISTS project_read_cursors (
        project_id TEXT NOT NULL,
        user_id TEXT NOT NULL DEFAULT 'owner',
        last_event_id INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, user_id),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
    `);

    // Non-destructive columns on tasks table for project & conversation binding
    this.durable.ensureColumn("tasks", "project_id", "TEXT NOT NULL DEFAULT 'general'");
    this.durable.ensureColumn("tasks", "conversation_id", "TEXT");
    this.durable.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status, created_at DESC)",
    );
  }

  private ensureDefaults(): void {
    const now = new Date().toISOString();
    this.durable.db
      .prepare(`
        INSERT OR IGNORE INTO businesses (id, name, slug, color, icon, default_backend_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'local-vault', ?, ?)
      `)
      .run(DEFAULT_BUSINESS_ID, "مساحة شخصية", "personal", "#10b981", "🏠", now, now);

    this.durable.db
      .prepare(`
        INSERT OR IGNORE INTO projects (
          id, business_id, name, slug, icon, goal, stage, status, default_backend_id, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'local-vault', 1, ?, ?)
      `)
      .run(
        DEFAULT_PROJECT_ID,
        DEFAULT_BUSINESS_ID,
        "المساحة العامة",
        "general",
        "💬",
        "المحادثات والمهام العامة",
        "active",
        now,
        now,
      );

    this.durable.db
      .prepare(`
        INSERT OR IGNORE INTO conversations (
          id, project_id, business_id, title, conversation_key, message_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      `)
      .run(
        DEFAULT_CONVERSATION_ID,
        DEFAULT_PROJECT_ID,
        DEFAULT_BUSINESS_ID,
        "المحادثة الرئيسية",
        DEFAULT_CONVERSATION_KEY,
        now,
        now,
      );
  }

  /**
   * Non-destructive one-time migration of legacy `web-chat.json` into the default conversation.
   */
  migrateLegacyWebChat(state: StateDir, legacyFile = "web-chat.json"): number {
    const done = this.durable.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'web_chat_migrated_v1'")
      .get() as { value?: string } | undefined;
    if (done?.value) return 0;

    const saved = state.readJson<{
      key?: string;
      seq?: number;
      lines?: Array<{
        id?: number;
        at?: string;
        from?: string;
        text?: string;
        with?: string;
        trace?: LiveRun;
      }>;
    }>(legacyFile, {});

    const lines = Array.isArray(saved.lines) ? saved.lines : [];
    if (lines.length === 0) return 0;

    const existingCount = Number(
      (
        this.durable.db
          .prepare("SELECT COUNT(*) AS c FROM conversation_messages WHERE conversation_id = ?")
          .get(DEFAULT_CONVERSATION_ID) as { c: number }
      )?.c ?? 0,
    );
    if (existingCount > 0) {
      this.durable.db
        .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('web_chat_migrated_v1', ?)")
        .run(new Date().toISOString());
      return 0;
    }

    const now = new Date().toISOString();
    const insertStmt = this.durable.db.prepare(`
      INSERT INTO conversation_messages (conversation_id, seq, sender, text, other_model, trace_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    let imported = 0;
    let lastAt = now;
    this.durable.db.exec("BEGIN");
    try {
      let seq = 0;
      for (const l of lines) {
        if (!l || typeof l.text !== "string" || !l.text.trim()) continue;
        seq += 1;
        const at = typeof l.at === "string" && l.at ? l.at : now;
        lastAt = at;
        const sender = l.from === "owner" || l.from === "agent" || l.from === "notice" ? l.from : "notice";
        insertStmt.run(
          DEFAULT_CONVERSATION_ID,
          seq,
          sender,
          l.text,
          l.with === "chatgpt" ? "chatgpt" : null,
          l.trace ? JSON.stringify(l.trace) : null,
          at,
        );
        imported += 1;
      }
      if (saved.key && saved.key !== DEFAULT_CONVERSATION_KEY) {
        this.durable.db
          .prepare("UPDATE conversations SET conversation_key = ?, message_count = ?, last_message_at = ?, updated_at = ? WHERE id = ?")
          .run(saved.key, imported, lastAt, now, DEFAULT_CONVERSATION_ID);
      } else {
        this.durable.db
          .prepare("UPDATE conversations SET message_count = ?, last_message_at = ?, updated_at = ? WHERE id = ?")
          .run(imported, lastAt, now, DEFAULT_CONVERSATION_ID);
      }
      this.durable.db
        .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('web_chat_migrated_v1', ?)")
        .run(now);
      this.durable.db.exec("COMMIT");
    } catch (err) {
      this.durable.db.exec("ROLLBACK");
      throw err;
    }
    return imported;
  }

  // ────────────────────────── Businesses ──────────────────────────

  private mapBusiness(r: Record<string, any>): BusinessRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      slug: String(r.slug),
      color: String(r.color || "#10b981"),
      icon: String(r.icon || "🏢"),
      defaultBackendId: String(r.default_backend_id || "local-vault"),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      archivedAt: r.archived_at ? String(r.archived_at) : null,
    };
  }

  listBusinesses(includeArchived = false): BusinessRecord[] {
    const sql = includeArchived
      ? "SELECT * FROM businesses ORDER BY created_at ASC"
      : "SELECT * FROM businesses WHERE archived_at IS NULL ORDER BY created_at ASC";
    return (this.durable.db.prepare(sql).all() as Array<Record<string, any>>).map((r) => this.mapBusiness(r));
  }

  getBusiness(id: string): BusinessRecord | undefined {
    const r = this.durable.db.prepare("SELECT * FROM businesses WHERE id = ?").get(id) as Record<string, any> | undefined;
    return r ? this.mapBusiness(r) : undefined;
  }

  createBusiness(input: {
    id?: string;
    name: string;
    color?: string;
    icon?: string;
    defaultBackendId?: string;
  }): BusinessRecord {
    const name = input.name.trim();
    if (!name) throw new Error("business name is required");
    const now = new Date().toISOString();
    const id = input.id?.trim() || `${slugify(name, "biz")}-${randomBytes(2).toString("hex")}`;
    const slug = slugify(name, id);
    const uniqueSlug = this.durable.db.prepare("SELECT id FROM businesses WHERE slug = ?").get(slug)
      ? `${slug}-${randomBytes(2).toString("hex")}`
      : slug;
    this.durable.db
      .prepare(`
        INSERT INTO businesses (id, name, slug, color, icon, default_backend_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        name.slice(0, 80),
        uniqueSlug,
        input.color?.trim() || "#10b981",
        input.icon?.trim() || "🏢",
        input.defaultBackendId?.trim() || "local-vault",
        now,
        now,
      );
    return this.getBusiness(id)!;
  }

  // ────────────────────────── Projects ──────────────────────────

  private mapProject(r: Record<string, any>): ProjectRecord {
    return {
      id: String(r.id),
      businessId: String(r.business_id),
      name: String(r.name),
      slug: String(r.slug),
      icon: String(r.icon || "📁"),
      goal: String(r.goal || ""),
      stage: String(r.stage || "planning"),
      status: (r.status || "active") as ProjectStatus,
      statusSummary: String(r.status_summary || ""),
      latestResult: String(r.latest_result || ""),
      blockers: parseJsonArray<string>(r.blockers_json),
      nextActions: parseJsonArray<string>(r.next_actions_json),
      approvedDecisions: parseJsonArray<ProjectDecision>(r.approved_decisions_json),
      rejectedApproaches: parseJsonArray<string>(r.rejected_approaches_json),
      defaultBackendId: String(r.default_backend_id || "local-vault"),
      revision: Number(r.revision ?? 1),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      archivedAt: r.archived_at ? String(r.archived_at) : null,
    };
  }

  listProjects(opts: { businessId?: string; includeArchived?: boolean } = {}): ProjectRecord[] {
    const where: string[] = [];
    const params: string[] = [];
    if (!opts.includeArchived) where.push("archived_at IS NULL");
    if (opts.businessId) {
      where.push("business_id = ?");
      params.push(opts.businessId);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.durable.db
      .prepare(`SELECT * FROM projects ${whereSql} ORDER BY updated_at DESC, created_at ASC`)
      .all(...params) as Array<Record<string, any>>;
    return rows.map((r) => this.mapProject(r));
  }

  getProject(id: string): ProjectRecord | undefined {
    const r = this.durable.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Record<string, any> | undefined;
    return r ? this.mapProject(r) : undefined;
  }

  createProject(input: {
    id?: string;
    businessId?: string;
    name: string;
    icon?: string;
    goal?: string;
    stage?: string;
    status?: ProjectStatus;
    nextActions?: string[];
    defaultBackendId?: string;
  }): ProjectRecord {
    const name = input.name.trim();
    if (!name) throw new Error("project name is required");
    const businessId = input.businessId?.trim() || DEFAULT_BUSINESS_ID;
    if (!this.getBusiness(businessId)) {
      this.createBusiness({ id: businessId, name: businessId });
    }
    const now = new Date().toISOString();
    const id = input.id?.trim() || `proj-${randomBytes(4).toString("hex")}`;
    const slug = slugify(name, id);
    const biz = this.getBusiness(businessId)!;
    this.durable.db
      .prepare(`
        INSERT INTO projects (
          id, business_id, name, slug, icon, goal, stage, status, next_actions_json,
          default_backend_id, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `)
      .run(
        id,
        businessId,
        name.slice(0, 120),
        slug,
        input.icon?.trim() || "📁",
        (input.goal ?? "").trim().slice(0, 600),
        (input.stage ?? "active").trim().slice(0, 80),
        input.status ?? "active",
        JSON.stringify(Array.isArray(input.nextActions) ? input.nextActions.slice(0, 30) : []),
        input.defaultBackendId?.trim() || biz.defaultBackendId || "local-vault",
        now,
        now,
      );

    // Create default initial conversation for this project
    this.createConversation(id, "المحادثة الرئيسية");
    this.recordEvent(id, "project_created", `تم إنشاء المشروع: ${name}`, { goal: input.goal ?? "" }, "owner");
    return this.getProject(id)!;
  }

  updateProject(
    id: string,
    patch: {
      name?: string;
      icon?: string;
      goal?: string;
      stage?: string;
      status?: ProjectStatus;
      statusSummary?: string;
      latestResult?: string;
      blockers?: string[];
      nextActions?: string[];
      addDecision?: { text: string; by?: string };
      approvedDecisions?: ProjectDecision[];
      rejectedApproaches?: string[];
      defaultBackendId?: string;
      expectedRevision?: number;
    },
  ): ProjectRecord | undefined {
    const cur = this.getProject(id);
    if (!cur) return undefined;
    if (patch.expectedRevision !== undefined && cur.revision !== patch.expectedRevision) {
      throw new Error(`revision conflict: expected ${patch.expectedRevision}, actual ${cur.revision}`);
    }
    const now = new Date().toISOString();
    let decisions = patch.approvedDecisions ?? cur.approvedDecisions;
    if (patch.addDecision?.text?.trim()) {
      decisions = [
        ...decisions,
        {
          id: `dec-${randomBytes(3).toString("hex")}`,
          text: patch.addDecision.text.trim().slice(0, 500),
          by: patch.addDecision.by?.trim() || "owner",
          at: now,
        },
      ];
    }

    const nextRev = cur.revision + 1;
    this.durable.db
      .prepare(`
        UPDATE projects SET
          name = ?, icon = ?, goal = ?, stage = ?, status = ?, status_summary = ?,
          latest_result = ?, blockers_json = ?, next_actions_json = ?,
          approved_decisions_json = ?, rejected_approaches_json = ?,
          default_backend_id = ?, revision = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.name?.trim().slice(0, 120) || cur.name,
        patch.icon?.trim() || cur.icon,
        patch.goal !== undefined ? patch.goal.trim().slice(0, 600) : cur.goal,
        patch.stage !== undefined ? patch.stage.trim().slice(0, 80) : cur.stage,
        patch.status ?? cur.status,
        patch.statusSummary !== undefined ? patch.statusSummary.trim().slice(0, 600) : cur.statusSummary,
        patch.latestResult !== undefined ? patch.latestResult.trim().slice(0, 600) : cur.latestResult,
        JSON.stringify(patch.blockers ?? cur.blockers),
        JSON.stringify(patch.nextActions ?? cur.nextActions),
        JSON.stringify(decisions),
        JSON.stringify(patch.rejectedApproaches ?? cur.rejectedApproaches),
        patch.defaultBackendId?.trim() || cur.defaultBackendId,
        nextRev,
        now,
        id,
      );

    if (patch.addDecision?.text?.trim()) {
      this.recordEvent(id, "decision_approved", `قرار معتمد: ${patch.addDecision.text.trim().slice(0, 140)}`, {}, patch.addDecision.by || "owner");
    } else {
      this.recordEvent(id, "state_updated", `تحديث حالة المشروع (rev ${nextRev})`, { stage: patch.stage, status: patch.status }, "owner");
    }
    return this.getProject(id);
  }

  archiveProject(id: string): boolean {
    if (id === DEFAULT_PROJECT_ID) return false;
    const now = new Date().toISOString();
    const r = this.durable.db
      .prepare("UPDATE projects SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL")
      .run(now, now, id);
    if (Number(r.changes) > 0) {
      this.recordEvent(id, "project_archived", "تم أرشفة المشروع", {}, "owner");
      return true;
    }
    return false;
  }

  restoreProject(id: string): boolean {
    const now = new Date().toISOString();
    const r = this.durable.db
      .prepare("UPDATE projects SET status = 'active', archived_at = NULL, updated_at = ? WHERE id = ? AND archived_at IS NOT NULL")
      .run(now, id);
    if (Number(r.changes) > 0) {
      this.recordEvent(id, "project_restored", "تم استعادة المشروع", {}, "owner");
      return true;
    }
    return false;
  }

  // ────────────────────────── Conversations ──────────────────────────

  private mapConversation(r: Record<string, any>): ConversationRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      businessId: String(r.business_id),
      title: String(r.title),
      conversationKey: String(r.conversation_key),
      lastMessageAt: r.last_message_at ? String(r.last_message_at) : null,
      messageCount: Number(r.message_count ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      archivedAt: r.archived_at ? String(r.archived_at) : null,
    };
  }

  listConversations(projectId: string, includeArchived = false): ConversationRecord[] {
    const sql = includeArchived
      ? "SELECT * FROM conversations WHERE project_id = ? ORDER BY COALESCE(last_message_at, updated_at) DESC"
      : "SELECT * FROM conversations WHERE project_id = ? AND archived_at IS NULL ORDER BY COALESCE(last_message_at, updated_at) DESC";
    return (this.durable.db.prepare(sql).all(projectId) as Array<Record<string, any>>).map((r) => this.mapConversation(r));
  }

  getConversation(id: string): ConversationRecord | undefined {
    const r = this.durable.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as Record<string, any> | undefined;
    return r ? this.mapConversation(r) : undefined;
  }

  getConversationByKey(conversationKey: string): ConversationRecord | undefined {
    const r = this.durable.db
      .prepare("SELECT * FROM conversations WHERE conversation_key = ?")
      .get(conversationKey) as Record<string, any> | undefined;
    return r ? this.mapConversation(r) : undefined;
  }

  createConversation(projectId: string, title?: string): ConversationRecord {
    const project = this.getProject(projectId);
    if (!project) throw new Error(`project not found: ${projectId}`);
    const now = new Date().toISOString();
    const id = `conv-${randomBytes(4).toString("hex")}`;
    const key = `chat:p-${project.id}-${randomBytes(4).toString("hex")}`;
    const label = title?.trim().slice(0, 100) || `محادثة جديدة`;
    this.durable.db
      .prepare(`
        INSERT INTO conversations (
          id, project_id, business_id, title, conversation_key, message_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      `)
      .run(id, project.id, project.businessId, label, key, now, now);
    return this.getConversation(id)!;
  }

  renameConversation(id: string, title: string): ConversationRecord | undefined {
    const clean = title.trim().slice(0, 100);
    if (!clean) return undefined;
    const now = new Date().toISOString();
    this.durable.db.prepare("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?").run(clean, now, id);
    return this.getConversation(id);
  }

  archiveConversation(id: string): boolean {
    if (id === DEFAULT_CONVERSATION_ID) return false;
    const now = new Date().toISOString();
    const r = this.durable.db
      .prepare("UPDATE conversations SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL")
      .run(now, now, id);
    return Number(r.changes) > 0;
  }

  appendMessage(
    conversationId: string,
    msg: { from: "owner" | "agent" | "notice"; text: string; with?: "chatgpt"; trace?: LiveRun; at?: string },
  ): ConversationMessage {
    const conv = this.getConversation(conversationId);
    if (!conv) throw new Error(`conversation not found: ${conversationId}`);
    const now = msg.at || new Date().toISOString();
    const prev = this.durable.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM conversation_messages WHERE conversation_id = ?")
      .get(conversationId) as { max_seq: number } | undefined;
    const seq = Number(prev?.max_seq ?? 0) + 1;
    const r = this.durable.db
      .prepare(`
        INSERT INTO conversation_messages (conversation_id, seq, sender, text, other_model, trace_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        conversationId,
        seq,
        msg.from,
        msg.text,
        msg.with ?? null,
        msg.trace ? JSON.stringify(msg.trace) : null,
        now,
      );

    // Auto-title untitled conversation from first owner message
    const shouldRetitle =
      msg.from === "owner" &&
      conv.messageCount === 0 &&
      (conv.title === "محادثة جديدة" || conv.title === "New chat");
    if (shouldRetitle) {
      const autoTitle = msg.text.replace(/\s+/g, " ").trim().slice(0, 60);
      this.durable.db
        .prepare("UPDATE conversations SET title = ?, message_count = message_count + 1, last_message_at = ?, updated_at = ? WHERE id = ?")
        .run(autoTitle || conv.title, now, now, conversationId);
    } else {
      this.durable.db
        .prepare("UPDATE conversations SET message_count = message_count + 1, last_message_at = ?, updated_at = ? WHERE id = ?")
        .run(now, now, conversationId);
    }
    this.durable.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, conv.projectId);

    return {
      id: Number(r.lastInsertRowid),
      conversationId,
      seq,
      from: msg.from,
      text: msg.text,
      ...(msg.with ? { with: msg.with } : {}),
      ...(msg.trace ? { trace: msg.trace } : {}),
      at: now,
    };
  }

  listMessages(conversationId: string, limit = 200): ConversationMessage[] {
    const cap = Math.max(1, Math.min(1000, Math.round(limit)));
    const rows = this.durable.db
      .prepare(`
        SELECT * FROM (
          SELECT id, conversation_id, seq, sender, text, other_model, trace_json, created_at
          FROM conversation_messages
          WHERE conversation_id = ?
          ORDER BY seq DESC
          LIMIT ?
        ) ORDER BY seq ASC
      `)
      .all(conversationId, cap) as Array<Record<string, any>>;

    return rows.map((r) => ({
      id: Number(r.id),
      conversationId: String(r.conversation_id),
      seq: Number(r.seq),
      from: (r.sender === "owner" || r.sender === "agent" || r.sender === "notice" ? r.sender : "notice") as
        | "owner"
        | "agent"
        | "notice",
      text: String(r.text),
      ...(r.other_model === "chatgpt" ? { with: "chatgpt" as const } : {}),
      ...(r.trace_json
        ? (() => {
            try {
              return { trace: JSON.parse(String(r.trace_json)) as LiveRun };
            } catch {
              return {};
            }
          })()
        : {}),
      at: String(r.created_at),
    }));
  }

  // ────────────────────────── Events & Read Cursors ──────────────────────────

  recordEvent(
    projectId: string,
    kind: string,
    title: string,
    detail: Record<string, unknown> = {},
    actor = "agent",
  ): ProjectEventRecord | undefined {
    const project = this.getProject(projectId);
    if (!project) return undefined;
    const now = new Date().toISOString();
    const r = this.durable.db
      .prepare(`
        INSERT INTO project_events (project_id, business_id, kind, title, detail_json, actor, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(project.id, project.businessId, kind, title.slice(0, 240), JSON.stringify(detail), actor, now);
    this.durable.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, project.id);
    return {
      id: Number(r.lastInsertRowid),
      projectId: project.id,
      businessId: project.businessId,
      kind,
      title: title.slice(0, 240),
      detail,
      actor,
      createdAt: now,
    };
  }

  listEvents(projectId: string, opts: { sinceId?: number; limit?: number } = {}): ProjectEventRecord[] {
    const limit = Math.max(1, Math.min(200, Math.round(opts.limit ?? 50)));
    const rows =
      opts.sinceId !== undefined
        ? (this.durable.db
            .prepare("SELECT * FROM project_events WHERE project_id = ? AND id > ? ORDER BY id DESC LIMIT ?")
            .all(projectId, opts.sinceId, limit) as Array<Record<string, any>>)
        : (this.durable.db
            .prepare("SELECT * FROM project_events WHERE project_id = ? ORDER BY id DESC LIMIT ?")
            .all(projectId, limit) as Array<Record<string, any>>);
    return rows.map((r) => ({
      id: Number(r.id),
      projectId: String(r.project_id),
      businessId: String(r.business_id),
      kind: String(r.kind),
      title: String(r.title),
      detail: (() => {
        try {
          return JSON.parse(String(r.detail_json || "{}")) as Record<string, unknown>;
        } catch {
          return {};
        }
      })(),
      actor: String(r.actor || "system"),
      createdAt: String(r.created_at),
    }));
  }

  getReadCursor(projectId: string, userId = "owner"): number {
    const r = this.durable.db
      .prepare("SELECT last_event_id FROM project_read_cursors WHERE project_id = ? AND user_id = ?")
      .get(projectId, userId) as { last_event_id?: number } | undefined;
    return Number(r?.last_event_id ?? 0);
  }

  markRead(projectId: string, userId = "owner"): number {
    const latest = this.durable.db
      .prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM project_events WHERE project_id = ?")
      .get(projectId) as { max_id: number } | undefined;
    const maxId = Number(latest?.max_id ?? 0);
    const now = new Date().toISOString();
    this.durable.db
      .prepare(`
        INSERT INTO project_read_cursors (project_id, user_id, last_event_id, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(project_id, user_id) DO UPDATE SET
          last_event_id = excluded.last_event_id,
          updated_at = excluded.updated_at
      `)
      .run(projectId, userId, maxId, now);
    return maxId;
  }

  unreadCount(projectId: string, userId = "owner"): number {
    const cursor = this.getReadCursor(projectId, userId);
    const r = this.durable.db
      .prepare("SELECT COUNT(*) AS c FROM project_events WHERE project_id = ? AND id > ?")
      .get(projectId, cursor) as { c: number } | undefined;
    return Number(r?.c ?? 0);
  }

  whatsNew(projectId: string, userId = "owner"): {
    project: ProjectRecord;
    cursor: number;
    unreadEvents: ProjectEventRecord[];
    recentEvents: ProjectEventRecord[];
  } | undefined {
    const project = this.getProject(projectId);
    if (!project) return undefined;
    const cursor = this.getReadCursor(projectId, userId);
    const unreadEvents = this.listEvents(projectId, { sinceId: cursor, limit: 50 });
    const recentEvents = this.listEvents(projectId, { limit: 15 });
    return { project, cursor, unreadEvents, recentEvents };
  }
}
