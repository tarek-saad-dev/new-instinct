/**
 * Phase 2A Context Optimizer: Dynamic Tool Scoping + Dynamic System Prompt + DOM-First Vision Pruning.
 *
 * Cuts Turn-1 token overhead by ~70-85% while keeping 100% of core identity, security,
 * untrusted-data boundaries, permissions, and approval rules intact:
 * 1. Dynamic Tool Scoping: 55 tools -> <=4 (text-only) or <=10 (browser).
 * 2. Dynamic System Prompt: prunes irrelevant closed-device / skill-catalog / model-pricing sections.
 * 3. DOM-First Vision Pruning: strips redundant screenshots from toolResults when clean structured
 *    DOM text is already present and the user's intent does not require visual inspection.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { extractGoalContract } from "./goal-contract.js";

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

export type VisionRequirement = "VISION_NONE" | "VISION_OPTIONAL" | "VISION_REQUIRED";

export type VisionReason =
  | "no_image"
  | "user_visual_intent"
  | "user_uploaded_image"
  | "earlier_image_reference"
  | "dom_insufficient"
  | "explicit_screenshot"
  | "skipped_dom_sufficient"
  | "pruned_stale_history"
  | "degraded_quota_failover";

const CORE_ALWAYS = new Set(["ask_owner"]);
const TASK_ONLY_TOOLS = new Set(["task_finish"]);

const NO_BROWSER_RE =
  /\b(without browser|no browser|do not open browser)\b|بدون فتح المتصفح|بدون متصفح|من غير متصفح/i;

const VISUAL_INTENT_RE =
  /\b(image|photo|picture|draw|generate.*image|design|screenshot|color|colour|logo|chart|graph|visual|look at|what does.*look like|gemini|canvas|video|thumbnail|ui|layout)\b|صورة|صور|ارسم|تصميم|لون|شعار|لوجو|سكرين|جيميناي|فيديو|شكل الصفحة/i;

const EARLIER_IMAGE_REF_RE =
  /\b(earlier image|previous image|previous screenshot|last screenshot|that image|that screenshot|first image|second image|compare.*(image|photo|screenshot|screen)|in the image|from the screenshot|above image)\b|الصورة السابقة|الصورة اللي فاتت|الصورة الأولى|الصورة التانية|قارن.*صور|الصورتين|السكرين اللي فات|في الصورة|الصورة دي|اللقطة السابقة/i;

const CROSS_SURFACE_FALLBACK_RE =
  /sign in|log in|login|qr code|not signed in|not logged in|captcha|blocked|owner could not|app_not_allowed|pc_offline|not found|404|403|مش متصل|تسجيل الدخول|دخول/i;

const DOMAIN_PATTERNS: Array<{ domain: ToolScopeDomain; intentRe: RegExp; toolRe: RegExp }> = [
  {
    domain: "browser",
    intentRe:
      /\b(browser|web|site|url|http|https|google|gemini|youtube|facebook|instagram|tiktok|chatgpt|whatsapp|telegram|messenger|discord|slack|login|click|open|page|screenshot|image|photo|wikipedia|hacker news|download|message|send)\b|متصفح|موقع|رابط|افتح|جوجل|جيميناي|صورة|صور|يوتيوب|صفحة|انستجرام|فيسبوك|دخول|واتساب|واتس|تليجرام|ماسنجر|رساله|رسالة|ابعت/i,
    toolRe: /^(browser_open|browser_read|browser_click|browser_hover|browser_fill|browser_dialog|browser_key|browser_som|browser_media|computer|computer_batch|request_takeover|account_lookup|mailbox_create|mailbox_wait_otp|account_save|asset_save|asset_list|verify_deployed_site)$/,
  },
  {
    domain: "files",
    intentRe:
      /\b(file|folder|code|script|repo|git|bash|terminal|shell|workspace|csv|json|txt|pdf|build|test|edit|write|read|deploy|publish|host)\b|ملف|كود|برمج|سكربت|مجلد|مشروع|شغل|تعديل|انشر|نشر|استضافة/i,
    toolRe: /^(read|write|edit|bash|find|grep|ls|send_file|verify_deployed_site)$/,
  },
  {
    domain: "schedule",
    intentRe:
      /\b(schedule|remind|reminder|every|daily|weekly|cron|alarm|calendar|tomorrow|meeting)\b|ذكرني|تذكير|جدول|كل يوم|بكره|بكرة|موعد|تقويم/i,
    toolRe: /^(schedule_)/,
  },
  {
    domain: "phone",
    intentRe: /\b(phone|android|mobile|whatsapp|sms|call)\b|موبايل|موبيل|تليفون|تلفون|هاتف|واتساب|واتس|اتصال|رسالة|رساله/i,
    toolRe: /^(?:phone$|phone_|whatsapp_|send_message|call_)/,
  },
  {
    domain: "pc",
    intentRe:
      /\b(windows|my pc|my computer|desktop app|desktop|laptop|program|installed|whatsapp|telegram|messenger|discord|slack|excel|word|outlook|vscode|chrome app)\b|كمبيوتر|كومبيوتر|جهازي|الجهاز|ويندوز|لابتوب|اللاب|برنامج|تطبيق|متثبت|واتساب|واتس|تليجرام|ماسنجر|رساله|رسالة|ابعت/i,
    toolRe: /^(?:pc$|pc_)/,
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

const BROAD_RE = /\b(all tools|everything|full access|any tool|switch model|which model)\b|كل الأدوات|كل حاجة/i;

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
  systemPromptBeforeChars?: number;
  systemPromptAfterChars?: number;
  visionRequirement: VisionRequirement;
  visionReason: VisionReason;
  archivedImageRefs?: string[];
}

/**
 * Dynamically prunes irrelevant non-security sections from the static system prompt
 * based on active domains, preserving 100% of security, untrusted-data, permission,
 * plan, and current-time instructions.
 */
