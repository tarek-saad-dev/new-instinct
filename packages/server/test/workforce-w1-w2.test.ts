import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { AssetVault } from "../src/web/asset-vault.js";
import { WorkforceRegistry } from "../src/web/workforce-registry.js";
import {
  MAX_DELEGATION_DEPTH,
  WorkforceOrchestrator,
  hasDependencyCycle,
} from "../src/web/workforce-orchestrator.js";

const dirs: string[] = [];
const stores: DurableStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setupWorkforce() {
  const dir = mkdtempSync(join(tmpdir(), "wf-w1-w2-"));
  dirs.push(dir);
  const state = new StateDir(dir);
  state.ensure();
  const durable = new DurableStore(state);
  stores.push(durable);
  const assetVault = new AssetVault(durable, dir);
  const registry = new WorkforceRegistry(durable);
  return { dir, state, durable, assetVault, registry };
}

describe("Instinct AI Workforce — W1 Registry & W2 Executive Director Orchestrator", () => {
  it("seeds the editable 16-role organization across 5 departments & enforces permission attenuation", () => {
    const { registry } = setupWorkforce();
    const emps = registry.listEmployees();
    const depts = registry.listDepartments();
    expect(emps).toHaveLength(16);
    expect(depts).toHaveLength(5);
    expect(registry.listTemplates().length).toBeGreaterThanOrEqual(16);

    // Custom company-specific employee from template
    const custom = registry.createEmployee({
      templateId: "tpl-content-writer",
      displayName: "CUT Copywriter",
      displayNameAr: "كاتب محتوى CUT",
      businessIds: ["cut-marketing"],
      budgetUsd: 3.5,
    });
    expect(custom.businessIds).toEqual(["cut-marketing"]);
    expect(registry.listEmployees({ businessId: "cut-marketing" }).some((e) => e.id === custom.id)).toBe(true);
    expect(registry.listEmployees({ businessId: "other-biz" }).some((e) => e.id === custom.id)).toBe(false);

    // Permission attenuation: Customer Service Agent cannot delegate 'devops' or 'code'
    const att = registry.attenuateDelegatedPermissions("emp-cs-agent", ["customer_triage", "devops", "code"], ["bash"]);
    expect(att.allowedCapabilities).toEqual(["customer_triage"]);
    expect(att.deniedCapabilities).toEqual(["devops", "code"]);
    expect(att.deniedTools).toEqual(["bash"]);
  });

  it("blocks delegation cycles, bounded depth violations, and unauthorized permission delegation", () => {
    expect(
      hasDependencyCycle([
        { id: "a", dependencies: ["b"] },
        { id: "b", dependencies: ["a"] },
      ]),
    ).toBe(true);
    expect(
      hasDependencyCycle([
        { id: "a", dependencies: [] },
        { id: "b", dependencies: ["a"] },
      ]),
    ).toBe(false);

    const { durable, registry, assetVault } = setupWorkforce();
    const orch = new WorkforceOrchestrator({ store: durable, registry, assetVault });
    const planned = orch.planObjective({
      ownerObjective: "أعد دراسة منافسين و5 أفكار إعلانية",
      businessId: "cut",
      projectId: "cut-launch",
    });
    const rootTask = planned.tasks[0]!;

    // Depth 1 -> 2 -> 3 succeeds, depth 4 blocked
    const d2 = orch.delegateSubtask({
      parentTaskId: rootTask.id,
      delegatedByEmployeeId: "emp-exec-director",
      assignedEmployeeId: "emp-content-writer",
      title: "Depth 2 subtask",
      requestedOutcome: "Draft hooks",
      expectedDeliverables: ["hooks.md"],
      acceptanceCriteria: ["3 hooks"],
      requestedCapabilities: ["write"],
    });
    const d3 = orch.delegateSubtask({
      parentTaskId: d2.id,
      delegatedByEmployeeId: "emp-exec-director",
      assignedEmployeeId: "emp-content-writer",
      title: "Depth 3 subtask",
      requestedOutcome: "Polish hooks",
      expectedDeliverables: ["hooks_v2.md"],
      acceptanceCriteria: ["polished"],
      requestedCapabilities: ["write"],
    });
    expect(d3.delegationDepth).toBe(MAX_DELEGATION_DEPTH);
    expect(() =>
      orch.delegateSubtask({
        parentTaskId: d3.id,
        delegatedByEmployeeId: "emp-exec-director",
        assignedEmployeeId: "emp-content-writer",
        title: "Depth 4 should fail",
        requestedOutcome: "Overflow",
        expectedDeliverables: ["x.md"],
        acceptanceCriteria: ["x"],
        requestedCapabilities: ["write"],
      }),
    ).toThrow(/depth limit/i);

    // Permission attenuation violation: Content Writer cannot delegate 'devops'
    expect(() =>
      orch.delegateSubtask({
        parentTaskId: rootTask.id,
        delegatedByEmployeeId: "emp-content-writer",
        assignedEmployeeId: "emp-devops-engineer",
        title: "Unauthorized delegation",
        requestedOutcome: "Deploy",
        expectedDeliverables: ["deploy.md"],
        acceptanceCriteria: ["ok"],
        requestedCapabilities: ["devops"],
      }),
    ).toThrow(/Permission attenuation violation/i);
  });

  it("executes CUT Marketing Advanced Cut launch campaign end-to-end: concurrent tasks, handoffs, QA revision, simulated failure recovery, honest connector blocker & restart persistence", async () => {
    const { state, durable, assetVault, registry } = setupWorkforce();
    const events: string[] = [];
    let simulatedFailureCount = 0;
    let qaRejectedOnce = false;

    const orch = new WorkforceOrchestrator({
      store: durable,
      registry,
      assetVault,
      onEvent: (ev) => events.push(`${ev.type}:${ev.fromEmployeeId}->${ev.toEmployeeId ?? "*"}`),
      executeWorker: async (task, employee, ctx) => {
        // Simulate a transient worker failure on the first attempt of competitor research -> triggers recovery!
        if (task.title.includes("دراسة المنافسين") && simulatedFailureCount === 0) {
          simulatedFailureCount += 1;
          throw new Error("simulated_transient_worker_crash");
        }
        // Voiceover honestly reports ElevenLabs unavailable (NEVER fabricates fake audio!)
        if (task.title.includes("التعليق الصوتي")) {
          return {
            ok: false,
            blocked: true,
            unavailableConnector: "ElevenLabs (NEEDS_CONFIGURATION)",
            blockerReason: "ELEVENLABS_API_KEY غير مضاف — تم حفظ نص التعليق الصوتي بدون اختلاق ملف صوتي.",
            summary: "تم تجهيز سكريبت التعليق الصوتي؛ الموصل الصوتي ElevenLabs غير مُعد.",
            artifacts: [
              {
                name: "voiceover_script.md",
                content: "# سكريبت التعليق الصوتي — Advanced Cut\nنبرة واثقة وسريعة (25 ثانية).",
                mimeType: "text/markdown",
                assetClass: "document",
              },
            ],
            resourceUsed: "gemini-2.5-flash",
          };
        }
        const fileName = task.expectedDeliverables[0] || `${task.id}.md`;
        const isSvg = fileName.endsWith(".svg");
        return {
          ok: true,
          summary: `تم تنفيذ ${task.title} بواسطة ${employee.displayNameAr}${ctx.revisionFeedback ? " (بعد المراجعة)" : ""}`,
          artifacts: [
            {
              name: fileName,
              content: isSvg
                ? `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080"><rect width="1080" height="1080" fill="#111"/><text x="540" y="540" fill="#f59e0b" text-anchor="middle">Advanced Cut</text></svg>`
                : `# ${task.title}\n\nمدخلات سابقة: ${ctx.upstreamSummaries.length}\nملاحظات التعديل: ${ctx.revisionFeedback || "لا يوجد"}\n`,
              mimeType: isSvg ? "image/svg+xml" : "text/markdown",
              assetClass: isSvg ? "image" : "document",
            },
          ],
          resourceUsed: "gemini-2.5-flash",
          costUsd: 0.002,
        };
      },
      executeReview: async (task, _reviewer, output) => {
        // Trigger one real QA revision cycle on 5 Ad Concepts!
        if (task.title.includes("5 أفكار") && !qaRejectedOnce) {
          qaRejectedOnce = true;
          return {
            approved: false,
            feedback: "أضف CTA واضح باللهجة المصرية لكل فكرة إعلانية.",
            missingCriteria: ["CTA باللهجة المصرية"],
          };
        }
        return {
          approved: (output.assetIds?.length ?? 0) > 0,
          feedback: "تم التحقق من الملف المحفوظ في AssetVault واعتماده.",
        };
      },
    });

    const objective =
      "جهز حملة إطلاق لخدمة Advanced Cut تشمل دراسة المنافسين و5 أفكار إعلانية و3 سكريبتات Reels وتصميم إعلاني وتعليق صوتي وخطة نشر، واحفظ النتائج داخل المشروع على Google Drive";

    const planned = orch.planObjective({
      ownerObjective: objective,
      businessId: "cut-marketing",
      projectId: "proj-advanced-cut-test",
      budgetUsd: 4.0,
      maxConcurrentWorkers: 3,
    });
    expect(planned.tasks.length).toBe(6);

    const result = await orch.executeRun(planned.run.id);
    // 5 tasks completed with verified deliverables + 1 voiceover honestly blocked on ElevenLabs -> partial_success!
    expect(result.run.status).toBe("partial_success");
    expect(result.tasks.filter((t) => t.status === "done")).toHaveLength(5);
    expect(result.tasks.filter((t) => t.status === "blocked")).toHaveLength(1);
    expect(result.handoffs.length).toBeGreaterThanOrEqual(4);

    // Verify simulated failure recovery happened
    const researchTask = result.tasks.find((t) => t.title.includes("دراسة المنافسين"))!;
    expect(researchTask.recoveryCount).toBe(1);
    expect(researchTask.status).toBe("done");

    // Verify QA revision cycle happened
    const adTask = result.tasks.find((t) => t.title.includes("5 أفكار"))!;
    expect(adTask.revisionCount).toBe(1);
    expect(adTask.status).toBe("done");

    // Verify honest connector blocker (no fake audio)
    const voTask = result.tasks.find((t) => t.title.includes("التعليق الصوتي"))!;
    expect(voTask.status).toBe("blocked");
    expect(voTask.unavailableConnector).toContain("ElevenLabs");

    // Verify real deliverables persisted in AssetVault
    const savedAssets = assetVault.listAssets({ businessId: "cut-marketing", projectId: "proj-advanced-cut-test" });
    expect(savedAssets.length).toBeGreaterThanOrEqual(6);

    // Verify consolidated executive report includes blockers and counts
    expect(result.run.consolidatedReport).toContain("التقرير التنفيذي المجمع");
    expect(result.run.consolidatedReport).toContain("ElevenLabs");
    expect(events.some((e) => e.startsWith("handoff:"))).toBe(true);
    expect(events.some((e) => e.startsWith("review_request:"))).toBe(true);
    expect(events.some((e) => e.startsWith("feedback:"))).toBe(true);
    expect(events.some((e) => e.startsWith("escalation:"))).toBe(true);

    // Verify restart durability: open a fresh WorkforceOrchestrator on the SAME SQLite DB
    const orchAfterRestart = new WorkforceOrchestrator({ store: durable, registry: new WorkforceRegistry(durable), assetVault });
    const reloaded = orchAfterRestart.getRun(planned.run.id);
    expect(reloaded?.run.status).toBe("partial_success");
    expect(reloaded?.tasks).toHaveLength(6);
    expect(reloaded?.handoffs.length).toBe(result.handoffs.length);
  });
});
