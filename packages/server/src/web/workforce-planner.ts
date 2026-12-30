/**
 * W11 — Dynamic Executive Intelligence (General-Purpose AI DAG Planner).
 *
 * Replaces hardcoded campaign-only regex decomposition with a real Executive Director
 * AI planner capable of decomposing ANY unseen business, technical, creative, operational,
 * or customer-service objective into a validated, cycle-free, bounded multi-department DAG.
 */
import type { WorkforceRegistry } from "./workforce-registry.js";
import type {
  ExecutionClassification,
  PlannedSubtaskSpec,
  ThinkingTier,
} from "./workforce-orchestrator.js";
import { hasDependencyCycle, MAX_TASK_FAN_OUT } from "./workforce-orchestrator.js";
import type { WorkforceModelCaller } from "./workforce-agent-runner.js";
import type { ScopedMemoryStore } from "./scoped-memory.js";
import type { ConnectorAuditEntry } from "./capability-router.js";
import { firstJson } from "./brain.js";

export interface DynamicPlanResult {
  specs: PlannedSubtaskSpec[];
  strategySummary: string;
  planProvenance: ExecutionClassification;
  plannerModel: string;
  plannerProvider: string;
  approvalGates: string[];
  estimatedDurationSec: number;
}

export interface DynamicPlannerInput {
  ownerObjective: string;
  businessId: string;
  projectId: string;
  budgetUsd: number;
  registry: WorkforceRegistry;
  scopedMemory?: ScopedMemoryStore;
  capabilityAudit?: ConnectorAuditEntry[];
  callModel: WorkforceModelCaller;
  signal?: AbortSignal;
}

function sanitizeKey(raw: unknown, idx: number): string {
  const s = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return s || `task_${idx + 1}`;
}

function strArr(v: unknown, max = 8): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => String(x || "").trim())
    .filter(Boolean)
    .slice(0, max);
}

function normalizeTier(v: unknown): ThinkingTier {
  const s = String(v || "").toLowerCase();
  if (s === "fast" || s === "smart" || s === "deep") return s;
  return "smart";
}

/**
 * Invokes the Executive Director AI (`deep` tier) to dynamically decompose ANY arbitrary
 * owner objective into a validated, cycle-free, department-scoped DAG of subtasks.
 */
