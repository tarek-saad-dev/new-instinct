/**
 * System 0 Hot Path Engine (Zero-LLM Reflex Execution with Execution Guard).
 *
 * Executes verified, low/medium-risk, deterministic skills in <150ms without
 * invoking any LLM, supporting real operational skill kinds:
 * - `http_get`     : Authorized internal API read (e.g., Casher/CUT reports, branches)
 * - `file_read`    : Workspace-confined file read (strict traversal guard)
 * - `memory_read`  : Instant retrieval from memory/MEMORY.md
 * - `task_status`  : Instant read of active/recent task board status
 * - `browser_open` : Direct CDP navigation to a known authorized URL (0 LLM calls)
 *
 * Strictly enforces:
 * - Business/Tenant isolation (`businessId`)
 * - Skill promotion gate (ONLY `verified` or `active` skills run on Hot Path)
 * - Risk gate (`high` risk skills are NEVER auto-executed on Hot Path)
 * - Quick precondition validation & Latency Budget profiling
 */
import fs from "node:fs";
import type { StateDir } from "@open-instinct/core";
import { resolveInsideWorkspace } from "../file-tools.js";
import type { LatencyProfiler } from "./profiler.js";

export type SkillRisk = "low" | "medium" | "high";
export type SkillStatus = "draft" | "candidate" | "verified" | "active";
export type HotPathSkillKind = "http_get" | "file_read" | "memory_read" | "task_status" | "browser_open";

export interface HotPathSkill {
  id: string;
  businessId: string;
  title: string;
  /** Regex pattern (case-insensitive) matching the owner's direct intent. */
  matchPattern: string;
  status: SkillStatus;
  risk: SkillRisk;
  kind: HotPathSkillKind;
  /** Target URL (for http_get / browser_open). */
  url?: string;
  /** Relative workspace path (for file_read). */
  filePath?: string;
  /** Optional keyword filter (for memory_read). */
  memoryQuery?: string;
  /** Optional env var name for Bearer auth (never stored raw in JSON). */
  authHeaderEnv?: string;
  timeoutMs?: number;
}

export interface HotPathResult {
  matched: boolean;
  skillId?: string;
  kind?: HotPathSkillKind;
  businessId?: string;
  blockedReason?: string;
  reply?: string;
  totalMs: number;
}

export interface HotPathExecutors {
  listTasks?: () => ReadonlyArray<{ id: string; title: string; status: string; createdAt: string }>;
  openBrowserUrl?: (url: string) => Promise<{ ok?: boolean; text?: string; error?: string; final_url?: string }>;
}

const FILE = "hot-path-skills.json";

export class HotPathEngine {
  private skills: HotPathSkill[];

  constructor(
    private readonly state: StateDir,
    private readonly profiler?: LatencyProfiler,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly executors: HotPathExecutors = {},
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

    // Execution Guard: Promotion Gate + Risk Gate + Preconditions
    const tVal = performance.now();
    if (candidate.status !== "verified" && candidate.status !== "active") {
      this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: false });
      return {
        matched: false,
        skillId: candidate.id,
        kind: candidate.kind,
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
        kind: candidate.kind,
        businessId: candidate.businessId,
        blockedReason: "high_risk_requires_guard_approval",
        totalMs: Math.round(performance.now() - t0),
      };
    }

    const tExec = performance.now();
    try {
      let outputText = "";

      if (candidate.kind === "http_get") {
        const parsedUrl = this.validateHttpUrl(candidate.url);
        if (!parsedUrl) {
          return { matched: false, skillId: candidate.id, blockedReason: "invalid_url", totalMs: Math.round(performance.now() - t0) };
        }
        this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: true });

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
        if (!res.ok) {
          this.profiler?.record({ stage: "localExec", ms: performance.now() - tExec, label: candidate.id, ok: false });
          return { matched: false, skillId: candidate.id, blockedReason: `http_${res.status}`, totalMs: Math.round(performance.now() - t0) };
        }
        outputText = text.slice(0, 4000);
      } else if (candidate.kind === "file_read") {
        const root = this.state.path("workspace");
        const target = candidate.filePath ? resolveInsideWorkspace(root, candidate.filePath) : undefined;
        if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
          this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: false });
          return { matched: false, skillId: candidate.id, blockedReason: "file_not_found_or_outside_workspace", totalMs: Math.round(performance.now() - t0) };
        }
        this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: true });
        outputText = fs.readFileSync(target, "utf8").slice(0, 4000);
      } else if (candidate.kind === "memory_read") {
        this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: true });
        const raw = this.state.readText("memory/MEMORY.md") || "";
        if (candidate.memoryQuery) {
          const re = new RegExp(candidate.memoryQuery, "i");
          const lines = raw.split(/\r?\n/).filter((l) => re.test(l));
          outputText = lines.length ? lines.join("\n").slice(0, 4000) : "(no matching memory entries)";
        } else {
          outputText = raw.slice(0, 4000) || "(memory is empty)";
        }
      } else if (candidate.kind === "task_status") {
        this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: true });
        const tasks = this.executors.listTasks?.() ?? [];
        outputText = tasks.length
          ? tasks.slice(-10).reverse().map((t) => `[${t.status}] ${t.title} (${t.id})`).join("\n")
          : "(no tasks on the board)";
      } else if (candidate.kind === "browser_open") {
        const parsedUrl = this.validateHttpUrl(candidate.url);
        if (!parsedUrl || !this.executors.openBrowserUrl) {
          this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: false });
          return { matched: false, skillId: candidate.id, blockedReason: "browser_unavailable_or_invalid_url", totalMs: Math.round(performance.now() - t0) };
        }
        this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: true });
        const r = await this.executors.openBrowserUrl(parsedUrl.href);
        if (r.error) {
          this.profiler?.record({ stage: "localExec", ms: performance.now() - tExec, label: candidate.id, ok: false });
          return { matched: false, skillId: candidate.id, blockedReason: `browser_error:${r.error}`, totalMs: Math.round(performance.now() - t0) };
        }
        outputText = (r.text || `Opened ${r.final_url || parsedUrl.href}`).slice(0, 4000);
      } else {
        return { matched: false, skillId: candidate.id, blockedReason: "unsupported_kind", totalMs: Math.round(performance.now() - t0) };
      }

      const execMs = performance.now() - tExec;
      const totalMs = Math.round(performance.now() - t0);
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
        kind: candidate.kind,
        businessId: candidate.businessId,
        reply: `[Hot Path: ${candidate.title} — ${totalMs}ms]\n${outputText}`,
        totalMs,
      };
    } catch {
      const totalMs = Math.round(performance.now() - t0);
      this.profiler?.record({ stage: "localExec", ms: performance.now() - tExec, label: candidate.id, ok: false });
      return { matched: false, skillId: candidate.id, blockedReason: "execution_failed", totalMs };
    }
  }

  private validateHttpUrl(raw?: string): URL | null {
    if (!raw) return null;
    try {
      const u = new URL(raw);
      return u.protocol === "http:" || u.protocol === "https:" ? u : null;
    } catch {
      return null;
    }
  }
}
