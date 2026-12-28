/**
 * Phase 3.3 — Project Context Engine, Scoped Memory Inheritance & Deterministic Continue Engine.
 *
 * Guarantees:
 * - Strict Memory Inheritance: Personal -> Business -> Project -> Task (higher specificity wins;
 *   NEVER leaks across different businesses).
 * - Dynamic Compact Context Builder: retrieves only relevant, authorized state (< 50ms from SQLite)
 *   instead of dumping complete project history.
 * - Deterministic Project Commands:
 *   - "إيه الجديد النهارده؟" / "إحنا وصلنا لفين؟" (from durable project_events + read_cursor + tasks)
 *   - "كمّل" / "نفذ اللي بعده" (atomic single-execution lock via ResourceLeaseManager so concurrent
 *     requests from two clients execute EXACTLY ONCE, resuming checkpoints or launching nextAction)
 *   - "هات آخر نسخة معتمدة" (from AssetVault approved_revision_id + exact SHA-256)
 *   - "اشتغل بنفس الستايل السابق" (from approved brand decisions + inherited style memory + approved assets)
 */
import type { AssetRecord, AssetVault } from "./asset-vault.js";
import { DEFAULT_BUSINESS_ID, type ProjectEventRecord, type ProjectRecord, type ProjectStore } from "./projects.js";
import type { ResourceLeaseManager } from "./resource-leases.js";
import type { ScopedMemoryEntry, ScopedMemoryStore } from "./scoped-memory.js";
import type { Task, TaskRunner } from "./tasks.js";

export interface InheritedMemoryItem {
  key: string;
  value: string;
  scopeLevel: "personal" | "business" | "project";
  version: number;
  verified: boolean;
  source: string;
}

export interface ProjectContextSnapshot {
  project: ProjectRecord;
  inheritedMemory: InheritedMemoryItem[];
  activeTasks: Array<{ id: string; title: string; status: string; progressPct?: number; waitingFor?: string }>;
  approvedAssets: Array<{
    id: string;
    name: string;
    folderPath: string;
    version: number;
    sha256: string;
    scope: string;
  }>;
  recentEvents: ProjectEventRecord[];
  unreadCount: number;
  nextExecutableAction: string | null;
  promptBlock: string;
  buildMs: number;
}

export interface ContinueResult {
  ok: boolean;
  executed: boolean;
  alreadyRunning?: boolean;
  waitingForOwner?: boolean;
  action: "resumed_checkpoint" | "started_next_action" | "already_running" | "waiting_owner" | "nothing_pending";
  taskId?: string;
  message: string;
}

export interface ProjectCommandResult {
  matched: boolean;
  command?: "whats_new" | "continue" | "approved_assets" | "same_style";
  reply?: string;
  data?: Record<string, unknown>;
  ms: number;
}

const RE_WHATS_NEW = /^(?:إيه|ايه|ما)\s+(?:الجديد|جديد)(?:\s+النهارده|\s+اليوم)?[؟?]?$|^(?:إحنا|احنا)\s+وصلنا\s+لفين[؟?]?$|^what'?s\s+new\??$|^project\s+status$/i;
const RE_CONTINUE = /^(?:تمام[\s،,]*)?(?:كم[ّ]?ل|نف[ّ]?ذ\s+الل?ي\s+بعده|كمل\s+الشغل|continue\s+project)$/i;
const RE_APPROVED_ASSET = /(?:هات|وريني|اعرض|فين)\s+(?:آخر|اخر)\s+(?:نسخة|نسخه|ملف|تصميم)\s+(?:معتمدة|معتمد|معتمدة)/i;
const RE_SAME_STYLE = /(?:اشتغل|اعمل|كم[ّ]?ل)\s+بنفس\s+(?:الستايل|الاسلوب|الأسلوب)\s+(?:السابق|القديم|المعتمد)/i;

export class ProjectContextEngine {
  /** In-process atomic mutex complementing durable ResourceLeaseManager for sub-ms double-click concurrency. */
  private readonly continueInFlight = new Set<string>();

  constructor(
    private readonly projects: ProjectStore,
    private readonly memory: ScopedMemoryStore,
    private readonly vault: AssetVault,
    private readonly tasks: TaskRunner,
    private readonly leases: ResourceLeaseManager,
  ) {}

