/**
 * W15.1C — Subscription-Only Execution Policy & Adaptive Admission Control.
 *
 * Enforces strict execution boundaries across ALL workforce roles:
 *   Executive planning, task classification, employee execution, research,
 *   content generation, quality review, recovery, replanning, and summarization.
 *
 * When `mode === "subscription_only"`:
 * - allowPaidModelApiKeys = false
 * - allowFreeModelApiKeys = false
 * - allowSilentApiFallback = false
 * - maxAdditionalSpendUsd = 0
 * - ZERO external inference API keys are permitted; ZERO template substitutes.
 *
 * Preserves existing API-based modes (`hybrid_free`, `api_enabled`) for separate
 * explicitly configured usage without disabling existing services globally.
 */
import os from "node:os";
import type { DurableStore } from "./durable-store.js";

export type WorkforceExecutionMode = "subscription_only" | "hybrid_free" | "api_enabled";

export interface WorkforceExecutionPolicy {
  mode: WorkforceExecutionMode;
  allowPaidModelApiKeys: boolean;
  allowFreeModelApiKeys: boolean;
  allowSilentApiFallback: boolean;
  allowSubscriptionTools: boolean;
  allowAuthorizedBrowserWorkers: boolean;
  allowLocalExecution: boolean;
  allowLocalModels: boolean;
  allowVirtualDesktop: boolean;
  allowAdditionalPurchases: boolean;
  maxAdditionalSpendUsd: number;
  updatedAt: string;
}

export type ExecutionLayerKind =
  | "vps_cli_codex"
  | "vps_cli_antigravity"
  | "vps_cli_claude"
  | "vps_cli_opencode"
  | "vps_cli_kilo"
  | "vps_cli_gemini"
  | "vps_cli_freebuff"
  | "vps_local_ollama"
  | "vps_browser_profile"
  | "vps_virtual_desktop"
  | "local_deterministic"
  | "drvo_providers_api"
  | "configured_provider_api"
  | "paid_api"
  | "template_fallback";

export interface PolicyEvidence {
  policyMode: WorkforceExecutionMode;
  apiKeysUsed: boolean;
  additionalSpendUsd: number;
  allowedLayersChecked: string[];
  rejectedLayers: Array<{ layer: string; reason: string }>;
  verifiedAt: string;
}

export function buildPolicyForMode(mode: WorkforceExecutionMode): WorkforceExecutionPolicy {
  const now = new Date().toISOString();
  if (mode === "subscription_only") {
    return {
      mode: "subscription_only",
      allowPaidModelApiKeys: false,
      allowFreeModelApiKeys: false,
      allowSilentApiFallback: false,
      allowSubscriptionTools: true,
      allowAuthorizedBrowserWorkers: true,
      allowLocalExecution: true,
      allowLocalModels: true,
      allowVirtualDesktop: true,
      allowAdditionalPurchases: false,
      maxAdditionalSpendUsd: 0,
      updatedAt: now,
    };
  }
  if (mode === "api_enabled") {
    return {
      mode: "api_enabled",
      allowPaidModelApiKeys: true,
      allowFreeModelApiKeys: true,
      allowSilentApiFallback: true,
      allowSubscriptionTools: true,
      allowAuthorizedBrowserWorkers: true,
      allowLocalExecution: true,
      allowLocalModels: true,
      allowVirtualDesktop: true,
      allowAdditionalPurchases: false,
      maxAdditionalSpendUsd: 10,
      updatedAt: now,
    };
  }
  // hybrid_free (default preserving existing W0-W15 behavior until switched to subscription_only)
  return {
    mode: "hybrid_free",
    allowPaidModelApiKeys: false,
    allowFreeModelApiKeys: true,
    allowSilentApiFallback: false,
    allowSubscriptionTools: true,
    allowAuthorizedBrowserWorkers: true,
    allowLocalExecution: true,
    allowLocalModels: true,
    allowVirtualDesktop: true,
    allowAdditionalPurchases: false,
    maxAdditionalSpendUsd: 0,
    updatedAt: now,
  };
}

/**
 * Checks whether a specific execution layer is permitted under the active policy.
 * Guarantees subscription_only NEVER touches model API keys or template fallbacks.
 */
