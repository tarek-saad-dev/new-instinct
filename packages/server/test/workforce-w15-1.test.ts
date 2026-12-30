import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { AssetVault } from "../src/web/asset-vault.js";
import { ScopedMemoryStore } from "../src/web/scoped-memory.js";
import { WorkforceRegistry } from "../src/web/workforce-registry.js";
import { WorkforceComms } from "../src/web/workforce-comms.js";
import { WorkforceOrchestrator } from "../src/web/workforce-orchestrator.js";
import { WorkforceAgentRunner, type WorkforceModelCaller } from "../src/web/workforce-agent-runner.js";
import { buildCollaborationTools, listCollabRequests } from "../src/web/workforce-collab-tools.js";
import { createIndependentQaReviewer } from "../src/web/workforce-qa-reviewer.js";
import { planObjectiveWithAI } from "../src/web/workforce-planner.js";
import {
  AdaptiveAdmissionController,
  WorkforcePolicyStore,
  evaluateLayerEligibility,
  sanitizeEnvForPolicy,
} from "../src/web/workforce-policy.js";
import { NativeCliWorkerRuntime } from "../src/web/native-cli-runtime.js";
import { WorkforceReasoningWorker, SubscriptionResourceUnavailableError } from "../src/web/workforce-reasoning-worker.js";
import { detectDeliverableIncompleteness, formatAssetContentType } from "../src/web/workforce-truncation.js";

