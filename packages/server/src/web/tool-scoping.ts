/**
 * Dynamic Tool Scoping for Instinct (Phase 1.1 — Tight Task-Scoped Toolsets).
 *
 * Scopes `toolsAdded` strictly to the minimal relevant subset (~4 tools for direct text,
 * ~8-10 tools for browser tasks) so Turn-1 payloads stay well below Groq's 8,000 TPM
 * ceiling and free-tier DOM tool caps — NEVER widening beyond already-authorized tools.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";

export type ToolScopeDomain =
  | "text_only"
  | "browser"
  | "files"
  | "schedule"
  | "memory"
  | "phone"
  | "pc"
  | "apps"
  | "network"
  | "search"
  | "broad";

const CORE_ALWAYS = new Set([
  "ask_owner",
  "task_finish",
]);

const NO_BROWSER_RE = /\b(without browser|no browser|do not open browser)\b|بدون فتح المتصفح|بدون متصفح|من غير متصفح/i;

const DOMAIN_PATTERNS: Array<{ domain: ToolScopeDomain; intentRe: RegExp; toolRe: RegExp }> = [
  {
    domain: "browser",
    intentRe:
      /\b(browser|web|site|url|http|https|google|gemini|youtube|facebook|instagram|tiktok|chatgpt|login|click|open|page|screenshot|image|photo|wikipedia|hacker news|download)\b|متصفح|موقع|رابط|افتح|جوجل|جيميناي|صورة|صور|يوتيوب|صفحة|انستجرام|فيسبوك|دخول/i,
    toolRe: /^(browser_open|browser_read|browser_click|browser_fill|browser_dialog|browser_key|computer|request_takeover)$/,
  },
  {
    domain: "files",
    intentRe:
      /\b(file|folder|code|script|repo|git|bash|terminal|shell|workspace|csv|json|txt|pdf|build|test|edit|write|read)\b|ملف|كود|برمج|سكربت|مجلد|مشروع|شغل|تعديل/i,
    toolRe: /^(read|write|edit|bash|find|grep|ls|send_file)$/,
  },
  {
    domain: "schedule",
    intentRe:
      /\b(schedule|remind|reminder|every|daily|weekly|cron|alarm|calendar|tomorrow|meeting)\b|ذكرني|تذكير|جدول|كل يوم|بكره|بكرة|موعد|تقويم/i,
    toolRe: /^(schedule_)/,
  },
  {
    domain: "phone",
    intentRe: /\b(phone|android|mobile|whatsapp|sms|call)\b|موبايل|تليفون|هاتف|واتساب|اتصال|رسالة/i,
    toolRe: /^(phone_|whatsapp_|send_message|call_)/,
  },
  {
    domain: "pc",
    intentRe: /\b(windows|my pc|my computer|desktop app)\b|كمبيوتر|جهازي|ويندوز/i,
    toolRe: /^(pc_)/,
  },
  {
    domain: "apps",
    intentRe: /\b(gmail|email|mail|drive|docs|sheets|notion|slack|github|stripe|wallet|pay)\b|ايميل|إيميل|بريد|درايف|شيت/i,
    toolRe: /^(apps_|atomicmail_|mail_|email_|wallet_|pay_)/,
  },
  {
    domain: "search",
    intentRe: /\b(search|find out|latest|news|price|weather|research)\b|ابحث|دور|أخبار|سعر|الطقس|بحث/i,
    toolRe: /^(web_search|fetch_url|keenable_)/,
  },
  {
    domain: "memory",
    intentRe: /\b(remember|memory|note|forget|save this)\b|تذكر|احفظ|ذاكرة|ملاحظة/i,
    toolRe: /^(memory_)/,
  },
  {
    domain: "network",
    intentRe: /\b(contact|trust|instinct|a2a|agent network)\b|جهات الاتصال|صلاحية/i,
    toolRe: /^(contacts_|trust_|ask_instinct|reply_instinct|invite_to_network)/,
  },
];

const BROAD_RE = /\b(all tools|everything|full access|any tool)\b|كل الأدوات|كل حاجة/i;

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join(" ");
}

export interface ToolScopeDecision {
  domains: ToolScopeDomain[];
  originalCount: number;
  scopedCount: number;
  keptNames: string[];
}

/**
 * Computes which already-authorized tools should be included for the current turn.
 * Never introduces tools that were not in the input `tools` list.
 */