export function evaluateLayerEligibility(
  policy: WorkforceExecutionPolicy,
  layer: ExecutionLayerKind | string,
): { allowed: boolean; reason: string } {
  if (layer === "template_fallback") {
    return { allowed: false, reason: "Template output is forbidden as a substitute for real AI execution." };
  }
  if (layer === "paid_api" || layer === "configured_provider_api") {
    if (!policy.allowPaidModelApiKeys) {
      return { allowed: false, reason: `Layer "${layer}" blocked by policy (allowPaidModelApiKeys=false, mode=${policy.mode}).` };
    }
    return { allowed: true, reason: "Paid/configured API explicitly authorized." };
  }
  if (layer === "drvo_providers_api") {
    if (!policy.allowFreeModelApiKeys) {
      return { allowed: false, reason: `Layer "${layer}" blocked by policy (allowFreeModelApiKeys=false, mode=${policy.mode}).` };
    }
    return { allowed: true, reason: "Free gateway inference allowed in current mode." };
  }
  if (layer.startsWith("vps_cli_")) {
    return policy.allowSubscriptionTools
      ? { allowed: true, reason: "Official subscription/CLI worker permitted." }
      : { allowed: false, reason: "Subscription CLI tools disabled by policy." };
  }
  if (layer === "vps_local_ollama") {
    return policy.allowLocalModels
      ? { allowed: true, reason: "Local inference permitted." }
      : { allowed: false, reason: "Local models disabled by policy." };
  }
  if (layer === "vps_browser_profile") {
    return policy.allowAuthorizedBrowserWorkers
      ? { allowed: true, reason: "Authorized browser worker permitted." }
      : { allowed: false, reason: "Browser workers disabled by policy." };
  }
  if (layer === "vps_virtual_desktop") {
    return policy.allowVirtualDesktop
      ? { allowed: true, reason: "On-demand virtual desktop permitted." }
      : { allowed: false, reason: "Virtual desktop disabled by policy." };
  }
  if (layer === "local_deterministic") {
    return policy.allowLocalExecution
      ? { allowed: true, reason: "Local deterministic execution permitted." }
      : { allowed: false, reason: "Local execution disabled by policy." };
  }
  return { allowed: false, reason: `Unrecognized execution layer "${layer}" rejected conservatively.` };
}

/**
 * Strips all external model API key environment variables before spawning any
 * subscription_only CLI subprocess so it is structurally impossible for a worker
 * to accidentally bill or call inference APIs.
 */
export const BLOCKED_MODEL_API_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "XAI_API_KEY",
  "MOONSHOT_API_KEY",
  "ZAI_API_KEY",
  "MINIMAX_API_KEY",
  "ELEVENLABS_API_KEY",
  "AI_PROVIDERS_KEY",
  "CEREBRAS_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
] as const;

export function sanitizeEnvForPolicy(
  baseEnv: NodeJS.ProcessEnv,
  policy: WorkforceExecutionPolicy,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv };
  if (!policy.allowPaidModelApiKeys && !policy.allowFreeModelApiKeys) {
    for (const k of BLOCKED_MODEL_API_ENV_KEYS) {
      delete out[k];
    }
  }
  return out;
}

export class WorkforcePolicyStore {
  private readonly store: DurableStore;

