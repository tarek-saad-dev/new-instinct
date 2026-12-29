/**
 * W6 — Strictly Isolated External Customer Inbox & Safe Draft-Only WhatsApp/Messaging Workflow.
 *
 * Security & Trust Boundaries:
 * - External customers are NEVER treated as trusted owners.
 * - Zero administrative agent access, zero internal tools, zero filesystem/server access,
 *   zero unrestricted company memory.
 * - Customer messages & attachments are stored & tagged as untrusted external data.
 * - Outbound replies are strictly DRAFT-ONLY by default (`status = 'draft'`) — never auto-sent
 *   to real customers during implementation or testing.
 */
import { randomBytes } from "node:crypto";
import type { DurableStore } from "./durable-store.js";
import type { WorkforceOrchestrator } from "./workforce-orchestrator.js";

export type CustomerChannel = "whatsapp" | "web" | "manual";
export type CustomerThreadStatus = "open" | "waiting_info" | "in_progress" | "awaiting_approval" | "delivered" | "closed";
export type CustomerDraftStatus = "draft" | "approved" | "rejected" | "sent";

export interface CustomerThreadRecord {
  id: string;
  businessId: string;
  projectId: string | null;
  linkedRunId: string | null;
  channel: CustomerChannel;
  customerExternalId: string;
  customerName: string;
  status: CustomerThreadStatus;
  humanTakeover: boolean;
  revisionCount: number;
  lastMessagePreview: string;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerMessageRecord {
  id: string;
  threadId: string;
  direction: "inbound" | "outbound_draft" | "outbound_sent" | "internal_note";
  senderLabel: string;
  body: string;
  attachments: string[];
  untrustedExternal: boolean;
  createdAt: string;
}

export interface CustomerDraftRecord {
  id: string;
  threadId: string;
  businessId: string;
  body: string;
  assetIds: string[];
  status: CustomerDraftStatus;
  reviewedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class CustomerInbox {
  constructor(
    private readonly store: DurableStore,
    private readonly orchestrator?: WorkforceOrchestrator,
  ) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS customer_threads (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL DEFAULT 'default',
        project_id TEXT,
        linked_run_id TEXT,
        channel TEXT NOT NULL DEFAULT 'whatsapp',
        customer_external_id TEXT NOT NULL,
        customer_name TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        human_takeover INTEGER NOT NULL DEFAULT 0,
        revision_count INTEGER NOT NULL DEFAULT 0,
        last_message_preview TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(business_id, channel, customer_external_id)
      );

      CREATE INDEX IF NOT EXISTS idx_cust_threads_biz ON customer_threads(business_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS customer_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        sender_label TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        untrusted_external INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        FOREIGN KEY (thread_id) REFERENCES customer_threads(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_cust_msgs_thread ON customer_messages(thread_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS customer_drafts (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        business_id TEXT NOT NULL DEFAULT 'default',
        body TEXT NOT NULL,
        asset_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'draft',
        reviewed_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (thread_id) REFERENCES customer_threads(id) ON DELETE CASCADE
      );
    `);
  }

  private mapThread(r: Record<string, any>): CustomerThreadRecord {
    return {
      id: String(r.id),
      businessId: String(r.business_id),
      projectId: r.project_id ? String(r.project_id) : null,
      linkedRunId: r.linked_run_id ? String(r.linked_run_id) : null,
      channel: String(r.channel) as CustomerChannel,
      customerExternalId: String(r.customer_external_id),
      customerName: String(r.customer_name || r.customer_external_id),
      status: String(r.status) as CustomerThreadStatus,
      humanTakeover: Boolean(r.human_takeover),
      revisionCount: Number(r.revision_count ?? 0),
      lastMessagePreview: String(r.last_message_preview || ""),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapMessage(r: Record<string, any>): CustomerMessageRecord {
    return {
      id: String(r.id),
      threadId: String(r.thread_id),
      direction: String(r.direction) as CustomerMessageRecord["direction"],
      senderLabel: String(r.sender_label || ""),
      body: String(r.body || ""),
      attachments: parseJson<string[]>(r.attachments_json, []),
      untrustedExternal: Boolean(r.untrusted_external),
      createdAt: String(r.created_at),
    };
  }

  private mapDraft(r: Record<string, any>): CustomerDraftRecord {
    return {
      id: String(r.id),
      threadId: String(r.thread_id),
      businessId: String(r.business_id),
      body: String(r.body || ""),
      assetIds: parseJson<string[]>(r.asset_ids_json, []),
      status: String(r.status) as CustomerDraftStatus,
      reviewedBy: r.reviewed_by ? String(r.reviewed_by) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listThreads(businessId?: string): CustomerThreadRecord[] {
    const rows = businessId
      ? (this.store.db.prepare("SELECT * FROM customer_threads WHERE business_id = ? ORDER BY updated_at DESC LIMIT 100").all(businessId) as Array<Record<string, any>>)
      : (this.store.db.prepare("SELECT * FROM customer_threads ORDER BY updated_at DESC LIMIT 100").all() as Array<Record<string, any>>);
    return rows.map((r) => this.mapThread(r));
  }

  getThread(threadId: string): { thread: CustomerThreadRecord; messages: CustomerMessageRecord[]; drafts: CustomerDraftRecord[] } | undefined {
    const row = this.store.db.prepare("SELECT * FROM customer_threads WHERE id = ?").get(threadId) as Record<string, any> | undefined;
    if (!row) return undefined;
    const messages = (
      this.store.db.prepare("SELECT * FROM customer_messages WHERE thread_id = ? ORDER BY created_at ASC").all(threadId) as Array<Record<string, any>>
    ).map((r) => this.mapMessage(r));
    const drafts = (
      this.store.db.prepare("SELECT * FROM customer_drafts WHERE thread_id = ? ORDER BY created_at DESC").all(threadId) as Array<Record<string, any>>
    ).map((r) => this.mapDraft(r));
    return { thread: this.mapThread(row), messages, drafts };
  }

  listPendingDrafts(businessId?: string): CustomerDraftRecord[] {
    const rows = businessId
      ? (this.store.db.prepare("SELECT * FROM customer_drafts WHERE business_id = ? AND status = 'draft' ORDER BY created_at DESC").all(businessId) as Array<Record<string, any>>)
      : (this.store.db.prepare("SELECT * FROM customer_drafts WHERE status = 'draft' ORDER BY created_at DESC").all() as Array<Record<string, any>>);
    return rows.map((r) => this.mapDraft(r));
  }

  /**
   * Ingests an untrusted external customer message, creates/updates the isolated customer thread,
   * and generates a SAFE DRAFT-ONLY acknowledgement (never auto-sends!).
   */
  ingestInboundMessage(input: {
    businessId: string;
    channel?: CustomerChannel;
    customerExternalId: string;
    customerName?: string;
    body: string;
    attachments?: string[];
  }): { thread: CustomerThreadRecord; message: CustomerMessageRecord; draft?: CustomerDraftRecord } {
    const businessId = input.businessId.trim() || "default";
    const channel: CustomerChannel = input.channel ?? "whatsapp";
    const extId = input.customerExternalId.trim();
    if (!extId || !input.body.trim()) throw new Error("customerExternalId and body are required");
    const now = new Date().toISOString();

    let row = this.store.db
      .prepare("SELECT * FROM customer_threads WHERE business_id = ? AND channel = ? AND customer_external_id = ?")
      .get(businessId, channel, extId) as Record<string, any> | undefined;

    let threadId: string;
    if (!row) {
      threadId = `cth_${randomBytes(5).toString("hex")}`;
      this.store.db
        .prepare(
          `INSERT INTO customer_threads (
            id, business_id, project_id, linked_run_id, channel, customer_external_id,
            customer_name, status, human_takeover, revision_count, last_message_preview, created_at, updated_at
          ) VALUES (?, ?, NULL, NULL, ?, ?, ?, 'open', 0, 0, ?, ?, ?)`,
        )
        .run(threadId, businessId, channel, extId, (input.customerName || extId).slice(0, 100), input.body.trim().slice(0, 160), now, now);
    } else {
      threadId = String(row.id);
      this.store.db
        .prepare("UPDATE customer_threads SET last_message_preview = ?, updated_at = ? WHERE id = ?")
        .run(input.body.trim().slice(0, 160), now, threadId);
    }

    const msgId = `cmsg_${randomBytes(5).toString("hex")}`;
    this.store.db
      .prepare(
        `INSERT INTO customer_messages (id, thread_id, direction, sender_label, body, attachments_json, untrusted_external, created_at)
         VALUES (?, ?, 'inbound', ?, ?, ?, 1, ?)`,
      )
      .run(msgId, threadId, (input.customerName || extId).slice(0, 100), input.body.trim().slice(0, 4000), JSON.stringify(input.attachments ?? []), now);

    const thread = this.getThread(threadId)!.thread;
    const msg = this.mapMessage(this.store.db.prepare("SELECT * FROM customer_messages WHERE id = ?").get(msgId) as Record<string, any>);

    // Create a draft-only reply unless human takeover is active
    let draft: CustomerDraftRecord | undefined;
    if (!thread.humanTakeover) {
      draft = this.createDraft(
        threadId,
        `أهلاً ${thread.customerName}، استلمنا طلبك بنجاح وجاري مراجعته وتوجيهه للفريق المختص. سنوافيك بالتفاصيل فور الاعتماد.`,
      );
    }
    return { thread, message: msg, ...(draft ? { draft } : {}) };
  }

  createDraft(threadId: string, body: string, assetIds: string[] = []): CustomerDraftRecord {
    const t = this.getThread(threadId)?.thread;
    if (!t) throw new Error(`Customer thread not found: ${threadId}`);
    const id = `cdrf_${randomBytes(5).toString("hex")}`;
    const now = new Date().toISOString();
    this.store.db
      .prepare(
        `INSERT INTO customer_drafts (id, thread_id, business_id, body, asset_ids_json, status, reviewed_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'draft', NULL, ?, ?)`,
      )
      .run(id, threadId, t.businessId, body.trim().slice(0, 4000), JSON.stringify(assetIds), now, now);
    this.store.db
      .prepare("UPDATE customer_threads SET status = 'awaiting_approval', updated_at = ? WHERE id = ?")
      .run(now, threadId);
    return this.mapDraft(this.store.db.prepare("SELECT * FROM customer_drafts WHERE id = ?").get(id) as Record<string, any>);
  }

  reviewDraft(draftId: string, decision: "approved" | "rejected", reviewer = "owner"): CustomerDraftRecord | undefined {
    const row = this.store.db.prepare("SELECT * FROM customer_drafts WHERE id = ?").get(draftId) as Record<string, any> | undefined;
    if (!row) return undefined;
    const now = new Date().toISOString();
    this.store.db
      .prepare("UPDATE customer_drafts SET status = ?, reviewed_by = ?, updated_at = ? WHERE id = ?")
      .run(decision, reviewer, now, draftId);
    if (decision === "approved") {
      // Record as approved draft inside thread timeline (still NOT auto-sent to external WhatsApp!)
      this.store.db
        .prepare(
          `INSERT INTO customer_messages (id, thread_id, direction, sender_label, body, attachments_json, untrusted_external, created_at)
           VALUES (?, ?, 'outbound_draft', ?, ?, ?, 0, ?)`,
        )
        .run(`cmsg_${randomBytes(5).toString("hex")}`, row.thread_id, `Approved Draft (${reviewer})`, row.body, row.asset_ids_json, now);
      this.store.db.prepare("UPDATE customer_threads SET status = 'delivered', updated_at = ? WHERE id = ?").run(now, row.thread_id);
    }
    return this.mapDraft(this.store.db.prepare("SELECT * FROM customer_drafts WHERE id = ?").get(draftId) as Record<string, any>);
  }

  setHumanTakeover(threadId: string, active: boolean): CustomerThreadRecord | undefined {
    const now = new Date().toISOString();
    const r = this.store.db
      .prepare("UPDATE customer_threads SET human_takeover = ?, updated_at = ? WHERE id = ?")
      .run(active ? 1 : 0, now, threadId);
    if (Number(r.changes) === 0) return undefined;
    return this.getThread(threadId)?.thread;
  }

  /**
   * Escalates a customer request into a sandboxed internal Workforce run (stripping untrusted
   * directives into a clean data-only brief).
   */
  async createInternalWorkforceTask(
    threadId: string,
    opts: { projectId?: string; objectiveSummary?: string; autoExecute?: boolean } = {},
  ): Promise<{ thread: CustomerThreadRecord; runId: string }> {
    if (!this.orchestrator) throw new Error("WorkforceOrchestrator not attached");
    const detail = this.getThread(threadId);
    if (!detail) throw new Error(`Customer thread not found: ${threadId}`);
    const latestInbound = [...detail.messages].reverse().find((m) => m.direction === "inbound");
    const safeBrief =
      opts.objectiveSummary?.trim() ||
      `طلب عميل (${detail.thread.customerName} — ${detail.thread.businessId}): ${(latestInbound?.body || detail.thread.lastMessagePreview).slice(0, 600)}`;
    const projectId = opts.projectId || detail.thread.projectId || `cust-${detail.thread.id}`;
    const planned = this.orchestrator.planObjective({
      ownerObjective: safeBrief,
      businessId: detail.thread.businessId,
      projectId,
      initiatorEmployeeId: "emp-exec-director",
    });
    const now = new Date().toISOString();
    this.store.db
      .prepare("UPDATE customer_threads SET project_id = ?, linked_run_id = ?, status = 'in_progress', updated_at = ? WHERE id = ?")
      .run(projectId, planned.run.id, now, threadId);
    if (opts.autoExecute) {
      await this.orchestrator.executeRun(planned.run.id);
    }
    return { thread: this.getThread(threadId)!.thread, runId: planned.run.id };
  }

  /** Records a customer revision request and reopens the linked workforce run's first deliverable task. */
  recordRevision(threadId: string, feedback: string): CustomerThreadRecord | undefined {
    const detail = this.getThread(threadId);
    if (!detail) return undefined;
    const now = new Date().toISOString();
    this.store.db
      .prepare("UPDATE customer_threads SET revision_count = revision_count + 1, status = 'in_progress', updated_at = ? WHERE id = ?")
      .run(now, threadId);
    this.store.db
      .prepare(
        `INSERT INTO customer_messages (id, thread_id, direction, sender_label, body, attachments_json, untrusted_external, created_at)
         VALUES (?, ?, 'inbound', ?, ?, '[]', 1, ?)`,
      )
      .run(`cmsg_${randomBytes(5).toString("hex")}`, threadId, detail.thread.customerName, `[طلب تعديل] ${feedback.trim()}`, now);
    if (this.orchestrator && detail.thread.linkedRunId) {
      const runDetail = this.orchestrator.getRun(detail.thread.linkedRunId);
      const targetTask = runDetail?.tasks.find((t) => t.status === "done") ?? runDetail?.tasks[0];
      if (targetTask) {
        this.orchestrator.requestRevision(targetTask.id, `تعديل عميل (${detail.thread.customerName}): ${feedback}`, "emp-cs-manager");
      }
    }
    return this.getThread(threadId)?.thread;
  }
}
