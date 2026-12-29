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
import { extractExplicitBrowserSearch } from "./goal-contract.js";

export type SkillRisk = "low" | "medium" | "high";
export type SkillStatus = "draft" | "candidate" | "verified" | "active";
export type HotPathSkillKind = "http_get" | "file_read" | "memory_read" | "task_status" | "browser_open" | "browser_search";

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
  autoMatched?: boolean;
  blockedReason?: string;
  reply?: string;
  totalMs: number;
}

const KNOWN_SAFE_SITES: Record<string, { title: string; url: string }> = {
  google: { title: "Google", url: "https://www.google.com" },
  جوجل: { title: "Google", url: "https://www.google.com" },
  github: { title: "GitHub", url: "https://github.com" },
  جيتهاب: { title: "GitHub", url: "https://github.com" },
  youtube: { title: "YouTube", url: "https://www.youtube.com" },
  يوتيوب: { title: "YouTube", url: "https://www.youtube.com" },
  gemini: { title: "Google Gemini", url: "https://gemini.google.com/app" },
  "google gemini": { title: "Google Gemini", url: "https://gemini.google.com/app" },
  جيميناي: { title: "Google Gemini", url: "https://gemini.google.com/app" },
  chatgpt: { title: "ChatGPT", url: "https://chatgpt.com" },
  wikipedia: { title: "Wikipedia", url: "https://www.wikipedia.org" },
};

/** Rejects automatic reflex when the user asks for multi-step interaction, extraction, or risky actions. */
const EXTRA_ACTION_RE =
  /\b(click|fill|type|search for|find|extract|top \d+|summarize|compare|generate|draw|create|write|login|sign in|buy|delete|pay|send|and then|headlines|articles|facts)\b|اضغط|دوس|اكتب|ابحث عن|استخرج|أول \d+|لخص|قارن|اعمل صورة|ارسم|سجل دخول|احذف|ادفع|وبعدين|ثم|أخبار|معلومتين/i;

function matchBuiltinReflex(order: string): HotPathSkill | null {
  const t = order.trim();
  if (!t || t.length > 220) return null;

  // 1. Instant task board status
  if (/^(اعرض المهام الحالية|اعرض المهام|حالة المهام|قائمة المهام|show tasks|list tasks|task status)[.!؟?]?$/i.test(t)) {
    return {
      id: "auto-task-status",
      businessId: "*",
      title: "Current Tasks",
      matchPattern: ".*",
      status: "active",
      risk: "low",
      kind: "task_status",
    };
  }

  // 2. Instant saved memory read
  if (/^(اقرأ الذاكرة المحفوظة|اعرض الذاكرة|اقرأ الذاكرة|read memory|show memory)[.!؟?]?$/i.test(t)) {
    return {
      id: "auto-memory-read",
      businessId: "*",
      title: "Saved Memory",
      matchPattern: ".*",
      status: "active",
      risk: "low",
      kind: "memory_read",
    };
  }

  // 3. Explicit deterministic browser search (e.g. "اكتب على جوجل ...", "search google for ...")
  // Runs directly via CDP search URL so the browser opens & shows real results in <1.5s without LLM lecturing.
  const searchHit = extractExplicitBrowserSearch(t);
  if (searchHit) {
    const searchUrl =
      searchHit.engine === "youtube"
        ? `https://www.youtube.com/results?search_query=${encodeURIComponent(searchHit.query)}`
        : `https://www.google.com/search?q=${encodeURIComponent(searchHit.query)}`;
    return {
      id: `auto-search-${searchHit.engine}`,
      businessId: "*",
      title: `Search ${searchHit.engine === "youtube" ? "YouTube" : "Google"}: ${searchHit.query.slice(0, 60)}`,
      matchPattern: ".*",
      status: "active",
      risk: "low",
      kind: "browser_search",
      url: searchUrl,
    };
  }

  // 4. Direct safe website open (with optional URL/title verification only — no extra actions!)
  if (EXTRA_ACTION_RE.test(t)) return null;

  // Explicit http(s) URL open: e.g. "افتح موقع https://example.com في المتصفح الداخلي وقولي الرابط النهائي وعنوان الصفحة"
  const urlMatch = /^(?:افتح(?:\s+موقع)?|open(?:\s+site)?)\s+(https?:\/\/[^\s،,]+)(?:\s+(?:في\s+المتصفح(?:\s+الداخلي)?|in\s+(?:the\s+)?browser))?(?:\s+(?:وقولي\s+الرابط\s+النهائي\s+وعنوان\s+الصفحة(?:\s+في\s+سطر\s+واحد)?|وقولي\s+عنوان(?:ها|\s+الصفحة)|and\s+tell\s+me\s+(?:the\s+)?(?:final\s+url|title)))?[.!؟?]?$/i.exec(t);
  if (urlMatch?.[1]) {
    return {
      id: "auto-open-url",
      businessId: "*",
      title: `Open ${urlMatch[1]}`,
      matchPattern: ".*",
      status: "active",
      risk: "low",
      kind: "browser_open",
      url: urlMatch[1].replace(/[.,!؟?]+$/, ""),
    };
  }

  // Named known site open: e.g. "افتح Google", "افتح GitHub", "open youtube", "افتح جوجل في المتصفح"
  const siteMatch = /^(?:افتح(?:\s+موقع)?|open(?:\s+site)?)\s+([a-z\u0600-\u06FF]+(?:\s+[a-z\u0600-\u06FF]+)?)(?:\s+(?:في\s+المتصفح(?:\s+الداخلي)?|in\s+(?:the\s+)?browser))?[.!؟?]?$/i.exec(t);
  if (siteMatch?.[1]) {
    const known = KNOWN_SAFE_SITES[siteMatch[1].toLowerCase()];
    if (known) {
      return {
        id: `auto-open-${known.title.toLowerCase().replace(/\s+/g, "-")}`,
        businessId: "*",
        title: `Open ${known.title}`,
        matchPattern: ".*",
        status: "active",
        risk: "low",
        kind: "browser_open",
        url: known.url,
      };
    }
  }

  return null;
}

