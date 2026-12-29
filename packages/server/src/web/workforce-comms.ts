/**
 * W3 — Persistent Employee-to-Employee Internal Communications Engine.
 *
 * Supports:
 * - Employee inbox, Department channels, Project channels, Direct messages, Task-linked threads, Owner announcements
 * - All 11 structured message types: assignment, question, answer, handoff, review_request, feedback,
 *   blocker, escalation, announcement, completion, decision
 * - Asset attachments, @mentions, read receipts, activity timeline & owner intervention
 * - Event-driven targeted routing (never wakes every employee on every message)
 * - Loop & duplicate message suppression (prevents infinite employee-to-employee chatter)
 */
import { createHash, randomBytes } from "node:crypto";
import type { DurableStore } from "./durable-store.js";
import type { WorkforceRegistry } from "./workforce-registry.js";

export type ChannelKind = "department" | "project" | "dm" | "task" | "announcements";

export type WorkforceMessageType =
  | "assignment"
  | "question"
  | "answer"
  | "handoff"
  | "review_request"
  | "feedback"
  | "blocker"
  | "escalation"
  | "announcement"
  | "completion"
  | "decision";

export interface CommChannelRecord {
  id: string;
  kind: ChannelKind;
  name: string;
  nameAr: string;
  businessId: string;
  departmentId: string | null;
  projectId: string | null;
  taskId: string | null;
  memberIds: string[];
  createdAt: string;
}