describe("Instinct W15.1 — Subscription-Only Policy, Native CLI Runtime, Truncation Recovery & Real Collab", () => {
  let tmpDir: string;
  let store: DurableStore;
  let assetVault: AssetVault;
  let scopedMemory: ScopedMemoryStore;
  let registry: WorkforceRegistry;
  let comms: WorkforceComms;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-w15-1-"));
    store = new DurableStore(new StateDir(tmpDir));
    assetVault = new AssetVault(store, tmpDir);
    scopedMemory = new ScopedMemoryStore(store);
    registry = new WorkforceRegistry(store);
    comms = new WorkforceComms(store, registry);
  });

  afterEach(() => {
    store?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("W15.1C: enforces subscription_only policy across all roles, strips API keys, and NEVER falls back silently to API or templates", async () => {
    const policyStore = new WorkforcePolicyStore(store, "subscription_only");
    const policy = policyStore.getPolicy();
    expect(policy.mode).toBe("subscription_only");
    expect(policy.allowPaidModelApiKeys).toBe(false);
    expect(policy.allowFreeModelApiKeys).toBe(false);
    expect(policy.allowSilentApiFallback).toBe(false);
    expect(policy.maxAdditionalSpendUsd).toBe(0);

    // Layer gates
    expect(evaluateLayerEligibility(policy, "vps_cli_codex").allowed).toBe(true);
    expect(evaluateLayerEligibility(policy, "vps_cli_antigravity").allowed).toBe(true);
    expect(evaluateLayerEligibility(policy, "drvo_providers_api").allowed).toBe(false);
    expect(evaluateLayerEligibility(policy, "paid_api").allowed).toBe(false);
    expect(evaluateLayerEligibility(policy, "template_fallback").allowed).toBe(false);

    // Env sanitization strips all inference API keys
    const sanitized = sanitizeEnvForPolicy(
      { OPENAI_API_KEY: "sk-secret", GEMINI_API_KEY: "AIza-secret", GROQ_API_KEY: "gsk-secret", HOME: "/home/worker" },
      policy,
    );
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.GEMINI_API_KEY).toBeUndefined();
    expect(sanitized.GROQ_API_KEY).toBeUndefined();
    expect(sanitized.HOME).toBe("/home/worker");

    // Reasoning worker with NO installed CLIs MUST throw SubscriptionResourceUnavailableError and NEVER invoke apiFallbackCaller!
    let apiFallbackInvoked = false;
    const cliRuntime = new NativeCliWorkerRuntime({
      store,
      jobsRoot: path.join(tmpDir, "cli-jobs"),
      env: { PATH: "", HOME: tmpDir },
    });
    const reasoning = new WorkforceReasoningWorker({
      policyStore,
      cliRuntime,
      apiFallbackCaller: async () => {
        apiFallbackInvoked = true;
        return { text: "should never run", providerUsed: "ai", modelUsed: "gemini", executionLayer: "drvo_providers_api", durationMs: 1 };
      },
    });
    const caller = reasoning.createCaller();

    await expect(
      caller({ tier: "deep", system: "Plan", prompt: "Launch product" }),
    ).rejects.toBeInstanceOf(SubscriptionResourceUnavailableError);
    expect(apiFallbackInvoked).toBe(false);

    // Orchestrator planObjectiveAsync with forbidTemplateFallback=true persists a BLOCKED run instead of templates!
    const orch = new WorkforceOrchestrator({
      store,
      registry,
      assetVault,
      executePlan: async (inp) => {
        const p = await planObjectiveWithAI({ ...inp, registry, scopedMemory, callModel: caller });
        return { specs: p.specs, planProvenance: p.planProvenance, plannerModel: p.plannerModel };
      },
    });
    const planned = await orch.planObjectiveAsync({
      ownerObjective: "Unseen business goal under subscription_only",
      businessId: "elegant-home",
      projectId: "proj-sub",
      forbidTemplateFallback: true,
    });
    expect(planned.run.status).toBe("blocked");
    expect(planned.run.planProvenance).toBe("HUMAN_INPUT_REQUIRED");
    expect(planned.tasks).toHaveLength(0);
    expect(apiFallbackInvoked).toBe(false);
  });

  it("W15.1B: Adaptive Admission Control enforces 2 CLI / 2 browser / 1 desktop caps and throttles under pressure", () => {
    const admission = new AdaptiveAdmissionController();
    const normal1 = admission.tryAcquire("cliJobs", { ramUsedPct: 35, freeRamMb: 9000, cpuLoad1m: 0.5, cpuCount: 4 });
    const normal2 = admission.tryAcquire("cliJobs", { ramUsedPct: 35, freeRamMb: 9000, cpuLoad1m: 0.5, cpuCount: 4 });
    const normal3 = admission.tryAcquire("cliJobs", { ramUsedPct: 35, freeRamMb: 9000, cpuLoad1m: 0.5, cpuCount: 4 });
    expect(normal1.admitted).toBe(true);
    expect(normal2.admitted).toBe(true);
    expect(normal3.admitted).toBe(false);
    admission.release("cliJobs");
    admission.release("cliJobs");

    // Critical pressure blocks heavy GUI & throttles CLI to 1
    const crit = admission.snapshot({ ramUsedPct: 92, freeRamMb: 600, cpuLoad1m: 8, cpuCount: 4 });
    expect(crit.pressure.level).toBe("critical");
    expect(crit.effectiveLimits.maxConcurrentCliJobs).toBe(1);
    expect(crit.effectiveLimits.maxHeavyGuiApps).toBe(0);
  });

  it("Mandatory Regression Fixes #1-#5: UTF-8 content-type, truncation detection, auto-recovery, and strict QA rejection", async () => {
    // Fix #1: charset=utf-8 on text/markdown, json, svg; untouched on binary images
    expect(formatAssetContentType("text/markdown")).toBe("text/markdown; charset=utf-8");
    expect(formatAssetContentType("application/json")).toBe("application/json; charset=utf-8");
    expect(formatAssetContentType("image/svg+xml")).toBe("image/svg+xml; charset=utf-8");
    expect(formatAssetContentType("image/png")).toBe("image/png");

    // Fix #2: catches mid-sentence cutoff like the real Groq bug "(نص الفكرة 1"
    const cutText =
      "# خطة الإطلاق المصغرة لخدمة Advanced Cut\n\n## مقدمة\nهذه خطة تسويقية متكاملة تشمل دراسة المنافسين وتجهيز ثلاث أفكار إعلانية احترافية.\n\n## النص الصوتي (نص الفكرة 1";
    const check = detectDeliverableIncompleteness(cutText, { fileName: "launch_plan.md" });
    expect(check.truncated).toBe(true);
    expect(check.reasons.some((r) => r.includes("unclosed parenthesis"))).toBe(true);

    // Fix #3: WorkforceAgentRunner auto-recovers a truncated finish output within budget!
    let turn = 0;
    const recoveringCaller: WorkforceModelCaller = async () => {
      turn++;
      if (turn === 1) {
        return {
          text: JSON.stringify({
            action: "finish",
            summary: "Draft plan",
            artifacts: [{ name: "launch_plan.md", content: cutText }],
          }),
          providerUsed: "cli:codex",
          modelUsed: "codex",
          executionLayer: "vps_cli_codex",
          durationMs: 120,
        };
      }
      return {
        text: JSON.stringify({
          action: "finish",
          summary: "Complete launch plan recovered without truncation.",
          artifacts: [
            {
              name: "launch_plan.md",
              content:
                "# خطة الإطلاق المصغرة لخدمة Advanced Cut\n\n## النص الصوتي الكامل (نص الفكرة 1)\nاحجز جلستك الآن واستمتع بأفضل قصة شعر دقيقة تدوم أسابيع مع خدمة Advanced Cut.\n\n## خطة التنفيذ\n1. الأسبوع الأول: إطلاق الحملة.\n2. الأسبوع الثاني: قياس الأداء والتحسين.\n",
            },
          ],
        }),
        providerUsed: "cli:codex",
        modelUsed: "codex",
        executionLayer: "vps_cli_codex",
        durationMs: 140,
      };
    };

    const runner = new WorkforceAgentRunner({ callModel: recoveringCaller, assetVault, maxModelCalls: 4 });
    const qa = createIndependentQaReviewer({
      assetVault,
      callModel: async () => ({
        text: JSON.stringify({ verdict: "approved", score: 95, feedback: "Complete and verified." }),
        providerUsed: "cli:codex",
        modelUsed: "codex",
        executionLayer: "vps_cli_codex",
        durationMs: 80,
      }),
    });
    const orch = new WorkforceOrchestrator({
      store,
      registry,
      assetVault,
      executeWorker: (t, e, c) => runner.execute(t, e, c),
      executeReview: (t, r, o) => qa(t, r, o),
    });
    const planned = orch.planObjective({
      ownerObjective: "Test auto-recovery of truncated markdown",
      businessId: "cut-marketing",
      projectId: "proj-trunc",
      customTasks: [
        {
          key: "plan",
          title: "Launch Plan",
          departmentId: "operations",
          preferredEmployeeId: "emp-project-manager",
          requiredCapabilities: ["write", "storage"],
          preferredSkills: ["planning"],
          requestedOutcome: "Produce complete launch plan.",
          expectedDeliverables: ["launch_plan.md"],
          acceptanceCriteria: ["Complete untruncated document"],
          dependsOnKeys: [],
          budgetUsd: 1,
          reviewRequired: true,
        },
      ],
    });
    const done = await orch.executeRun(planned.run.id);
    expect(done.run.status).toBe("completed");
    expect(turn).toBe(2); // Automatically recovered on turn 2!
    expect(done.tasks[0].reviewStatus).toBe("approved");

    // Fix #4 & #5: QA deterministically rejects truncated file even before AI QA!
    const badAsset = assetVault.saveAsset({
      businessId: "cut-marketing",
      projectId: "proj-trunc",
      name: "broken.md",
      data: Buffer.from(cutText, "utf8"),
      mimeType: "text/markdown",
      assetClass: "deliverable",
      scope: "project",
    });
    const qaRes = await qa(
      { ...done.tasks[0], outputAssetIds: [badAsset.asset.id] },
      registry.getEmployee("emp-quality-controller")!,
      { ok: true, summary: "Claims done", assetIds: [badAsset.asset.id] },
    );
    expect(qaRes.approved).toBe(false);
    expect(qaRes.falseCompletionDetected).toBe(true);
  });

  it("W15.1F: proves genuine employee_ask -> suspend -> employee_reply -> resume with persisted evidence", async () => {
    // Seed authorized memory only known to Business/Research scope
    scopedMemory.put(
      { businessId: "elegant-home", projectId: "proj-eh" },
      "showroom_promo_terms",
      "خصم 15% على غرف السفرة الفاخرة حتى نهاية الشهر مع توصيل مجاني داخل القاهرة.",
      { verified: true, source: "owner" },
    );

    const statusTransitions: string[] = [];
    let writerStep = 0;

    const collabTools = buildCollaborationTools({
      comms,
      registry,
      store,
      onAskColleague: async (req) => {
        // Confirm Employee A is actually suspended ('waiting') while Employee B resolves!
        const empA = registry.getEmployee(req.fromEmployeeId);
        statusTransitions.push(`during_ask:${empA?.status}`);
        const mems = scopedMemory.listAuthorizedContext({ businessId: req.businessId, projectId: req.projectId });
        const promo = mems.find((m) => m.memKey === "showroom_promo_terms");
        return {
          reply: promo ? `الشروط المعتمدة من ذاكرة الشركة: ${promo.valueText}` : "لا توجد شروط مسجلة.",
          assetIds: [],
          evidence: `ScopedMemory verified key=showroom_promo_terms (businessId=${req.businessId})`,
        };
      },
    });

    const writerCaller: WorkforceModelCaller = async (req) => {
      writerStep++;
      if (writerStep === 1) {
        return {
          text: JSON.stringify({
            action: "tool",
            thought: "Missing official showroom promo terms — ask emp-research-seo",
            tool: "employee_ask",
            args: {
              targetEmployeeId: "emp-research-seo",
              question: "ما هي شروط العرض المعتمدة لغرف السفرة في Elegant Home؟",
            },
          }),
          providerUsed: "cli:codex",
          modelUsed: "codex",
          executionLayer: "vps_cli_codex",
          durationMs: 100,
        };
      }
      // Verify Employee A actually received Employee B's verified answer in its resumed prompt!
      expect(req.prompt).toContain("خصم 15% على غرف السفرة الفاخرة");
      return {
        text: JSON.stringify({
          action: "finish",
          summary: "Drafted Elegant Home campaign copy using verified promo terms from emp-research-seo.",
          artifacts: [
            {
              name: "elegant_home_campaign.md",
              content:
                "# حملة Elegant Home — غرف السفرة الفاخرة\n\n## العرض المعتمد\nخصم 15% على غرف السفرة الفاخرة حتى نهاية الشهر مع توصيل مجاني داخل القاهرة.\n\n## الدعوة للإجراء\nاحجز زيارتك لصالة العرض الآن واستفد بالعرض قبل انتهاء الشهر.\n",
            },
          ],
        }),
        providerUsed: "cli:codex",
        modelUsed: "codex",
        executionLayer: "vps_cli_codex",
        durationMs: 120,
      };
    };

    const runner = new WorkforceAgentRunner({
      callModel: writerCaller,
      assetVault,
      scopedMemory,
      extraTools: collabTools,
    });
    const orch = new WorkforceOrchestrator({
      store,
      registry,
      assetVault,
      executeWorker: (t, e, c) => runner.execute(t, e, c),
    });

    const planned = orch.planObjective({
      ownerObjective: "Write Elegant Home dining room campaign",
      businessId: "elegant-home",
      projectId: "proj-eh",
      customTasks: [
        {
          key: "eh_copy",
          title: "Elegant Home Campaign Copy",
          departmentId: "marketing",
          preferredEmployeeId: "emp-content-writer",
          requiredCapabilities: ["write", "storage"],
          preferredSkills: ["copywriting"],
          requestedOutcome: "Draft campaign incorporating verified promo terms.",
          expectedDeliverables: ["elegant_home_campaign.md"],
          acceptanceCriteria: ["Includes verified promo terms"],
          dependsOnKeys: [],
          budgetUsd: 1,
          reviewRequired: false,
        },
      ],
    });

    const res = await orch.executeRun(planned.run.id);
    expect(res.run.status).toBe("completed");
    expect(statusTransitions).toEqual(["during_ask:waiting"]); // Employee A genuinely suspended!

    const collabReqs = listCollabRequests(store, planned.run.id);
    expect(collabReqs).toHaveLength(1);
    expect(collabReqs[0].status).toBe("answered");
    expect(collabReqs[0].replyText).toContain("خصم 15%");
    expect(collabReqs[0].evidenceSummary).toContain("ScopedMemory verified");
  });

  it("W15.1B + Scenarios 6 & 7: real subprocess strips API keys, transitions to EXECUTION_VERIFIED, and survives restart", async () => {
    // Create an isolated local executable shim to test real child_process.spawn + env sanitization + SQLite restart durability
    const isWin = process.platform === "win32";
    const shimDir = path.join(tmpDir, "bin");
    fs.mkdirSync(shimDir, { recursive: true });
    const authDir = path.join(tmpDir, ".codex");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "auth.json"), "{}", "utf8");

    const jsShim = path.join(shimDir, "codex-shim.mjs");
    fs.writeFileSync(
      jsShim,
      `
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.1.0-test");
  process.exit(0);
}
const leaked = ["OPENAI_API_KEY","GEMINI_API_KEY","GROQ_API_KEY","ANTHROPIC_API_KEY"].filter((k) => Boolean(process.env[k]));
console.log(JSON.stringify({ type: "message", content: JSON.stringify({ verified: true, leakedKeys: leaked, cwd: process.cwd() }) }));
`,
      "utf8",
    );
    const binPath = isWin ? path.join(shimDir, "codex-shim.cmd") : path.join(shimDir, "codex-shim.sh");
    fs.writeFileSync(
      binPath,
      isWin ? `@echo off\r\n"${process.execPath}" "${jsShim}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${jsShim}" "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );

    const policyStore = new WorkforcePolicyStore(store, "subscription_only");
    const envWithKeys: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: tmpDir,
      DRVO_CODEX_BIN: binPath,
      OPENAI_API_KEY: "sk-must-be-stripped",
      GEMINI_API_KEY: "AIza-must-be-stripped",
      GROQ_API_KEY: "gsk-must-be-stripped",
    };

    const rt = new NativeCliWorkerRuntime({
      store,
      jobsRoot: path.join(tmpDir, "cli-jobs"),
      env: envWithKeys,
    });

    // Before execution, binary + auth.json yields AUTHENTICATED (NEVER EXECUTION_VERIFIED yet!)
    const preAudit = await rt.auditWorkers();
    expect(preAudit.find((w) => w.id === "codex")?.state).toBe("AUTHENTICATED");

    // Run real subprocess under subscription_only
    const job = await rt.runJob({
      workerId: "codex",
      prompt: "Verify isolated execution",
      policy: policyStore.getPolicy("subscription_only"),
      cleanupWorkDir: true,
    });
    expect(job.status).toBe("completed");
    expect(job.apiKeysStripped).toBe(true);
    const parsedOut = JSON.parse(job.outputText) as { verified: boolean; leakedKeys: string[] };
    expect(parsedOut.verified).toBe(true);
    expect(parsedOut.leakedKeys).toEqual([]); // ZERO API keys leaked into child process!

    // Scenario 7: Simulate server restart (new NativeCliWorkerRuntime + PolicyStore on same SQLite DB)
    const rtAfterRestart = new NativeCliWorkerRuntime({
      store,
      jobsRoot: path.join(tmpDir, "cli-jobs"),
      env: envWithKeys,
    });
    const postAudit = await rtAfterRestart.auditWorkers();
    expect(postAudit.find((w) => w.id === "codex")?.state).toBe("EXECUTION_VERIFIED");
    expect(rtAfterRestart.getJob(job.id)?.status).toBe("completed");
    expect(new WorkforcePolicyStore(store).getPolicy().mode).toBe("subscription_only");
  });
});
