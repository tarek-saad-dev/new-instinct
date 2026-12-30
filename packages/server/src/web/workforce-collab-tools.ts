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
import type { EmployeeToolDefinition } from "./workforce-agent-runner.js";
import type { WorkforceComms } from "./workforce-comms.js";
import type { WorkforceRegistry } from "./workforce-registry.js";

export const MAX_COLLAB_HOPS = 3;

export interface CollabToolsDeps {
  comms: WorkforceComms;
  registry: WorkforceRegistry;
}

export function buildCollaborationTools(deps: CollabToolsDeps): EmployeeToolDefinition[] {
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
          assetIds: strArr(args.assetIds),
        });
        if (!res.sent) return { ok: false, output: `Message blocked by anti-chatter guard: ${res.suppressedReason}` };
        return {
          ok: true,
          output: `Sent question to ${target.displayNameAr} (${targetId}) [msgId=${res.message?.id}, hop=${hop.count}/${MAX_COLLAB_HOPS}].`,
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