export interface HotPathExecutors {
  listTasks?: () => ReadonlyArray<{ id: string; title: string; status: string; createdAt: string }>;
  openBrowserUrl?: (url: string) => Promise<{ ok?: boolean; text?: string; error?: string; final_url?: string }>;
  /** Independent resource guard: returns false if a human actively holds the browser lease. */
  canUseBrowser?: () => boolean;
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
    let autoMatched = false;
    let candidate = this.skills.find((s) => {
      if (s.businessId !== businessId && s.businessId !== "*") return false;
      try {
        return new RegExp(s.matchPattern, "i").test(trimmed);
      } catch {
        return false;
      }
    });
    if (!candidate) {
      const builtin = matchBuiltinReflex(trimmed);
      if (builtin) {
        candidate = builtin;
        autoMatched = true;
      }
    }
    this.profiler?.record({ stage: "routing", ms: performance.now() - tRoute, label: autoMatched ? "hot-path-auto" : "hot-path-match", ok: true });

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
      } else if (candidate.kind === "browser_open" || candidate.kind === "browser_search") {
        if (this.executors.canUseBrowser && !this.executors.canUseBrowser()) {
          this.profiler?.record({ stage: "stateValidation", ms: performance.now() - tVal, label: candidate.id, ok: false });
          return { matched: false, skillId: candidate.id, blockedReason: "browser_held_by_human", totalMs: Math.round(performance.now() - t0) };
        }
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
        const pageLines = (r.text || "").split(/\r?\n/);
        const titleLine = pageLines.find((l) => l.startsWith("Page: "))?.slice(6).trim();
        const addrLine = r.final_url || pageLines.find((l) => l.startsWith("Address: "))?.slice(9).trim() || parsedUrl.href;
        outputText =
          candidate.kind === "browser_search"
            ? `تم تنفيذ البحث وفتح صفحة النتائج في المتصفح (الصفحة مفتوحة أمامك الآن):\n${titleLine ? `Page: ${titleLine}\n` : ""}Address: ${addrLine}`
            : titleLine
              ? `Page: ${titleLine}\nAddress: ${addrLine}`
              : `Address: ${addrLine}`;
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
        autoMatched,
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