  /**
   * Resolves scoped memory with strict inheritance:
   * Personal (`personal/default`) -> Business (`<businessId>/default`) -> Project (`<businessId>/<projectId>`).
   * Higher specificity overrides lower specificity; NEVER crosses business boundaries.
   */
  resolveInheritedMemory(businessId: string, projectId: string): InheritedMemoryItem[] {
    const merged = new Map<string, InheritedMemoryItem>();

    const applyEntries = (entries: ScopedMemoryEntry[], level: InheritedMemoryItem["scopeLevel"]) => {
      for (const e of entries) {
        merged.set(e.memKey, {
          key: e.memKey,
          value: e.valueText,
          scopeLevel: level,
          version: e.version,
          verified: e.verified,
          source: e.source,
        });
      }
    };

    // 1. Personal preferences (lowest precedence)
    if (businessId !== DEFAULT_BUSINESS_ID) {
      applyEntries(this.memory.listActive({ businessId: DEFAULT_BUSINESS_ID, projectId: "default" }), "personal");
    }
    // 2. Business-wide knowledge (e.g. CUT brand guidelines, fonts, colors)
    applyEntries(this.memory.listActive({ businessId, projectId: "default" }), "business");
    // 3. Project-specific knowledge (highest precedence)
    if (projectId && projectId !== "default") {
      applyEntries(this.memory.listActive({ businessId, projectId }), "project");
    }

    return Array.from(merged.values());
  }

