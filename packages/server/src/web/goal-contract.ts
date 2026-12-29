/**
 * Instinct Agent Intelligence V4 — Phase B (Goal Contract Engine) & Phase H (Result Integrity).
 *
 * Extracts a deterministic, structured GoalContract BEFORE execution starts so:
 * 1. Explicit browser actions (e.g. "اكتب على جوجل ...") are distinguished from informational Q&A
 *    and NEVER marked successful on a text-only response.
 * 2. Explicit platform requirements (e.g. Muse AI, Google Gemini, SkyReels) are locked:
 *    - `allowPlatformChange = false`, `allowPlaceholder = false`
 *    - `allowShell = false` on pure browser/media-platform tasks (blocks sneaking into Python/PIL
 *      to fabricate fake videos/images!).
 * 3. Independent completion verification (`verifyGoalCompletion`) checks actual tool evidence
 *    before `adaptiveReview()` can accept a final reply.
 */

export type GoalIntent =
  | "browser_search"
  | "browser_open"
  | "media_generation"
  | "media_export"
  | "account_auth"
  | "browser_workflow"
  | "coding_files"
  | "informational";

export interface GoalContract {
  rawOrder: string;
  intent: GoalIntent;
  requiredPlatform?: string;
  searchEngine?: "google" | "youtube";
  searchQuery?: string;
  deliverables: string[];
  successConditions: string[];
  evidenceRequirements: string[];
  allowPlatformChange: boolean;
  allowPlaceholder: boolean;
  allowShell: boolean;
  leaveBrowserOpen: boolean;
  risk: "low" | "medium" | "high";
}

export interface GoalExecutionEvidence {
  toolsCalled: string[];
  openedUrls: string[];
  lastUrl?: string;
  lastPageSnippet?: string;
  downloadedFiles: string[];
  driveUploads: string[];
  shellFabricatedMedia: boolean;
  savedAccounts: string[];
}

export interface GoalVerificationResult {
  ok: boolean;
  missing: string[];
  correctivePrompt?: string;
}

const PLATFORM_PATTERNS: Array<{ re: RegExp; platform: string }> = [
  { re: /\bmuse(?:\s*2|\s*ai|\.ai)?\b|ميوز/i, platform: "muse.ai" },
  { re: /\b(?:google\s+)?gemini\b|جيميناي/i, platform: "gemini.google.com" },
  { re: /\bskyreels(?:\.ai)?\b/i, platform: "skyreels.ai" },
  { re: /\bcanva(?:\.com)?\b|كانفا/i, platform: "canva.com" },
  { re: /\bkling(?:\s*ai|ai\.com)?\b/i, platform: "klingai.com" },
  { re: /\bchatgpt(?:\.com)?\b/i, platform: "chatgpt.com" },
  { re: /\bproton(?:\s*mail|\.me)?\b/i, platform: "account.proton.me" },
];

const EXPLICIT_CODE_RE =
  /\b(python|ffmpeg|pillow|pil|script|bash|terminal|shell|code|program|html|css|js|ts|repo|git|npm|pnpm|docker|deploy|server|api|endpoint|sql|build|test)\b|كود|برمج|سكربت|تيرمينال|بايثون|موقع\s+الكتروني|صفحة\s+html/i;

const MEDIA_GEN_RE =
  /\b(generate|create|make|render)\b.*\b(video|image|photo|picture|reel|clip|poster|thumbnail|logo)\b|(?:اعمل|اصنع|ولّد|ولد|ارسم|صمم)\s+(?:لي\s+)?(?:فيديو|صورة|صوره|بوستر|لوجو|شعار|ريل)/i;

const MEDIA_EXPORT_RE =
  /\b(download|save|export|upload.*drive|google drive)\b|حمّ?له|نزّ?له|ارفع(?:ه|ها)?\s+(?:على|ع)\s*(?:درايف|جوجل\s*درايف)|اديني\s+اللينك|هات\s+اللينك/i;

const AUTH_RE =
  /\b(sign\s*up|sign\s*in|log\s*in|create\s+(?:an?\s+)?account|new\s+account|register)\b|(?:اعمل|انشئ|أنشئ|سجل)\s+(?:لي\s+)?(?:اكونت|أكونت|حساب|الدخول)/i;

const BROWSER_ACTION_RE =
  /\b(open|go to|navigate|visit|click|fill|browse|website|url|https?:\/\/)\b|افتح|ادخل\s+(?:على|ع)|موقع|المتصفح|اضغط|دوس/i;

