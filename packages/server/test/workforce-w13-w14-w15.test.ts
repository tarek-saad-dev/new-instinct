import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { AssetVault } from "../src/web/asset-vault.js";
import { WorkforceRegistry } from "../src/web/workforce-registry.js";
import { WorkforceComms } from "../src/web/workforce-comms.js";
import { WorkforceOrchestrator } from "../src/web/workforce-orchestrator.js";
import { WorkforceAgentRunner, type WorkforceModelCaller } from "../src/web/workforce-agent-runner.js";
import { buildCollaborationTools, MAX_COLLAB_HOPS } from "../src/web/workforce-collab-tools.js";
import { createIndependentQaReviewer } from "../src/web/workforce-qa-reviewer.js";

describe("Workforce W13 (Collab Tools) + W14 (Independent AI Quality Review)", () => {
  let tmpDir: string;
  let store: DurableStore;
  let assetVault: AssetVault;
  let registry: WorkforceRegistry;
  let comms: WorkforceComms;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-wf-w13-"));
    store = new DurableStore(new StateDir(tmpDir));
    assetVault = new AssetVault(store, tmpDir);
    registry = new WorkforceRegistry(store);
    comms = new WorkforceComms(store, registry);
  });

  afterEach(() => {
    store?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("W13: enforces max_hops=3 on employee_ask and logs real inter-employee comms with asset refs", async () => {
    const tools = buildCollaborationTools({ comms, registry });
    const askTool = tools.find((t) => t.name === "employee_ask")!;
    const writer = registry.getEmployee("emp-content-writer")!;
    const orch = new WorkforceOrchestrator({ store, registry, assetVault });
    const planned = orch.planObjective({ ownerObjective: "Collab test", businessId: "biz-1", projectId: "proj-1" });
    const task = planned.tasks[0];
    const ctx = { task, employee: writer, assetVault, savedAssetIds: new Set<string>(), fetchImpl: fetch };

    for (let i = 1; i <= MAX_COLLAB_HOPS; i++) {
      const r = await askTool.execute({ targetEmployeeId: "emp-research-seo", question: `Question #${i} about competitor pricing` }, ctx);
      expect(r.ok).toBe(true);
    }
    // 4th hop must be blocked!
    const blocked = await askTool.execute({ targetEmployeeId: "emp-research-seo", question: "Question #4 exceeding hop limit" }, ctx);
    expect(blocked.ok).toBe(false);
    expect(blocked.output).toContain("hop limit reached");

    const inbox = comms.listMessages({ toEmployeeId: "emp-research-seo" });
    expect(inbox.length).toBeGreaterThanOrEqual(3);
  });

  it("W14: independent AI QA reads actual AssetVault file content, rejects empty/weak drafts, and approves revised deliverables", async () => {
    let workerTurn = 0;
    let qaTurn = 0;

    const workerModel: WorkforceModelCaller = async () => {
      workerTurn++;
      if (workerTurn === 1) {
        // First draft is thin -> QA should request revision
        return {
          text: JSON.stringify({
            action: "finish",
            summary: "Initial draft saved.",
            artifacts: [
              {
                name: "campaign_copy.md",
                content: "# Draft Copy\n\nShort initial draft without CTA or specific competitor differentiation.",
              },
            ],
          }),
          providerUsed: "ai",
          modelUsed: "gemini-2.5-flash",
          executionLayer: "drvo_providers_api",
          durationMs: 250,
        };
      }
      // Revised draft addresses QA feedback
      return {
        text: JSON.stringify({
          action: "finish",
          summary: "Revised campaign copy with 5 hooks, competitor differentiation, and explicit CTA.",
          artifacts: [
            {
              name: "campaign_copy.md",
              content: "# Campaign Copy V2\n\n## Hook 1-5 + Clear CTA\nFull tailored Arabic/English copy addressing all QA feedback.",
            },
          ],
        }),
        providerUsed: "ai",
        modelUsed: "gemini-2.5-flash",
        executionLayer: "drvo_providers_api",
        durationMs: 280,
      };
    };

    const qaModel: WorkforceModelCaller = async (req) => {
      qaTurn++;
      // Verify QA actually received the file contents from AssetVault!
      expect(req.prompt).toContain("Actual Saved Deliverable Contents");
      if (qaTurn === 1) {
        expect(req.prompt).toContain("Short initial draft");
        return {
          text: JSON.stringify({
            verdict: "revision_required",
            score: 48,
            feedback: "Missing explicit CTA and competitor differentiation.",
            missingCriteria: ["CTA", "Competitor differentiation"],
          }),
          providerUsed: "ai",
          modelUsed: "gemini-2.5-flash",
          executionLayer: "drvo_providers_api",
          durationMs: 200,
        };
      }
      expect(req.prompt).toContain("Campaign Copy V2");
      return {
        text: JSON.stringify({
          verdict: "approved",
          score: 94,
          feedback: "All acceptance criteria satisfied after revision.",
          missingCriteria: [],
        }),
        providerUsed: "ai",
        modelUsed: "gemini-2.5-flash",
        executionLayer: "drvo_providers_api",
        durationMs: 210,
      };
    };

    const runner = new WorkforceAgentRunner({
      callModel: workerModel,
      assetVault,
      extraTools: buildCollaborationTools({ comms, registry }),
    });
    const reviewer = createIndependentQaReviewer({ assetVault, callModel: qaModel });

    const orch = new WorkforceOrchestrator({
      store,
      registry,
      assetVault,
      executeWorker: (task, emp, ctx) => runner.execute(task, emp, ctx),
      executeReview: (task, rev, out) => reviewer(task, rev, out),
    });

    const planned = orch.planObjective({
      ownerObjective: "Write high-converting campaign copy",
      businessId: "cut-marketing",
      projectId: "proj-qa",
      customTasks: [
        {
          key: "copy",
          title: "Campaign Copy",
          departmentId: "marketing",
          preferredEmployeeId: "emp-content-writer",
          requiredCapabilities: ["write", "storage"],
          preferredSkills: ["copywriting"],
          requestedOutcome: "Write campaign copy with CTA and differentiation.",
          expectedDeliverables: ["campaign_copy.md"],
          acceptanceCriteria: ["Includes CTA", "Includes competitor differentiation"],
          dependsOnKeys: [],
          budgetUsd: 1.0,
          reviewRequired: true,
        },
      ],
    });

    const res = await orch.executeRun(planned.run.id);
    expect(res.run.status).toBe("completed");
    expect(res.tasks[0].revisionCount).toBe(1);
    expect(res.tasks[0].reviewStatus).toBe("approved");
    expect(res.tasks[0].reviewFeedback).toContain("[94/100]");
    expect(workerTurn).toBe(2);
    expect(qaTurn).toBe(2);
  });
});
