/**
 * Dynamic Tool Scoping for Instinct.
 *
 * Instead of sending all 35+ registered tools on every turn (bloating tokens,
 * triggering free-tier 413/429 limits, and confusing smaller fast models),
 * scopes `toolsAdded` strictly to a safe subset relevant to the active order
 * and conversation history — NEVER expanding beyond already-authorized tools.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";

export type ToolScopeDomain =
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
  "task_create",
  "task_list",
  "request_takeover",
]);

const DOMAIN_PATTERNS: Array<{ domain: ToolScopeDomain; intentRe: RegExp; toolRe: RegExp }> = [
  {
    domain: "browser",
    intentRe:
      /\b(browser|web|site|url|http|https|google|gemini|youtube|facebook|instagram|tiktok|chatgpt|login|click|open|page|screenshot|image|photo|search|download)\b|متصفح|موقع|رابط|افتح|جوجل|جيميناي|صورة|صور|يوتيوب|بحث|صفحة|انستجرام|فيسبوك|دخول/i,
    toolRe: /^(browser_|computer|computer_batch|request_takeover|takeover_|send_file|ask_owner)/,
  },
  {
    domain: "files",
    intentRe:
      /\b(file|folder|code|script|repo|git|bash|terminal|shell|workspace|csv|json|txt|pdf|build|test|edit|write|read)\b|ملف|كود|برمج|سكربت|مجلد|مشروع|شغل|تعديل/i,
    toolRe: /^(read|write|edit|bash|find|grep|ls|computer_read_file|computer_write_file|send_file|load_skill)/,
  },
  {
    domain: "schedule",
    intentRe:
      /\b(schedule|remind|reminder|every|daily|weekly|cron|alarm|calendar|tomorrow|meeting)\b|ذكرني|تذكير|جدول|كل يوم|بكره|بكرة|موعد|تقويم/i,
    toolRe: /^(schedule_|memory_)/,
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
    toolRe: /^(web_search|fetch_url|keenable_|browser_open|browser_read)/,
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
  if (tools.length <= 10) {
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

  // Gather recent owner text (last 3 user messages) + all tools already used in history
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

  const matched = DOMAIN_PATTERNS.filter((d) => d.intentRe.test(recentIntent));

  // If no domain pattern matched (ambiguous general prompt), default to lightweight browser + search + core set
  // unless history already dictates other tools.
  const activeDomains: ToolScopeDomain[] = matched.length
    ? matched.map((m) => m.domain)
    : ["browser", "search", "memory"];

  const kept = tools.filter((t) => {
    if (CORE_ALWAYS.has(t.name) || usedInHistory.has(t.name)) return true;
    for (const d of DOMAIN_PATTERNS) {
      if (activeDomains.includes(d.domain) && d.toolRe.test(t.name)) return true;
    }
    return false;
  });

  // Safety guard: never return an empty toolset if tools were provided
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

    // Collect all declared tools across system messages
    const allTools: any[] = [];
    for (const m of context.messages as any[]) {
      if (m?.role === "system" && Array.isArray(m.toolsAdded)) {
        allTools.push(...m.toolsAdded);
      }
    }

    if (allTools.length <= 10) {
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