export function selectScopedTools<T extends { name: string }>(
  tools: readonly T[],
  messages: readonly any[],
): { tools: T[]; decision: ToolScopeDecision } {
  if (tools.length <= 8) {
    return {
      tools: [...tools],
      decision: {
        domains: ["broad"],
        originalCount: tools.length,
        scopedCount: tools.length,
        keptNames: tools.map((t) => t.name),
      },
    };
  }

  const userTexts: string[] = [];
  const usedInHistory = new Set<string>();

  for (const m of messages) {
    if (!m) continue;
    if (m.role === "user") {
      userTexts.push(extractText(m.content));
    } else if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const c of m.content) {
        if (c?.type === "toolCall" && typeof c.name === "string") {
          usedInHistory.add(c.name);
        }
      }
    } else if (m.role === "toolResult" && typeof m.toolName === "string") {
      usedInHistory.add(m.toolName);
    }
  }

  const recentIntent = userTexts.slice(-3).join("\n");
  if (BROAD_RE.test(recentIntent)) {
    return {
      tools: [...tools],
      decision: {
        domains: ["broad"],
        originalCount: tools.length,
        scopedCount: tools.length,
        keptNames: tools.map((t) => t.name),
      },
    };
  }

  // Explicit no-browser text request (e.g. summaries, Reels scripts, Q&A) -> minimal 2-4 tools
  if (NO_BROWSER_RE.test(recentIntent)) {
    const textTools = tools.filter(
      (t) => CORE_ALWAYS.has(t.name) || usedInHistory.has(t.name) || t.name === "memory_read" || t.name === "memory_write",
    );
    const finalTools = textTools.length > 0 ? textTools : tools.slice(0, 4);
    return {
      tools: finalTools,
      decision: {
        domains: ["text_only"],
        originalCount: tools.length,
        scopedCount: finalTools.length,
        keptNames: finalTools.map((t) => t.name),
      },
    };
  }

  // Strip background task wrapper noise so "background task ... call task_finish" doesn't trigger unrelated domains
  const cleanIntent = recentIntent.replace(/\[This is background task[\s\S]*?\]/g, "");
  const matched = DOMAIN_PATTERNS.filter((d) => d.intentRe.test(cleanIntent));

  // Default when ambiguous: compact browser + search core (~9 tools)
  const activeDomains: ToolScopeDomain[] = matched.length
    ? matched.map((m) => m.domain)
    : ["browser"];

  const kept = tools.filter((t) => {
    if (CORE_ALWAYS.has(t.name) || usedInHistory.has(t.name)) return true;
    for (const d of DOMAIN_PATTERNS) {
      if (activeDomains.includes(d.domain) && d.toolRe.test(t.name)) return true;
    }
    return false;
  });

  const finalTools = kept.length > 0 ? kept : [...tools];

  return {
    tools: finalTools,
    decision: {
      domains: activeDomains,
      originalCount: tools.length,
      scopedCount: finalTools.length,
      keptNames: finalTools.map((t) => t.name),
    },
  };
}

/**
 * Wraps a Pi StreamFn so every turn scopes `toolsAdded` on system messages cleanly
 * without mutating the caller's original transcript array.
 */
export function withToolScoping(inner: StreamFn): StreamFn {
  return (async (model, context, options) => {
    if (!context || !Array.isArray(context.messages)) {
      return inner(model, context, options);
    }

    const allTools: any[] = [];
    for (const m of context.messages as any[]) {
      if (m?.role === "system" && Array.isArray(m.toolsAdded)) {
        allTools.push(...m.toolsAdded);
      }
    }

    if (allTools.length <= 8) {
      return inner(model, context, options);
    }

    const { tools: scoped, decision } = selectScopedTools(allTools, context.messages);
    if (decision.scopedCount >= decision.originalCount) {
      return inner(model, context, options);
    }

    const keepSet = new Set(scoped.map((t) => t.name));
    const scopedMessages = (context.messages as any[]).map((m) => {
      if (m?.role === "system" && Array.isArray(m.toolsAdded)) {
        return {
          ...m,
          toolsAdded: m.toolsAdded.filter((t: any) => keepSet.has(t.name)),
        };
      }
      return m;
    });

    const nextContext = {
      ...context,
      messages: scopedMessages,
      __toolScope: decision,
    } as typeof context;

    return inner(model, nextContext, options);
  }) as StreamFn;
}
