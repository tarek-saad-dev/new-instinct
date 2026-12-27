/**
 * Phase 1 System 0 Hot Path Engine (Zero-LLM Reflex Execution with Execution Guard).
 *
 * Executes verified, low-risk, deterministic skills (e.g., direct owned API reads or
 * known local checks) in 20-150ms without invoking any LLM, while enforcing:
 * - Business/Tenant isolation (businessId)
 * - Skill promotion gate (ONLY "verified" or "active" skills run on Hot Path)
 * - Risk gate (HIGH risk skills are NEVER auto-executed on Hot Path)
 * - Quick precondition validation & Latency Budget profiling
 */
import type { StateDir } from "@open-instinct/core";
import type { LatencyProfiler } from "./profiler.js";

export type SkillRisk = "low" | "medium" | "high";
export type SkillStatus = "draft" | "candidate" | "verified" | "active";

export interface HotPathSkill {
  id: string;
  businessId: string;
  title: string;
  /** Regex pattern (case-insensitive) matching the owner's direct intent. */
  matchPattern: string;
  status: SkillStatus;
  risk: SkillRisk;
  kind: "http_get";
  url: string;
  /** Optional header name from process env, never stored raw in JSON. */
  authHeaderEnv?: string;
  timeoutMs?: number;
  /** Optional key path in JSON response to summarize cleanly. */
  summaryTemplate?: string;
}

export interface HotPathResult {
  matched: boolean;
  skillId?: string;
  businessId?: string;
  blockedReason?: string;
  reply?: string;
  totalMs: number;
}

const FILE = "hot-path-skills.json";

export class HotPathEngine {
  private skills: HotPathSkill[];

  constructor(
    private readonly state: StateDir,
    private readonly profiler?: LatencyProfiler,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.skills = state.readJson<HotPathSkill[]>(FILE, []);
  }

  list(): readonly HotPathSkill[] {
    return this.skills;
  }

  register(skill: HotPathSkill): void {
    const idx = this.skills.findIndex((s) => s.id === skill.id && s.businessId === skill.businessId);
    if (idx >= 0) this.skills[idx] = skill;
    else this.skills.push(skill);
    this.state.writeJson(FILE, this.skills);
  }

  remove(id: string, businessId?: string): boolean {
    const before = this.skills.length;
    this.skills = this.skills.filter((s) => !(s.id === id && (!businessId || s.businessId === businessId)));
    if (this.skills.length === before) return false;
    this.state.writeJson(FILE, this.skills);
    return true;
  }

  /**
   * Attempts zero-LLM Hot Path execution for an owner's order.
   * Returns `{ matched: false }` when no verified low/medium-risk skill matches,
   * seamlessly handing off to Cold Path (System 1 / System 2).
   */
  async tryExecute(order: string, businessId = "default"): Promise<HotPathResult> {
    const t0 = performance.now();
    const trimmed = order.trim();
    if (!trimmed) return { matched: false, totalMs: 0 };

    const tRoute = performance.now();
    const candidate = this.skills.find((s) => {
      if (s.businessId !== businessId && s.businessId !== "*") return false;
      try {
        return new RegExp(s.matchPattern, "i").test(trimmed);
      } catch {
        return false;
      }
    });
    this.profiler?.record({ stage: "routing", ms: performance.now() - tRoute, label: "hot-path-match", ok: true });

    if (!candidate) {
      return { matched: false, totalMs: Math.round(performance.now() - t0) };
    }

    // Execution Guard: enforce Promotion Gate + Risk Gate + State Precondition
    const tVal = performance.now();
    if (candidate.status !== "verified" && candidate.status !== "active") {
      this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: false });
      return {
        matched: false,
        skillId: candidate.id,
        businessId: candidate.businessId,
        blockedReason: `skill_status_${candidate.status}`,
        totalMs: Math.round(performance.now() - t0),
      };
    }

    if (candidate.risk === "high") {
      this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: false });
      return {
        matched: false,
        skillId: candidate.id,
        businessId: candidate.businessId,
        blockedReason: "high_risk_requires_guard_approval",
        totalMs: Math.round(performance.now() - t0),
      };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(candidate.url);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") throw new Error("bad_proto");
    } catch {
      return { matched: false, skillId: candidate.id, blockedReason: "invalid_url", totalMs: Math.round(performance.now() - t0) };
    }
    this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: true });

    // Execute Hot Path direct API call
    const tExec = performance.now();
    try {
      const headers: Record<string, string> = {};
      if (candidate.authHeaderEnv && this.env[candidate.authHeaderEnv]) {
        headers.authorization = `Bearer ${this.env[candidate.authHeaderEnv]}`;
      }
      const res = await this.fetchImpl(parsedUrl.href, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(candidate.timeoutMs ?? 5000),
      });
      const text = await res.text();
      const execMs = performance.now() - tExec;
      const totalMs = Math.round(performance.now() - t0);

      if (!res.ok) {
        this.profiler?.record({ stage: "localExec", ms: execMs, label: candidate.id, ok: false });
        return { matched: false, skillId: candidate.id, blockedReason: `http_${res.status}`, totalMs };
      }

      this.profiler?.record({ stage: "localExec", ms: execMs, label: candidate.id, ok: true });
      this.profiler?.record({
        stage: "hotPath",
        ms: totalMs,
        label: `${candidate.businessId}/${candidate.id}`,
        ok: true,
      });

      return {
        matched: true,
        skillId: candidate.id,
        businessId: candidate.businessId,
        reply: `[Hot Path: ${candidate.title} — ${totalMs}ms]\n${text.slice(0, 4000)}`,
        totalMs,
      };
    } catch {
      const totalMs = Math.round(performance.now() - t0);
      this.profiler?.record({ stage: "localExec", ms: performance.now() - tExec, label: candidate.id, ok: false });
      return { matched: false, skillId: candidate.id, blockedReason: "fetch_failed", totalMs };
    }
  }
}