const MODEL_DELEGATE_RE = /\b(task|tasks|delegate|model|models|chatgpt)\b|مهمة|مهام|وزع|موديل/i;

export function scopeSystemPrompt(promptText: string, domains: readonly ToolScopeDomain[], intentText = ""): string {
  if (!promptText || domains.includes("broad")) return promptText;

  let text = promptText;
  const has = (d: ToolScopeDomain) => domains.includes(d);
  const keepModels = MODEL_DELEGATE_RE.test(intentText);

  // Strip bulky <available_skills> catalog (plus its short intro line) unless files/apps/broad domain is active
  if (!has("files") && !has("apps")) {
    text = text.replace(/(?:^|\n)[^\n]*skills[^\n]*\n+<available_skills>[\s\S]*?<\/available_skills>/gi, "");
    text = text.replace(/<available_skills>[\s\S]*?<\/available_skills>/gi, "");
  }

  // Split by markdown H1/H2 sections while preserving the preamble (core persona & security rules!)
  const parts = text.split(/(?=\n#{1,2} )/);
  const filtered = parts.filter((section, idx) => {
    if (idx === 0) return true; // ALWAYS keep preamble (identity, core security, safety boundaries)
    const header = section.trimStart().split(/\r?\n/, 1)[0] || "";

    // ALWAYS keep critical safety, timing, plan, goal contract, location, identity, scoped memory, and approval headings
    if (/^#{1,2}\s+(Now|Plan|Goal Contract|Where to work|Autonomous Multi-Surface|Confirmations are off|The dashboard|Approvals|Security|Trust|Policy|Rules|Canonical Identity|Scoped Memory)/i.test(header)) {
      return true;
    }
    if (/^#{1,2}\s+Autonomous Sign-In/i.test(header)) return has("browser");
    if (/^#{1,2}\s+Three screens/i.test(header)) return has("pc") || has("phone") || has("browser");

    // Prune domain-specific sections when their domain is inactive
    if (!has("network") && /^#{1,2}\s+Working with other Instincts/i.test(header)) return false;
    if (!has("phone") && /^#{1,2}\s+(Phone|Android|The owner's phone|Voice|WhatsApp)/i.test(header)) return false;
    if (!has("pc") && /^#{1,2}\s+(The owner's computer|Windows|PC)/i.test(header)) return false;
    if (!has("apps") && /^#{1,2}\s+(Connected apps|Apps|Atomic Mail|Email)/i.test(header)) return false;
    if (!has("files") && /^#{1,2}\s+(Skills|Long tasks|Workspace)/i.test(header)) return false;
    // Prune 30-model pricing table unless task delegation / model selection was requested
    if (!keepModels && /^#{1,2}\s+Models\b/i.test(header)) return false;
    // On pure text_only turns, prune verbose desktop/browser pixel guidance
    if (has("text_only") && /^#{1,2}\s+(Computer|Browser|Desktop|Screen)/i.test(header)) return false;

    return true;
  });

  return filtered.join("").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Strips ALL image blocks from `toolResult` messages (used for emergency vision->text failover
 * when vision provider quota is exhausted so fast text+tools models can continue seamlessly).
 */
export function stripAllToolImages(messages: readonly any[]): any[] {
  return messages.map((m) => {
    if (!m || m.role !== "toolResult" || !Array.isArray(m.content)) return m;
    if (!m.content.some((c: any) => c?.type === "image")) return m;
    const kept = m.content.filter((c: any) => c?.type !== "image");
    return {
      ...m,
      content: [
        ...kept,
        {
          type: "text",
          text: "[Screenshot omitted because vision model quota was temporarily exhausted; continue using DOM text / browser_read / tools.]",
        },
      ],
    };
  });
}

/**
 * 3-Tier Vision Requirement Classification & Context Retention Policy (Phase 2B.5):
 *  - VISION_REQUIRED:
 *      * Current-turn user-uploaded image (NEVER stripped!)
 *      * User explicitly references/compares/reviews an earlier image (preserves prior images!)
 *      * Visual intent with current-turn screenshots, or computer/pc/phone/DOM-insufficient screenshot
 *      -> NEVER silently degrades to text-only! If vision quota is exhausted -> WAITING_VISION.
 *  - VISION_OPTIONAL:
 *      * browser_* returned both clean structured DOM and a screenshot with non-visual intent.
 *      -> Strips redundant pixels from active context while preserving archived image references.
 *      -> May safely degrade to text/DOM when DOM context is sufficient.
 *  - VISION_NONE:
 *      * Plain-text turn with no reference to earlier images.
 *      -> Strips stale prior tool screenshots while preserving compact reference markers.
 */
export function pruneRedundantToolImages(
  messages: readonly any[],
  intentText: string,
): {
  messages: any[];
  visionRequirement: VisionRequirement;
  visionReason: VisionReason;
  archivedImageRefs: string[];
} {
  const hasAnyImage = messages.some(
    (m) => Array.isArray(m?.content) && m.content.some((c: any) => c?.type === "image"),
  );
  if (!hasAnyImage) {
    return {
      messages: [...messages],
      visionRequirement: "VISION_NONE",
      visionReason: "no_image",
      archivedImageRefs: [],
    };
  }

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  const latestUserText = lastUserIdx >= 0 ? extractText(messages[lastUserIdx]?.content) : intentText;
  const asksAboutEarlierImage = EARLIER_IMAGE_REF_RE.test(latestUserText);
  const visualIntent = VISUAL_INTENT_RE.test(latestUserText) || VISUAL_INTENT_RE.test(intentText);

  const userHasCurrentImage =
    lastUserIdx >= 0 &&
    Array.isArray(messages[lastUserIdx]?.content) &&
    messages[lastUserIdx].content.some((c: any) => c?.type === "image");

  // Track indices of current-turn toolResult images (cap at latest 2) and prior-turn images (cap at latest 2 if referenced)
  const currentTurnImgIndices: number[] = [];
  const priorImgIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || !Array.isArray(m.content) || !m.content.some((c: any) => c?.type === "image")) continue;
    if (lastUserIdx >= 0 && i < lastUserIdx) priorImgIndices.push(i);
    else if (m.role === "toolResult") currentTurnImgIndices.push(i);
  }
  const keepCurrentImgSet = new Set(currentTurnImgIndices.slice(-2));
  const keepPriorImgSet = new Set(asksAboutEarlierImage ? priorImgIndices.slice(-2) : []);

  let keptReason: VisionReason | null = userHasCurrentImage ? "user_uploaded_image" : null;
  let requirement: VisionRequirement = userHasCurrentImage ? "VISION_REQUIRED" : "VISION_NONE";
  let strippedDom = false;
  let strippedStale = false;
  const archivedImageRefs: string[] = [];

  const archiveContentImages = (content: any[], idx: number, toolName?: string): any[] => {
    const refId = `img_turn_${idx}_${toolName || "user"}`;
    archivedImageRefs.push(refId);
    const nonImages = content.filter((c: any) => c?.type !== "image");
    // Preserve compact text reference if no text block remains (without mutating user-uploaded images)
    if (nonImages.length === 0) {
      return [{ type: "text", text: `[Archived image ref: ${refId}]` }];
    }
    return nonImages;
  };

  const next = messages.map((m, idx) => {
    if (!m || !Array.isArray(m.content)) return m;
    const hasImg = m.content.some((c: any) => c?.type === "image");
    if (!hasImg) return m;

    // 0. User-uploaded images:
    // - Current turn user image: ALWAYS kept (VISION_REQUIRED)!
    // - Prior turn user image: kept if user asks about/compares an earlier image; otherwise archived with ref!
    if (m.role === "user") {
      if (idx === lastUserIdx) {
        keptReason = "user_uploaded_image";
        requirement = "VISION_REQUIRED";
        return m;
      }
      if (keepPriorImgSet.has(idx)) {
        keptReason = "earlier_image_reference";
        requirement = "VISION_REQUIRED";
        return m;
      }
      strippedStale = true;
      return { ...m, content: archiveContentImages(m.content, idx, "user") };
    }

    if (m.role !== "toolResult") return m;

    // 1. Prior-turn tool screenshots:
    // Keep if user explicitly asks to compare/review an earlier screenshot; otherwise prune with ref marker!
    if (lastUserIdx >= 0 && idx < lastUserIdx) {
      if (keepPriorImgSet.has(idx)) {
        keptReason = "earlier_image_reference";
        requirement = "VISION_REQUIRED";
        return m;
      }
      strippedStale = true;
      return { ...m, content: archiveContentImages(m.content, idx, m.toolName) };
    }

    // 2. Older screenshots earlier in the same long turn (beyond latest 2) -> archive with ref
    if (!keepCurrentImgSet.has(idx)) {
      strippedStale = true;
      return { ...m, content: archiveContentImages(m.content, idx, m.toolName) };
    }

    // 3. Explicit user visual intent -> VISION_REQUIRED
    if (visualIntent) {
      keptReason = "user_visual_intent";
      requirement = "VISION_REQUIRED";
      return m;
    }

    // 4. Explicit computer/phone/pc screenshot tool in current turn -> VISION_REQUIRED
    if (m.toolName === "computer" || m.toolName === "computer_batch" || m.toolName === "phone" || m.toolName === "pc") {
      keptReason = "explicit_screenshot";
      requirement = "VISION_REQUIRED";
      return m;
    }

    const text = extractText(m.content);
    const hasCleanDom =
      !m.isError &&
      text.length >= 80 &&
      /Page:/i.test(text) &&
      /Address:/i.test(text) &&
      !/a frame from .* only the picture shows|cannot be read as text|page_locked/i.test(text);

    if (!hasCleanDom) {
      keptReason = "dom_insufficient";
      requirement = "VISION_REQUIRED";
      return m;
    }

    // Structured DOM is complete & clean: VISION_OPTIONAL -> drop redundant pixels from active context!
    strippedDom = true;
    if (requirement === "VISION_NONE") requirement = "VISION_OPTIONAL";
    return { ...m, content: archiveContentImages(m.content, idx, m.toolName) };
  });

  const visionReason: VisionReason =
    keptReason ?? (strippedDom ? "skipped_dom_sufficient" : strippedStale ? "pruned_stale_history" : "no_image");
  return { messages: next, visionRequirement: requirement, visionReason, archivedImageRefs };
}

/**
 * Computes which already-authorized tools should be included for the current turn.
 * Never introduces tools that were not in the input `tools` list.
 */
export function selectScopedTools<T extends { name: string }>(
  tools: readonly T[],
  messages: readonly any[],
): { tools: T[]; decision: ToolScopeDecision } {
  const userTexts: string[] = [];
  const usedInHistory = new Set<string>();
  let systemText = "";
  let hitObstacleInHistory = false;

  for (const m of messages) {
    if (!m) continue;
    if (m.role === "system") {
      systemText += "\n" + extractText(m.content);
    } else if (m.role === "user") {
      userTexts.push(extractText(m.content));
    } else if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const c of m.content) {
        if (c?.type === "toolCall" && typeof c.name === "string") {
          usedInHistory.add(c.name);
        }
      }
    } else if (m.role === "toolResult") {
      if (typeof m.toolName === "string") usedInHistory.add(m.toolName);
      const t = extractText(m.content);
      if (m.isError || CROSS_SURFACE_FALLBACK_RE.test(t)) hitObstacleInHistory = true;
    }
  }

  const recentIntent = userTexts.slice(-3).join("\n");
  const isBackgroundTask = /\[This is background task/i.test(recentIntent);
  const cleanIntent = recentIntent.replace(/\[This is background task[\s\S]*?\]/g, "");
  const pcIsOpenInPrompt = /Autonomous Multi-Surface Problem Solving|the owner's own computer \([^)]*ONLINE\)/i.test(systemText) && !/Closed tools:[^\n]*\bpc\b/i.test(systemText);

  const goalContract = extractGoalContract(cleanIntent);
  const blockShellOnBrowserTask =
    !goalContract.allowShell &&
    (goalContract.intent === "media_generation" ||
      goalContract.intent === "media_export" ||
      goalContract.intent === "browser_search" ||
      goalContract.intent === "account_auth");

  if (tools.length <= 8 || BROAD_RE.test(cleanIntent)) {
    const allowed = blockShellOnBrowserTask
      ? tools.filter((t) => t.name !== "bash" && t.name !== "write" && t.name !== "edit")
      : [...tools];
    return {
      tools: allowed,
      decision: {
        domains: ["broad"],
        originalCount: tools.length,
        scopedCount: allowed.length,
        keptNames: allowed.map((t) => t.name),
        visionRequirement: "VISION_NONE",
        visionReason: "no_image",
      },
    };
  }

  if (NO_BROWSER_RE.test(cleanIntent)) {
    const textTools = tools.filter(
      (t) =>
        CORE_ALWAYS.has(t.name) ||
        (isBackgroundTask && TASK_ONLY_TOOLS.has(t.name)) ||
        usedInHistory.has(t.name) ||
        t.name === "memory_read" ||
        t.name === "memory_write",
    );
    const finalTools = textTools.length > 0 ? textTools : tools.slice(0, 4);
    return {
      tools: finalTools,
      decision: {
        domains: ["text_only"],
        originalCount: tools.length,
        scopedCount: finalTools.length,
        keptNames: finalTools.map((t) => t.name),
        visionRequirement: "VISION_NONE",
        visionReason: "no_image",
      },
    };
  }

  const matched = DOMAIN_PATTERNS.filter((d) => d.intentRe.test(cleanIntent));
  const activeDomains: ToolScopeDomain[] = matched.length ? matched.map((m) => m.domain) : ["browser"];
  // Dynamic cross-surface escalation: if a browser/other step hit a login wall, error, or dead end
  // AND the owner's PC is online & open, automatically unlock `pc` + `search` so the agent can
  // think across surfaces and solve the task autonomously!
  if (hitObstacleInHistory && pcIsOpenInPrompt) {
    if (!activeDomains.includes("pc")) activeDomains.push("pc");
    if (!activeDomains.includes("search")) activeDomains.push("search");
  }

  const kept = tools.filter((t) => {
    if (blockShellOnBrowserTask && (t.name === "bash" || t.name === "write" || t.name === "edit")) {
      return false;
    }
    if (CORE_ALWAYS.has(t.name) || usedInHistory.has(t.name)) return true;
    if (isBackgroundTask && TASK_ONLY_TOOLS.has(t.name)) return true;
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
      visionRequirement: "VISION_NONE",
      visionReason: "no_image",
    },
  };
}

/**
 * Wraps a Pi StreamFn applying Dynamic Tool Scoping, Dynamic System Prompt pruning,
 * and DOM-First Vision Pruning without mutating the caller's original transcript.
 */
export function withToolScoping(inner: StreamFn): StreamFn {
  return (async (model, context, options) => {
    if (!context || !Array.isArray(context.messages)) {
      return inner(model, context, options);
    }

    const allTools: any[] = [];
    const userTexts: string[] = [];
    for (const m of context.messages as any[]) {
      if (m?.role === "system" && Array.isArray(m.toolsAdded)) {
        allTools.push(...m.toolsAdded);
      } else if (m?.role === "user") {
        userTexts.push(extractText(m.content));
      }
    }

    const intentText = userTexts.slice(-3).join("\n").replace(/\[This is background task[\s\S]*?\]/g, "");
    const { tools: scoped, decision } = selectScopedTools(allTools, context.messages);
    const keepSet = new Set(scoped.map((t) => t.name));

    let sysBefore = 0;
    let sysAfter = 0;

    // 1) Scope tools & system prompt (supports string content, text-block content, and pi-ai sections)
    const promptScopedMessages = (context.messages as any[]).map((m) => {
      if (m?.role !== "system") return m;
      const nextMsg = { ...m };
      if (Array.isArray(m.toolsAdded) && allTools.length > 8 && decision.scopedCount < decision.originalCount) {
        nextMsg.toolsAdded = m.toolsAdded.filter((t: any) => keepSet.has(t.name));
      }
      if (typeof m.content === "string" && m.content.length > 3500) {
        sysBefore += m.content.length;
        nextMsg.content = scopeSystemPrompt(m.content, decision.domains, intentText);
        sysAfter += nextMsg.content.length;
      } else if (Array.isArray(m.content)) {
        nextMsg.content = m.content.map((c: any) => {
          if (c?.type === "text" && typeof c.text === "string" && c.text.length > 3500) {
            sysBefore += c.text.length;
            const trimmed = scopeSystemPrompt(c.text, decision.domains, intentText);
            sysAfter += trimmed.length;
            return { ...c, text: trimmed };
          }
          return c;
        });
      }
      if (m.sections && typeof m.sections === "object") {
        const nextSections: Record<string, string | null> = {};
        for (const [k, v] of Object.entries(m.sections as Record<string, string | null>)) {
          if (typeof v === "string" && v.length > 3500) {
            sysBefore += v.length;
            const trimmed = scopeSystemPrompt(v, decision.domains, intentText);
            sysAfter += trimmed.length;
            nextSections[k] = trimmed;
          } else {
            nextSections[k] = v;
          }
        }
        nextMsg.sections = nextSections;
      }
      return nextMsg;
    });

    // 2) 3-Tier Vision Classification & Pruning (VISION_NONE | VISION_OPTIONAL | VISION_REQUIRED)
    const { messages: finalMessages, visionRequirement, visionReason, archivedImageRefs } =
      pruneRedundantToolImages(promptScopedMessages, intentText);

    const enrichedDecision: ToolScopeDecision = {
      ...decision,
      ...(sysBefore > 0 ? { systemPromptBeforeChars: sysBefore, systemPromptAfterChars: sysAfter } : {}),
      visionRequirement,
      visionReason,
      ...(archivedImageRefs.length > 0 ? { archivedImageRefs } : {}),
    };

    const nextContext = {
      ...context,
      messages: finalMessages,
      __toolScope: enrichedDecision,
    } as typeof context;

    // Unified Retry Management: pass Vision Policy & Retry Budget header to DRVO Gateway
    // to prevent nested retry multiplication between Instinct and Gateway!
    const policyHeader =
      visionRequirement === "VISION_REQUIRED"
        ? "required"
        : visionRequirement === "VISION_OPTIONAL"
          ? "optional"
          : "none";
    const scopedOptions = {
      ...(options ?? {}),
      headers: {
        ...((options as any)?.headers ?? {}),
        "X-DRVO-Vision-Policy": policyHeader,
        "X-DRVO-Max-Attempts": "3",
      },
    };

    const hasToolImages = finalMessages.some(
      (m) => m?.role === "toolResult" && Array.isArray(m.content) && m.content.some((c: any) => c?.type === "image"),
    );

    const primaryStream = await inner(model, nextContext, scopedOptions);

    // STRICT VISION_REQUIRED POLICY:
    // NEVER silently strip images or degrade to text-only when vision is required!
    // Only VISION_OPTIONAL (with sufficient text/DOM context) may perform a single bounded text failover.
    const canDegradeToText =
      hasToolImages &&
      visionRequirement === "VISION_OPTIONAL" &&
      typeof (primaryStream as any)?.[Symbol.asyncIterator] === "function";

    if (!canDegradeToText) {
      return primaryStream;
    }

    // Bounded 1-shot Vision -> Text/DOM Failover ONLY for VISION_OPTIONAL
    const QUOTA_FAIL_RE = /503|429|all_providers_failed|no_compatible_providers|quota|rate.?limit|resource.?exhausted/i;
    const retryTextOnly = () => {
      const degradedContext = {
        ...context,
        messages: stripAllToolImages(finalMessages),
        __toolScope: {
          ...enrichedDecision,
          visionRequirement: "VISION_NONE" as VisionRequirement,
          visionReason: "degraded_quota_failover" as VisionReason,
        },
      } as typeof context;
      return inner(model, degradedContext, {
        ...scopedOptions,
        headers: {
          ...scopedOptions.headers,
          "X-DRVO-Vision-Policy": "none",
          "X-DRVO-Max-Attempts": "2",
        },
      });
    };

    let activeStream: any = primaryStream;
    let resolveFallbackResult!: (v: any) => void;
    let rejectFallbackResult!: (e: unknown) => void;
    let usedFallback = false;
    const fallbackResultPromise = new Promise<any>((res, rej) => {
      resolveFallbackResult = res;
      rejectFallbackResult = rej;
    });

    const wrappedStream: any = {
      async *[Symbol.asyncIterator]() {
        let emittedContent = false;
        let failedQuota = false;
        const buffered: any[] = [];
        try {
          for await (const ev of primaryStream as any) {
            const t = String(ev?.type ?? "");
            if (t === "error") {
              const errMsg = String(ev?.error?.errorMessage ?? ev?.error?.message ?? "");
              if (!emittedContent && QUOTA_FAIL_RE.test(errMsg)) {
                failedQuota = true;
                break;
              }
            }
            if (t === "text_delta" || t === "toolcall_delta" || t === "toolcall_end") {
              emittedContent = true;
            }
            if (emittedContent || t !== "start") {
              for (const b of buffered.splice(0)) yield b;
              yield ev;
            } else {
              buffered.push(ev);
            }
          }
        } catch (err) {
          if (!emittedContent && QUOTA_FAIL_RE.test(String((err as Error)?.message ?? err))) {
            failedQuota = true;
          } else {
            rejectFallbackResult(err);
            throw err;
          }
        }

        if (!failedQuota) {
          for (const b of buffered.splice(0)) yield b;
          try {
            resolveFallbackResult(await primaryStream.result());
          } catch (e) {
            rejectFallbackResult(e);
          }
          return;
        }

        usedFallback = true;
        try {
          activeStream = await retryTextOnly();
          for await (const ev of activeStream) {
            yield ev;
          }
          resolveFallbackResult(await activeStream.result());
        } catch (err) {
          rejectFallbackResult(err);
          throw err;
        }
      },
      result() {
        return usedFallback ? fallbackResultPromise : primaryStream.result().then(async (r: any) => {
          if (usedFallback) return fallbackResultPromise;
          if (r?.stopReason === "error" && QUOTA_FAIL_RE.test(String(r?.errorMessage ?? ""))) {
            return fallbackResultPromise.catch(() => r);
          }
          return r;
        });
      },
    };
    return wrappedStream;
  }) as StreamFn;
}
