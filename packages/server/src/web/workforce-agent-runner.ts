/**
 * W10 — Real Employee Intelligence Engine for Instinct AI Workforce.
 *
 * Replaces template-only employee execution with a genuine, bounded, multi-step
 * tool-using autonomous agent loop powered by Instinct's zero-API-cost providers
 * (DRVO AI Providers / ProviderHub / subscription workers).
 *
 * Features:
 * - 3 Thinking Tiers (fast / smart / deep) with automatic fallback across live Hub models
 * - Role-specific system instructions + authorized ScopedMemory + real upstream AssetVault contents
 * - Scoped callable tools: web_search, fetch_url, asset_read, asset_save, memory_read, memory_write, check_connector
 * - Hard per-task budgets: maxModelCalls, maxToolCalls, timeoutMs
 * - Strict Anti-Simulation Provenance: NEVER mislabels template/fallback output as REAL_AI_EXECUTION
 * - Honest connector blocking: writes real AI scripts/briefs when external media tools (e.g. ElevenLabs)
 *   are unconfigured, and marks the task BLOCKED without fabricating fake audio/video
 */
import type { AiEmployeeRecord } from "./workforce-registry.js";
import type {
  DelegatedTaskRecord,
  ExecutionClassification,
  ThinkingTier,
  ToolEvidenceRecord,
  WorkerExecutionOutput,
} from "./workforce-orchestrator.js";
import type { AssetVault } from "./asset-vault.js";
import type { ScopedMemoryStore } from "./scoped-memory.js";
import type { ConnectorAuditEntry, CapabilityRouter } from "./capability-router.js";
import { detectDeliverableIncompleteness } from "./workforce-truncation.js";
import { SubscriptionResourceUnavailableError } from "./workforce-reasoning-worker.js";
import { firstJson } from "./brain.js";

export interface WorkforceModelCallRequest {
  tier: ThinkingTier;
  preferredModels?: string[];
  system: string;
  prompt: string;
  signal?: AbortSignal;
}

export interface WorkforceModelCallResult {
  text: string;
  providerUsed: string;
  modelUsed: string;
  executionLayer: string;
  durationMs: number;
  costUsd?: number;
}

export type WorkforceModelCaller = (req: WorkforceModelCallRequest) => Promise<WorkforceModelCallResult>;

export interface EmployeeToolDefinition {
  name: string;
  description: string;
  argsSchema: string;
  requiredCapabilities?: string[];
  execute: (args: Record<string, unknown>, ctx: EmployeeToolContext) => Promise<{ ok: boolean; output: string; assetId?: string }>;
}

export interface EmployeeToolContext {
  task: DelegatedTaskRecord;
  employee: AiEmployeeRecord;
  assetVault?: AssetVault;
  scopedMemory?: ScopedMemoryStore;
  capabilityRouter?: CapabilityRouter;
  savedAssetIds: Set<string>;
  fetchImpl: typeof fetch;
}

export interface WorkforceAgentRunnerDeps {
  callModel: WorkforceModelCaller;
  assetVault?: AssetVault;
  scopedMemory?: ScopedMemoryStore;
  capabilityRouter?: CapabilityRouter;
  extraTools?: EmployeeToolDefinition[];
  fetchImpl?: typeof fetch;
  getCapabilityAudit?: () => ConnectorAuditEntry[];
  /** Hard safety budgets per delegated task execution. */
  maxModelCalls?: number;
  maxToolCalls?: number;
  timeoutMs?: number;
}

/** Selects the appropriate thinking tier for a task + employee role. */
export function selectThinkingTier(task: DelegatedTaskRecord, employee: AiEmployeeRecord): ThinkingTier {
  if (task.thinkingTier === "fast" || task.thinkingTier === "smart" || task.thinkingTier === "deep") {
    return task.thinkingTier;
  }
  const titleAndOutcome = `${task.title} ${task.requestedOutcome}`.toLowerCase();
  if (
    employee.departmentId === "executive" ||
    employee.id === "emp-quality-controller" ||
    employee.id === "emp-tech-director" ||
    /architect|strategy|plan|review|audit|security|معماري|استراتيجي|مراجعة|جودة/i.test(titleAndOutcome)
  ) {
    return "deep";
  }
  if (/triage|route|check|status|quick|فرز|تحقق سريع|تصنيف/i.test(titleAndOutcome)) {
    return "fast";
  }
  return "smart";
}

