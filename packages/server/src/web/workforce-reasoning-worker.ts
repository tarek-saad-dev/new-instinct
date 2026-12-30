/**
 * W15.1D — Model-Independent Reasoning Worker (Subscription-Only Aware).
 *
 * Centralizes ALL reasoning calls across Executive planning, task classification,
 * employee execution, research, content generation, quality review, recovery,
 * replanning, and summarization behind the active WorkforceExecutionPolicy.
 *
 * Strict Enforcement:
 * - When `policy.mode === "subscription_only"`:
 *   * ONLY eligible EXECUTION_VERIFIED / AUTHENTICATED Native CLI workers
 *     (Codex CLI, Antigravity CLI, Claude Code, OpenCode, Kilo, Gemini CLI, Ollama)
 *     or authorized browser workers are invoked.
 *   * NEVER calls external model API keys (Gemini/Groq/OpenRouter/OpenAI/Anthropic APIs).
 *   * NEVER silently falls back to API keys or template outputs.
 *   * If no eligible subscription worker is authenticated/verified yet, throws a clear
 *     `SubscriptionResourceUnavailableError` containing exact assisted sign-in steps so
 *     the task is durably persisted as BLOCKED / HUMAN_INPUT_REQUIRED.
 * - When `policy.mode === "hybrid_free" | "api_enabled"`:
 *   * Prefers verified Layer 1 CLI workers if available, then delegates to the existing
 *     API/Hub caller (preserving all existing W0-W15 behavior without global disruption).
 */
import type { WorkforceModelCallRequest, WorkforceModelCallResult, WorkforceModelCaller } from "./workforce-agent-runner.js";
import type { NativeCliWorkerId, NativeCliWorkerRuntime } from "./native-cli-runtime.js";
import {
  evaluateLayerEligibility,
  type PolicyEvidence,
  type WorkforceExecutionMode,
  type WorkforcePolicyStore,
} from "./workforce-policy.js";

export class SubscriptionResourceUnavailableError extends Error {
  readonly code = "SUBSCRIPTION_RESOURCE_UNAVAILABLE";
  readonly policyEvidence: PolicyEvidence;
  readonly signInActions: Array<{ workerId: string; state: string; command: string; guidance: string }>;

  constructor(
    message: string,
    policyEvidence: PolicyEvidence,
    signInActions: Array<{ workerId: string; state: string; command: string; guidance: string }>,
  ) {
    super(message);
    this.name = "SubscriptionResourceUnavailableError";
    this.policyEvidence = policyEvidence;
    this.signInActions = signInActions;
  }
}

export interface ReasoningWorkerDeps {
  policyStore: WorkforcePolicyStore;
  cliRuntime: NativeCliWorkerRuntime;
  /** Existing ProviderHub / API caller — ONLY invoked when active policy permits API/Hub inference! */
  apiFallbackCaller?: WorkforceModelCaller;
}

const PRIORITY_CLI_ORDER: NativeCliWorkerId[] = ["codex", "antigravity", "claude", "opencode", "kilo", "gemini", "ollama"];

export class WorkforceReasoningWorker {
  private readonly deps: ReasoningWorkerDeps;

  constructor(deps: ReasoningWorkerDeps) {
    this.deps = deps;
  }

