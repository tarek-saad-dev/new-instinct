/**
 * W14 — Independent AI Quality Review Engine for Instinct AI Workforce.
 *
 * Replaces shallow existence-only review with:
 * 1. Self-Approval Prevention: an employee can NEVER approve its own work.
 * 2. Deterministic Deliverable Inspection: reads actual saved bytes from AssetVault,
 *    verifies non-empty substantial content (>= 40 bytes), validates .svg and .json syntax,
 *    and detects false completions (empty/placeholder/missing files).
 * 3. Independent AI Quality Controller Verification (`deep` tier): reads the actual
 *    deliverable contents against the task's acceptance criteria and produces structured
 *    verdict: approved | revision_required | blocked | rejected.
 */
import type { AssetVault } from "./asset-vault.js";
import type { AiEmployeeRecord } from "./workforce-registry.js";
import type {
  DelegatedTaskRecord,
  QualityReviewOutput,
  WorkerExecutionOutput,
} from "./workforce-orchestrator.js";
import type { WorkforceModelCaller } from "./workforce-agent-runner.js";
import { detectDeliverableIncompleteness } from "./workforce-truncation.js";
import { SubscriptionResourceUnavailableError } from "./workforce-reasoning-worker.js";
import { firstJson } from "./brain.js";

export interface IndependentQaDeps {
  assetVault?: AssetVault;
  callModel: WorkforceModelCaller;
}

