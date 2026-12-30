/**
 * W13 — Real Employee Collaboration Tools for Instinct AI Workforce.
 *
 * Exposes callable inter-employee collaboration tools inside WorkforceAgentRunner:
 * - employee_ask (with strict max_hops = 3 anti-chatter guard)
 * - employee_reply
 * - employee_handoff
 * - employee_request_review
 * - employee_report_blocker
 * - employee_escalate
 *
 * All messages are persisted in WorkforceComms with real taskId & assetIds references
 * and strict businessId/projectId scope isolation.
 */
import { randomBytes } from "node:crypto";
import type { DurableStore } from "./durable-store.js";
import type { EmployeeToolDefinition } from "./workforce-agent-runner.js";
import type { WorkforceComms } from "./workforce-comms.js";
import type { WorkforceRegistry } from "./workforce-registry.js";

export const MAX_COLLAB_HOPS = 3;

export interface CollabRequestRecord {
  id: string;
  runId: string;
  fromTaskId: string;
  fromEmployeeId: string;
  toEmployeeId: string;
  question: string;
  status: "suspended_waiting_reply" | "answered" | "timed_out";
  replyText: string;
  replyAssetIds: string[];
  evidenceSummary: string;
  createdAt: string;
  answeredAt: string | null;
}

export interface CollabToolsDeps {
  comms: WorkforceComms;
  registry: WorkforceRegistry;
  store?: DurableStore;
  /**
   * Optional live colleague resolver (W15.1F):
   * Suspends Employee A cleanly, invokes Employee B to retrieve real authorized info
   * with evidence, persists the reply, and resumes Employee A!
   */
  onAskColleague?: (req: {
    requestId: string;
    runId: string;
    fromTaskId: string;
    fromEmployeeId: string;
    toEmployeeId: string;
    businessId: string;
    projectId: string;
    question: string;
    assetIds: string[];
  }) => Promise<{ reply: string; assetIds?: string[]; evidence?: string } | undefined>;
}