  /**
   * Builds a WorkforceModelCaller bound to a specific policy mode (or the active persisted policy).
   * Records verifiable PolicyEvidence proving whether any model API key was used.
   */
  createCaller(opts: {
    overrideMode?: WorkforceExecutionMode;
    taskId?: string;
    employeeId?: string;
    onEvidence?: (ev: PolicyEvidence) => void;
  } = {}): WorkforceModelCaller {
    return async (req: WorkforceModelCallRequest): Promise<WorkforceModelCallResult> => {
      const policy = this.deps.policyStore.getPolicy(opts.overrideMode);
      const allowedLayersChecked: string[] = [];
      const rejectedLayers: Array<{ layer: string; reason: string }> = [];

      // 1. Audit eligible Layer 1 Native CLI workers first (Codex -> Antigravity -> Claude -> OpenCode -> Kilo -> Gemini -> Ollama)
      const statuses = await this.deps.cliRuntime.auditWorkers();
      const statusMap = new Map(statuses.map((s) => [s.id, s]));

      const eligibleCliWorkers = PRIORITY_CLI_ORDER.filter((id) => {
        const st = statusMap.get(id);
        if (!st) return false;
        const gate = evaluateLayerEligibility(policy, st.executionLayer);
        if (!gate.allowed) {
          rejectedLayers.push({ layer: st.executionLayer, reason: gate.reason });
          return false;
        }
        allowedLayersChecked.push(st.executionLayer);
        return st.state === "EXECUTION_VERIFIED" || st.state === "AUTHENTICATED";
      });

      const combinedPrompt = `${req.system}\n\n---\n\n${req.prompt}`;
      const cliErrors: string[] = [];

      for (const workerId of eligibleCliWorkers) {
        const st = statusMap.get(workerId)!;
        const job = await this.deps.cliRuntime.runJob({
          workerId,
          prompt: combinedPrompt,
          policy,
          taskId: opts.taskId,
          employeeId: opts.employeeId,
          cleanupWorkDir: true,
        });
        if (job.status === "completed" && job.outputText.trim().length > 0) {
          opts.onEvidence?.({
            policyMode: policy.mode,
            apiKeysUsed: false,
            additionalSpendUsd: 0,
            allowedLayersChecked,
            rejectedLayers,
            verifiedAt: new Date().toISOString(),
          });
          return {
            text: job.outputText,
            providerUsed: `cli:${workerId}`,
            modelUsed: st.version ? `${workerId} (${st.version})` : workerId,
            executionLayer: st.executionLayer,
            durationMs: job.durationMs,
            costUsd: 0,
          };
        }
        cliErrors.push(`${workerId}: ${job.status} (${job.stderrExcerpt.slice(0, 80)})`);
      }

      // 2. Check if policy permits API/Hub inference fallback (STRICTLY FORBIDDEN in subscription_only!)
      const apiGate = evaluateLayerEligibility(policy, "drvo_providers_api");
      if (!apiGate.allowed || !this.deps.apiFallbackCaller) {
        rejectedLayers.push({ layer: "drvo_providers_api", reason: apiGate.reason });
        const evidence: PolicyEvidence = {
          policyMode: policy.mode,
          apiKeysUsed: false,
          additionalSpendUsd: 0,
          allowedLayersChecked,
          rejectedLayers,
          verifiedAt: new Date().toISOString(),
        };
        opts.onEvidence?.(evidence);

        const signInActions = statuses
          .filter((s) => s.headlessSupported && (s.state === "NOT_INSTALLED" || s.state === "NEEDS_LOGIN" || s.state === "INSTALLED"))
          .slice(0, 4)
          .map((s) => ({
            workerId: s.id,
            state: s.state,
            command: s.signInCommand,
            guidance: s.signInGuidance,
          }));

        throw new SubscriptionResourceUnavailableError(
          `[subscription_only] No authenticated/verified subscription CLI worker is ready (${cliErrors.join("; ") || "0 authenticated CLIs"}). External model API keys and silent API fallback are strictly blocked. Next action: deploy worker-cli container and authenticate Codex (\`codex login --device-auth\`) or Antigravity (\`GEMINI_FORCE_FILE_STORAGE=true agy\`).`,
          evidence,
          signInActions,
        );
      }

      // 3. Non-subscription_only modes (`hybrid_free` / `api_enabled`): preserve existing Hub/API caller
      allowedLayersChecked.push("drvo_providers_api");
      const res = await this.deps.apiFallbackCaller(req);
      opts.onEvidence?.({
        policyMode: policy.mode,
        apiKeysUsed: true,
        additionalSpendUsd: res.costUsd ?? 0,
        allowedLayersChecked,
        rejectedLayers,
        verifiedAt: new Date().toISOString(),
      });
      return res;
    };
  }
}
