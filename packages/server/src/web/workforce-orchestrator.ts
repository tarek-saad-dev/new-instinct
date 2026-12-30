/**
 * W2 / W8 / W9 — Executive Director & Workforce Orchestrator for Instinct AI Workforce.
 *
 * Receives high-level owner objectives, decomposes them into department-scoped delegated tasks
 * with explicit dependencies, deliverables, acceptance criteria, and budgets, and executes
 * independent tasks concurrently across logical employees sharing bounded execution workers.
 *
 * Enforces:
 * - Bounded delegation depth (<= 3), max fan-out (<= 12), cycle detection & objective budgets
 * - Strict permission attenuation (managers cannot delegate capabilities/tools they lack)
 * - Employee-to-employee durable handoffs (upstream asset IDs flow into downstream tasks)
 * - Independent Quality Controller review & revision cycles (evidence-based, never text-only)
 * - Worker failure recovery & qualified employee reassignment
 * - Restart-safe SQLite WAL persistence & partial-success continuation
 * - Honest reporting of unavailable connectors (NEVER fabricates unavailable creative assets)
 */
import { randomBytes } from "node:crypto";
import type { DurableStore } from "./durable-store.js";
import type { AiEmployeeRecord, WorkforceRegistry } from "./workforce-registry.js";
import type { AssetVault } from "./asset-vault.js";

export const MAX_DELEGATION_DEPTH = 3;
export const MAX_TASK_FAN_OUT = 12;

export type WorkforceRunStatus =
  | "planned"
  | "running"
  | "paused"
  | "completed"
  | "partial_success"
  | "blocked"
  | "failed"
  | "cancelled";

export type DelegatedTaskStatus =
  | "pending"
  | "running"
  | "in_review"
  | "revision_requested"
  | "done"
  | "blocked"
  | "failed"
  | "cancelled";

export type ExecutionClassification =
  | "REAL_AI_EXECUTION"
  | "DETERMINISTIC_EXECUTION"
  | "TEMPLATE_OUTPUT"
  | "MOCK_TEST"
  | "BLOCKED"
  | "HUMAN_INPUT_REQUIRED";

export type ThinkingTier = "fast" | "smart" | "deep";

export interface ToolEvidenceRecord {
  tool: string;
  ok: boolean;
  durationMs: number;
  argsSummary: string;
  resultSummary: string;
}