  constructor(store: DurableStore, defaultMode: WorkforceExecutionMode = "hybrid_free") {
    this.store = store;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_workforce_policy (
        id TEXT PRIMARY KEY,
        policy_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const existing = this.store.db.prepare("SELECT policy_json FROM ai_workforce_policy WHERE id = 'active'").get() as
      | { policy_json: string }
      | undefined;
    if (!existing) {
      const initial = buildPolicyForMode(defaultMode);
      this.store.db
        .prepare("INSERT INTO ai_workforce_policy (id, policy_json, updated_at) VALUES ('active', ?, ?)")
        .run(JSON.stringify(initial), initial.updatedAt);
    }
  }

  getPolicy(overrideMode?: WorkforceExecutionMode): WorkforceExecutionPolicy {
    if (overrideMode) return buildPolicyForMode(overrideMode);
    const row = this.store.db.prepare("SELECT policy_json FROM ai_workforce_policy WHERE id = 'active'").get() as
      | { policy_json: string }
      | undefined;
    if (!row) return buildPolicyForMode("hybrid_free");
    try {
      return JSON.parse(row.policy_json) as WorkforceExecutionPolicy;
    } catch {
      return buildPolicyForMode("hybrid_free");
    }
  }

  setMode(mode: WorkforceExecutionMode): WorkforceExecutionPolicy {
    const next = buildPolicyForMode(mode);
    this.store.db
      .prepare(
        `INSERT INTO ai_workforce_policy (id, policy_json, updated_at) VALUES ('active', ?, ?)
         ON CONFLICT(id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(next), next.updatedAt);
    return next;
  }
}

export interface ResourceLimitsSnapshot {
  baseLimits: {
    maxConcurrentCliJobs: number;
    maxActiveBrowserTasks: number;
    maxInteractiveDesktops: number;
    maxHeavyGuiApps: number;
  };
  effectiveLimits: {
    maxConcurrentCliJobs: number;
    maxActiveBrowserTasks: number;
    maxInteractiveDesktops: number;
    maxHeavyGuiApps: number;
  };
  activeUsage: {
    cliJobs: number;
    browserTasks: number;
    interactiveDesktops: number;
    heavyGuiApps: number;
  };
  pressure: {
    level: "normal" | "elevated" | "critical";
    ramUsedPct: number;
    freeRamMb: number;
    cpuLoad1m: number;
    cpuCount: number;
    reason: string;
  };
}

/**
 * Adaptive Global Admission Control (W15.1 Resource Limits):
 * Base targets: 2 CLI jobs, 2 browser tasks, 1 interactive desktop, 1 heavy GUI app.
 * Automatically throttles concurrency under CPU or memory pressure.
 */
export class AdaptiveAdmissionController {
  private readonly base = {
    maxConcurrentCliJobs: 2,
    maxActiveBrowserTasks: 2,
    maxInteractiveDesktops: 1,
    maxHeavyGuiApps: 1,
  };
  private active = {
    cliJobs: 0,
    browserTasks: 0,
    interactiveDesktops: 0,
    heavyGuiApps: 0,
  };

  snapshot(overrideStats?: { ramUsedPct?: number; freeRamMb?: number; cpuLoad1m?: number; cpuCount?: number }): ResourceLimitsSnapshot {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const freeRamMb = overrideStats?.freeRamMb ?? Math.round(freeMem / (1024 * 1024));
    const ramUsedPct = overrideStats?.ramUsedPct ?? Number((((totalMem - freeMem) / Math.max(1, totalMem)) * 100).toFixed(1));
    const cpuCount = overrideStats?.cpuCount ?? Math.max(1, os.cpus().length);
    const cpuLoad1m = overrideStats?.cpuLoad1m ?? Number((os.loadavg()[0] || 0).toFixed(2));

    let level: "normal" | "elevated" | "critical" = "normal";
    let reason = "VPS resources healthy; full base concurrency permitted.";
    const effective = { ...this.base };

    if (ramUsedPct >= 88 || freeRamMb < 1024 || cpuLoad1m >= cpuCount * 1.8) {
      level = "critical";
      reason = `Critical VPS pressure (RAM ${ramUsedPct}%, free ${freeRamMb} MB, load ${cpuLoad1m}/${cpuCount}) — throttling to 1 CLI/browser slot and blocking heavy GUI.`;
      effective.maxConcurrentCliJobs = 1;
      effective.maxActiveBrowserTasks = 1;
      effective.maxInteractiveDesktops = 0;
      effective.maxHeavyGuiApps = 0;
    } else if (ramUsedPct >= 75 || freeRamMb < 2048 || cpuLoad1m >= cpuCount * 1.2) {
      level = "elevated";
      reason = `Elevated VPS pressure (RAM ${ramUsedPct}%, free ${freeRamMb} MB, load ${cpuLoad1m}/${cpuCount}) — reducing CLI/browser concurrency to 1.`;
      effective.maxConcurrentCliJobs = 1;
      effective.maxActiveBrowserTasks = 1;
      effective.maxInteractiveDesktops = 1;
      effective.maxHeavyGuiApps = 0;
    }

    return {
      baseLimits: { ...this.base },
      effectiveLimits: effective,
      activeUsage: { ...this.active },
      pressure: { level, ramUsedPct, freeRamMb, cpuLoad1m, cpuCount, reason },
    };
  }

  tryAcquire(kind: keyof AdaptiveAdmissionController["active"], overrideStats?: { ramUsedPct?: number; freeRamMb?: number; cpuLoad1m?: number; cpuCount?: number }): {
    admitted: boolean;
    reason: string;
    snapshot: ResourceLimitsSnapshot;
  } {
    const snap = this.snapshot(overrideStats);
    const limitMap: Record<keyof AdaptiveAdmissionController["active"], number> = {
      cliJobs: snap.effectiveLimits.maxConcurrentCliJobs,
      browserTasks: snap.effectiveLimits.maxActiveBrowserTasks,
      interactiveDesktops: snap.effectiveLimits.maxInteractiveDesktops,
      heavyGuiApps: snap.effectiveLimits.maxHeavyGuiApps,
    };
    const cap = limitMap[kind];
    if (this.active[kind] >= cap) {
      return {
        admitted: false,
        reason: `Admission limit reached for ${kind}: ${this.active[kind]}/${cap} (${snap.pressure.reason})`,
        snapshot: snap,
      };
    }
    this.active[kind]++;
    return { admitted: true, reason: `Admitted ${kind} (${this.active[kind]}/${cap})`, snapshot: this.snapshot(overrideStats) };
  }

  release(kind: keyof AdaptiveAdmissionController["active"]): void {
    this.active[kind] = Math.max(0, this.active[kind] - 1);
  }
}