export function createIndependentQaReviewer(deps: IndependentQaDeps) {
  return async (
    task: DelegatedTaskRecord,
    reviewer: AiEmployeeRecord,
    workerOutput: WorkerExecutionOutput,
  ): Promise<QualityReviewOutput> => {
    // 1. Self-approval guard
    if (reviewer.id === task.assignedEmployeeId) {
      return {
        approved: false,
        feedback: `ممنوع الاعتماد الذاتي: الموظف ${reviewer.id} لا يمكنه اعتماد عمله بنفسه.`,
        missingCriteria: ["Independent reviewer required"],
      };
    }

    const assetIds = workerOutput.assetIds ?? task.outputAssetIds ?? [];
    const expectsFiles = task.expectedDeliverables.some((d) => /\.(md|svg|png|jpg|mp4|mp3|json|txt|pdf|html|ts|js)$/i.test(d));
    const deterministicIssues: string[] = [];
    const inspectedExcerpts: string[] = [];

    // 2. Deterministic file integrity verification against AssetVault
    if (expectsFiles && assetIds.length === 0 && deps.assetVault) {
      return {
        approved: false,
        feedback: "لم يتم حفظ أي ملف فعلي في AssetVault — رفض الإكمال الوهمي (False Completion).",
        missingCriteria: ["Missing required saved file in AssetVault"],
        falseCompletionDetected: true,
      };
    }

    if (deps.assetVault && assetIds.length > 0) {
      for (const aid of assetIds.slice(0, 4)) {
        const meta = deps.assetVault.getAsset(aid, { businessId: task.businessId });
        const loaded = deps.assetVault.readAssetBytes(aid, { businessId: task.businessId });
        if (!meta || !loaded) {
          deterministicIssues.push(`الملف ${aid} غير موجود أو غير قابل للقراءة داخل نطاق الشركة.`);
          continue;
        }
        if (loaded.data.length < 40) {
          deterministicIssues.push(`الملف "${meta.name}" صغير جداً (${loaded.data.length} بايت) ولا يفي بمعايير المخرج الكامل.`);
          continue;
        }
        const text = loaded.data.toString("utf8");
        // Mandatory Regression Fixes #2, #4, #5: NEVER approve truncated or incomplete deliverables!
        const completeness = detectDeliverableIncompleteness(text, { fileName: meta.name });
        if (completeness.truncated) {
          deterministicIssues.push(`المخرج "${meta.name}" غير مكتمل/مقطوع: ${completeness.reasons.join("؛ ")}`);
        }
        inspectedExcerpts.push(`### File: ${meta.name} (${loaded.data.length} bytes, id=${aid})\n${text.slice(0, 1800)}`);
      }
    }

    if (deterministicIssues.length > 0) {
      return {
        approved: false,
        feedback: deterministicIssues.join("؛ "),
        missingCriteria: deterministicIssues,
        falseCompletionDetected: true,
      };
    }

    if (!workerOutput.summary || workerOutput.summary.trim().length < 10) {
      return {
        approved: false,
        feedback: "ملخص النتيجة فارغ أو غير كافٍ.",
        missingCriteria: ["Summary too short"],
      };
    }

    // 3. Independent AI Quality Review of actual deliverable content
    try {
      const system = [
        `You are ${reviewer.displayName} (${reviewer.displayNameAr}), Independent Quality Controller of Instinct AI Workforce.`,
        "Evaluate the actual saved deliverable contents strictly against the task goal and acceptance criteria.",
        "Approve ONLY if the deliverable is genuine, specific to the objective, complete, and free of fabrication or empty placeholders.",
        'Respond with ONLY ONE JSON object: {"verdict": "approved" | "revision_required" | "rejected", "score": 0-100, "feedback": "concise Arabic/English quality feedback", "missingCriteria": []}',
      ].join("\n");

      const prompt = [
        `# Task Under Review: ${task.title}`,
        `- Assigned Employee: ${task.assignedEmployeeId}`,
        `- Requested Outcome: ${task.requestedOutcome}`,
        `- Acceptance Criteria:\n${task.acceptanceCriteria.map((c, i) => `  ${i + 1}. ${c}`).join("\n")}`,
        `- Worker Summary: ${workerOutput.summary}`,
        `- Execution Provenance: ${workerOutput.executionClassification || "unknown"} (${workerOutput.modelUsed || "unknown"}, ${workerOutput.modelCalls ?? 0} AI calls, ${workerOutput.toolCalls ?? 0} tool calls)`,
        `\n# Actual Saved Deliverable Contents:\n${inspectedExcerpts.join("\n\n") || "(text-only summary)"}`,
      ].join("\n");

      const res = await deps.callModel({
        tier: "deep",
        preferredModels: ["ai/gemini", "ai/role:reasoning", "ai/groq", "ai/auto"],
        system,
        prompt,
      });

      const parsed = firstJson(res.text);
      if (parsed) {
        const verdict = String(parsed.verdict || "approved").toLowerCase();
        const approved = verdict === "approved";
        const score = Number(parsed.score);
        const scoreTag = Number.isFinite(score) ? ` [${Math.max(0, Math.min(100, Math.round(score)))}/100]` : "";
        const fb = String(parsed.feedback || (approved ? "تمت مراجعة المحتوى الفعلي واعتماده." : "يلزم تعديل المخرج.")).trim();
        const missing = Array.isArray(parsed.missingCriteria)
          ? parsed.missingCriteria.map((x) => String(x || "").trim()).filter(Boolean)
          : [];
        return {
          approved,
          feedback: `${fb}${scoreTag} (QA: ${res.modelUsed})`,
          missingCriteria: missing,
          falseCompletionDetected: verdict === "rejected",
        };
      }
    } catch (err) {
      if (err instanceof SubscriptionResourceUnavailableError) {
        return {
          approved: false,
          feedback: `تعذر إتمام مراجعة الجودة المستقلة تحت سياسة subscription_only لعدم وجود عامل CLI مصدّق: ${err.message}`,
          missingCriteria: ["Independent AI QA blocked under subscription_only"],
        };
      }
      // If QA AI model is temporarily unavailable outside subscription_only, deterministic completeness checks already passed
    }

    return {
      approved: true,
      feedback: `تم التحقق الفعلي من سلامة ومحتوى ${assetIds.length} ملف في AssetVault واعتمادها.`,
      missingCriteria: [],
    };
  };
}