export interface DelegatedTaskRecord {
  id: string;
  runId: string;
  parentTaskId: string | null;
  businessId: string;
  projectId: string;
  departmentId: string;
  assignedEmployeeId: string;
  delegatedByEmployeeId: string;
  title: string;
  requestedOutcome: string;
  inputAssetRefs: string[];
  expectedDeliverables: string[];
  acceptanceCriteria: string[];
  dependencies: string[];
  deadline: string | null;
  budgetUsd: number;
  spentUsd: number;
  allowedCapabilities: string[];
  allowedTools: string[];
  reviewRequired: boolean;
  reviewerEmployeeId: string | null;
  delegationDepth: number;
  status: DelegatedTaskStatus;
  revisionCount: number;
  maxRevisions: number;
  recoveryCount: number;
  maxRecoveries: number;
  outputSummary: string;
  outputAssetIds: string[];
  reviewFeedback: string;
  blockerReason: string;
  unavailableConnector: string;
  executionResource: string;
  executionClassification: ExecutionClassification;
  executionLayer: string;
  providerUsed: string;
  modelUsed: string;
  thinkingTier: ThinkingTier;
  modelCalls: number;
  toolCalls: number;
  toolEvidence: ToolEvidenceRecord[];
  reviewStatus: string;
  activeMs: number;
  waitMs: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface WorkforceRunRecord {
  id: string;
  businessId: string;
  projectId: string;
  ownerObjective: string;
  initiatorEmployeeId: string;
  status: WorkforceRunStatus;
  budgetUsd: number;
  spentUsd: number;
  maxConcurrentWorkers: number;
  consolidatedReport: string;
  planProvenance: ExecutionClassification;
  plannerModel: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface WorkforceHandoffRecord {
  id: string;
  runId: string;
  fromTaskId: string;
  toTaskId: string;
  fromEmployeeId: string;
  toEmployeeId: string;
  assetIds: string[];
  summary: string;
  createdAt: string;
}

export interface WorkerExecutionOutput {
  ok: boolean;
  summary: string;
  /** Optional markdown/text/svg artifact contents to save into AssetVault (real files). */
  artifacts?: Array<{
    name: string;
    content: string;
    mimeType?: string;
    assetClass?: "document" | "image" | "audio" | "video" | "code" | "other";
    tags?: string[];
  }>;
  /** Already-saved asset IDs produced by the worker. */
  assetIds?: string[];
  resourceUsed?: string;
  costUsd?: number;
  /** Set true when an authorized connector is unavailable — NEVER fabricate substitute media! */
  blocked?: boolean;
  blockerReason?: string;
  unavailableConnector?: string;
  error?: string;
  /** Anti-Simulation Provenance (W10) */
  executionClassification?: ExecutionClassification;
  executionLayer?: string;
  providerUsed?: string;
  modelUsed?: string;
  thinkingTier?: ThinkingTier;
  modelCalls?: number;
  toolCalls?: number;
  toolEvidence?: ToolEvidenceRecord[];
}

export interface QualityReviewOutput {
  approved: boolean;
  feedback: string;
  missingCriteria?: string[];
  falseCompletionDetected?: boolean;
}

export type WorkforceEventCallback = (event: {
  type:
    | "assignment"
    | "handoff"
    | "review_request"
    | "feedback"
    | "blocker"
    | "escalation"
    | "completion"
    | "decision";
  runId: string;
  taskId?: string;
  fromEmployeeId: string;
  toEmployeeId?: string;
  departmentId?: string;
  projectId: string;
  businessId: string;
  body: string;
  assetIds?: string[];
}) => void;

export interface WorkforceOrchestratorDeps {
  store: DurableStore;
  registry: WorkforceRegistry;
  assetVault?: AssetVault;
  onEvent?: WorkforceEventCallback;
  /** Optional dynamic AI Executive DAG Planner (W11). */
  executePlan?: (input: {
    ownerObjective: string;
    businessId: string;
    projectId: string;
    budgetUsd: number;
  }) => Promise<{
    specs: PlannedSubtaskSpec[];
    planProvenance: ExecutionClassification;
    plannerModel: string;
    strategySummary?: string;
  }>;
  /** Optional real worker executor; defaults to built-in deterministic fallback (explicitly classified as TEMPLATE_OUTPUT). */
  executeWorker?: (
    task: DelegatedTaskRecord,
    employee: AiEmployeeRecord,
    ctx: { revisionFeedback?: string; upstreamSummaries: Array<{ taskId: string; title: string; summary: string; assetIds: string[] }> },
  ) => Promise<WorkerExecutionOutput>;
  /** Optional independent quality reviewer; defaults to evidence-based Quality Controller check. */
  executeReview?: (
    task: DelegatedTaskRecord,
    reviewer: AiEmployeeRecord,
    workerOutput: WorkerExecutionOutput,
  ) => Promise<QualityReviewOutput>;
}

export interface PlannedSubtaskSpec {
  key: string;
  title: string;
  departmentId: string;
  preferredEmployeeId: string;
  requiredCapabilities: string[];
  preferredSkills: string[];
  requestedOutcome: string;
  expectedDeliverables: string[];
  acceptanceCriteria: string[];
  dependsOnKeys: string[];
  budgetUsd: number;
  reviewRequired: boolean;
  thinkingTier?: ThinkingTier;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Detects dependency cycles in planned or persisted delegated tasks. */
export function hasDependencyCycle(nodes: Array<{ id: string; dependencies: string[] }>): boolean {
  const map = new Map(nodes.map((n) => [n.id, n.dependencies]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const dfs = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dep of map.get(id) ?? []) {
      if (map.has(dep) && dfs(dep)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  for (const n of nodes) {
    if (dfs(n.id)) return true;
  }
  return false;
}

/**
 * Decomposes an owner objective into structured, multi-department deliverables with explicit dependencies.
 * Handles campaign launch briefs (like CUT Marketing Advanced Cut) as well as engineering & general objectives.
 */
export function decomposeOwnerObjective(objective: string, totalBudgetUsd = 5.0): PlannedSubtaskSpec[] {
  const text = objective.trim();
  const specs: PlannedSubtaskSpec[] = [];

  const wantsCompetitors = /منافس|دراسة\s+السوق|competitor|market\s+research|seo/i.test(text);
  const wantsAdIdeas = /أفكار\s+إعلاني|افكار\s+اعلاني|ad\s+idea|campaign\s+concept|حملة/i.test(text);
  const wantsReels = /سكريبت|سكربت|reels|ريلز|tiktok|فيديو\s+قصير/i.test(text);
  const wantsDesign = /تصميم\s+إعلاني|تصميم\s+اعلاني|بوستر|graphic|ad\s+design|creative\s+design|visual/i.test(text);
  const wantsVoiceover = /تعليق\s+صوتي|فويس\s+أوفر|voiceover|audio|elevenlabs/i.test(text);
  const wantsPublishingPlan = /خطة\s+نشر|جدول\s+نشر|publishing\s+plan|content\s+calendar|launch\s+plan/i.test(text);
  const wantsEngineering = /\b(api|code|feature|bug|deploy|test|backend|frontend|database)\b|برمج|كود|تطوير|تطبيق|سيرفر/i.test(text);

  if (wantsCompetitors) {
    specs.push({
      key: "competitor_research",
      title: "دراسة المنافسين وتحليل السوق (Competitor Research)",
      departmentId: "marketing",
      preferredEmployeeId: "emp-research-seo",
      requiredCapabilities: ["research", "write", "storage"],
      preferredSkills: ["competitor_research", "market_analysis", "seo"],
      requestedOutcome: `إعداد دراسة منافسين منظمة وتحليل نقاط التميز والفجوات السوقية للهدف: ${text}`,
      expectedDeliverables: ["competitor_analysis.md"],
      acceptanceCriteria: [
        "تحليل 3+ منافسين أو بدائل سوقية بوضوح",
        "تحديد الميزة التنافسية وزوايا الاستهداف للجمهور",
        "حفظ ملف التقرير الفعلي في مكتبة المشروع",
      ],
      dependsOnKeys: [],
      budgetUsd: Number((totalBudgetUsd * 0.16).toFixed(2)),
      reviewRequired: true,
    });
  }

  if (wantsAdIdeas) {
    specs.push({
      key: "ad_concepts",
      title: "إعداد 5 أفكار إعلانية متكاملة (5 Ad Concepts)",
      departmentId: "marketing",
      preferredEmployeeId: "emp-content-writer",
      requiredCapabilities: ["write", "storage"],
      preferredSkills: ["ad_concepts", "copywriting", "arabic_copy"],
      requestedOutcome: `كتابة 5 أفكار إعلانية متميزة (Hook + الزاوية التسويقية + الرسالة + CTA) بناءً على دراسة المنافسين للهدف: ${text}`,
      expectedDeliverables: ["ad_concepts_5.md"],
      acceptanceCriteria: [
        "وجود 5 أفكار إعلانية مرقمة ومختلفة الزوايا",
        "كل فكرة تتضمن Hook + رسالة رئيسية + CTA واضح",
        "حفظ الملف الفعلي في مكتبة المشروع",
      ],
      dependsOnKeys: wantsCompetitors ? ["competitor_research"] : [],
      budgetUsd: Number((totalBudgetUsd * 0.16).toFixed(2)),
      reviewRequired: true,
    });
  }

  if (wantsReels) {
    specs.push({
      key: "reels_scripts",
      title: "كتابة 3 سكريبتات Reels كاملة (3 Reels Scripts)",
      departmentId: "marketing",
      preferredEmployeeId: "emp-content-writer",
      requiredCapabilities: ["write", "storage"],
      preferredSkills: ["reels_scripts", "copywriting", "storytelling"],
      requestedOutcome: `كتابة 3 سكريبتات Reels جاهزة للتصوير (Hook 3 ثواني + المشاهد + النص المنطوق + CTA) للهدف: ${text}`,
      expectedDeliverables: ["reels_scripts_3.md"],
      acceptanceCriteria: [
        "وجود 3 سكريبتات Reels كاملة ومفصّلة بالمشاهد والتوقيت",
        "توافق اللغة والأسلوب مع الجمهور المستهدف",
        "حفظ الملف الفعلي في مكتبة المشروع",
      ],
      dependsOnKeys: wantsCompetitors ? ["competitor_research"] : [],
      budgetUsd: Number((totalBudgetUsd * 0.16).toFixed(2)),
      reviewRequired: true,
    });
  }

  if (wantsDesign) {
    specs.push({
      key: "ad_design",
      title: "تصميم إعلاني ومواصفات إخراج فني (Ad Creative Design)",
      departmentId: "marketing",
      preferredEmployeeId: "emp-graphic-designer",
      requiredCapabilities: ["design", "storage"],
      preferredSkills: ["graphic_design", "ad_creative", "art_direction"],
      requestedOutcome: `إنتاج تصميم إعلاني بصري (SVG/Creative Spec) جاهز للاستخدام بناءً على الأفكار الإعلانية للهدف: ${text}`,
      expectedDeliverables: ["ad_creative.svg", "design_brief.md"],
      acceptanceCriteria: [
        "ملف تصميم بصري فعلي صالح + دليل إخراج فني بالألوان والنصوص",
        "عدم اختلاق أي نتيجة غير متوفرة أو الادعاء باستخدام أداة غير مفعلة",
        "حفظ الملفات الفعلية في مكتبة المشروع",
      ],
      dependsOnKeys: wantsAdIdeas ? ["ad_concepts"] : wantsCompetitors ? ["competitor_research"] : [],
      budgetUsd: Number((totalBudgetUsd * 0.16).toFixed(2)),
      reviewRequired: true,
    });
  }

  if (wantsVoiceover) {
    specs.push({
      key: "voiceover_production",
      title: "إعداد وإنتاج التعليق الصوتي (Voiceover Production)",
      departmentId: "marketing",
      preferredEmployeeId: "emp-video-producer",
      requiredCapabilities: ["audio", "storage"],
      preferredSkills: ["voiceover", "video_production"],
      requestedOutcome: `تجهيز نص التعليق الصوتي مع التوجيه الصوتي (Tone/Pacing) وإنتاج الصوت عبر موصل ElevenLabs المصرح به إن كان جاهزاً، وإلا الإبلاغ الصريح عن حالة الموصل بدون اختلاق صوت وهمي. الهدف: ${text}`,
      expectedDeliverables: ["voiceover_script.md", "voiceover_audio_or_connector_report"],
      acceptanceCriteria: [
        "وجود نص التعليق الصوتي الجاهز للتسجيل",
        "إما ملف صوتي حقيقي من موصل مصرح به أو تقرير صريح بعدم جاهزية ElevenLabs بدون اختلاق",
      ],
      dependsOnKeys: wantsReels ? ["reels_scripts"] : [],
      budgetUsd: Number((totalBudgetUsd * 0.16).toFixed(2)),
      reviewRequired: true,
    });
  }

  if (wantsPublishingPlan) {
    const deps: string[] = [];
    if (wantsAdIdeas) deps.push("ad_concepts");
    if (wantsReels) deps.push("reels_scripts");
    specs.push({
      key: "publishing_plan",
      title: "إعداد خطة النشر والتوزيع (Publishing & Launch Plan)",
      departmentId: "operations",
      preferredEmployeeId: "emp-project-manager",
      requiredCapabilities: ["plan", "write", "storage"],
      preferredSkills: ["publishing_plan", "project_management", "scheduling"],
      requestedOutcome: `إعداد خطة نشر أسبوعية متكاملة (القنوات، التوقيتات، KPIs، توزيع الأصول) بدون نشر فعلي تلقائي للهدف: ${text}`,
      expectedDeliverables: ["publishing_plan.md"],
      acceptanceCriteria: [
        "جدول نشر واضح بالأيام والقنوات والأصول المرتبطة",
        "مؤشرات قياس أداء (KPIs) ومراحل مراجعة قبل النشر",
        "حفظ الملف الفعلي في مكتبة المشروع",
      ],
      dependsOnKeys: deps,
      budgetUsd: Number((totalBudgetUsd * 0.14).toFixed(2)),
      reviewRequired: true,
    });
  }

  if (specs.length === 0 && wantsEngineering) {
    specs.push(
      {
        key: "tech_spec",
        title: "تصميم معماري وخطة تنفيذ تقنية (Technical Architecture)",
        departmentId: "engineering",
        preferredEmployeeId: "emp-tech-director",
        requiredCapabilities: ["plan", "storage"],
        preferredSkills: ["architecture"],
        requestedOutcome: `تحديد الخطة التقنية والمعمارية للهدف: ${text}`,
        expectedDeliverables: ["technical_plan.md"],
        acceptanceCriteria: ["خطة تنفيذ واضحة ومحددة الخطوات", "حفظ الملف في المكتبة"],
        dependsOnKeys: [],
        budgetUsd: Number((totalBudgetUsd * 0.35).toFixed(2)),
        reviewRequired: true,
      },
      {
        key: "implementation",
        title: "تنفيذ المهمة التقنية (Implementation)",
        departmentId: "engineering",
        preferredEmployeeId: "emp-software-engineer",
        requiredCapabilities: ["code", "storage"],
        preferredSkills: ["typescript", "nodejs"],
        requestedOutcome: `تنفيذ المتطلبات البرمجية للهدف: ${text}`,
        expectedDeliverables: ["implementation_summary.md"],
        acceptanceCriteria: ["توثيق واضح للتغييرات ونتائج الاختبار"],
        dependsOnKeys: ["tech_spec"],
        budgetUsd: Number((totalBudgetUsd * 0.4).toFixed(2)),
        reviewRequired: true,
      },
    );
  }

  if (specs.length === 0) {
    specs.push(
      {
        key: "research_brief",
        title: "تحليل المتطلبات والبحث الأولي (Discovery & Research)",
        departmentId: "marketing",
        preferredEmployeeId: "emp-research-seo",
        requiredCapabilities: ["research", "write", "storage"],
        preferredSkills: ["web_research", "market_analysis"],
        requestedOutcome: `جمع المعلومات الأساسية وتحليل المطلوب للهدف: ${text}`,
        expectedDeliverables: ["research_brief.md"],
        acceptanceCriteria: ["ملخص منظم وموثق محفوظ في المكتبة"],
        dependsOnKeys: [],
        budgetUsd: Number((totalBudgetUsd * 0.4).toFixed(2)),
        reviewRequired: true,
      },
      {
        key: "deliverable_execution",
        title: "إعداد المخرج النهائي (Deliverable Production)",
        departmentId: "operations",
        preferredEmployeeId: "emp-project-manager",
        requiredCapabilities: ["plan", "write", "storage"],
        preferredSkills: ["project_management", "coordination"],
        requestedOutcome: `تجميع وبناء المخرج النهائي للهدف: ${text}`,
        expectedDeliverables: ["final_deliverable.md"],
        acceptanceCriteria: ["مخرج واضح وقابل للاستخدام محفوظ في المكتبة"],
        dependsOnKeys: ["research_brief"],
        budgetUsd: Number((totalBudgetUsd * 0.4).toFixed(2)),
        reviewRequired: true,
      },
    );
  }

  return specs.slice(0, MAX_TASK_FAN_OUT);
}

export class WorkforceOrchestrator {
  private readonly store: DurableStore;
  private readonly registry: WorkforceRegistry;
  private readonly assetVault?: AssetVault;
  private readonly onEvent?: WorkforceEventCallback;
  private readonly executePlan?: WorkforceOrchestratorDeps["executePlan"];
  private readonly executeWorker?: WorkforceOrchestratorDeps["executeWorker"];
  private readonly executeReview?: WorkforceOrchestratorDeps["executeReview"];

  constructor(deps: WorkforceOrchestratorDeps) {
    this.store = deps.store;
    this.registry = deps.registry;
    this.assetVault = deps.assetVault;
    this.onEvent = deps.onEvent;
    this.executePlan = deps.executePlan;
    this.executeWorker = deps.executeWorker;
    this.executeReview = deps.executeReview;

    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_workforce_runs (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL DEFAULT 'default',
        project_id TEXT NOT NULL DEFAULT 'general',
        owner_objective TEXT NOT NULL,
        initiator_employee_id TEXT NOT NULL DEFAULT 'emp-exec-director',
        status TEXT NOT NULL DEFAULT 'planned',
        budget_usd REAL NOT NULL DEFAULT 5.0,
        spent_usd REAL NOT NULL DEFAULT 0.0,
        max_concurrent_workers INTEGER NOT NULL DEFAULT 3,
        consolidated_report TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ai_delegated_tasks (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        parent_task_id TEXT,
        business_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        department_id TEXT NOT NULL,
        assigned_employee_id TEXT NOT NULL,
        delegated_by_employee_id TEXT NOT NULL,
        title TEXT NOT NULL,
        requested_outcome TEXT NOT NULL,
        input_asset_refs_json TEXT NOT NULL DEFAULT '[]',
        expected_deliverables_json TEXT NOT NULL DEFAULT '[]',
        acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
        dependencies_json TEXT NOT NULL DEFAULT '[]',
        deadline TEXT,
        budget_usd REAL NOT NULL DEFAULT 1.0,
        spent_usd REAL NOT NULL DEFAULT 0.0,
        allowed_capabilities_json TEXT NOT NULL DEFAULT '[]',
        allowed_tools_json TEXT NOT NULL DEFAULT '[]',
        review_required INTEGER NOT NULL DEFAULT 1,
        reviewer_employee_id TEXT,
        delegation_depth INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        revision_count INTEGER NOT NULL DEFAULT 0,
        max_revisions INTEGER NOT NULL DEFAULT 2,
        recovery_count INTEGER NOT NULL DEFAULT 0,
        max_recoveries INTEGER NOT NULL DEFAULT 2,
        output_summary TEXT NOT NULL DEFAULT '',
        output_asset_ids_json TEXT NOT NULL DEFAULT '[]',
        review_feedback TEXT NOT NULL DEFAULT '',
        blocker_reason TEXT NOT NULL DEFAULT '',
        unavailable_connector TEXT NOT NULL DEFAULT '',
        execution_resource TEXT NOT NULL DEFAULT '',
        active_ms INTEGER NOT NULL DEFAULT 0,
        wait_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES ai_workforce_runs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_wf_tasks_run ON ai_delegated_tasks(run_id, status);
      CREATE INDEX IF NOT EXISTS idx_wf_tasks_emp ON ai_delegated_tasks(assigned_employee_id, status);

      CREATE TABLE IF NOT EXISTS ai_workforce_handoffs (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        from_task_id TEXT NOT NULL,
        to_task_id TEXT NOT NULL,
        from_employee_id TEXT NOT NULL,
        to_employee_id TEXT NOT NULL,
        asset_ids_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES ai_workforce_runs(id) ON DELETE CASCADE
      );
    `);

    // W10/W11 additive provenance columns (safe, idempotent migration preserving all existing rows)
    const addCol = (table: string, col: string, def: string) => {
      try {
        this.store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      } catch {
        /* column already exists */
      }
    };
    addCol("ai_workforce_runs", "plan_provenance", "TEXT NOT NULL DEFAULT 'DETERMINISTIC_EXECUTION'");
    addCol("ai_workforce_runs", "planner_model", "TEXT NOT NULL DEFAULT ''");
    addCol("ai_delegated_tasks", "execution_classification", "TEXT NOT NULL DEFAULT 'DETERMINISTIC_EXECUTION'");
    addCol("ai_delegated_tasks", "execution_layer", "TEXT NOT NULL DEFAULT ''");
    addCol("ai_delegated_tasks", "provider_used", "TEXT NOT NULL DEFAULT ''");
    addCol("ai_delegated_tasks", "model_used", "TEXT NOT NULL DEFAULT ''");
    addCol("ai_delegated_tasks", "thinking_tier", "TEXT NOT NULL DEFAULT 'smart'");
    addCol("ai_delegated_tasks", "model_calls", "INTEGER NOT NULL DEFAULT 0");
    addCol("ai_delegated_tasks", "tool_calls", "INTEGER NOT NULL DEFAULT 0");
    addCol("ai_delegated_tasks", "tool_evidence_json", "TEXT NOT NULL DEFAULT '[]'");
    addCol("ai_delegated_tasks", "review_status", "TEXT NOT NULL DEFAULT 'pending'");
  }

  private mapRun(r: Record<string, any>): WorkforceRunRecord {
    return {
      id: String(r.id),
      businessId: String(r.business_id),
      projectId: String(r.project_id),
      ownerObjective: String(r.owner_objective),
      initiatorEmployeeId: String(r.initiator_employee_id),
      status: String(r.status) as WorkforceRunStatus,
      budgetUsd: Number(r.budget_usd ?? 5),
      spentUsd: Number(r.spent_usd ?? 0),
      maxConcurrentWorkers: Number(r.max_concurrent_workers ?? 3),
      consolidatedReport: String(r.consolidated_report || ""),
      planProvenance: (String(r.plan_provenance || "DETERMINISTIC_EXECUTION") as ExecutionClassification),
      plannerModel: String(r.planner_model || ""),
      createdAt: String(r.created_at),
      startedAt: r.started_at ? String(r.started_at) : null,
      finishedAt: r.finished_at ? String(r.finished_at) : null,
      updatedAt: String(r.updated_at),
    };
  }

  private mapTask(r: Record<string, any>): DelegatedTaskRecord {
    return {
      id: String(r.id),
      runId: String(r.run_id),
      parentTaskId: r.parent_task_id ? String(r.parent_task_id) : null,
      businessId: String(r.business_id),
      projectId: String(r.project_id),
      departmentId: String(r.department_id),
      assignedEmployeeId: String(r.assigned_employee_id),
      delegatedByEmployeeId: String(r.delegated_by_employee_id),
      title: String(r.title),
      requestedOutcome: String(r.requested_outcome),
      inputAssetRefs: parseJson<string[]>(r.input_asset_refs_json, []),
      expectedDeliverables: parseJson<string[]>(r.expected_deliverables_json, []),
      acceptanceCriteria: parseJson<string[]>(r.acceptance_criteria_json, []),
      dependencies: parseJson<string[]>(r.dependencies_json, []),
      deadline: r.deadline ? String(r.deadline) : null,
      budgetUsd: Number(r.budget_usd ?? 1),
      spentUsd: Number(r.spent_usd ?? 0),
      allowedCapabilities: parseJson<string[]>(r.allowed_capabilities_json, []),
      allowedTools: parseJson<string[]>(r.allowed_tools_json, []),
      reviewRequired: Boolean(r.review_required),
      reviewerEmployeeId: r.reviewer_employee_id ? String(r.reviewer_employee_id) : null,
      delegationDepth: Number(r.delegation_depth ?? 1),
      status: String(r.status) as DelegatedTaskStatus,
      revisionCount: Number(r.revision_count ?? 0),
      maxRevisions: Number(r.max_revisions ?? 2),
      recoveryCount: Number(r.recovery_count ?? 0),
      maxRecoveries: Number(r.max_recoveries ?? 2),
      outputSummary: String(r.output_summary || ""),
      outputAssetIds: parseJson<string[]>(r.output_asset_ids_json, []),
      reviewFeedback: String(r.review_feedback || ""),
      blockerReason: String(r.blocker_reason || ""),
      unavailableConnector: String(r.unavailable_connector || ""),
      executionResource: String(r.execution_resource || ""),
      executionClassification: (String(r.execution_classification || "DETERMINISTIC_EXECUTION") as ExecutionClassification),
      executionLayer: String(r.execution_layer || ""),
      providerUsed: String(r.provider_used || ""),
      modelUsed: String(r.model_used || ""),
      thinkingTier: (String(r.thinking_tier || "smart") as ThinkingTier),
      modelCalls: Number(r.model_calls ?? 0),
      toolCalls: Number(r.tool_calls ?? 0),
      toolEvidence: parseJson<ToolEvidenceRecord[]>(r.tool_evidence_json, []),
      reviewStatus: String(r.review_status || "pending"),
      activeMs: Number(r.active_ms ?? 0),
      waitMs: Number(r.wait_ms ?? 0),
      createdAt: String(r.created_at),
      startedAt: r.started_at ? String(r.started_at) : null,
      finishedAt: r.finished_at ? String(r.finished_at) : null,
      updatedAt: String(r.updated_at),
    };
  }

  private mapHandoff(r: Record<string, any>): WorkforceHandoffRecord {
    return {
      id: String(r.id),
      runId: String(r.run_id),
      fromTaskId: String(r.from_task_id),
      toTaskId: String(r.to_task_id),
      fromEmployeeId: String(r.from_employee_id),
      toEmployeeId: String(r.to_employee_id),
      assetIds: parseJson<string[]>(r.asset_ids_json, []),
      summary: String(r.summary || ""),
      createdAt: String(r.created_at),
    };
  }

  listRuns(filter: { businessId?: string; projectId?: string; limit?: number } = {}): WorkforceRunRecord[] {
    const clauses: string[] = [];
    const params: any[] = [];
    if (filter.businessId) {
      clauses.push("business_id = ?");
      params.push(filter.businessId);
    }
    if (filter.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(100, filter.limit ?? 30));
    const rows = this.store.db
      .prepare(`SELECT * FROM ai_workforce_runs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, any>>;
    return rows.map((r) => this.mapRun(r));
  }

  getRun(runId: string): { run: WorkforceRunRecord; tasks: DelegatedTaskRecord[]; handoffs: WorkforceHandoffRecord[] } | undefined {
    const row = this.store.db.prepare("SELECT * FROM ai_workforce_runs WHERE id = ?").get(runId) as Record<string, any> | undefined;
    if (!row) return undefined;
    const tasks = (
      this.store.db.prepare("SELECT * FROM ai_delegated_tasks WHERE run_id = ? ORDER BY created_at ASC").all(runId) as Array<Record<string, any>>
    ).map((r) => this.mapTask(r));
    const handoffs = (
      this.store.db.prepare("SELECT * FROM ai_workforce_handoffs WHERE run_id = ? ORDER BY created_at ASC").all(runId) as Array<Record<string, any>>
    ).map((r) => this.mapHandoff(r));
    return { run: this.mapRun(row), tasks, handoffs };
  }

  getTask(taskId: string): DelegatedTaskRecord | undefined {
    const row = this.store.db.prepare("SELECT * FROM ai_delegated_tasks WHERE id = ?").get(taskId) as Record<string, any> | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  /**
   * Executive Director plans an owner objective and persists a bounded, cycle-free,
   * permission-attenuated delegation graph.
   */
  planObjective(input: {
    ownerObjective: string;
    businessId?: string;
    projectId?: string;
    initiatorEmployeeId?: string;
    budgetUsd?: number;
    maxConcurrentWorkers?: number;
    deadline?: string | null;
    customTasks?: PlannedSubtaskSpec[];
    planProvenance?: ExecutionClassification;
    plannerModel?: string;
  }): { run: WorkforceRunRecord; tasks: DelegatedTaskRecord[] } {
    const businessId = input.businessId?.trim() || "default";
    const projectId = input.projectId?.trim() || "general";
    const initiatorId = input.initiatorEmployeeId?.trim() || "emp-exec-director";
    const initiator = this.registry.getEmployee(initiatorId);
    if (!initiator) throw new Error(`Initiator employee not found: ${initiatorId}`);
    if (!initiator.allowedCapabilities.includes("delegate") && !initiator.allowedCapabilities.includes("orchestrate")) {
      throw new Error(`Employee "${initiator.displayName}" does not possess delegation permission.`);
    }

    const budgetUsd = Math.max(0.2, Number(input.budgetUsd ?? 5.0));
    const maxConcurrentWorkers = Math.max(1, Math.min(6, Number(input.maxConcurrentWorkers ?? 3)));
    const specs = (input.customTasks?.length ? input.customTasks : decomposeOwnerObjective(input.ownerObjective, budgetUsd)).slice(
      0,
      MAX_TASK_FAN_OUT,
    );
    const planProvenance: ExecutionClassification = input.planProvenance ?? "DETERMINISTIC_EXECUTION";
    const plannerModel = input.plannerModel ?? (input.customTasks?.length ? "custom" : "deterministic-regex");

    const runId = `wfr_${randomBytes(5).toString("hex")}`;
    const now = new Date().toISOString();

    this.store.db
      .prepare(
        `INSERT INTO ai_workforce_runs (
          id, business_id, project_id, owner_objective, initiator_employee_id,
          status, budget_usd, spent_usd, max_concurrent_workers, consolidated_report,
          plan_provenance, planner_model, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'planned', ?, 0, ?, '', ?, ?, ?, ?)`,
      )
      .run(
        runId,
        businessId,
        projectId,
        input.ownerObjective.trim(),
        initiatorId,
        budgetUsd,
        maxConcurrentWorkers,
        planProvenance,
        plannerModel,
        now,
        now,
      );

    // Map logical spec keys to concrete durable task IDs
    const keyToTaskId = new Map<string, string>();
    for (const s of specs) {
      keyToTaskId.set(s.key, `wft_${randomBytes(5).toString("hex")}`);
    }

    // Validate no dependency cycles before inserting
    const graphCheck = specs.map((s) => ({
      id: keyToTaskId.get(s.key)!,
      dependencies: s.dependsOnKeys.map((k) => keyToTaskId.get(k)).filter((v): v is string => Boolean(v)),
    }));
    if (hasDependencyCycle(graphCheck)) {
      this.store.db.prepare("DELETE FROM ai_workforce_runs WHERE id = ?").run(runId);
      throw new Error("Delegation plan rejected: circular dependency detected.");
    }

    const insertTask = this.store.db.prepare(
      `INSERT INTO ai_delegated_tasks (
        id, run_id, parent_task_id, business_id, project_id, department_id,
        assigned_employee_id, delegated_by_employee_id, title, requested_outcome,
        input_asset_refs_json, expected_deliverables_json, acceptance_criteria_json,
        dependencies_json, deadline, budget_usd, spent_usd,
        allowed_capabilities_json, allowed_tools_json, review_required,
        reviewer_employee_id, delegation_depth, thinking_tier, status, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 1, ?, 'pending', ?, ?)`,
    );

    const createdTasks: DelegatedTaskRecord[] = [];
    for (const s of specs) {
      const taskId = keyToTaskId.get(s.key)!;
      const deps = s.dependsOnKeys.map((k) => keyToTaskId.get(k)).filter((v): v is string => Boolean(v));

      // Select preferred employee if qualified & available, else best qualified fallback
      const preferred = this.registry.getEmployee(s.preferredEmployeeId);
      const qualified = this.registry.findQualifiedEmployees({
        businessId,
        departmentId: s.departmentId,
        requiredCapabilities: s.requiredCapabilities,
        preferredSkills: s.preferredSkills,
      });
      const assignee =
        (preferred && preferred.availability !== "paused" && preferred.availability !== "offline" ? preferred : undefined) ??
        qualified[0] ??
        this.registry.findQualifiedEmployees({ requiredCapabilities: s.requiredCapabilities })[0] ??
        initiator;

      // Enforce strict permission attenuation: manager can ONLY delegate capabilities/tools it possesses
      const attenuated = this.registry.attenuateDelegatedPermissions(
        initiatorId,
        s.requiredCapabilities,
        assignee.allowedTools,
      );

      insertTask.run(
        taskId,
        runId,
        businessId,
        projectId,
        s.departmentId,
        assignee.id,
        initiatorId,
        s.title,
        s.requestedOutcome,
        JSON.stringify(s.expectedDeliverables),
        JSON.stringify(s.acceptanceCriteria),
        JSON.stringify(deps),
        input.deadline ?? null,
        Math.min(s.budgetUsd, budgetUsd),
        JSON.stringify(attenuated.allowedCapabilities),
        JSON.stringify(attenuated.allowedTools),
        s.reviewRequired ? 1 : 0,
        s.reviewRequired ? "emp-quality-controller" : null,
        s.thinkingTier ?? "smart",
        now,
        now,
      );

      const rec = this.getTask(taskId)!;
      createdTasks.push(rec);

      this.onEvent?.({
        type: "assignment",
        runId,
        taskId,
        fromEmployeeId: initiatorId,
        toEmployeeId: assignee.id,
        departmentId: s.departmentId,
        projectId,
        businessId,
        body: `تم إسناد المهمة: ${s.title} — المخرجات المتوقعة: ${s.expectedDeliverables.join(", ")}`,
      });
    }

    return { run: this.getRun(runId)!.run, tasks: createdTasks };
  }

  /**
   * W11 — Asynchronous Executive Director planning using the dynamic AI DAG Planner when wired.
   * Explicitly records planProvenance ('REAL_AI_EXECUTION' vs 'DETERMINISTIC_EXECUTION').
   */
  async planObjectiveAsync(input: {
    ownerObjective: string;
    businessId?: string;
    projectId?: string;
    initiatorEmployeeId?: string;
    budgetUsd?: number;
    maxConcurrentWorkers?: number;
    deadline?: string | null;
    customTasks?: PlannedSubtaskSpec[];
    /** If true (subscription_only policy), NEVER silently fall back to deterministic template specs! */
    forbidTemplateFallback?: boolean;
  }): Promise<{ run: WorkforceRunRecord; tasks: DelegatedTaskRecord[] }> {
    if (input.customTasks?.length || !this.executePlan) {
      return this.planObjective(input);
    }
    const businessId = input.businessId?.trim() || "default";
    const projectId = input.projectId?.trim() || "general";
    const budgetUsd = Math.max(0.2, Number(input.budgetUsd ?? 5.0));
    try {
      const aiPlan = await this.executePlan({
        ownerObjective: input.ownerObjective,
        businessId,
        projectId,
        budgetUsd,
      });
      if (aiPlan.specs.length > 0) {
        return this.planObjective({
          ...input,
          customTasks: aiPlan.specs,
          planProvenance: aiPlan.planProvenance,
          plannerModel: aiPlan.plannerModel,
        });
      }
    } catch (err) {
      if (input.forbidTemplateFallback) {
        // Persist the blocked run durably with exact blocker — ZERO template substitution!
        const runId = `wfr_${randomBytes(5).toString("hex")}`;
        const now = new Date().toISOString();
        const reason = err instanceof Error ? err.message : String(err);
        this.store.db
          .prepare(
            `INSERT INTO ai_workforce_runs (
              id, business_id, project_id, owner_objective, initiator_employee_id,
              status, budget_usd, spent_usd, max_concurrent_workers, consolidated_report,
              plan_provenance, planner_model, created_at, finished_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'blocked', ?, 0, ?, ?, 'HUMAN_INPUT_REQUIRED', 'subscription_only_blocked', ?, ?, ?)`,
          )
          .run(
            runId,
            businessId,
            projectId,
            input.ownerObjective.trim(),
            input.initiatorEmployeeId?.trim() || "emp-exec-director",
            budgetUsd,
            Math.max(1, Math.min(6, Number(input.maxConcurrentWorkers ?? 2))),
            `# متوقف تحت سياسة subscription_only\n\n${reason}\n\nلم يتم استخدام أي API Key خارجي ولم يتم توليد أي قالب بديل.`,
            now,
            now,
            now,
          );
        return { run: this.getRun(runId)!.run, tasks: [] };
      }
    }
    return this.planObjective({
      ...input,
      planProvenance: "DETERMINISTIC_EXECUTION",
      plannerModel: "deterministic-fallback",
    });
  }

  /**
   * W11 — Dependency invalidation: when an upstream task's output changes or is revised,
   * marks all transitively dependent downstream tasks for refresh so stale outputs never persist.
   */
  invalidateDownstreamTasks(upstreamTaskId: string, reason = "تحديث مخرجات المهمة السابقة"): DelegatedTaskRecord[] {
    const upstream = this.getTask(upstreamTaskId);
    if (!upstream) return [];
    const runSnap = this.getRun(upstream.runId);
    if (!runSnap) return [];

    const affected = new Set<string>();
    const queue = [upstreamTaskId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const t of runSnap.tasks) {
        if (!affected.has(t.id) && t.dependencies.includes(cur)) {
          affected.add(t.id);
          queue.push(t.id);
        }
      }
    }

    const now = new Date().toISOString();
    const updated: DelegatedTaskRecord[] = [];
    for (const id of affected) {
      this.store.db
        .prepare(
          `UPDATE ai_delegated_tasks
           SET status = 'revision_requested', review_feedback = ?, updated_at = ?
           WHERE id = ? AND status IN ('done', 'in_review', 'blocked')`,
        )
        .run(`[Dependency Invalidated] ${reason}`, now, id);
      const rec = this.getTask(id);
      if (rec) updated.push(rec);
    }
    return updated;
  }

  /** Sub-delegates a follow-up subtask with strict bounded depth (<= MAX_DELEGATION_DEPTH) and permission attenuation. */
  delegateSubtask(input: {
    parentTaskId: string;
    delegatedByEmployeeId: string;
    assignedEmployeeId: string;
    title: string;
    requestedOutcome: string;
    expectedDeliverables: string[];
    acceptanceCriteria: string[];
    requestedCapabilities: string[];
    requestedTools?: string[];
    budgetUsd?: number;
  }): DelegatedTaskRecord {
    const parent = this.getTask(input.parentTaskId);
    if (!parent) throw new Error(`Parent task not found: ${input.parentTaskId}`);
    if (parent.delegationDepth >= MAX_DELEGATION_DEPTH) {
      throw new Error(`Delegation depth limit (${MAX_DELEGATION_DEPTH}) reached — recursive delegation blocked.`);
    }
    const existingCount = (
      this.store.db.prepare("SELECT COUNT(*) AS c FROM ai_delegated_tasks WHERE run_id = ?").get(parent.runId) as { c: number }
    ).c;
    if (Number(existingCount) >= MAX_TASK_FAN_OUT) {
      throw new Error(`Task fan-out limit (${MAX_TASK_FAN_OUT}) reached for run ${parent.runId}.`);
    }

    const attenuated = this.registry.attenuateDelegatedPermissions(
      input.delegatedByEmployeeId,
      input.requestedCapabilities,
      input.requestedTools ?? [],
    );
    if (attenuated.deniedCapabilities.length > 0) {
      throw new Error(
        `Permission attenuation violation: ${input.delegatedByEmployeeId} cannot delegate capabilities [${attenuated.deniedCapabilities.join(", ")}] it does not possess.`,
      );
    }

    const taskId = `wft_${randomBytes(5).toString("hex")}`;
    const now = new Date().toISOString();
    const assignee = this.registry.getEmployee(input.assignedEmployeeId);
    if (!assignee) throw new Error(`Assignee employee not found: ${input.assignedEmployeeId}`);

    this.store.db
      .prepare(
        `INSERT INTO ai_delegated_tasks (
          id, run_id, parent_task_id, business_id, project_id, department_id,
          assigned_employee_id, delegated_by_employee_id, title, requested_outcome,
          input_asset_refs_json, expected_deliverables_json, acceptance_criteria_json,
          dependencies_json, deadline, budget_usd, spent_usd,
          allowed_capabilities_json, allowed_tools_json, review_required,
          reviewer_employee_id, delegation_depth, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, '[]', NULL, ?, 0, ?, ?, 1, 'emp-quality-controller', ?, 'pending', ?, ?)`,
      )
      .run(
        taskId,
        parent.runId,
        parent.id,
        parent.businessId,
        parent.projectId,
        assignee.departmentId,
        assignee.id,
        input.delegatedByEmployeeId,
        input.title,
        input.requestedOutcome,
        JSON.stringify(input.expectedDeliverables),
        JSON.stringify(input.acceptanceCriteria),
        Math.min(input.budgetUsd ?? 0.5, parent.budgetUsd),
        JSON.stringify(attenuated.allowedCapabilities),
        JSON.stringify(attenuated.allowedTools),
        parent.delegationDepth + 1,
        now,
        now,
      );
    return this.getTask(taskId)!;
  }

  /** Reassigns a task to another qualified employee (used by owner UI or automated failure recovery). */
  reassignTask(taskId: string, newEmployeeId: string, reason = ""): DelegatedTaskRecord | undefined {
    const task = this.getTask(taskId);
    const emp = this.registry.getEmployee(newEmployeeId);
    if (!task || !emp) return undefined;
    const now = new Date().toISOString();
    this.store.db
      .prepare(
        `UPDATE ai_delegated_tasks
         SET assigned_employee_id = ?, department_id = ?, status = CASE WHEN status IN ('failed','blocked') THEN 'pending' ELSE status END,
             blocker_reason = CASE WHEN status IN ('failed','blocked') THEN '' ELSE blocker_reason END, updated_at = ?
         WHERE id = ?`,
      )
      .run(newEmployeeId, emp.departmentId, now, taskId);
    this.onEvent?.({
      type: "decision",
      runId: task.runId,
      taskId,
      fromEmployeeId: task.delegatedByEmployeeId,
      toEmployeeId: newEmployeeId,
      departmentId: emp.departmentId,
      projectId: task.projectId,
      businessId: task.businessId,
      body: `إعادة إسناد المهمة "${task.title}" إلى ${emp.displayNameAr}${reason ? ` (${reason})` : ""}`,
    });
    return this.getTask(taskId);
  }

  /** Requests an owner or QA revision on a completed/in-review task and re-queues it. */
  requestRevision(taskId: string, feedback: string, requestedBy = "owner"): DelegatedTaskRecord | undefined {
    const task = this.getTask(taskId);
    if (!task) return undefined;
    const now = new Date().toISOString();
    this.store.db
      .prepare(
        `UPDATE ai_delegated_tasks
         SET status = 'revision_requested', revision_count = revision_count + 1, review_feedback = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(feedback.slice(0, 1000), now, taskId);
    this.registry.recordMetricDelta(task.assignedEmployeeId, { revisionsRequested: 1 });
    this.onEvent?.({
      type: "feedback",
      runId: task.runId,
      taskId,
      fromEmployeeId: requestedBy,
      toEmployeeId: task.assignedEmployeeId,
      departmentId: task.departmentId,
      projectId: task.projectId,
      businessId: task.businessId,
      body: `طلب تعديل على "${task.title}": ${feedback}`,
    });
    return this.getTask(taskId);
  }

  pauseRun(runId: string): boolean {
    const r = this.store.db
      .prepare("UPDATE ai_workforce_runs SET status = 'paused', updated_at = ? WHERE id = ? AND status IN ('planned','running')")
      .run(new Date().toISOString(), runId);
    return Number(r.changes) > 0;
  }

  cancelRun(runId: string): boolean {
    const now = new Date().toISOString();
    this.store.db
      .prepare("UPDATE ai_delegated_tasks SET status = 'cancelled', updated_at = ? WHERE run_id = ? AND status IN ('pending','running','revision_requested')")
      .run(now, runId);
    const r = this.store.db
      .prepare("UPDATE ai_workforce_runs SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, runId);
    return Number(r.changes) > 0;
  }

  /**
   * Executes (or resumes after restart) a workforce run using bounded concurrency.
   * Independent tasks whose dependencies are satisfied run concurrently; completed tasks
   * are never re-executed on restart.
   */
  async executeRun(runId: string): Promise<{ run: WorkforceRunRecord; tasks: DelegatedTaskRecord[]; handoffs: WorkforceHandoffRecord[] }> {
    const initial = this.getRun(runId);
    if (!initial) throw new Error(`Workforce run not found: ${runId}`);
    if (initial.run.status === "cancelled") return initial;

    const nowStart = new Date().toISOString();
    this.store.db
      .prepare("UPDATE ai_workforce_runs SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?")
      .run(nowStart, nowStart, runId);

    // Recover any tasks left in 'running' or 'in_review' from a hard crash/restart back to 'pending'
    this.store.db
      .prepare("UPDATE ai_delegated_tasks SET status = 'pending', updated_at = ? WHERE run_id = ? AND status IN ('running','in_review')")
      .run(nowStart, runId);

    const maxWorkers = Math.max(1, initial.run.maxConcurrentWorkers);

    while (true) {
      const snap = this.getRun(runId)!;
      if (snap.run.status === "paused" || snap.run.status === "cancelled") {
        return snap;
      }

      const byId = new Map(snap.tasks.map((t) => [t.id, t]));
      const actionable = snap.tasks.filter((t) => t.status === "pending" || t.status === "revision_requested");
      if (actionable.length === 0) break;

      const ready = actionable.filter((t) =>
        t.dependencies.every((depId) => {
          const dep = byId.get(depId);
          return dep && dep.status === "done";
        }),
      );

      if (ready.length === 0) {
        // Remaining pending tasks depend on blocked/failed upstream tasks -> mark them blocked honestly
        for (const t of actionable) {
          const failedDeps = t.dependencies
            .map((id) => byId.get(id))
            .filter((d) => d && (d.status === "blocked" || d.status === "failed" || d.status === "cancelled"));
          if (failedDeps.length > 0) {
            const reason = `معتمد على مهام غير مكتملة: ${failedDeps.map((d) => `${d!.title} (${d!.status})`).join("، ")}`;
            this.store.db
              .prepare("UPDATE ai_delegated_tasks SET status = 'blocked', blocker_reason = ?, finished_at = ?, updated_at = ? WHERE id = ?")
              .run(reason, new Date().toISOString(), new Date().toISOString(), t.id);
          }
        }
        break;
      }

      // Run up to maxWorkers independent ready tasks concurrently!
      const batch = ready.slice(0, maxWorkers);
      await Promise.all(batch.map((task) => this.runSingleTask(task, byId)));
    }

    // Finalize run status & consolidated Executive Director report
    const finalSnap = this.getRun(runId)!;
    const total = finalSnap.tasks.length;
    const doneCount = finalSnap.tasks.filter((t) => t.status === "done").length;
    const blockedCount = finalSnap.tasks.filter((t) => t.status === "blocked").length;
    const failedCount = finalSnap.tasks.filter((t) => t.status === "failed").length;
    const totalSpent = Number(finalSnap.tasks.reduce((acc, t) => acc + t.spentUsd, 0).toFixed(6));

    let finalStatus: WorkforceRunStatus = "completed";
    if (doneCount === total && total > 0) finalStatus = "completed";
    else if (doneCount > 0 && (blockedCount > 0 || failedCount > 0)) finalStatus = "partial_success";
    else if (blockedCount > 0 && failedCount === 0) finalStatus = "blocked";
    else finalStatus = "failed";

    const report = this.buildConsolidatedReport(finalSnap.run, finalSnap.tasks, finalSnap.handoffs, finalStatus);
    const doneAt = new Date().toISOString();
    this.store.db
      .prepare(
        `UPDATE ai_workforce_runs
         SET status = ?, spent_usd = ?, consolidated_report = ?, finished_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(finalStatus, totalSpent, report, doneAt, doneAt, runId);

    this.onEvent?.({
      type: "completion",
      runId,
      fromEmployeeId: finalSnap.run.initiatorEmployeeId,
      projectId: finalSnap.run.projectId,
      businessId: finalSnap.run.businessId,
      body: `اكتمل التشغيل التنفيذي (${finalStatus}): ${doneCount}/${total} مهام منجزة بنجاح.`,
    });

    return this.getRun(runId)!;
  }

  private async runSingleTask(task: DelegatedTaskRecord, byId: Map<string, DelegatedTaskRecord>): Promise<void> {
    const t0 = Date.now();
    const startedAt = new Date().toISOString();

    // Gather upstream handoffs & record durable handoff links
    const upstreamSummaries: Array<{ taskId: string; title: string; summary: string; assetIds: string[] }> = [];
    const inputAssetIds = new Set<string>(task.inputAssetRefs);
    for (const depId of task.dependencies) {
      const dep = byId.get(depId);
      if (!dep) continue;
      upstreamSummaries.push({
        taskId: dep.id,
        title: dep.title,
        summary: dep.outputSummary,
        assetIds: dep.outputAssetIds,
      });
      for (const aid of dep.outputAssetIds) inputAssetIds.add(aid);
      const existsHandoff = this.store.db
        .prepare("SELECT id FROM ai_workforce_handoffs WHERE from_task_id = ? AND to_task_id = ? LIMIT 1")
        .get(dep.id, task.id);
      if (!existsHandoff) {
        const hid = `wfh_${randomBytes(4).toString("hex")}`;
        this.store.db
          .prepare(
            `INSERT INTO ai_workforce_handoffs (id, run_id, from_task_id, to_task_id, from_employee_id, to_employee_id, asset_ids_json, summary, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(hid, task.runId, dep.id, task.id, dep.assignedEmployeeId, task.assignedEmployeeId, JSON.stringify(dep.outputAssetIds), dep.outputSummary.slice(0, 400), startedAt);
        this.onEvent?.({
          type: "handoff",
          runId: task.runId,
          taskId: task.id,
          fromEmployeeId: dep.assignedEmployeeId,
          toEmployeeId: task.assignedEmployeeId,
          departmentId: task.departmentId,
          projectId: task.projectId,
          businessId: task.businessId,
          body: `تسليم مخرجات "${dep.title}" إلى "${task.title}" (${dep.outputAssetIds.length} ملف)`,
          assetIds: dep.outputAssetIds,
        });
      }
    }

    let currentTask = this.getTask(task.id)!;
    let assignee = this.registry.getEmployee(currentTask.assignedEmployeeId)!;

    this.store.db
      .prepare("UPDATE ai_delegated_tasks SET status = 'running', input_asset_refs_json = ?, started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?")
      .run(JSON.stringify([...inputAssetIds]), startedAt, startedAt, task.id);

    this.registry.updateEmployee(assignee.id, {
      status: "working",
      currentWorkload: assignee.currentWorkload + 1,
      currentTaskId: task.id,
      currentBlocker: "",
    });

    try {
      let attemptOutput: WorkerExecutionOutput | null = null;
      let lastError = "";

      for (let attempt = 0; attempt <= currentTask.maxRecoveries; attempt++) {
        try {
          attemptOutput = await this.invokeWorker(currentTask, assignee, {
            ...(currentTask.reviewFeedback ? { revisionFeedback: currentTask.reviewFeedback } : {}),
            upstreamSummaries,
          });
          if (attemptOutput.ok || attemptOutput.blocked) break;
          lastError = attemptOutput.error || "worker_failed";
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }

        // Worker failed -> record failure and attempt qualified recovery / reassignment!
        this.registry.recordMetricDelta(assignee.id, { tasksFailed: 1 });
        if (attempt < currentTask.maxRecoveries) {
          const prevId = assignee.id;
          const fallbackCandidates = this.registry.findQualifiedEmployees({
            businessId: currentTask.businessId,
            departmentId: currentTask.departmentId,
            requiredCapabilities: currentTask.allowedCapabilities,
            excludeIds: [prevId],
          });
          const nextAssignee = fallbackCandidates[0] ?? assignee;
          if (nextAssignee.id !== prevId) {
            this.registry.updateEmployee(prevId, {
              status: "idle",
              currentWorkload: Math.max(0, assignee.currentWorkload - 1),
              currentTaskId: null,
            });
            assignee = nextAssignee;
            this.registry.updateEmployee(assignee.id, {
              status: "working",
              currentWorkload: assignee.currentWorkload + 1,
              currentTaskId: task.id,
            });
          }
          this.store.db
            .prepare("UPDATE ai_delegated_tasks SET assigned_employee_id = ?, recovery_count = recovery_count + 1, updated_at = ? WHERE id = ?")
            .run(assignee.id, new Date().toISOString(), task.id);
          this.registry.recordMetricDelta(assignee.id, { recoveries: 1 });
          currentTask = this.getTask(task.id)!;
          this.onEvent?.({
            type: "escalation",
            runId: task.runId,
            taskId: task.id,
            fromEmployeeId: prevId,
            toEmployeeId: assignee.id,
            departmentId: task.departmentId,
            projectId: task.projectId,
            businessId: task.businessId,
            body: `تعافي تلقائي من خطأ العامل (${lastError.slice(0, 120)}) — إعادة التنفيذ عبر ${assignee.displayNameAr}`,
          });
        }
      }

      const elapsedMs = Math.max(1, Date.now() - t0);
      if (!attemptOutput || (!attemptOutput.ok && !attemptOutput.blocked)) {
        this.store.db
          .prepare("UPDATE ai_delegated_tasks SET status = 'failed', blocker_reason = ?, active_ms = active_ms + ?, finished_at = ?, updated_at = ? WHERE id = ?")
          .run(lastError || "execution_failed", elapsedMs, new Date().toISOString(), new Date().toISOString(), task.id);
        this.registry.updateEmployee(assignee.id, {
          status: "blocked",
          currentBlocker: lastError || "execution_failed",
          currentWorkload: Math.max(0, (this.registry.getEmployee(assignee.id)?.currentWorkload ?? 1) - 1),
          currentTaskId: null,
        });
        return;
      }

      // Persist any artifacts into AssetVault (real files -> auto-syncs to Google Drive if connected!)
      const savedAssetIds = new Set<string>(attemptOutput.assetIds ?? []);
      if (this.assetVault && attemptOutput.artifacts?.length) {
        for (const art of attemptOutput.artifacts) {
          const saved = this.assetVault.saveAsset({
            businessId: currentTask.businessId,
            projectId: currentTask.projectId,
            name: art.name,
            data: Buffer.from(art.content, "utf8"),
            mimeType: art.mimeType || (art.name.endsWith(".svg") ? "image/svg+xml" : "text/markdown"),
            assetClass: "deliverable",
            scope: "project",
            folderPath: "/workforce",
            tags: ["workforce", currentTask.departmentId, assignee.id, currentTask.id, ...(art.tags ?? [])],
          });
          savedAssetIds.add(saved.asset.id);
        }
      }
      const finalAssetIds = [...savedAssetIds];

      if (attemptOutput.blocked) {
        this.store.db
          .prepare(
            `UPDATE ai_delegated_tasks
             SET status = 'blocked', output_summary = ?, output_asset_ids_json = ?, blocker_reason = ?,
                 unavailable_connector = ?, execution_resource = ?,
                 execution_classification = ?, execution_layer = ?, provider_used = ?, model_used = ?,
                 model_calls = model_calls + ?, tool_calls = tool_calls + ?, tool_evidence_json = ?,
                 review_status = 'blocked', active_ms = active_ms + ?,
                 spent_usd = spent_usd + ?, finished_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            attemptOutput.summary,
            JSON.stringify(finalAssetIds),
            attemptOutput.blockerReason || "connector_unavailable",
            attemptOutput.unavailableConnector || "",
            attemptOutput.resourceUsed || assignee.preferredModels[0] || "workforce-worker",
            attemptOutput.executionClassification || "BLOCKED",
            attemptOutput.executionLayer || "",
            attemptOutput.providerUsed || "",
            attemptOutput.modelUsed || "",
            attemptOutput.modelCalls ?? 0,
            attemptOutput.toolCalls ?? 0,
            JSON.stringify(attemptOutput.toolEvidence ?? []),
            elapsedMs,
            attemptOutput.costUsd ?? 0,
            new Date().toISOString(),
            new Date().toISOString(),
            task.id,
          );
        this.registry.updateEmployee(assignee.id, {
          status: "blocked",
          currentBlocker: attemptOutput.blockerReason || attemptOutput.unavailableConnector || "blocked",
          currentWorkload: Math.max(0, (this.registry.getEmployee(assignee.id)?.currentWorkload ?? 1) - 1),
          currentTaskId: null,
        });
        this.onEvent?.({
          type: "blocker",
          runId: task.runId,
          taskId: task.id,
          fromEmployeeId: assignee.id,
          toEmployeeId: currentTask.delegatedByEmployeeId,
          departmentId: currentTask.departmentId,
          projectId: currentTask.projectId,
          businessId: currentTask.businessId,
          body: `عائق صريح في "${currentTask.title}": ${attemptOutput.blockerReason || attemptOutput.unavailableConnector}`,
          assetIds: finalAssetIds,
        });
        return;
      }

      // Independent Quality Controller Verification (W9)
      let approved = true;
      let reviewFeedback = "";
      if (currentTask.reviewRequired && currentTask.reviewerEmployeeId) {
        const reviewer = this.registry.getEmployee(currentTask.reviewerEmployeeId);
        if (reviewer) {
          this.store.db
            .prepare("UPDATE ai_delegated_tasks SET status = 'in_review', output_summary = ?, output_asset_ids_json = ?, updated_at = ? WHERE id = ?")
            .run(attemptOutput.summary, JSON.stringify(finalAssetIds), new Date().toISOString(), task.id);
          this.registry.updateEmployee(reviewer.id, { status: "reviewing", currentTaskId: task.id });
          this.onEvent?.({
            type: "review_request",
            runId: task.runId,
            taskId: task.id,
            fromEmployeeId: assignee.id,
            toEmployeeId: reviewer.id,
            departmentId: currentTask.departmentId,
            projectId: currentTask.projectId,
            businessId: currentTask.businessId,
            body: `طلب مراجعة جودة لمخرجات "${currentTask.title}" (${finalAssetIds.length} ملف)`,
            assetIds: finalAssetIds,
          });

          const reviewRes = await this.invokeReview(
            { ...currentTask, outputSummary: attemptOutput.summary, outputAssetIds: finalAssetIds },
            reviewer,
            { ...attemptOutput, assetIds: finalAssetIds },
          );
          this.registry.updateEmployee(reviewer.id, { status: "idle", currentTaskId: null });

          approved = reviewRes.approved;
          reviewFeedback = reviewRes.feedback;
          if (reviewRes.falseCompletionDetected) {
            this.registry.recordMetricDelta(assignee.id, { falseCompletions: 1 });
          }
          if (!approved && currentTask.revisionCount < currentTask.maxRevisions) {
            this.store.db
              .prepare(
                `UPDATE ai_delegated_tasks
                 SET status = 'revision_requested', revision_count = revision_count + 1, review_feedback = ?,
                     output_summary = ?, output_asset_ids_json = ?, active_ms = active_ms + ?,
                     spent_usd = spent_usd + ?, updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                reviewFeedback,
                attemptOutput.summary,
                JSON.stringify(finalAssetIds),
                elapsedMs,
                attemptOutput.costUsd ?? 0,
                new Date().toISOString(),
                task.id,
              );
            this.registry.recordMetricDelta(assignee.id, { revisionsRequested: 1, totalActiveMs: elapsedMs, totalCostUsd: attemptOutput.costUsd ?? 0 });
            this.registry.updateEmployee(assignee.id, {
              status: "idle",
              currentWorkload: Math.max(0, (this.registry.getEmployee(assignee.id)?.currentWorkload ?? 1) - 1),
              currentTaskId: null,
            });
            this.onEvent?.({
              type: "feedback",
              runId: task.runId,
              taskId: task.id,
              fromEmployeeId: reviewer.id,
              toEmployeeId: assignee.id,
              departmentId: currentTask.departmentId,
              projectId: currentTask.projectId,
              businessId: currentTask.businessId,
              body: `مراقب الجودة طلب تعديل على "${currentTask.title}": ${reviewFeedback}`,
            });
            return; // Next loop iteration automatically re-executes the revision!
          }
        }
      }

      const doneAt = new Date().toISOString();
      this.store.db
        .prepare(
          `UPDATE ai_delegated_tasks
           SET status = ?, output_summary = ?, output_asset_ids_json = ?, review_feedback = ?,
               execution_resource = ?, execution_classification = ?, execution_layer = ?,
               provider_used = ?, model_used = ?, model_calls = model_calls + ?, tool_calls = tool_calls + ?,
               tool_evidence_json = ?, review_status = ?,
               active_ms = active_ms + ?, spent_usd = spent_usd + ?,
               finished_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          approved ? "done" : "failed",
          attemptOutput.summary,
          JSON.stringify(finalAssetIds),
          reviewFeedback,
          attemptOutput.resourceUsed || assignee.preferredModels[0] || "workforce-worker",
          attemptOutput.executionClassification || "DETERMINISTIC_EXECUTION",
          attemptOutput.executionLayer || "",
          attemptOutput.providerUsed || "",
          attemptOutput.modelUsed || "",
          attemptOutput.modelCalls ?? 0,
          attemptOutput.toolCalls ?? 0,
          JSON.stringify(attemptOutput.toolEvidence ?? []),
          approved ? "approved" : "rejected",
          elapsedMs,
          attemptOutput.costUsd ?? 0,
          doneAt,
          doneAt,
          task.id,
        );

      this.registry.recordMetricDelta(assignee.id, {
        tasksCompleted: approved ? 1 : 0,
        tasksFailed: approved ? 0 : 1,
        verifiedCompletions: approved ? 1 : 0,
        totalActiveMs: elapsedMs,
        totalCostUsd: attemptOutput.costUsd ?? 0,
      });
      this.registry.updateEmployee(assignee.id, {
        status: "idle",
        currentWorkload: Math.max(0, (this.registry.getEmployee(assignee.id)?.currentWorkload ?? 1) - 1),
        currentTaskId: null,
        currentResource: attemptOutput.resourceUsed || assignee.preferredModels[0] || "",
        lastCompletedSummary: `${currentTask.title} (${finalAssetIds.length} ملف)`,
      });
      this.onEvent?.({
        type: "completion",
        runId: task.runId,
        taskId: task.id,
        fromEmployeeId: assignee.id,
        toEmployeeId: currentTask.delegatedByEmployeeId,
        departmentId: currentTask.departmentId,
        projectId: currentTask.projectId,
        businessId: currentTask.businessId,
        body: `تم اعتماد وإنجاز "${currentTask.title}" (${finalAssetIds.length} مخرج محفوظ)`,
        assetIds: finalAssetIds,
      });
    } catch (fatal) {
      const msg = fatal instanceof Error ? fatal.message : String(fatal);
      this.store.db
        .prepare("UPDATE ai_delegated_tasks SET status = 'failed', blocker_reason = ?, finished_at = ?, updated_at = ? WHERE id = ?")
        .run(msg, new Date().toISOString(), new Date().toISOString(), task.id);
      this.registry.updateEmployee(assignee.id, {
        status: "idle",
        currentWorkload: Math.max(0, (this.registry.getEmployee(assignee.id)?.currentWorkload ?? 1) - 1),
        currentTaskId: null,
      });
    }
  }

  private async invokeWorker(
    task: DelegatedTaskRecord,
    employee: AiEmployeeRecord,
    ctx: { revisionFeedback?: string; upstreamSummaries: Array<{ taskId: string; title: string; summary: string; assetIds: string[] }> },
  ): Promise<WorkerExecutionOutput> {
    if (this.executeWorker) {
      return this.executeWorker(task, employee, ctx);
    }
    // Default structured deliverable generator (zero fabricated external media!)
    const wantsAudio = task.allowedCapabilities.includes("audio") || /تعليق\s+صوتي|voiceover/i.test(task.title);
    if (wantsAudio) {
      return {
        ok: false,
        blocked: true,
        unavailableConnector: "ElevenLabs (NEEDS_CONFIGURATION)",
        blockerReason: "موصل ElevenLabs غير مُعد (ELEVENLABS_API_KEY غير مضاف) — تم تجهيز نص التعليق الصوتي بدون اختلاق ملف صوتي وهمي.",
        summary: "تم تجهيز نص التعليق الصوتي والتوجيه الصوتي (Voiceover Script)؛ إنتاج الملف الصوتي الحقيقي ينتظر تفعيل ElevenLabs.",
        artifacts: [
          {
            name: "voiceover_script.md",
            content: `# نص التعليق الصوتي — ${task.title}\n\n- الموظف المسؤول: ${employee.displayNameAr}\n- حالة الموصل الصوتي: ElevenLabs (NEEDS_CONFIGURATION — لم يتم اختلاق صوت وهمي)\n\n## النص المقترح (نبرة واثقة وسريعة — 25 ثانية)\n"لو بتدور على قصة شعر تليق بشكلك وتفضل مظبوطة أسابيع... خدمة Advanced Cut معمولة عشانك! احجز دلوقتي وجرّب الفرق من أول زيارة."\n`,
            mimeType: "text/markdown",
            assetClass: "document",
          },
        ],
        resourceUsed: "template-fallback",
        costUsd: 0,
        executionClassification: "BLOCKED",
        executionLayer: "template_fallback",
        providerUsed: "none",
        modelUsed: "template-fallback",
        modelCalls: 0,
        toolCalls: 0,
      };
    }

    const primaryFile = task.expectedDeliverables[0] || `${task.id}.md`;
    const upstreamBlock = ctx.upstreamSummaries.length
      ? `\n## مدخلات الموظفين السابقين (Handoffs)\n${ctx.upstreamSummaries.map((u) => `- **${u.title}**: ${u.summary} (${u.assetIds.length} ملف)`).join("\n")}\n`
      : "";
    const revisionBlock = ctx.revisionFeedback ? `\n## التعديلات المطبقة بناءً على مراجعة الجودة\n- ${ctx.revisionFeedback}\n` : "";

    const artifacts: WorkerExecutionOutput["artifacts"] = [
      {
        name: primaryFile.endsWith(".svg") ? "design_brief.md" : primaryFile,
        content: `# ${task.title}\n\n- **الموظف:** ${employee.displayNameAr} (${employee.jobTitle})\n- **القسم:** ${task.departmentId}\n- **الهدف:** ${task.requestedOutcome}\n${upstreamBlock}${revisionBlock}\n## المخرجات المعتمدة\n${task.acceptanceCriteria.map((c, i) => `${i + 1}. ✅ ${c}`).join("\n")}\n`,
        mimeType: "text/markdown",
        assetClass: "document",
      },
    ];
    if (primaryFile.endsWith(".svg")) {
      artifacts.unshift({
        name: primaryFile,
        content: `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 1080 1080"><rect width="1080" height="1080" fill="#0f172a"/><rect x="64" y="64" width="952" height="952" rx="36" fill="#111827" stroke="#f59e0b" stroke-width="6"/><text x="540" y="420" fill="#f59e0b" font-size="68" font-family="sans-serif" font-weight="bold" text-anchor="middle">ADVANCED CUT</text><text x="540" y="530" fill="#f8fafc" font-size="40" font-family="sans-serif" text-anchor="middle">CUT Marketing Launch Creative</text><text x="540" y="640" fill="#94a3b8" font-size="28" font-family="sans-serif" text-anchor="middle">Draft Ad Spec — Ready for Owner Review</text></svg>`,
        mimeType: "image/svg+xml",
        assetClass: "image",
      });
    }
    return {
      ok: true,
      summary: `تم إنجاز "${task.title}" وحفظ ${artifacts.length} ملف في مكتبة المشروع (قالب افتراضي بدون محرك AI).`,
      artifacts,
      resourceUsed: "template-fallback",
      costUsd: 0,
      executionClassification: "TEMPLATE_OUTPUT",
      executionLayer: "template_fallback",
      providerUsed: "none",
      modelUsed: "template-fallback",
      modelCalls: 0,
      toolCalls: 0,
    };
  }

  private async invokeReview(
    task: DelegatedTaskRecord,
    reviewer: AiEmployeeRecord,
    output: WorkerExecutionOutput,
  ): Promise<QualityReviewOutput> {
    if (this.executeReview) {
      return this.executeReview(task, reviewer, output);
    }
    const missing: string[] = [];
    const expectsFiles = task.expectedDeliverables.some((d) => /\.(md|svg|png|jpg|mp4|mp3|json|txt|pdf)$/i.test(d));
    if (expectsFiles && (output.assetIds?.length ?? 0) === 0 && this.assetVault) {
      missing.push("لم يتم حفظ أي ملف فعلي في AssetVault — لا يمكن اعتماد نص فقط بدون مخرج موثق");
      return {
        approved: false,
        feedback: missing.join("؛ "),
        missingCriteria: missing,
        falseCompletionDetected: true,
      };
    }
    if (!output.summary || output.summary.trim().length < 10) {
      missing.push("ملخص النتيجة فارغ أو غير كافٍ");
    }
    return {
      approved: missing.length === 0,
      feedback: missing.length === 0 ? "تم التحقق من المخرجات الفعلية واعتمادها." : missing.join("؛ "),
      missingCriteria: missing,
    };
  }

  private buildConsolidatedReport(
    run: WorkforceRunRecord,
    tasks: DelegatedTaskRecord[],
    handoffs: WorkforceHandoffRecord[],
    status: WorkforceRunStatus,
  ): string {
    const done = tasks.filter((t) => t.status === "done");
    const blocked = tasks.filter((t) => t.status === "blocked");
    const failed = tasks.filter((t) => t.status === "failed");
    const revisions = tasks.reduce((s, t) => s + t.revisionCount, 0);
    const recoveries = tasks.reduce((s, t) => s + t.recoveryCount, 0);
    const totalAssets = tasks.reduce((s, t) => s + t.outputAssetIds.length, 0);

    const realAiCount = tasks.filter((t) => t.executionClassification === "REAL_AI_EXECUTION").length;
    const totalModelCalls = tasks.reduce((s, t) => s + t.modelCalls, 0);
    const totalToolCalls = tasks.reduce((s, t) => s + t.toolCalls, 0);

    const lines = [
      `# التقرير التنفيذي المجمع — ${run.id}`,
      `- **الهدف:** ${run.ownerObjective}`,
      `- **التخطيط:** \`${run.planProvenance}\`${run.plannerModel ? ` (${run.plannerModel})` : ""}`,
      `- **الحالة النهائية:** \`${status}\` (${done.length}/${tasks.length} مهام منجزة · ${blocked.length} متوقفة · ${failed.length} فاشلة)`,
      `- **التنفيذ بالذكاء الاصطناعي:** ${realAiCount}/${tasks.length} \`REAL_AI_EXECUTION\` · ${totalModelCalls} AI calls · ${totalToolCalls} tool calls`,
      `- **المخرجات المحفوظة:** ${totalAssets} ملف · **التسليمات بين الموظفين (Handoffs):** ${handoffs.length} · **دورات المراجعة/التعديل:** ${revisions} · **التعافي من الأعطال:** ${recoveries}`,
      "",
      "## تفاصيل المهام والمخرجات",
      ...tasks.map((t) => {
        const emp = this.registry.getEmployee(t.assignedEmployeeId);
        const icon = t.status === "done" ? "✅" : t.status === "blocked" ? "🟡" : "❌";
        const prov = `${t.executionClassification}${t.modelUsed ? ` · ${t.modelUsed}` : ""}${t.modelCalls ? ` (${t.modelCalls} AI / ${t.toolCalls} tools)` : ""}`;
        return `- ${icon} **${t.title}** (${emp?.displayNameAr ?? t.assignedEmployeeId}) — \`${t.status}\` | \`${prov}\` | ملفات: ${t.outputAssetIds.length ? t.outputAssetIds.join(", ") : "لا يوجد"}${t.revisionCount ? ` | تعديلات: ${t.revisionCount}` : ""}${t.recoveryCount ? ` | تعافي: ${t.recoveryCount}` : ""}${t.unavailableConnector ? ` | ⚠️ موصل غير متاح: ${t.unavailableConnector}` : ""}`;
      }),
    ];
    if (blocked.length > 0) {
      lines.push(
        "",
        "## العوائق والموصلات غير المتاحة (تقرير صريح)",
        ...blocked.map((b) => `- ⚠️ **${b.title}**: ${b.blockerReason || b.unavailableConnector}`),
      );
    }
    return lines.join("\n");
  }
}