export function ensureCollabRequestsTable(store: DurableStore): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS ai_collab_requests (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      from_task_id TEXT NOT NULL,
      from_employee_id TEXT NOT NULL,
      to_employee_id TEXT NOT NULL,
      question TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'suspended_waiting_reply',
      reply_text TEXT NOT NULL DEFAULT '',
      reply_asset_ids_json TEXT NOT NULL DEFAULT '[]',
      evidence_summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      answered_at TEXT
    );
  `);
}

export function listCollabRequests(store: DurableStore, runId?: string): CollabRequestRecord[] {
  ensureCollabRequestsTable(store);
  const rows = (
    runId
      ? store.db.prepare("SELECT * FROM ai_collab_requests WHERE run_id = ? ORDER BY created_at ASC").all(runId)
      : store.db.prepare("SELECT * FROM ai_collab_requests ORDER BY created_at DESC LIMIT 50").all()
  ) as Array<Record<string, any>>;
  return rows.map((r) => ({
    id: String(r.id),
    runId: String(r.run_id),
    fromTaskId: String(r.from_task_id),
    fromEmployeeId: String(r.from_employee_id),
    toEmployeeId: String(r.to_employee_id),
    question: String(r.question),
    status: String(r.status) as CollabRequestRecord["status"],
    replyText: String(r.reply_text || ""),
    replyAssetIds: (() => {
      try {
        return JSON.parse(String(r.reply_asset_ids_json || "[]")) as string[];
      } catch {
        return [];
      }
    })(),
    evidenceSummary: String(r.evidence_summary || ""),
    createdAt: String(r.created_at),
    answeredAt: r.answered_at ? String(r.answered_at) : null,
  }));
}

export function buildCollaborationTools(deps: CollabToolsDeps): EmployeeToolDefinition[] {
  if (deps.store) ensureCollabRequestsTable(deps.store);
  // Track per-task collaboration hops to guarantee bounded inter-employee chatter (<= MAX_COLLAB_HOPS)
  const taskHops = new Map<string, number>();

  const consumeHop = (taskId: string): { ok: boolean; count: number } => {
    const next = (taskHops.get(taskId) ?? 0) + 1;
    if (next > MAX_COLLAB_HOPS) return { ok: false, count: next - 1 };
    taskHops.set(taskId, next);
    return { ok: true, count: next };
  };

  const strArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 10) : [];

  return [
    {
      name: "employee_ask",
      description: `Ask a specific colleague a targeted question or request input (bounded to max_hops=${MAX_COLLAB_HOPS} per task).`,
      argsSchema: '{"targetEmployeeId": "emp-research-seo", "question": "What are the top 3 competitor angles?", "assetIds": []}',
      execute: async (args, ctx) => {
        const targetId = String(args.targetEmployeeId || "").trim();
        const question = String(args.question || "").trim();
        if (!targetId || !question) return { ok: false, output: "Both targetEmployeeId and question are required." };
        if (targetId === ctx.employee.id) return { ok: false, output: "Cannot ask yourself; choose a colleague." };
        const target = deps.registry.getEmployee(targetId);
        if (!target) return { ok: false, output: `Target employee "${targetId}" not found.` };

        const hop = consumeHop(ctx.task.id);
        if (!hop.ok) {
          return {
            ok: false,
            output: `Collaboration hop limit reached (${MAX_COLLAB_HOPS}/${MAX_COLLAB_HOPS}) for task ${ctx.task.id} — proceed with available context or escalate.`,
          };
        }

        const askAssetIds = strArr(args.assetIds);
        const res = deps.comms.postMessage({
          messageType: "question",
          fromEmployeeId: ctx.employee.id,
          toEmployeeId: targetId,
          departmentId: target.departmentId,
          projectId: ctx.task.projectId,
          businessId: ctx.task.businessId,
          runId: ctx.task.runId,
          taskId: ctx.task.id,
          body: `[Hop ${hop.count}/${MAX_COLLAB_HOPS}] ${question}`,
          assetIds: askAssetIds,
        });
        if (!res.sent) return { ok: false, output: `Message blocked by anti-chatter guard: ${res.suppressedReason}` };

        const reqId = `col_${randomBytes(5).toString("hex")}`;
        const createdAt = new Date().toISOString();
        if (deps.store) {
          deps.store.db
            .prepare(
              `INSERT INTO ai_collab_requests (
                id, run_id, from_task_id, from_employee_id, to_employee_id, question, status, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, 'suspended_waiting_reply', ?)`,
            )
            .run(reqId, ctx.task.runId, ctx.task.id, ctx.employee.id, targetId, question, createdAt);
        }

        // W15.1F: Genuine suspend -> colleague retrieval -> reply -> resume lifecycle
        if (deps.onAskColleague) {
          // Suspend Employee A cleanly while awaiting Employee B
          deps.registry.updateEmployee(ctx.employee.id, { status: "waiting" });
          try {
            const colleagueRes = await deps.onAskColleague({
              requestId: reqId,
              runId: ctx.task.runId,
              fromTaskId: ctx.task.id,
              fromEmployeeId: ctx.employee.id,
              toEmployeeId: targetId,
              businessId: ctx.task.businessId,
              projectId: ctx.task.projectId,
              question,
              assetIds: askAssetIds,
            });
            if (colleagueRes && colleagueRes.reply.trim()) {
              const replyAssets = colleagueRes.assetIds ?? [];
              const answeredAt = new Date().toISOString();
              const replyMsg = deps.comms.postMessage({
                messageType: "answer",
                fromEmployeeId: targetId,
                toEmployeeId: ctx.employee.id,
                departmentId: ctx.task.departmentId,
                projectId: ctx.task.projectId,
                businessId: ctx.task.businessId,
                runId: ctx.task.runId,
                taskId: ctx.task.id,
                body: `[Reply to ${reqId}] ${colleagueRes.reply}`,
                assetIds: replyAssets,
              });
              if (res.message?.id) deps.comms.markRead(res.message.id, targetId);
              if (deps.store) {
                deps.store.db
                  .prepare(
                    `UPDATE ai_collab_requests
                     SET status = 'answered', reply_text = ?, reply_asset_ids_json = ?, evidence_summary = ?, answered_at = ?
                     WHERE id = ?`,
                  )
                  .run(
                    colleagueRes.reply,
                    JSON.stringify(replyAssets),
                    colleagueRes.evidence || "",
                    answeredAt,
                    reqId,
                  );
              }
              return {
                ok: true,
                output: `Colleague ${target.displayNameAr} (${targetId}) replied [reqId=${reqId}, replyMsgId=${replyMsg.message?.id || "ok"}]:\n${colleagueRes.reply}${replyAssets.length ? `\nReferenced Assets: ${replyAssets.join(", ")}` : ""}${colleagueRes.evidence ? `\nEvidence: ${colleagueRes.evidence}` : ""}`,
              };
            }
          } finally {
            // Resume Employee A cleanly
            deps.registry.updateEmployee(ctx.employee.id, { status: "working" });
          }
        }

        return {
          ok: true,
          output: `Sent question to ${target.displayNameAr} (${targetId}) [reqId=${reqId}, msgId=${res.message?.id}, hop=${hop.count}/${MAX_COLLAB_HOPS}].`,
        };
      },
    },
    {
      name: "employee_reply",
      description: "Reply to a colleague's message and mark it read.",
      argsSchema: '{"toEmployeeId": "emp-content-writer", "messageId": "wfm_...", "reply": "Here are the verified angles...", "assetIds": []}',
      execute: async (args, ctx) => {
        const toId = String(args.toEmployeeId || "").trim();
        const reply = String(args.reply || "").trim();
        const msgId = String(args.messageId || "").trim();
        if (!toId || !reply) return { ok: false, output: "Both toEmployeeId and reply are required." };
        if (msgId) deps.comms.markRead(msgId, ctx.employee.id);
        const res = deps.comms.postMessage({
          messageType: "answer",
          fromEmployeeId: ctx.employee.id,
          toEmployeeId: toId,
          departmentId: ctx.task.departmentId,
          projectId: ctx.task.projectId,
          businessId: ctx.task.businessId,
          runId: ctx.task.runId,
          taskId: ctx.task.id,
          body: reply,
          assetIds: strArr(args.assetIds),
        });
        return res.sent
          ? { ok: true, output: `Replied to ${toId} [msgId=${res.message?.id}].` }
          : { ok: false, output: `Reply suppressed: ${res.suppressedReason}` };
      },
    },
    {
      name: "employee_handoff",
      description: "Hand off completed deliverables with exact AssetVault IDs to a downstream colleague.",
      argsSchema: '{"toEmployeeId": "emp-graphic-designer", "summary": "Ad concepts finalized", "assetIds": ["ast_..."]}',
      execute: async (args, ctx) => {
        const toId = String(args.toEmployeeId || "").trim();
        const summary = String(args.summary || "").trim();
        const assetIds = strArr(args.assetIds);
        if (!toId || !summary) return { ok: false, output: "toEmployeeId and summary are required." };
        const res = deps.comms.postMessage({
          messageType: "handoff",
          fromEmployeeId: ctx.employee.id,
          toEmployeeId: toId,
          departmentId: ctx.task.departmentId,
          projectId: ctx.task.projectId,
          businessId: ctx.task.businessId,
          runId: ctx.task.runId,
          taskId: ctx.task.id,
          body: summary,
          assetIds: assetIds.length ? assetIds : [...ctx.savedAssetIds],
        });
        return res.sent
          ? { ok: true, output: `Handoff logged to ${toId} with ${assetIds.length || ctx.savedAssetIds.size} asset(s).` }
          : { ok: false, output: `Handoff suppressed: ${res.suppressedReason}` };
      },
    },
    {
      name: "employee_request_review",
      description: "Submit saved deliverables for independent Quality Controller review.",
      argsSchema: '{"notes": "Ready for QA verification", "assetIds": ["ast_..."]}',
      execute: async (args, ctx) => {
        const notes = String(args.notes || "Ready for independent QA review.").trim();
        const assetIds = strArr(args.assetIds);
        const res = deps.comms.postMessage({
          messageType: "review_request",
          fromEmployeeId: ctx.employee.id,
          toEmployeeId: "emp-quality-controller",
          departmentId: "operations",
          projectId: ctx.task.projectId,
          businessId: ctx.task.businessId,
          runId: ctx.task.runId,
          taskId: ctx.task.id,
          body: notes,
          assetIds: assetIds.length ? assetIds : [...ctx.savedAssetIds],
        });
        return res.sent
          ? { ok: true, output: `Review request sent to Quality Controller [msgId=${res.message?.id}].` }
          : { ok: false, output: `Review request suppressed: ${res.suppressedReason}` };
      },
    },
    {
      name: "employee_report_blocker",
      description: "Report an honest technical or connector blocker to your manager without fabricating results.",
      argsSchema: '{"blockerReason": "ElevenLabs API key missing", "unavailableConnector": "ElevenLabs"}',
      execute: async (args, ctx) => {
        const reason = String(args.blockerReason || "").trim();
        const conn = String(args.unavailableConnector || "").trim();
        if (!reason) return { ok: false, output: "blockerReason is required." };
        const res = deps.comms.postMessage({
          messageType: "blocker",
          fromEmployeeId: ctx.employee.id,
          toEmployeeId: ctx.employee.managerId || "emp-exec-director",
          departmentId: ctx.task.departmentId,
          projectId: ctx.task.projectId,
          businessId: ctx.task.businessId,
          runId: ctx.task.runId,
          taskId: ctx.task.id,
          body: `${conn ? `[${conn}] ` : ""}${reason}`,
          assetIds: [...ctx.savedAssetIds],
        });
        return res.sent
          ? { ok: true, output: `Blocker reported honestly to ${ctx.employee.managerId || "emp-exec-director"}.` }
          : { ok: false, output: `Blocker message suppressed: ${res.suppressedReason}` };
      },
    },
    {
      name: "employee_escalate",
      description: "Escalate an approval gate or unresolved issue to the Executive Director or Owner.",
      argsSchema: '{"reason": "Requires owner approval before publishing externally", "toEmployeeId": "emp-exec-director"}',
      execute: async (args, ctx) => {
        const reason = String(args.reason || "").trim();
        const toId = String(args.toEmployeeId || "emp-exec-director").trim();
        if (!reason) return { ok: false, output: "reason is required." };
        const res = deps.comms.postMessage({
          messageType: "escalation",
          fromEmployeeId: ctx.employee.id,
          toEmployeeId: toId,
          departmentId: "executive",
          projectId: ctx.task.projectId,
          businessId: ctx.task.businessId,
          runId: ctx.task.runId,
          taskId: ctx.task.id,
          body: reason,
          assetIds: [...ctx.savedAssetIds],
        });
        return res.sent
          ? { ok: true, output: `Escalated to ${toId} [msgId=${res.message?.id}].` }
          : { ok: false, output: `Escalation suppressed: ${res.suppressedReason}` };
      },
    },
  ];
}
