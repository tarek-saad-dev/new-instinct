import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { AssetVault } from "../src/web/asset-vault.js";
import { ScopedMemoryStore } from "../src/web/scoped-memory.js";
import { WorkforceRegistry } from "../src/web/workforce-registry.js";
import { WorkforceOrchestrator } from "../src/web/workforce-orchestrator.js";
import { WorkforceAgentRunner, selectThinkingTier, type WorkforceModelCaller } from "../src/web/workforce-agent-runner.js";
import { planObjectiveWithAI } from "../src/web/workforce-planner.js";
import { CapabilityRouter } from "../src/web/capability-router.js";

describe("Workforce W10 (Real Employee Intelligence) + W11 (Dynamic AI DAG Planner)", () => {
  let tmpDir: string;
  let store: DurableStore;
  let assetVault: AssetVault;
  let scopedMemory: ScopedMemoryStore;
  let registry: WorkforceRegistry;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-wf-w10-"));
    store = new DurableStore(new StateDir(tmpDir));
    assetVault = new AssetVault(store, tmpDir);
    scopedMemory = new ScopedMemoryStore(store);
    registry = new WorkforceRegistry(store);
  });

  afterEach(() => {
    store?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("W10: runs real multi-step tool loop, saves deliverables, records provenance, and never mislabels template fallback", async () => {
    let callCount = 0;
    const mockModel: WorkforceModelCaller = async (req) => {
      callCount++;
      if (callCount === 1) {
        return {
          text: JSON.stringify({
            action: "tool",
            thought: "Save key positioning insight to scoped memory before writing deliverable",
            tool: "memory_write",
            args: { key: "positioning_angle", value: "Precision grooming + 3-week retention guarantee" },
          }),
          providerUsed: "ai",
          modelUsed: "gemini-2.5-flash",
          executionLayer: "drvo_providers_api",
          durationMs: 420,
          costUsd: 0,
        };
      }
      if (callCount === 2) {
        return {
          text: JSON.stringify({
            action: "tool",
            thought: "Persist the final tailored deliverable to AssetVault",
            tool: "asset_save",
            args: {
              name: "tailored_strategy.md",
              content: "# Tailored Strategy\n\n## Competitive Differentiation\n- Angle 1: Precision styling\n- Angle 2: Verified retention\n- Angle 3: Express booking workflow\n",
              mimeType: "text/markdown",
            },
          }),
          providerUsed: "ai",
          modelUsed: "gemini-2.5-flash",
          executionLayer: "drvo_providers_api",
          durationMs: 510,
          costUsd: 0,
        };
      }
      return {
        text: JSON.stringify({
          action: "finish",
          summary: "Completed tailored strategy with scoped memory update and saved deliverable.",
          artifacts: [],
          blocked: false,
        }),
        providerUsed: "ai",
        modelUsed: "gemini-2.5-flash",
        executionLayer: "drvo_providers_api",
        durationMs: 310,
        costUsd: 0,
      };
    };

    const runner = new WorkforceAgentRunner({
      callModel: mockModel,
      assetVault,
      scopedMemory,
      maxModelCalls: 5,
      maxToolCalls: 6,
    });

    const orch = new WorkforceOrchestrator({
      store,
      registry,
      assetVault,
      executeWorker: (task, emp, ctx) => runner.execute(task, emp, ctx),
    });

    const planned = orch.planObjective({
      ownerObjective: "Prepare competitor research for Advanced Cut",
      businessId: "cut-marketing",
      projectId: "proj-cut",
      customTasks: [
        {
          key: "strategy_task",
          title: "Strategic Positioning Brief",
          departmentId: "marketing",
          preferredEmployeeId: "emp-research-seo",
          requiredCapabilities: ["research", "write", "storage"],
          preferredSkills: ["market_analysis"],
          requestedOutcome: "Build a custom positioning brief.",
          expectedDeliverables: ["tailored_strategy.md"],
          acceptanceCriteria: ["Saved in AssetVault with 3+ angles"],
          dependsOnKeys: [],
          budgetUsd: 1.0,
          reviewRequired: true,
          thinkingTier: "smart",
        },
      ],
    });

    const res = await orch.executeRun(planned.run.id);
    expect(res.run.status).toBe("completed");
    expect(res.tasks).toHaveLength(1);
    const t = res.tasks[0];
    expect(t.executionClassification).toBe("REAL_AI_EXECUTION");
    expect(t.providerUsed).toBe("ai");
    expect(t.modelUsed).toBe("gemini-2.5-flash");
    expect(t.modelCalls).toBe(3);
    expect(t.toolCalls).toBe(2);
    expect(t.toolEvidence.map((e) => e.tool)).toEqual(["memory_write", "asset_save"]);
    expect(t.outputAssetIds.length).toBe(1);

    // Verify scoped memory was actually persisted
    const mems = scopedMemory.listAuthorizedContext({ businessId: "cut-marketing", projectId: "proj-cut" });
    expect(mems.some((m) => m.memKey === "positioning_angle")).toBe(true);

    // Verify fallback orchestrator without executeWorker honestly labels TEMPLATE_OUTPUT
    const fallbackOrch = new WorkforceOrchestrator({ store, registry, assetVault });
    const fbPlan = fallbackOrch.planObjective({
      ownerObjective: "Quick test fallback",
      businessId: "cut-marketing",
      projectId: "proj-cut",
    });
    const fbRes = await fallbackOrch.executeRun(fbPlan.run.id);
    expect(fbRes.tasks[0].executionClassification).toBe("TEMPLATE_OUTPUT");
  });

  it("W10: honestly blocks when ElevenLabs is unavailable while still writing AI voiceover script", async () => {
    const capRouter = new CapabilityRouter();
    const audit = capRouter.auditAll({ env: {}, hubModelCount: 5, hubModelNames: ["gemini"], googleDriveConnected: true });

    const mockModel: WorkforceModelCaller = async () => ({
      text: JSON.stringify({
        action: "finish",
        summary: "Wrote complete voiceover script; audio synthesis blocked because ElevenLabs is unconfigured.",
        artifacts: [
          {
            name: "voiceover_script.md",
            content: "# Voiceover Script (25s)\n\n[0-3s Hook] Tired of haircuts that lose shape in 3 days?\n[3-20s Body] Advanced Cut engineers every fade to grow out cleanly.\n[20-25s CTA] Book your seat today.\n",
          },
        ],
        blocked: true,
        unavailableConnector: "ElevenLabs (NEEDS_CONFIGURATION)",
        blockerReason: "ElevenLabs API key not configured — script delivered without fabricating audio.",
      }),
      providerUsed: "ai",
      modelUsed: "gemini-2.5-flash",
      executionLayer: "drvo_providers_api",
      durationMs: 300,
    });

    const runner = new WorkforceAgentRunner({
      callModel: mockModel,
      assetVault,
      scopedMemory,
      getCapabilityAudit: () => audit,
    });

    const orch = new WorkforceOrchestrator({
      store,
      registry,
      assetVault,
      executeWorker: (task, emp, ctx) => runner.execute(task, emp, ctx),
    });

    const planned = orch.planObjective({
      ownerObjective: "Produce Arabic voiceover for Advanced Cut reel",
      businessId: "cut-marketing",
      projectId: "proj-vo",
      customTasks: [
        {
          key: "vo",
          title: "إنتاج التعليق الصوتي (Voiceover)",
          departmentId: "marketing",
          preferredEmployeeId: "emp-video-producer",
          requiredCapabilities: ["audio", "storage"],
          preferredSkills: ["voiceover"],
          requestedOutcome: "Produce voiceover script and audio via ElevenLabs if available.",
          expectedDeliverables: ["voiceover_script.md"],
          acceptanceCriteria: ["Script saved; never fabricate audio"],
          dependsOnKeys: [],
          budgetUsd: 1.0,
          reviewRequired: true,
        },
      ],
    });

    const res = await orch.executeRun(planned.run.id);
    expect(res.run.status).toBe("blocked");
    expect(res.tasks[0].status).toBe("blocked");
    expect(res.tasks[0].executionClassification).toBe("BLOCKED");
    expect(res.tasks[0].unavailableConnector).toContain("ElevenLabs");
    expect(res.tasks[0].outputAssetIds.length).toBe(1);
  });

  it("W11: dynamically plans unseen objectives into materially different validated DAGs & invalidates downstream tasks", async () => {
    const dynamicPlannerCaller: WorkforceModelCaller = async (req) => {
      if (req.prompt.includes("SaaS billing")) {
        return {
          text: JSON.stringify({
            strategySummary: "Audit SaaS billing architecture and deliver migration plan",
            estimatedDurationSec: 90,
            approvalGates: ["Tech Director sign-off"],
            workBreakdown: [
              {
                key: "billing_audit",
                title: "Audit Current SaaS Billing Flows",
                departmentId: "engineering",
                preferredEmployeeId: "emp-tech-director",
                requiredCapabilities: ["plan", "storage"],
                preferredSkills: ["architecture"],
                requestedOutcome: "Identify billing edge cases and proration gaps.",
                expectedDeliverables: ["billing_audit.md"],
                acceptanceCriteria: ["Covers proration, webhooks, retries"],
                dependsOnKeys: [],
                budgetShare: 0.4,
                thinkingTier: "deep",
              },
              {
                key: "webhook_tests",
                title: "Design Automated Billing Webhook Test Suite",
                departmentId: "engineering",
                preferredEmployeeId: "emp-qa-engineer",
                requiredCapabilities: ["test", "storage"],
                preferredSkills: ["testing"],
                requestedOutcome: "Write test cases for failed renewals and upgrades.",
                expectedDeliverables: ["billing_tests.md"],
                acceptanceCriteria: ["At least 5 webhook scenarios"],
                dependsOnKeys: ["billing_audit"],
                budgetShare: 0.6,
                thinkingTier: "smart",
              },
            ],
          }),
          providerUsed: "ai",
          modelUsed: "gemini-2.5-flash",
          executionLayer: "drvo_providers_api",
          durationMs: 600,
        };
      }
      return {
        text: JSON.stringify({
          strategySummary: "Launch luxury home furniture seasonal catalog",
          estimatedDurationSec: 110,
          approvalGates: ["Owner review before publishing"],
          workBreakdown: [
            {
              key: "interior_trends",
              title: "Research 2026 Luxury Interior Design Trends",
              departmentId: "marketing",
              preferredEmployeeId: "emp-research-seo",
              requiredCapabilities: ["research", "write", "storage"],
              preferredSkills: ["market_analysis"],
              requestedOutcome: "Analyze luxury sofa & dining room trends in Egypt.",
              expectedDeliverables: ["interior_trends.md"],
              acceptanceCriteria: ["3+ verified trend directions"],
              dependsOnKeys: [],
              budgetShare: 0.5,
              thinkingTier: "smart",
            },
            {
              key: "catalog_copy",
              title: "Write Elegant Home Catalog Copy & Landing Page",
              departmentId: "marketing",
              preferredEmployeeId: "emp-content-writer",
              requiredCapabilities: ["write", "storage"],
              preferredSkills: ["copywriting"],
              requestedOutcome: "Draft luxury catalog copy and showroom CTA.",
              expectedDeliverables: ["catalog_copy.md"],
              acceptanceCriteria: ["Arabic luxury tone + clear CTA"],
              dependsOnKeys: ["interior_trends"],
              budgetShare: 0.5,
              thinkingTier: "smart",
            },
          ],
        }),
        providerUsed: "ai",
        modelUsed: "gemini-2.5-flash",
        executionLayer: "drvo_providers_api",
        durationMs: 550,
      };
    };

    const planA = await planObjectiveWithAI({
      ownerObjective: "Refactor our SaaS billing webhook handling and add proration tests",
      businessId: "drvo-tech",
      projectId: "proj-billing",
      budgetUsd: 4.0,
      registry,
      scopedMemory,
      callModel: dynamicPlannerCaller,
    });
    const planB = await planObjectiveWithAI({
      ownerObjective: "Prepare seasonal luxury catalog for Elegant Home showroom",
      businessId: "elegant-home",
      projectId: "proj-catalog",
      budgetUsd: 4.0,
      registry,
      scopedMemory,
      callModel: dynamicPlannerCaller,
    });

    expect(planA.planProvenance).toBe("REAL_AI_EXECUTION");
    expect(planB.planProvenance).toBe("REAL_AI_EXECUTION");
    expect(planA.specs.map((s) => s.departmentId)).toEqual(["engineering", "engineering"]);
    expect(planB.specs.map((s) => s.departmentId)).toEqual(["marketing", "marketing"]);
    expect(planA.specs[0].title).not.toBe(planB.specs[0].title);

    // Test planObjectiveAsync + dependency invalidation
    const orch = new WorkforceOrchestrator({
      store,
      registry,
      assetVault,
      executePlan: async (inp) => {
        const p = await planObjectiveWithAI({ ...inp, registry, scopedMemory, callModel: dynamicPlannerCaller });
        return { specs: p.specs, planProvenance: p.planProvenance, plannerModel: p.plannerModel };
      },
    });
    const planned = await orch.planObjectiveAsync({
      ownerObjective: "Refactor our SaaS billing webhook handling",
      businessId: "drvo-tech",
      projectId: "proj-billing",
    });
    expect(planned.run.planProvenance).toBe("REAL_AI_EXECUTION");
    expect(planned.tasks).toHaveLength(2);
    expect(selectThinkingTier(planned.tasks[0], registry.getEmployee("emp-tech-director")!)).toBe("deep");

    const doneRun = await orch.executeRun(planned.run.id);
    expect(doneRun.tasks.every((t) => t.status === "done")).toBe(true);

    // Revising upstream task invalidates downstream dependent task
    const invalidated = orch.invalidateDownstreamTasks(doneRun.tasks[0].id, "Updated billing schema");
    expect(invalidated).toHaveLength(1);
    expect(invalidated[0].id).toBe(doneRun.tasks[1].id);
    expect(invalidated[0].status).toBe("revision_requested");
  });
});