export interface CommMessageRecord {
  id: string;
  channelId: string;
  messageType: WorkforceMessageType;
  fromEmployeeId: string;
  toEmployeeId: string | null;
  businessId: string;
  projectId: string | null;
  runId: string | null;
  taskId: string | null;
  body: string;
  assetIds: string[];
  mentions: string[];
  replyToId: string | null;
  readBy: string[];
  createdAt: string;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class WorkforceComms {
  private readonly recentHashes = new Map<string, number>();

  constructor(
    private readonly store: DurableStore,
    private readonly registry: WorkforceRegistry,
  ) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_comm_channels (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        business_id TEXT NOT NULL DEFAULT '*',
        department_id TEXT,
        project_id TEXT,
        task_id TEXT,
        member_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ai_comm_messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        message_type TEXT NOT NULL,
        from_employee_id TEXT NOT NULL,
        to_employee_id TEXT,
        business_id TEXT NOT NULL DEFAULT 'default',
        project_id TEXT,
        run_id TEXT,
        task_id TEXT,
        body TEXT NOT NULL,
        asset_ids_json TEXT NOT NULL DEFAULT '[]',
        mentions_json TEXT NOT NULL DEFAULT '[]',
        reply_to_id TEXT,
        dedupe_hash TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        FOREIGN KEY (channel_id) REFERENCES ai_comm_channels(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_comm_msg_channel ON ai_comm_messages(channel_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_comm_msg_to ON ai_comm_messages(to_employee_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_comm_msg_task ON ai_comm_messages(task_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS ai_comm_receipts (
        message_id TEXT NOT NULL,
        reader_id TEXT NOT NULL,
        read_at TEXT NOT NULL,
        PRIMARY KEY (message_id, reader_id),
        FOREIGN KEY (message_id) REFERENCES ai_comm_messages(id) ON DELETE CASCADE
      );
    `);
    this.seedDefaultChannels();
  }

  private seedDefaultChannels(): void {
    const now = new Date().toISOString();
    const ins = this.store.db.prepare(
      `INSERT OR IGNORE INTO ai_comm_channels (id, kind, name, name_ar, business_id, department_id, project_id, task_id, member_ids_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?)`,
    );
    ins.run("ch-announcements", "announcements", "Owner Announcements", "إعلانات المالك والإدارة", "*", null, now);
    for (const d of this.registry.listDepartments()) {
      ins.run(`ch-dept-${d.id}`, "department", `#${d.id}`, `${d.icon} ${d.nameAr}`, d.businessId, d.id, now);
    }
  }

  private mapChannel(r: Record<string, any>): CommChannelRecord {
    return {
      id: String(r.id),
      kind: String(r.kind) as ChannelKind,
      name: String(r.name),
      nameAr: String(r.name_ar),
      businessId: String(r.business_id || "*"),
      departmentId: r.department_id ? String(r.department_id) : null,
      projectId: r.project_id ? String(r.project_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      memberIds: parseJson<string[]>(r.member_ids_json, []),
      createdAt: String(r.created_at),
    };
  }

  private mapMessage(r: Record<string, any>): CommMessageRecord {
    const receipts = this.store.db
      .prepare("SELECT reader_id FROM ai_comm_receipts WHERE message_id = ?")
      .all(String(r.id)) as Array<{ reader_id: string }>;
    return {
      id: String(r.id),
      channelId: String(r.channel_id),
      messageType: String(r.message_type) as WorkforceMessageType,
      fromEmployeeId: String(r.from_employee_id),
      toEmployeeId: r.to_employee_id ? String(r.to_employee_id) : null,
      businessId: String(r.business_id || "default"),
      projectId: r.project_id ? String(r.project_id) : null,
      runId: r.run_id ? String(r.run_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      body: String(r.body || ""),
      assetIds: parseJson<string[]>(r.asset_ids_json, []),
      mentions: parseJson<string[]>(r.mentions_json, []),
      replyToId: r.reply_to_id ? String(r.reply_to_id) : null,
      readBy: receipts.map((x) => x.reader_id),
      createdAt: String(r.created_at),
    };
  }

  listChannels(filter: { kind?: ChannelKind; businessId?: string; projectId?: string } = {}): CommChannelRecord[] {
    const clauses: string[] = [];
    const params: any[] = [];
    if (filter.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.store.db
      .prepare(`SELECT * FROM ai_comm_channels ${where} ORDER BY created_at ASC`)
      .all(...params) as Array<Record<string, any>>;
    let out = rows.map((r) => this.mapChannel(r));
    if (filter.businessId) {
      out = out.filter((c) => c.businessId === "*" || c.businessId === filter.businessId);
    }
    return out;
  }

  ensureProjectChannel(projectId: string, projectName: string, businessId = "default"): CommChannelRecord {
    const id = `ch-proj-${projectId}`;
    const existing = this.store.db.prepare("SELECT * FROM ai_comm_channels WHERE id = ?").get(id) as Record<string, any> | undefined;
    if (existing) return this.mapChannel(existing);
    const now = new Date().toISOString();
    this.store.db
      .prepare(
        `INSERT INTO ai_comm_channels (id, kind, name, name_ar, business_id, department_id, project_id, task_id, member_ids_json, created_at)
         VALUES (?, 'project', ?, ?, ?, NULL, ?, NULL, '[]', ?)`,
      )
      .run(id, `#${projectName}`, `📁 ${projectName}`, businessId, projectId, now);
    return this.mapChannel(this.store.db.prepare("SELECT * FROM ai_comm_channels WHERE id = ?").get(id) as Record<string, any>);
  }

  ensureDirectChannel(empA: string, empB: string, businessId = "default"): CommChannelRecord {
    const sorted = [empA, empB].sort();
    const id = `ch-dm-${sorted[0]}__${sorted[1]}`;
    const existing = this.store.db.prepare("SELECT * FROM ai_comm_channels WHERE id = ?").get(id) as Record<string, any> | undefined;
    if (existing) return this.mapChannel(existing);
    const now = new Date().toISOString();
    this.store.db
      .prepare(
        `INSERT INTO ai_comm_channels (id, kind, name, name_ar, business_id, department_id, project_id, task_id, member_ids_json, created_at)
         VALUES (?, 'dm', ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
      )
      .run(id, `${sorted[0]} ↔ ${sorted[1]}`, `محادثة مباشرة`, businessId, JSON.stringify(sorted), now);
    return this.mapChannel(this.store.db.prepare("SELECT * FROM ai_comm_channels WHERE id = ?").get(id) as Record<string, any>);
  }

  /**
   * Sends a persistent internal message with duplicate suppression & infinite-loop guard.
   * Returns `{ sent: true, message }` or `{ sent: false, suppressedReason }`.
   */
  postMessage(input: {
    channelId?: string;
    departmentId?: string;
    projectId?: string;
    messageType: WorkforceMessageType;
    fromEmployeeId: string;
    toEmployeeId?: string | null;
    businessId?: string;
    runId?: string | null;
    taskId?: string | null;
    body: string;
    assetIds?: string[];
    mentions?: string[];
    replyToId?: string | null;
  }): { sent: boolean; message?: CommMessageRecord; suppressedReason?: string } {
    const body = input.body.trim();
    if (!body) return { sent: false, suppressedReason: "empty_body" };

    let channelId = input.channelId;
    if (!channelId) {
      if (input.messageType === "announcement") channelId = "ch-announcements";
      else if (input.departmentId) channelId = `ch-dept-${input.departmentId}`;
      else if (input.projectId) channelId = this.ensureProjectChannel(input.projectId, input.projectId, input.businessId || "default").id;
      else if (input.toEmployeeId) channelId = this.ensureDirectChannel(input.fromEmployeeId, input.toEmployeeId, input.businessId || "default").id;
      else channelId = "ch-dept-operations";
    }
    const chExists = this.store.db.prepare("SELECT id FROM ai_comm_channels WHERE id = ?").get(channelId);
    if (!chExists) {
      channelId = "ch-dept-operations";
    }

    // 1. Duplicate suppression (60s rolling window)
    const dedupeHash = createHash("sha256")
      .update(`${channelId}|${input.fromEmployeeId}|${input.toEmployeeId ?? ""}|${input.messageType}|${body}`)
      .digest("hex")
      .slice(0, 20);
    const nowMs = Date.now();
    const prevMs = this.recentHashes.get(dedupeHash);
    if (prevMs && nowMs - prevMs < 60_000) {
      return { sent: false, suppressedReason: "duplicate_message_suppressed" };
    }

    // 2. Anti-chatter loop guard: block >6 consecutive messages from the same non-owner employee on the same task/channel
    if (input.fromEmployeeId !== "owner") {
      const recentSame = this.store.db
        .prepare("SELECT from_employee_id FROM ai_comm_messages WHERE channel_id = ? ORDER BY created_at DESC LIMIT 6")
        .all(channelId) as Array<{ from_employee_id: string }>;
      if (recentSame.length === 6 && recentSame.every((r) => r.from_employee_id === input.fromEmployeeId)) {
        return { sent: false, suppressedReason: "conversation_loop_guard_triggered" };
      }
    }

    this.recentHashes.set(dedupeHash, nowMs);
    if (this.recentHashes.size > 300) {
      const oldest = this.recentHashes.keys().next().value!;
      this.recentHashes.delete(oldest);
    }

    const id = `msg_${randomBytes(5).toString("hex")}`;
    const now = new Date().toISOString();
    this.store.db
      .prepare(
        `INSERT INTO ai_comm_messages (
          id, channel_id, message_type, from_employee_id, to_employee_id,
          business_id, project_id, run_id, task_id, body,
          asset_ids_json, mentions_json, reply_to_id, dedupe_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        channelId,
        input.messageType,
        input.fromEmployeeId,
        input.toEmployeeId ?? null,
        input.businessId || "default",
        input.projectId ?? null,
        input.runId ?? null,
        input.taskId ?? null,
        body.slice(0, 4000),
        JSON.stringify(input.assetIds ?? []),
        JSON.stringify(input.mentions ?? []),
        input.replyToId ?? null,
        dedupeHash,
        now,
      );

    // Sender automatically marks own message as read
    this.markRead(id, input.fromEmployeeId);
    const saved = this.store.db.prepare("SELECT * FROM ai_comm_messages WHERE id = ?").get(id) as Record<string, any>;
    return { sent: true, message: this.mapMessage(saved) };
  }

  markRead(messageId: string, readerId: string): void {
    this.store.db
      .prepare("INSERT OR IGNORE INTO ai_comm_receipts (message_id, reader_id, read_at) VALUES (?, ?, ?)")
      .run(messageId, readerId, new Date().toISOString());
  }

  listMessages(filter: {
    channelId?: string;
    employeeId?: string;
    taskId?: string;
    runId?: string;
    limit?: number;
  } = {}): CommMessageRecord[] {
    const clauses: string[] = [];
    const params: any[] = [];
    if (filter.channelId) {
      clauses.push("channel_id = ?");
      params.push(filter.channelId);
    }
    if (filter.employeeId) {
      clauses.push("(to_employee_id = ? OR from_employee_id = ?)");
      params.push(filter.employeeId, filter.employeeId);
    }
    if (filter.taskId) {
      clauses.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.runId) {
      clauses.push("run_id = ?");
      params.push(filter.runId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, filter.limit ?? 60));
    const rows = this.store.db
      .prepare(`SELECT * FROM ai_comm_messages ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, any>>;
    return rows.map((r) => this.mapMessage(r)).reverse();
  }

  /** Targeted unread inbox count for a specific employee (no broadcast wakeups). */
  unreadInbox(employeeId: string): CommMessageRecord[] {
    const rows = this.store.db
      .prepare(
        `SELECT m.* FROM ai_comm_messages m
         LEFT JOIN ai_comm_receipts r ON r.message_id = m.id AND r.reader_id = ?
         WHERE m.to_employee_id = ? AND r.message_id IS NULL
         ORDER BY m.created_at DESC LIMIT 40`,
      )
      .all(employeeId, employeeId) as Array<Record<string, any>>;
    return rows.map((r) => this.mapMessage(r));
  }
}