const HIGH_RISK_RE = /\b(pay|purchase|buy|delete|remove|transfer|publish|post publicly|send email|send message)\b|ادفع|اشتر|امسح|احذف|انشر|ابعت\s+رساله/i;

/**
 * Matches explicit browser search commands in Arabic & English, e.g.:
 * - "اكتب على جوجل تحميل ومشاهدة الحلقة الأولى من مسلسل harry potter"
 * - "ابحث في جوجل عن أفضل أدوات الذكاء الاصطناعي"
 * - "search google for best free ai video generators"
 * - "اكتب في يوتيوب شرح docker"
 */
export function extractExplicitBrowserSearch(
  order: string,
): { engine: "google" | "youtube"; query: string } | null {
  const t = order.trim();
  if (!t || t.length > 400) return null;

  // Reject multi-step chains that ask to do more after searching (let full browser agent handle them,
  // while still setting GoalContract intent = browser_search!)
  const arGoogle =
    /^(?:(?:افتح\s+(?:جوجل|google)\s+و)?(?:اكتب|ابحث|دور|سيرش|اعمل\s+سيرش)\s+(?:على|في|ع|علي)\s*(?:جوجل|قوقل|google)\s*(?:عن\s*)?|(?:جوجل|google)\s*[:：]\s*)(.+)$/i.exec(
      t,
    );
  if (arGoogle?.[1]) {
    const query = arGoogle[1].trim().replace(/^["'«»]+|["'«»]+$/g, "");
    if (query.length >= 2) return { engine: "google", query };
  }

  const enGoogle =
    /^(?:(?:open\s+google\s+and\s+)?(?:search|type|look\s+up)\s+(?:on\s+|in\s+)?google\s+(?:for\s+)?|google\s+(?:search\s+)?(?:for\s+)?)(.+)$/i.exec(
      t,
    );
  if (enGoogle?.[1]) {
    const query = enGoogle[1].trim().replace(/^["']+|["']+$/g, "");
    if (query.length >= 2) return { engine: "google", query };
  }

  const arYoutube =
    /^(?:(?:افتح\s+(?:يوتيوب|youtube)\s+و)?(?:اكتب|ابحث|دور)\s+(?:على|في|ع|علي)\s*(?:يوتيوب|youtube)\s*(?:عن\s*)?)(.+)$/i.exec(
      t,
    );
  if (arYoutube?.[1]) {
    const query = arYoutube[1].trim().replace(/^["'«»]+|["'«»]+$/g, "");
    if (query.length >= 2) return { engine: "youtube", query };
  }

  const enYoutube = /^(?:search|type)\s+(?:on\s+|in\s+)?youtube\s+(?:for\s+)?(.+)$/i.exec(t);
  if (enYoutube?.[1]) {
    const query = enYoutube[1].trim().replace(/^["']+|["']+$/g, "");
    if (query.length >= 2) return { engine: "youtube", query };
  }

  return null;
}

export function extractGoalContract(order: string): GoalContract {
  const rawOrder = order.trim();
  const risk: GoalContract["risk"] = HIGH_RISK_RE.test(rawOrder) ? "high" : "low";
  const wantsCode = EXPLICIT_CODE_RE.test(rawOrder);
  const platformHit = PLATFORM_PATTERNS.find((p) => p.re.test(rawOrder));
  const requiredPlatform = platformHit?.platform;

  // 1. Explicit Browser Search Command
  const search = extractExplicitBrowserSearch(rawOrder);
  if (search) {
    return {
      rawOrder,
      intent: "browser_search",
      searchEngine: search.engine,
      searchQuery: search.query,
      deliverables: ["browser_search_results_page"],
      successConditions: ["search_submitted", "results_page_visible", "query_verified"],
      evidenceRequirements: ["final_url_contains_search_query", "browser_opened"],
      allowPlatformChange: false,
      allowPlaceholder: false,
      allowShell: false,
      leaveBrowserOpen: true,
      risk: "low",
    };
  }

  // 2. Platform Media Generation / Export (e.g. Muse AI, Gemini, SkyReels)
  const wantsMediaGen = MEDIA_GEN_RE.test(rawOrder);
  const wantsMediaExport = MEDIA_EXPORT_RE.test(rawOrder);
  if (wantsMediaGen || (wantsMediaExport && requiredPlatform)) {
    const deliverables = ["original_media_asset"];
    const successConditions = ["generation_or_export_completed", "original_file_verified"];
    if (/drive|درايف|لينك/i.test(rawOrder)) {
      deliverables.push("google_drive_link");
      successConditions.push("drive_upload_verified");
    }
    if (requiredPlatform) {
      successConditions.unshift(`source_platform_verified:${requiredPlatform}`);
    }
    return {
      rawOrder,
      intent: wantsMediaGen ? "media_generation" : "media_export",
      ...(requiredPlatform ? { requiredPlatform } : {}),
      deliverables,
      successConditions,
      evidenceRequirements: ["platform_page_visited", "no_local_placeholder_fabrication"],
      allowPlatformChange: false,
      allowPlaceholder: false,
      // CRITICAL (Phase H): Never expose shell/python on pure AI-platform media tasks so the model
      // cannot secretly draw a fake PIL video/image to pretend it succeeded!
      allowShell: wantsCode,
      leaveBrowserOpen: true,
      risk: risk === "high" ? "high" : "medium",
    };
  }

  // 3. Autonomous Account Sign-up / Sign-in
  if (AUTH_RE.test(rawOrder)) {
    return {
      rawOrder,
      intent: "account_auth",
      ...(requiredPlatform ? { requiredPlatform } : {}),
      deliverables: ["authenticated_session", "saved_account_record"],
      successConditions: ["signed_in_verified", "account_saved_in_vault"],
      evidenceRequirements: ["browser_logged_in_state"],
      allowPlatformChange: false,
      allowPlaceholder: false,
      allowShell: false,
      leaveBrowserOpen: true,
      risk: "medium",
    };
  }

  // 4. Coding / Files / Server Task
  if (wantsCode) {
    return {
      rawOrder,
      intent: "coding_files",
      ...(requiredPlatform ? { requiredPlatform } : {}),
      deliverables: ["verified_code_or_file"],
      successConditions: ["changes_verified"],
      evidenceRequirements: ["tool_output_confirmed"],
      allowPlatformChange: true,
      allowPlaceholder: false,
      allowShell: true,
      leaveBrowserOpen: false,
      risk,
    };
  }

  // 5. General Browser Workflow
  if (BROWSER_ACTION_RE.test(rawOrder) || requiredPlatform) {
    return {
      rawOrder,
      intent: "browser_workflow",
      ...(requiredPlatform ? { requiredPlatform } : {}),
      deliverables: ["browser_action_completed"],
      successConditions: ["target_page_verified"],
      evidenceRequirements: ["browser_tool_executed"],
      allowPlatformChange: !requiredPlatform,
      allowPlaceholder: false,
      allowShell: false,
      leaveBrowserOpen: true,
      risk,
    };
  }

  // 6. Informational / Direct Chat
  return {
    rawOrder,
    intent: "informational",
    deliverables: ["accurate_answer"],
    successConditions: ["question_answered"],
    evidenceRequirements: [],
    allowPlatformChange: true,
    allowPlaceholder: false,
    allowShell: false,
    leaveBrowserOpen: false,
    risk: "low",
  };
}

export function createEmptyEvidence(): GoalExecutionEvidence {
  return {
    toolsCalled: [],
    openedUrls: [],
    downloadedFiles: [],
    driveUploads: [],
    shellFabricatedMedia: false,
    savedAccounts: [],
  };
}

/** Records a completed tool step into the independent GoalExecutionEvidence ledger. */
export function recordToolEvidence(
  ev: GoalExecutionEvidence,
  tool: string,
  args: unknown,
  resultText: string,
  isError: boolean,
): void {
  ev.toolsCalled.push(tool);
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;

  if (tool === "browser_open" && typeof a.url === "string") {
    ev.openedUrls.push(a.url);
  }
  const addrMatch = /Address:\s*(\S+)/i.exec(resultText);
  if (addrMatch?.[1]) {
    ev.lastUrl = addrMatch[1];
    if (!ev.openedUrls.includes(addrMatch[1])) ev.openedUrls.push(addrMatch[1]);
  }
  if ((tool === "browser_open" || tool === "browser_read") && !isError && resultText) {
    ev.lastPageSnippet = resultText.slice(0, 400);
  }
  if (tool === "account_save" && !isError && typeof a.domain === "string") {
    ev.savedAccounts.push(a.domain);
  }
  if (tool === "asset_save" && !isError) {
    ev.driveUploads.push(String(a.name || a.sourcePath || "asset"));
  }
  // Detect local placeholder media fabrication via bash/python PIL/ffmpeg when a web platform was requested
  if (tool === "bash" && typeof a.command === "string") {
    if (/(?:from\s+PIL|ImageDraw|ffmpeg\b.*\.(?:mp4|png|jpg)|cv2\.VideoWriter)/i.test(a.command)) {
      ev.shellFabricatedMedia = true;
    }
  }
}

/** Compact Goal Contract prompt block injected for the executing model. */
export function renderGoalContractPrompt(contract: GoalContract): string {
  if (contract.intent === "informational") return "";
  const lines = [
    "## Goal Contract (Mandatory Completion Rules)",
    `- Intent: \`${contract.intent}\`${contract.requiredPlatform ? ` · Required Platform: \`${contract.requiredPlatform}\`` : ""}`,
    `- Deliverables: ${contract.deliverables.join(", ")}`,
    `- Success Conditions: ${contract.successConditions.join(", ")}`,
    "- **Anti-Fabrication Rule**: NEVER fabricate substitute/placeholder videos or images locally (e.g. via Python/PIL/ffmpeg) when a specific web platform was requested, and NEVER claim success without verifiable tool evidence.",
  ];
  if (contract.intent === "browser_search" && contract.searchQuery) {
    lines.push(
      `- **Browser Search Rule**: You MUST actually open ${contract.searchEngine ?? "google"} in the browser, submit the query \`${contract.searchQuery}\`, verify results are visible, and leave the browser open. A text-only answer is NOT acceptable.`,
    );
  }
  if (contract.requiredPlatform && !contract.allowPlatformChange) {
    lines.push(
      `- **Platform Lock**: Complete the task on \`${contract.requiredPlatform}\`. If blocked, report the exact blocker rather than silently switching platforms or fabricating a file.`,
    );
  }
  return lines.join("\n");
}

/**
 * Independent Result Integrity Verifier (Phase H).
 * Runs BEFORE `adaptiveReview()` accepts a reply so unverified or text-only completions
 * on browser/media tasks are rejected deterministically.
 */
export function verifyGoalCompletion(
  contract: GoalContract,
  evidence: GoalExecutionEvidence,
  finalReply: string,
): GoalVerificationResult {
  const missing: string[] = [];

  if (contract.intent === "browser_search") {
    const usedBrowser = evidence.toolsCalled.some((t) => t.startsWith("browser_") || t === "computer");
    const visitedEngine = evidence.openedUrls.some((u) =>
      contract.searchEngine === "youtube" ? /youtube\.com/i.test(u) : /google\.com/i.test(u),
    );
    if (!usedBrowser || !visitedEngine) {
      missing.push("browser_search_not_executed");
      const targetUrl =
        contract.searchEngine === "youtube"
          ? `https://www.youtube.com/results?search_query=${encodeURIComponent(contract.searchQuery || "")}`
          : `https://www.google.com/search?q=${encodeURIComponent(contract.searchQuery || "")}`;
      return {
        ok: false,
        missing,
        correctivePrompt: `Goal Contract FAILED: The user explicitly ordered a browser search ("${contract.searchQuery}"). Do NOT answer with text alone. Call browser_open("${targetUrl}") right now, verify the search results page loaded, leave the browser open, and then report what is shown.`,
      };
    }
  }

  if ((contract.intent === "media_generation" || contract.intent === "media_export") && contract.requiredPlatform) {
    if (evidence.shellFabricatedMedia && !contract.allowPlaceholder) {
      missing.push("fabricated_local_placeholder_media");
      return {
        ok: false,
        missing,
        correctivePrompt: `Goal Contract FAILED: Local Python/PIL/ffmpeg placeholder media fabrication is strictly forbidden when the user requested "${contract.requiredPlatform}". Do NOT deliver a locally synthesized file. Either complete/export the real asset on ${contract.requiredPlatform} or clearly report the exact blocker on ${contract.requiredPlatform}.`,
      };
    }
    const claimedDone = /تم (?:إنشاء|توليد|تحميل|رفع)|جاهز|successfully (?:generated|downloaded|uploaded)/i.test(finalReply);
    const visitedPlatform = evidence.openedUrls.some((u) => u.toLowerCase().includes(contract.requiredPlatform!.toLowerCase()));
    if (claimedDone && !visitedPlatform && evidence.toolsCalled.length === 0) {
      missing.push(`platform_not_visited:${contract.requiredPlatform}`);
      return {
        ok: false,
        missing,
        correctivePrompt: `Goal Contract FAILED: You claimed completion for "${contract.requiredPlatform}" without visiting it in the browser. Open https://${contract.requiredPlatform} and verify the real state.`,
      };
    }
  }

  return { ok: true, missing: [] };
}