function stripHtmlToText(html: string, maxChars = 6000): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

/** Live DuckDuckGo HTML search — zero paid API keys required. */
async function liveWebSearch(query: string, fetchImpl: typeof fetch, limit = 6): Promise<string> {
  const q = query.trim().slice(0, 220);
  if (!q) return "Error: empty search query";
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
  try {
    const res = await fetchImpl(url, {
      headers: {
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return `Search HTTP ${res.status} for query "${q}"`;
    const html = await res.text();
    const results: Array<{ title: string; url: string; snippet: string }> = [];
    const blockRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/div>)?/gi;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(html)) && results.length < limit) {
      let href = m[1] || "";
      const uddg = /[?&]uddg=([^&]+)/.exec(href);
      if (uddg?.[1]) {
        try {
          href = decodeURIComponent(uddg[1]);
        } catch {
          /* keep original */
        }
      }
      const title = stripHtmlToText(m[2] || "", 200);
      const snippet = stripHtmlToText(m[3] || m[4] || "", 360);
      if (title && href) results.push({ title, url: href, snippet });
    }
    if (results.length === 0) {
      return `No structured search results parsed for "${q}". Page excerpt: ${stripHtmlToText(html, 600)}`;
    }
    return results
      .map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}\n   Snippet: ${r.snippet || "(no snippet)"}`)
      .join("\n\n");
  } catch (err) {
    return `Web search error for "${q}": ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Built-in safe, scoped tools available to AI employees. */
export function buildDefaultEmployeeTools(getCapabilityAudit?: () => ConnectorAuditEntry[]): EmployeeToolDefinition[] {
  return [
    {
      name: "web_search",
      description: "Search the live web for competitors, pricing, market trends, technical docs, or references.",
      argsSchema: '{"query": "search terms", "limit": 5}',
      requiredCapabilities: ["research"],
      execute: async (args, ctx) => {
        const query = String(args.query || "").trim();
        if (!query) return { ok: false, output: "Missing required argument: query" };
        const limit = Math.max(1, Math.min(8, Number(args.limit ?? 5)));
        const text = await liveWebSearch(query, ctx.fetchImpl, limit);
        return { ok: !text.startsWith("Web search error"), output: text };
      },
    },
    {
      name: "fetch_url",
      description: "Fetch and extract readable text from a public https:// web page.",
      argsSchema: '{"url": "https://example.com"}',
      requiredCapabilities: ["research"],
      execute: async (args, ctx) => {
        const rawUrl = String(args.url || "").trim();
        if (!/^https?:\/\//i.test(rawUrl)) return { ok: false, output: "Invalid URL: must start with http:// or https://" };
        try {
          const parsed = new URL(rawUrl);
          if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost|0\.0\.0\.0|\[::1\])/i.test(parsed.hostname)) {
            return { ok: false, output: "Blocked private/local network URL for security." };
          }
          const res = await ctx.fetchImpl(parsed.href, {
            headers: { "user-agent": "Mozilla/5.0 InstinctWorkforce/2.0" },
            signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) return { ok: false, output: `HTTP ${res.status} fetching ${parsed.href}` };
          const text = stripHtmlToText(await res.text(), 5000);
          return { ok: true, output: text || "(empty page)" };
        } catch (err) {
          return { ok: false, output: `Fetch error: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },
    {
      name: "asset_read",
      description: "Read the text content of an existing saved project asset by its assetId (strictly isolated to this business).",
      argsSchema: '{"assetId": "ast_..."}',
      execute: async (args, ctx) => {
        if (!ctx.assetVault) return { ok: false, output: "AssetVault not available." };
        const assetId = String(args.assetId || "").trim();
        if (!assetId) return { ok: false, output: "Missing assetId" };
        const asset = ctx.assetVault.getAsset(assetId, { businessId: ctx.task.businessId });
        if (!asset) return { ok: false, output: `Asset ${assetId} not found or outside business scope.` };
        const loaded = ctx.assetVault.readAssetBytes(assetId, { businessId: ctx.task.businessId });
        if (!loaded) return { ok: false, output: `Asset ${assetId} bytes unavailable.` };
        const text = loaded.data.toString("utf8").slice(0, 6000);
        return { ok: true, output: `Asset "${asset.name}" (${asset.mimeType}, ${loaded.data.length} bytes):\n${text}` };
      },
    },
    {
      name: "asset_save",
      description: "Save a real deliverable file (.md, .svg, .json, .html, .txt, .ts) to the project's AssetVault.",
      argsSchema: '{"name": "deliverable.md", "content": "full file content", "mimeType": "text/markdown"}',
      execute: async (args, ctx) => {
        if (!ctx.assetVault) return { ok: false, output: "AssetVault not available." };
        const name = String(args.name || "").trim().slice(0, 120);
        const content = String(args.content || "");
        if (!name || content.trim().length < 20) {
          return { ok: false, output: "Both name and substantial content (>=20 chars) are required." };
        }
        const mimeType =
          String(args.mimeType || "").trim() ||
          (name.endsWith(".svg")
            ? "image/svg+xml"
            : name.endsWith(".json")
              ? "application/json"
              : name.endsWith(".html")
                ? "text/html"
                : "text/markdown");
        const saved = ctx.assetVault.saveAsset({
          businessId: ctx.task.businessId,
          projectId: ctx.task.projectId,
          name,
          data: Buffer.from(content, "utf8"),
          mimeType,
          assetClass: "deliverable",
          scope: "project",
          folderPath: "/workforce",
          tags: ["workforce", "real_ai", ctx.task.departmentId, ctx.employee.id, ctx.task.id],
        });
        ctx.savedAssetIds.add(saved.asset.id);
        return {
          ok: true,
          assetId: saved.asset.id,
          output: `Saved "${name}" as assetId=${saved.asset.id} (${content.length} chars, sha256=${saved.revision.sha256.slice(0, 12)}).`,
        };
      },
    },
    {
      name: "memory_read",
      description: "Read authorized company, department, project, and employee memory entries.",
      argsSchema: '{"query": "optional filter keyword"}',
      execute: async (args, ctx) => {
        if (!ctx.scopedMemory) return { ok: false, output: "ScopedMemoryStore not available." };
        const entries = ctx.scopedMemory.listAuthorizedContext({
          businessId: ctx.task.businessId,
          departmentId: ctx.task.departmentId,
          employeeId: ctx.employee.id,
          projectId: ctx.task.projectId,
        });
        const q = String(args.query || "").trim().toLowerCase();
        const filtered = q
          ? entries.filter((e) => e.memKey.toLowerCase().includes(q) || e.valueText.toLowerCase().includes(q))
          : entries;
        if (filtered.length === 0) return { ok: true, output: "No matching scoped memory entries." };
        return {
          ok: true,
          output: filtered
            .slice(0, 20)
            .map((e) => `- [${e.projectId}] ${e.memKey}: ${e.valueText.slice(0, 300)}`)
            .join("\n"),
        };
      },
    },
    {
      name: "memory_write",
      description: "Store a verified fact, decision, or research finding into this project's scoped memory.",
      argsSchema: '{"key": "fact_key", "value": "verified fact text"}',
      execute: async (args, ctx) => {
        if (!ctx.scopedMemory) return { ok: false, output: "ScopedMemoryStore not available." };
        const key = String(args.key || "").trim().slice(0, 80);
        const value = String(args.value || "").trim().slice(0, 1500);
        if (!key || !value) return { ok: false, output: "Both key and value are required." };
        const isPrivate = String(args.scope || "").toLowerCase() === "private";
        ctx.scopedMemory.put(
          isPrivate
            ? {
                businessId: ctx.task.businessId,
                projectId: ctx.task.projectId,
                departmentId: ctx.task.departmentId,
                employeeId: ctx.employee.id,
              }
            : {
                businessId: ctx.task.businessId,
                projectId: ctx.task.projectId,
              },
          key,
          value,
          { verified: true, source: `employee:${ctx.employee.id}` },
        );
        return { ok: true, output: `Stored scoped memory "${key}" for business=${ctx.task.businessId}, project=${ctx.task.projectId}.` };
      },
    },
    {
      name: "check_connector",
      description: "Check real readiness status of an external connector (e.g., elevenlabs, muse, google_drive, drvo_ai_providers).",
      argsSchema: '{"connectorId": "elevenlabs"}',
      execute: async (args) => {
        const list = getCapabilityAudit ? getCapabilityAudit() : [];
        const id = String(args.connectorId || "").trim().toLowerCase();
        if (!id) {
          return {
            ok: true,
            output: list.map((c) => `- ${c.id} (${c.name}): ${c.status} — ${c.details}`).join("\n") || "No connector audit available.",
          };
        }
        const match = list.find((c) => c.id.toLowerCase() === id || c.name.toLowerCase().includes(id));
        if (!match) return { ok: false, output: `Connector "${id}" not found in capability audit.` };
        return { ok: true, output: `${match.name} (${match.id}): status=${match.status} — ${match.details}` };
      },
    },
  ];
}

function readUpstreamAssetSnippets(
  assetVault: AssetVault | undefined,
  businessId: string,
  upstreamSummaries: Array<{ taskId: string; title: string; summary: string; assetIds: string[] }>,
): string {
  if (!upstreamSummaries.length) return "None (this is a root task).";
  const parts: string[] = [];
  for (const u of upstreamSummaries) {
    parts.push(`### Upstream Task: ${u.title} (${u.taskId})\nSummary: ${u.summary}`);
    if (assetVault && u.assetIds.length) {
      for (const aid of u.assetIds.slice(0, 3)) {
        const meta = assetVault.getAsset(aid, { businessId });
        const bytes = assetVault.readAssetBytes(aid, { businessId });
        if (meta && bytes) {
          const excerpt = bytes.data.toString("utf8").slice(0, 2200);
          parts.push(`#### Asset ${aid} (${meta.name}, ${bytes.data.length} bytes):\n${excerpt}`);
        }
      }
    }
  }
  return parts.join("\n\n").slice(0, 9000);
}

/**
 * Runs a real, bounded, multi-step AI employee execution loop for a delegated task.
 */
export class WorkforceAgentRunner {
  private readonly deps: WorkforceAgentRunnerDeps;
  private readonly maxModelCalls: number;
  private readonly maxToolCalls: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(deps: WorkforceAgentRunnerDeps) {
    this.deps = deps;
    this.maxModelCalls = Math.max(1, Math.min(10, deps.maxModelCalls ?? 5));
    this.maxToolCalls = Math.max(1, Math.min(15, deps.maxToolCalls ?? 8));
    this.timeoutMs = Math.max(15_000, Math.min(300_000, deps.timeoutMs ?? 150_000));
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  async execute(
    task: DelegatedTaskRecord,
    employee: AiEmployeeRecord,
    ctx: {
      revisionFeedback?: string;
      upstreamSummaries: Array<{ taskId: string; title: string; summary: string; assetIds: string[] }>;
    },
  ): Promise<WorkerExecutionOutput> {
    const startedAt = Date.now();
    const tier = selectThinkingTier(task, employee);
    const savedAssetIds = new Set<string>();
    const toolEvidence: ToolEvidenceRecord[] = [];
    let modelCalls = 0;
    let toolCalls = 0;
    let totalCostUsd = 0;
    let lastProvider = "";
    let lastModel = "";
    let lastLayer = "drvo_providers_api";

    // Build scoped tool list (attenuated by task.allowedCapabilities)
    const allTools = [...buildDefaultEmployeeTools(this.deps.getCapabilityAudit), ...(this.deps.extraTools ?? [])];
    const allowedTools = allTools.filter((t) => {
      if (!t.requiredCapabilities?.length) return true;
      return t.requiredCapabilities.some(
        (cap) => task.allowedCapabilities.includes(cap) || employee.allowedCapabilities.includes(cap),
      );
    });
    const toolMap = new Map(allowedTools.map((t) => [t.name, t]));

    // Check if task requires external audio/voiceover connector that is unconfigured
    const wantsAudio = task.allowedCapabilities.includes("audio") || /تعليق\s+صوتي|voiceover|elevenlabs/i.test(`${task.title} ${task.requestedOutcome}`);
    const connectorAudit = this.deps.getCapabilityAudit ? this.deps.getCapabilityAudit() : [];
    const elevenLabs = connectorAudit.find((c) => c.id === "elevenlabs");
    const audioConnectorUnavailable = wantsAudio && elevenLabs && elevenLabs.status !== "READY";

    // Gather authorized business/project/department/employee memory
    const memEntries = this.deps.scopedMemory
      ? this.deps.scopedMemory.listAuthorizedContext({
          businessId: task.businessId,
          departmentId: task.departmentId,
          employeeId: employee.id,
          projectId: task.projectId,
        })
      : [];
    const memoryBlock = memEntries.length
      ? memEntries
          .slice(0, 15)
          .map((e) => `- [${e.projectId}] ${e.memKey}: ${e.valueText.slice(0, 260)}`)
          .join("\n")
      : "No saved memory entries yet for this scope.";

    const upstreamBlock = readUpstreamAssetSnippets(this.deps.assetVault, task.businessId, ctx.upstreamSummaries);

    const systemPrompt = [
      `You are ${employee.displayName} (${employee.displayNameAr}), ${employee.jobTitle} (${employee.jobTitleAr}) in the ${employee.departmentId} department of Instinct AI Workforce.`,
      `Role Instructions: ${employee.instructions}`,
      `Responsibilities: ${employee.responsibilities.join("; ")}`,
      `Autonomy Level: ${employee.autonomyLevel}. Business ID: ${task.businessId}. Project ID: ${task.projectId}.`,
      "",
      "CRITICAL OPERATING RULES:",
      "1. Produce genuine, deeply tailored, publication-grade deliverables specific to the requested objective — NEVER generic placeholders or canned stubs.",
      "2. Use the available tools when helpful (e.g., web_search for real competitor/market research, asset_read to inspect upstream files, asset_save to persist deliverables).",
      "3. NEVER fabricate external media, fake audio files, fake URLs, or claim an unavailable connector succeeded. If a required external connector (like ElevenLabs audio) is unavailable, still produce the full AI-authored script/spec, save it, and set blocked=true with the exact unavailableConnector.",
      "4. NEVER send real messages to customers or publish ads/posts externally — produce drafts and plans only.",
      "5. Match the language of the objective (Arabic when the objective is in Arabic, English when in English; bilingual technical terms are welcome).",
      "",
      "AVAILABLE TOOLS:",
      ...allowedTools.map((t) => `- ${t.name}: ${t.description} | Args: ${t.argsSchema}`),
      "",
      "RESPONSE FORMAT (STRICT JSON OBJECT ONLY):",
      'To call a tool: {"action": "tool", "thought": "why this tool is needed", "tool": "tool_name", "args": {...}}',
      'To finish task: {"action": "finish", "summary": "concise factual summary of what was produced", "artifacts": [{"name": "filename.md", "content": "COMPLETE rich deliverable content", "mimeType": "text/markdown"}], "blocked": false, "blockerReason": "", "unavailableConnector": ""}',
      "Note: If you already saved deliverables via asset_save, you may still list any additional artifacts in the finish JSON or leave artifacts as [].",
    ].join("\n");

    const transcript: string[] = [
      `# Assigned Task: ${task.title}`,
      `- Task ID: ${task.id} | Run ID: ${task.runId}`,
      `- Requested Outcome: ${task.requestedOutcome}`,
      `- Expected Deliverables: ${task.expectedDeliverables.join(", ") || "comprehensive_deliverable.md"}`,
      `- Acceptance Criteria:\n${task.acceptanceCriteria.map((c, i) => `  ${i + 1}. ${c}`).join("\n")}`,
      ctx.revisionFeedback ? `\n## MANDATORY QA REVISION FEEDBACK (Address every point!):\n${ctx.revisionFeedback}` : "",
      audioConnectorUnavailable
        ? `\n## CONNECTOR STATUS NOTICE:\nElevenLabs is currently ${elevenLabs!.status} (${elevenLabs!.details}). Write the complete, tailored voiceover script + direction using your intelligence, save it, and finish with blocked=true and unavailableConnector="ElevenLabs (${elevenLabs!.status})".`
        : "",
      `\n## Authorized Scoped Memory:\n${memoryBlock}`,
      `\n## Upstream Employee Handoffs & Deliverable Contents:\n${upstreamBlock}`,
      "\nNow execute step by step. Respond with a single JSON object.",
    ].filter(Boolean);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      let finalParsed: Record<string, unknown> | undefined;
      let lastRawText = "";

      while (modelCalls < this.maxModelCalls) {
        if (controller.signal.aborted) {
          throw new Error(`Employee task timeout exceeded (${this.timeoutMs}ms)`);
        }

        const remainingCalls = this.maxModelCalls - modelCalls;
        const turnPrompt =
          transcript.join("\n\n") +
          (remainingCalls === 1
            ? '\n\n[BUDGET NOTICE: This is your FINAL model turn. Do NOT call another tool. Return {"action": "finish", ...} with your complete deliverables now.]'
            : "");

        modelCalls++;
        const res = await this.deps.callModel({
          tier,
          preferredModels: [...employee.preferredModels, ...employee.fallbackModels],
          system: systemPrompt,
          prompt: turnPrompt,
          signal: controller.signal,
        });

        lastProvider = res.providerUsed;
        lastModel = res.modelUsed;
        lastLayer = res.executionLayer;
        totalCostUsd += res.costUsd ?? 0;
        lastRawText = res.text;

        const parsed = firstJson(res.text);
        if (!parsed) {
          // Model returned rich prose/markdown directly instead of JSON -> accept as genuine AI deliverable if substantial!
          if (res.text.trim().length >= 80) {
            finalParsed = {
              action: "finish",
              summary: `تم تنفيذ "${task.title}" بواسطة ${employee.displayNameAr} عبر ${lastModel}.`,
              artifacts: [
                {
                  name: task.expectedDeliverables[0] || `${task.id}.md`,
                  content: res.text.trim(),
                  mimeType: (task.expectedDeliverables[0] || "").endsWith(".svg") ? "image/svg+xml" : "text/markdown",
                },
              ],
            };
            break;
          }
          transcript.push(`Assistant replied with non-JSON short text: ${res.text.slice(0, 300)}\nPlease reply with a valid JSON object matching {"action": "tool"|"finish", ...}.`);
          continue;
        }

        const action = String(parsed.action || "").toLowerCase();
        if (action === "tool" && typeof parsed.tool === "string") {
          if (toolCalls >= this.maxToolCalls) {
            transcript.push(`[Tool Budget Reached (${this.maxToolCalls})]: Do not call more tools. Finalize now with {"action": "finish", ...}.`);
            continue;
          }
          const toolName = parsed.tool.trim();
          const tool = toolMap.get(toolName);
          const args = (parsed.args && typeof parsed.args === "object" ? parsed.args : {}) as Record<string, unknown>;
          const tStart = Date.now();
          toolCalls++;

          if (!tool) {
            const errOut = `Tool "${toolName}" is not available or not permitted for this employee. Allowed tools: ${[...toolMap.keys()].join(", ")}`;
            toolEvidence.push({
              tool: toolName,
              ok: false,
              durationMs: Date.now() - tStart,
              argsSummary: JSON.stringify(args).slice(0, 180),
              resultSummary: errOut.slice(0, 240),
            });
            transcript.push(`Tool call ${toolName} failed: ${errOut}`);
            continue;
          }

          const toolRes = await tool.execute(args, {
            task,
            employee,
            assetVault: this.deps.assetVault,
            scopedMemory: this.deps.scopedMemory,
            capabilityRouter: this.deps.capabilityRouter,
            savedAssetIds,
            fetchImpl: this.fetchImpl,
          });
          toolEvidence.push({
            tool: toolName,
            ok: toolRes.ok,
            durationMs: Date.now() - tStart,
            argsSummary: JSON.stringify(args).slice(0, 180),
            resultSummary: toolRes.output.slice(0, 280),
          });
          transcript.push(`Tool Result (${toolName}, ok=${toolRes.ok}):\n${toolRes.output.slice(0, 3500)}`);
          continue;
        }

        // Action is "finish" or implicit completion JSON
        // Mandatory Regression Fixes #2 & #3: detect truncated deliverables and auto-recover within call budget!
        const candidateArtifacts = Array.isArray(parsed.artifacts)
          ? (parsed.artifacts as Array<Record<string, unknown>>)
          : [];
        const truncIssues: string[] = [];
        for (const a of candidateArtifacts) {
          const nm = String(a?.name || "").trim();
          const ct = String(a?.content || "");
          if (nm && ct) {
            const check = detectDeliverableIncompleteness(ct, { fileName: nm });
            if (check.truncated) {
              truncIssues.push(`${nm}: ${check.reasons.join("; ")}`);
            }
          }
        }
        if (truncIssues.length > 0 && modelCalls < this.maxModelCalls) {
          transcript.push(
            `[AUTOMATIC COMPLETENESS RECOVERY] Your finish deliverable(s) appeared incomplete or truncated:\n- ${truncIssues.join("\n- ")}\nRegenerate the COMPLETE, untruncated deliverable(s) now and return {"action": "finish", ...}.`,
          );
          continue;
        }
        finalParsed = parsed;
        break;
      }

      // Extract deliverables from finish JSON
      const rawArtifacts = Array.isArray(finalParsed?.artifacts) ? (finalParsed.artifacts as Array<Record<string, unknown>>) : [];
      const artifacts: NonNullable<WorkerExecutionOutput["artifacts"]> = rawArtifacts
        .map((a) => ({
          name: String(a?.name || "").trim(),
          content: String(a?.content || ""),
          mimeType: typeof a?.mimeType === "string" && a.mimeType.trim() ? a.mimeType.trim() : undefined,
          tags: ["real_ai", tier, lastModel].filter(Boolean),
        }))
        .filter((a) => a.name && a.content.trim().length > 0);

      // If no artifacts were returned in JSON AND none were saved via asset_save, preserve raw AI text if substantial
      if (artifacts.length === 0 && savedAssetIds.size === 0 && lastRawText.trim().length >= 60) {
        const primary = task.expectedDeliverables[0] || `${task.id}.md`;
        artifacts.push({
          name: primary,
          content: lastRawText.trim(),
          mimeType: primary.endsWith(".svg") ? "image/svg+xml" : "text/markdown",
          tags: ["real_ai", tier, lastModel].filter(Boolean),
        });
      }

      const isBlocked = Boolean(finalParsed?.blocked) || Boolean(audioConnectorUnavailable);
      const unavailableConnector =
        String(finalParsed?.unavailableConnector || "").trim() ||
        (audioConnectorUnavailable ? `ElevenLabs (${elevenLabs!.status})` : "");
      const blockerReason =
        String(finalParsed?.blockerReason || "").trim() ||
        (audioConnectorUnavailable
          ? `تم إعداد نص التعليق الصوتي الحقيقي بالذكاء الاصطناعي، لكن إنتاج الصوت متوقف لعدم تفعيل ElevenLabs (${elevenLabs!.details}).`
          : "");

      const classification: ExecutionClassification = isBlocked ? "BLOCKED" : "REAL_AI_EXECUTION";
      const summary =
        String(finalParsed?.summary || "").trim() ||
        (isBlocked
          ? blockerReason
          : `تم تنفيذ "${task.title}" بنجاح عبر ${employee.displayNameAr} (${lastModel}, ${modelCalls} AI calls, ${toolCalls} tool calls).`);

      return {
        ok: !isBlocked,
        blocked: isBlocked,
        ...(blockerReason ? { blockerReason } : {}),
        ...(unavailableConnector ? { unavailableConnector } : {}),
        summary,
        artifacts,
        assetIds: [...savedAssetIds],
        resourceUsed: `${lastProvider}/${lastModel}`,
        costUsd: Number(totalCostUsd.toFixed(6)),
        executionClassification: classification,
        executionLayer: lastLayer,
        providerUsed: lastProvider,
        modelUsed: lastModel,
        thinkingTier: tier,
        modelCalls,
        toolCalls,
        toolEvidence,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isSubUnavailable = err instanceof SubscriptionResourceUnavailableError;
      return {
        ok: false,
        blocked: isSubUnavailable,
        unavailableConnector: isSubUnavailable ? "subscription_only (no authenticated CLI worker)" : undefined,
        summary: isSubUnavailable
          ? `متوقف تحت سياسة subscription_only لعدم وجود عامل CLI مصدّق: ${msg}`
          : `فشل تنفيذ "${task.title}" عبر المحرك الذكي: ${msg}`,
        error: isSubUnavailable ? undefined : msg,
        resourceUsed: lastModel ? `${lastProvider}/${lastModel}` : "no_eligible_worker",
        costUsd: Number(totalCostUsd.toFixed(6)),
        executionClassification: isSubUnavailable ? "HUMAN_INPUT_REQUIRED" : "BLOCKED",
        executionLayer: lastLayer,
        providerUsed: lastProvider || "none",
        modelUsed: lastModel || "none",
        thinkingTier: tier,
        modelCalls,
        toolCalls,
        toolEvidence,
        blockerReason: isSubUnavailable
          ? msg
          : `تعذر إكمال التنفيذ بالذكاء الاصطناعي بعد ${Date.now() - startedAt}ms: ${msg}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