export async function planObjectiveWithAI(input: DynamicPlannerInput): Promise<DynamicPlanResult> {
  const employees = input.registry.listEmployees().filter((e) => e.isActive && e.availability !== "offline");
  const validEmployeeIds = new Set(employees.map((e) => e.id));
  const validDepartments = new Set(input.registry.listDepartments().map((d) => d.id));

  const rosterSummary = employees
    .map(
      (e) =>
        `- ${e.id} | ${e.displayName} (${e.jobTitle}) | dept=${e.departmentId} | caps=[${e.allowedCapabilities.join(",")}] | skills=[${e.skills.slice(0, 5).join(",")}]`,
    )
    .join("\n");

  const memDigest = input.scopedMemory
    ? input.scopedMemory
        .listAuthorizedContext({ businessId: input.businessId, projectId: input.projectId })
        .slice(0, 10)
        .map((m) => `- ${m.memKey}: ${m.valueText.slice(0, 180)}`)
        .join("\n")
    : "";

  const connectorsSummary = (input.capabilityAudit ?? [])
    .map((c) => `- ${c.id}: ${c.status} (${c.details.slice(0, 80)})`)
    .join("\n");

  const system = [
    "You are the Executive Director of Instinct AI Workforce — a real multi-department autonomous AI company.",
    "Your job is to decompose ANY business, marketing, engineering, design, operations, research, or customer-service objective into a clean, parallelizable, cycle-free execution DAG.",
    "",
    "STRICT PLANNING RULES:",
    `1. Create between 2 and ${Math.min(8, MAX_TASK_FAN_OUT)} concrete, non-overlapping subtasks tailored specifically to the owner's objective.`,
    "2. Assign each subtask to the MOST qualified real employee ID from the roster below.",
    "3. Express true dependencies using dependsOnKeys (tasks with no dependencies run in parallel!). NEVER create circular dependencies.",
    "4. Specify concrete file deliverables (e.g. .md, .svg, .json, .html, .ts) and measurable acceptanceCriteria for every task.",
    "5. Assign thinkingTier per task: 'fast' (triage/checks), 'smart' (writing/research/coding/design), 'deep' (architecture/strategy/complex analysis).",
    "6. If an external connector is unavailable (e.g. ElevenLabs audio), still plan the script/preparation task honestly and note the connector requirement in fallbackOption.",
    "7. Respond with ONLY ONE valid JSON object — no markdown fences, no commentary.",
    "",
    "REQUIRED JSON SCHEMA:",
    `{
  "strategySummary": "1-2 sentence executive strategy",
  "estimatedDurationSec": 120,
  "approvalGates": ["owner approval before external publishing"],
  "workBreakdown": [
    {
      "key": "unique_snake_case_key",
      "title": "Clear task title",
      "departmentId": "marketing|engineering|operations|customer_success|executive",
      "preferredEmployeeId": "emp-...",
      "requiredCapabilities": ["research", "write", "storage"],
      "preferredSkills": ["market_analysis"],
      "requestedOutcome": "Specific detailed outcome tailored to this objective",
      "expectedDeliverables": ["filename.md"],
      "acceptanceCriteria": ["Concrete criterion 1", "Concrete criterion 2"],
      "dependsOnKeys": [],
      "budgetShare": 0.25,
      "reviewRequired": true,
      "thinkingTier": "smart",
      "fallbackOption": "What to do if a connector or tool is unavailable"
    }
  ]
}`,
  ].join("\n");

  const prompt = [
    `# Owner Objective\n${input.ownerObjective.trim()}`,
    `\n# Context\nBusiness: ${input.businessId} | Project: ${input.projectId} | Total Budget: $${input.budgetUsd.toFixed(2)}`,
    memDigest ? `\n# Existing Business/Project Memory\n${memDigest}` : "",
    connectorsSummary ? `\n# Connected Capabilities\n${connectorsSummary}` : "",
    `\n# Available Company Roster\n${rosterSummary}`,
  ]
    .filter(Boolean)
    .join("\n");

  const res = await input.callModel({
    tier: "deep",
    preferredModels: ["ai/gemini", "ai/role:reasoning", "ai/deepseek", "ai/auto"],
    system,
    prompt,
    signal: input.signal,
  });

  const parsed = firstJson(res.text);
  const rawList = Array.isArray(parsed?.workBreakdown) ? (parsed.workBreakdown as Array<Record<string, unknown>>) : [];
  if (!parsed || rawList.length === 0) {
    throw new Error(`Executive AI planner returned invalid or empty workBreakdown (${res.modelUsed}).`);
  }

  const seenKeys = new Set<string>();
  const specs: PlannedSubtaskSpec[] = [];
  for (let i = 0; i < Math.min(rawList.length, MAX_TASK_FAN_OUT); i++) {
    const item = rawList[i] || {};
    let key = sanitizeKey(item.key, i);
    while (seenKeys.has(key)) key = `${key}_${i + 1}`;
    seenKeys.add(key);

    const title = String(item.title || "").trim().slice(0, 160);
    const outcome = String(item.requestedOutcome || "").trim().slice(0, 1200);
    if (!title || !outcome) continue;

    const rawDept = String(item.departmentId || "").trim();
    const departmentId = validDepartments.has(rawDept) ? rawDept : "operations";

    const rawEmp = String(item.preferredEmployeeId || "").trim();
    const preferredEmployeeId = validEmployeeIds.has(rawEmp)
      ? rawEmp
      : (employees.find((e) => e.departmentId === departmentId)?.id ?? "emp-project-manager");

    const reqCaps = strArr(item.requiredCapabilities, 6);
    if (!reqCaps.includes("storage")) reqCaps.push("storage");

    const deliverables = strArr(item.expectedDeliverables, 5);
    const criteria = strArr(item.acceptanceCriteria, 6);
    const share = Number(item.budgetShare);
    const budgetUsd = Number(
      Math.max(0.1, Math.min(input.budgetUsd, (Number.isFinite(share) && share > 0 && share <= 1 ? share : 1 / rawList.length) * input.budgetUsd)).toFixed(2),
    );

    specs.push({
      key,
      title,
      departmentId,
      preferredEmployeeId,
      requiredCapabilities: reqCaps,
      preferredSkills: strArr(item.preferredSkills, 6),
      requestedOutcome: outcome,
      expectedDeliverables: deliverables.length ? deliverables : [`${key}.md`],
      acceptanceCriteria: criteria.length ? criteria : ["مخرج كامل ومخصص للهدف ومحفوظ في AssetVault"],
      dependsOnKeys: strArr(item.dependsOnKeys, 6).map((d) => sanitizeKey(d, 0)),
      budgetUsd,
      reviewRequired: item.reviewRequired !== false,
      thinkingTier: normalizeTier(item.thinkingTier),
    });
  }

  if (specs.length === 0) {
    throw new Error("Executive AI planner produced zero valid subtasks after validation.");
  }

  // Filter dependsOnKeys to only existing keys and verify cycle-free DAG
  const validKeys = new Set(specs.map((s) => s.key));
  for (const s of specs) {
    s.dependsOnKeys = s.dependsOnKeys.filter((d) => d !== s.key && validKeys.has(d));
  }
  if (hasDependencyCycle(specs.map((s) => ({ id: s.key, dependencies: s.dependsOnKeys })))) {
    // Strip cyclic edges conservatively rather than failing the whole run
    const seen = new Set<string>();
    for (const s of specs) {
      s.dependsOnKeys = s.dependsOnKeys.filter((d) => seen.has(d));
      seen.add(s.key);
    }
  }

  return {
    specs,
    strategySummary: String(parsed.strategySummary || "").trim().slice(0, 600),
    planProvenance: "REAL_AI_EXECUTION",
    plannerModel: res.modelUsed,
    plannerProvider: res.providerUsed,
    approvalGates: strArr(parsed.approvalGates, 6),
    estimatedDurationSec: Math.max(10, Math.min(3600, Number(parsed.estimatedDurationSec ?? 120))),
  };
}