  /**
   * Dynamically builds a compact, authorized Project Context snapshot (< 50ms).
   */
  buildContext(projectId: string, opts: { maxAssets?: number; maxEvents?: number } = {}): ProjectContextSnapshot | undefined {
    const t0 = performance.now();
    const project = this.projects.getProject(projectId);
    if (!project) return undefined;

    const inheritedMemory = this.resolveInheritedMemory(project.businessId, project.id);
    const projectTasks = this.tasks.list().filter((t) => (t.projectId || "general") === project.id);
    const activeTasks = projectTasks
      .filter((t) => ["queued", "running", "waiting", "paused", "interrupted"].includes(t.status))
      .slice(-10)
      .map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        progressPct: t.progressPct,
        waitingFor: t.waitingFor,
      }));

    const approvedRaw = this.vault.listAssets({
      businessId: project.businessId,
      projectId: project.id,
      includeShared: true,
      approvedOnly: true,
      limit: opts.maxAssets ?? 8,
    });
    const approvedAssets = approvedRaw
      .filter((a) => Boolean(a.approvedRevision))
      .map((a) => ({
        id: a.id,
        name: a.name,
        folderPath: a.folderPath,
        version: a.approvedRevision!.versionNum,
        sha256: a.approvedRevision!.sha256,
        scope: a.scope,
      }));

    const recentEvents = this.projects.listEvents(project.id, { limit: opts.maxEvents ?? 8 });
    const unreadCount = this.projects.unreadCount(project.id);

    const interrupted = projectTasks.find((t) => t.status === "interrupted" || t.status === "paused");
    const nextExecutableAction = interrupted
      ? `استكمال المهمة: ${interrupted.title} (${interrupted.id})`
      : project.nextActions[0] ?? null;

    // Compact prompt block (never dumps raw full history)
    const lines: string[] = [
      `## Active Project Context (${project.name})`,
      `- Business: ${project.businessId} | Project: ${project.id} | Stage: ${project.stage} | Status: ${project.status} (rev ${project.revision})`,
    ];
    if (project.goal) lines.push(`- Goal: ${project.goal}`);
    if (project.latestResult) lines.push(`- Latest verified result: ${project.latestResult}`);
    if (project.blockers.length) lines.push(`- Blockers: ${project.blockers.join("؛ ")}`);
    if (project.nextActions.length) lines.push(`- Next actions: ${project.nextActions.slice(0, 5).join(" → ")}`);
    if (project.approvedDecisions.length) {
      lines.push(
        `- Approved decisions: ${project.approvedDecisions
          .slice(-6)
          .map((d) => d.text)
          .join(" | ")}`,
      );
    }
    if (project.rejectedApproaches.length) {
      lines.push(`- Rejected approaches (do NOT repeat): ${project.rejectedApproaches.slice(-5).join(" | ")}`);
    }
    if (inheritedMemory.length) {
      lines.push(
        `- Inherited Memory: ${inheritedMemory
          .slice(0, 10)
          .map((m) => `[${m.scopeLevel}] ${m.key}=${m.value.slice(0, 120)}`)
          .join(" | ")}`,
      );
    }
    if (approvedAssets.length) {
      lines.push(
        `- Approved Assets: ${approvedAssets
          .map((a) => `${a.name} (id:${a.id} v${a.version} sha:${a.sha256.slice(0, 10)})`)
          .join(", ")}`,
      );
    }

    return {
      project,
      inheritedMemory,
      activeTasks,
      approvedAssets,
      recentEvents,
      unreadCount,
      nextExecutableAction,
      promptBlock: lines.join("\n"),
      buildMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  /**
   * Executes "كمّل" / "نفذ اللي بعده" with atomic single-execution protection so
   * simultaneous requests from two clients NEVER launch duplicate work.
   */
  executeContinue(
    projectId: string,
    opts: { conversationId?: string; actor?: string } = {},
  ): ContinueResult {
    const project = this.projects.getProject(projectId);
    if (!project) {
      return { ok: false, executed: false, action: "nothing_pending", message: "المشروع غير موجود." };
    }

    const leaseName = `project-continue:${project.id}`;
    const ownerKey = `${opts.actor || "owner"}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;

    if (this.continueInFlight.has(project.id)) {
      return {
        ok: true,
        executed: false,
        alreadyRunning: true,
        action: "already_running",
        message: `المشروع «${project.name}» بدأ تنفيذ الخطوة التالية بالفعل.`,
      };
    }

    this.continueInFlight.add(project.id);
    try {
      const acquired = this.leases.acquire({
        resource: leaseName as any,
        ownerKey,
        ownerKind: "agent",
        reason: `continue:${project.id}`,
        ttlMs: 15_000,
      });
      if (!acquired.acquired) {
        return {
          ok: true,
          executed: false,
          alreadyRunning: true,
          action: "already_running",
          message: `المشروع «${project.name}» قيد التنفيذ بالفعل.`,
        };
      }

      const pTasks: Task[] = this.tasks.list().filter((t) => (t.projectId || "general") === project.id);

      // 1. Already has a running or queued task -> never duplicate!
      const alreadyActive = pTasks.find((t) => t.status === "running" || t.status === "queued");
      if (alreadyActive) {
        return {
          ok: true,
          executed: false,
          alreadyRunning: true,
          action: "already_running",
          taskId: alreadyActive.id,
          message: `فيه مهمة شغالة بالفعل في «${project.name}»: ${alreadyActive.title} (${alreadyActive.progressPct ?? 0}%).`,
        };
      }

      // 2. Waiting on owner approval/takeover -> do NOT bypass permissions!
      const waitingTask = pTasks.find((t) => t.status === "waiting");
      if (waitingTask) {
        return {
          ok: true,
          executed: false,
          waitingForOwner: true,
          action: "waiting_owner",
          taskId: waitingTask.id,
          message: `المهمة «${waitingTask.title}» مستنية تدخلك (${waitingTask.waitingFor || "مراجعة"}). راجعها أو وافق عليها الأول.`,
        };
      }

      // 3. Interrupted or paused task -> resume from durable checkpoint!
      const resumable = pTasks.find((t) => t.status === "interrupted" || t.status === "paused");
      if (resumable) {
        const res = this.tasks.resumeFromCheckpoint(resumable.id, "كمّل من آخر Checkpoint محفوظ");
        if (res.ok) {
          this.projects.recordEvent(
            project.id,
            "continue_resumed",
            `استكمال مهمة من Checkpoint: ${resumable.title}`,
            { taskId: resumable.id },
            opts.actor || "owner",
          );
          return {
            ok: true,
            executed: true,
            action: "resumed_checkpoint",
            taskId: resumable.id,
            message: `بدأت أكمّل «${resumable.title}» من آخر نقطة محفوظة بدون إعادة الخطوات السابقة.`,
          };
        }
      }

      // 4. Next executable action from project plan
      if (project.nextActions.length > 0) {
        const [nextStep, ...remaining] = project.nextActions;
        const created = this.tasks.create({
          title: nextStep!.slice(0, 120),
          prompt: nextStep!,
          businessId: project.businessId,
          projectId: project.id,
          conversationId: opts.conversationId,
        });
        this.projects.updateProject(project.id, {
          nextActions: remaining,
          status: "active",
        });
        this.projects.recordEvent(
          project.id,
          "continue_started",
          `بدء الخطوة التالية: ${nextStep}`,
          { taskId: created.id },
          opts.actor || "owner",
        );
        return {
          ok: true,
          executed: true,
          action: "started_next_action",
          taskId: created.id,
          message: `تمام، بدأت الخطوة التالية في «${project.name}»: **${nextStep}**`,
        };
      }

      return {
        ok: true,
        executed: false,
        action: "nothing_pending",
        message: `مفيش خطوات متبقية معلّقة في «${project.name}». قولي إيه الخطوة الجاية اللي تحب نبدأ فيها.`,
      };
    } finally {
      this.continueInFlight.delete(project.id);
      // Keep lease briefly for duplicate-click protection only if we did NOT start a task,
      // otherwise active task check protects against duplicates.
      if (!this.tasks.list().some((t) => (t.projectId || "general") === project.id && (t.status === "running" || t.status === "queued"))) {
        this.leases.release(leaseName as any, ownerKey);
      }
    }
  }

  /**
   * Handles deterministic project commands ("إيه الجديد النهارده؟", "كمّل", "هات آخر نسخة معتمدة",
   * "اشتغل بنفس الستايل السابق") in milliseconds without LLM guesswork.
   */
  handleCommand(
    text: string,
    projectId: string,
    opts: { conversationId?: string; actor?: string } = {},
  ): ProjectCommandResult {
    const t0 = performance.now();
    const clean = text.trim();
    const ms = () => Math.round((performance.now() - t0) * 100) / 100;

    if (RE_WHATS_NEW.test(clean)) {
      const ctx = this.buildContext(projectId);
      if (!ctx) return { matched: false, ms: ms() };
      const wn = this.projects.whatsNew(projectId);
      const unread = wn?.unreadEvents ?? [];
      this.projects.markRead(projectId);

      const parts: string[] = [
        `**ملخص مشروع «${ctx.project.name}»** (${ctx.project.stage} · ${ctx.project.status})`,
      ];
      if (ctx.project.goal) parts.push(`• **الهدف:** ${ctx.project.goal}`);
      if (unread.length) {
        parts.push(`• **الجديد منذ آخر زيارة (${unread.length}):**\n${unread.slice(0, 6).map((e) => `  - ${e.title}`).join("\n")}`);
      } else if (ctx.recentEvents.length) {
        parts.push(`• **آخر نشاط:** ${ctx.recentEvents[0]!.title}`);
      } else {
        parts.push(`• مفيش أحداث جديدة من آخر مرة.`);
      }
      if (ctx.activeTasks.length) {
        parts.push(`• **المهام المفتوحة (${ctx.activeTasks.length}):** ${ctx.activeTasks.map((t) => `${t.title} [${t.status}]`).join("، ")}`);
      }
      if (ctx.project.blockers.length) {
        parts.push(`• **العوائق:** ${ctx.project.blockers.join("، ")}`);
      }
      if (ctx.nextExecutableAction) {
        parts.push(`• **الخطوة الجاية:** ${ctx.nextExecutableAction}`);
      }
      return {
        matched: true,
        command: "whats_new",
        reply: parts.join("\n"),
        data: { unreadCount: unread.length, activeTasks: ctx.activeTasks.length, nextAction: ctx.nextExecutableAction },
        ms: ms(),
      };
    }

    if (RE_CONTINUE.test(clean)) {
      const res = this.executeContinue(projectId, opts);
      return {
        matched: true,
        command: "continue",
        reply: res.message,
        data: res as unknown as Record<string, unknown>,
        ms: ms(),
      };
    }

    if (RE_APPROVED_ASSET.test(clean)) {
      const project = this.projects.getProject(projectId);
      if (!project) return { matched: false, ms: ms() };
      const approved: AssetRecord[] = this.vault.listAssets({
        businessId: project.businessId,
        projectId: project.id,
        includeShared: true,
        approvedOnly: true,
        limit: 5,
      });
      if (!approved.length) {
        return {
          matched: true,
          command: "approved_assets",
          reply: `مفيش ملفات معتمدة حاليًا في مشروع «${project.name}».`,
          data: { assets: [] },
          ms: ms(),
        };
      }
      const list = approved
        .map(
          (a) =>
            `- **${a.name}** (${a.folderPath}) · v${a.approvedRevision?.versionNum ?? 1} · SHA-256: \`${a.approvedRevision?.sha256.slice(0, 12)}\` · [تحميل النسخة المعتمدة](/api/assets/${a.id}/content?approved=true)`,
        )
        .join("\n");
      return {
        matched: true,
        command: "approved_assets",
        reply: `**آخر النسخ المعتمدة في «${project.name}»:**\n${list}`,
        data: { assets: approved },
        ms: ms(),
      };
    }

    if (RE_SAME_STYLE.test(clean)) {
      const ctx = this.buildContext(projectId);
      if (!ctx) return { matched: false, ms: ms() };
      const styleMemory = ctx.inheritedMemory.filter((m) => /style|brand|font|color|ستايل|خط|لون|هوية/i.test(`${m.key} ${m.value}`));
      const summary = [
        `**مرجع الستايل المعتمد لمشروع «${ctx.project.name}»:**`,
        styleMemory.length
          ? styleMemory.map((m) => `• [${m.scopeLevel}] ${m.key}: ${m.value}`).join("\n")
          : "• تم تحميل قرارات المشروع المعتمدة وملفات الهوية.",
        ctx.project.approvedDecisions.length
          ? `• **القرارات المعتمدة:** ${ctx.project.approvedDecisions.slice(-4).map((d) => d.text).join(" | ")}`
          : "",
        ctx.approvedAssets.length
          ? `• **ملفات مرجعية معتمدة:** ${ctx.approvedAssets.slice(0, 4).map((a) => `${a.name} (v${a.version})`).join("، ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      return {
        matched: true,
        command: "same_style",
        reply: summary,
        data: { styleMemory, approvedAssets: ctx.approvedAssets },
        ms: ms(),
      };
    }

    return { matched: false, ms: ms() };
  }
}
