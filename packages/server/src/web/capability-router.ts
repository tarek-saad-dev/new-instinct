/**
 * W4 — Unified Resource & Capability Router for Instinct AI Workforce.
 *
 * Audits every real connector honestly and classifies each as:
 *   READY | NEEDS_CONFIGURATION | NEEDS_USER_AUTHORIZATION | UNSUPPORTED | TEMPORARILY_UNAVAILABLE
 *
 * Strict compliance:
 * - Uses only supported APIs, SDKs, CLIs, and authorized integrations.
 * - NEVER assumes personal subscriptions grant unrestricted programmatic access.
 * - NEVER copies browser credentials/session tokens or bypasses provider limits.
 * - NEVER fabricates connector availability or consumes paid credits without authorization.
 * - Preserves model-independent employee identities.
 */
import type { AiEmployeeRecord } from "./workforce-registry.js";
import type { CliProbeResult } from "./vps-worker-manager.js";

export type ConnectorStatus =
  | "READY"
  | "NEEDS_CONFIGURATION"
  | "NEEDS_USER_AUTHORIZATION"
  | "UNSUPPORTED"
  | "TEMPORARILY_UNAVAILABLE";

export interface ConnectorAuditEntry {
  id: string;
  name: string;
  nameAr: string;
  category: "llm" | "creative_media" | "coding_agent" | "browser_computer" | "storage" | "business";
  status: ConnectorStatus;
  capabilities: string[];
  estimatedCostTier: "free" | "low" | "paid_authorized_only";
  authorizedProgrammaticAccess: boolean;
  details: string;
  actionRequired?: string;
  checkedAt: string;
}

export interface CapabilityAuditContext {
  env: NodeJS.ProcessEnv;
  hubModelCount: number;
  hubModelNames: string[];
  googleDriveConnected: boolean;
  googleDriveQuotaText?: string;
  desktopAvailable: boolean;
  gmailPoolCount: number;
  gmailVerifiedCount: number;
  mcpConnectedCount: number;
  whatsappConnected: boolean;
  /** Optional live Layer 1 CLI probes from VpsWorkerManager (W12). */
  cliProbes?: CliProbeResult[];
  /** Optional Layer 3 On-Demand Virtual Desktop readiness (W12). */
  virtualDesktopReady?: boolean;
}

export interface ResourceSelectionResult {
  ok: boolean;
  connector?: ConnectorAuditEntry;
  modelSpec?: string;
  reason: string;
  unavailableReason?: string;
}

export class CapabilityRouter {
  auditAll(ctx: CapabilityAuditContext): ConnectorAuditEntry[] {
    const now = new Date().toISOString();
    const has = (k: string) => Boolean(ctx.env[k]?.trim());
    const hubHas = (re: RegExp) => ctx.hubModelNames.some((n) => re.test(n));
    const cli = (id: string) => ctx.cliProbes?.find((p) => p.id === id);
    const claudeCli = cli("claude");
    const opencodeCli = cli("opencode");
    const kiloCli = cli("kilo");
    const freebuffCli = cli("freebuff");

    return [
      {
        id: "drvo_ai_providers",
        name: "DRVO AI Providers Gateway",
        nameAr: "بوابة DRVO AI Providers",
        category: "llm",
        status: ctx.hubModelCount > 0 ? "READY" : "TEMPORARILY_UNAVAILABLE",
        capabilities: ["orchestrate", "plan", "write", "research", "review", "code", "comms", "customer_triage"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: true,
        details: ctx.hubModelCount > 0 ? `${ctx.hubModelCount} موديل متاح عبر OpenAI-Compatible Gateway` : "لم يتم اكتشاف موديلات نشطة حالياً من البوابة",
        ...(ctx.hubModelCount === 0 ? { actionRequired: "تحقق من تشغيل DRVO_AI_Providers على الخادم." } : {}),
        checkedAt: now,
      },
      {
        id: "gemini",
        name: "Google Gemini API",
        nameAr: "Google Gemini (API الرسمي)",
        category: "llm",
        status: has("GEMINI_API_KEY") || has("GOOGLE_API_KEY") || hubHas(/gemini/i) ? "READY" : "NEEDS_CONFIGURATION",
        capabilities: ["plan", "write", "research", "review", "vision", "design", "comms", "customer_triage"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: true,
        details: has("GEMINI_API_KEY") || has("GOOGLE_API_KEY") ? "مفتاح Gemini API مفعّل" : hubHas(/gemini/i) ? "متاح عبر بوابة DRVO AI Providers" : "GEMINI_API_KEY غير مُضاف",
        ...(!has("GEMINI_API_KEY") && !has("GOOGLE_API_KEY") && !hubHas(/gemini/i) ? { actionRequired: "أضف GEMINI_API_KEY في الإعدادات." } : {}),
        checkedAt: now,
      },
      {
        id: "chatgpt",
        name: "OpenAI / ChatGPT API",
        nameAr: "OpenAI / ChatGPT (المتكامل)",
        category: "llm",
        status: has("OPENAI_API_KEY") || hubHas(/openai|chatgpt|gpt-/i) ? "READY" : "NEEDS_CONFIGURATION",
        capabilities: ["plan", "write", "research", "review", "code", "comms"],
        estimatedCostTier: has("OPENAI_API_KEY") ? "paid_authorized_only" : "free",
        authorizedProgrammaticAccess: true,
        details: has("OPENAI_API_KEY") ? "OPENAI_API_KEY مفعّل (يتطلب تفويض ميزانية)" : hubHas(/openai|chatgpt|gpt-/i) ? "متاح عبر البوابة الموحدة" : "OPENAI_API_KEY غير مُضاف",
        ...(!has("OPENAI_API_KEY") && !hubHas(/openai|chatgpt|gpt-/i) ? { actionRequired: "أضف OPENAI_API_KEY إذا رغبت باستخدام OpenAI API الرسمي." } : {}),
        checkedAt: now,
      },
      {
        id: "claude",
        name: "Anthropic Claude API",
        nameAr: "Anthropic Claude (API الرسمي)",
        category: "llm",
        status: has("ANTHROPIC_API_KEY") ? "READY" : "NEEDS_CONFIGURATION",
        capabilities: ["plan", "write", "code", "review", "qa"],
        estimatedCostTier: "paid_authorized_only",
        authorizedProgrammaticAccess: has("ANTHROPIC_API_KEY"),
        details: has("ANTHROPIC_API_KEY") ? "ANTHROPIC_API_KEY مفعّل (مدفوع — حسب الميزانية)" : "ANTHROPIC_API_KEY غير مُضاف (الاشتراك الشخصي لا يمنح API برمجي)",
        ...(!has("ANTHROPIC_API_KEY") ? { actionRequired: "أضف ANTHROPIC_API_KEY في الإعدادات لتفعيل Claude API." } : {}),
        checkedAt: now,
      },
      {
        id: "muse",
        name: "Muse AI Creative Platform",
        nameAr: "منصة Muse AI الإبداعية",
        category: "creative_media",
        status: ctx.desktopAvailable && ctx.gmailVerifiedCount > 0 ? "NEEDS_USER_AUTHORIZATION" : "NEEDS_CONFIGURATION",
        capabilities: ["video", "design"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: false,
        details:
          ctx.gmailVerifiedCount > 0
            ? `${ctx.gmailVerifiedCount} حساب Gmail موثق في Chrome — يتطلب تفاعل مصرح به عبر المتصفح (لا يوجد API رسمي ولا يتم تدوير حسابات لتجاوز الحدود)`
            : "لا يوجد API رسمي؛ سجّل دخول حسابك المصرح به في المتصفح من صفحة الحسابات",
        actionRequired: "التأكد من تسجيل دخول حساب Muse المصرح به في متصفح Instinct.",
        checkedAt: now,
      },
      {
        id: "elevenlabs",
        name: "ElevenLabs Voice AI",
        nameAr: "ElevenLabs للتعليق الصوتي",
        category: "creative_media",
        status: has("ELEVENLABS_API_KEY") ? "READY" : "NEEDS_CONFIGURATION",
        capabilities: ["audio"],
        estimatedCostTier: "paid_authorized_only",
        authorizedProgrammaticAccess: has("ELEVENLABS_API_KEY"),
        details: has("ELEVENLABS_API_KEY") ? "ELEVENLABS_API_KEY مفعّل" : "ELEVENLABS_API_KEY غير مُضاف — لن يتم اختلاق صوت وهمي",
        ...(!has("ELEVENLABS_API_KEY") ? { actionRequired: "أضف ELEVENLABS_API_KEY مع تحديد ميزانية مصرح بها لإنتاج التعليق الصوتي." } : {}),
        checkedAt: now,
      },
      {
        id: "antigravity",
        name: "Antigravity IDE Agent (Layer 3 Desktop / Bridge)",
        nameAr: "Antigravity (سطح مكتب افتراضي Layer 3)",
        category: "coding_agent",
        status: ctx.virtualDesktopReady ? "READY" : "NEEDS_CONFIGURATION",
        capabilities: ["code", "qa"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: Boolean(ctx.virtualDesktopReady),
        details: ctx.virtualDesktopReady
          ? "سطح المكتب الافتراضي (Layer 3) نشط لتشغيل Antigravity IDE عبر noVNC"
          : "يحتاج تشغيل Layer 3 Virtual Desktop (Xvfb/Openbox/noVNC) عند الطلب أو ربط Local Worker Bridge (تمت مراجعة DRVO-Agent-Control)",
        ...(!ctx.virtualDesktopReady ? { actionRequired: "شغّل Layer 3 Virtual Desktop من لوحة العمال أو اربط Local Worker Bridge." } : {}),
        checkedAt: now,
      },
      {
        id: "opencode",
        name: "OpenCode CLI (DRVO-Agent-Control Layer 1)",
        nameAr: "OpenCode CLI للتطوير",
        category: "coding_agent",
        status: opencodeCli?.installed || has("OPENCODE_API_URL") || has("OPENCODE_API_KEY") ? "READY" : "NEEDS_CONFIGURATION",
        capabilities: ["code", "qa", "devops"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: Boolean(opencodeCli?.installed || has("OPENCODE_API_URL") || has("OPENCODE_API_KEY")),
        details: opencodeCli?.installed
          ? `Layer 1 CLI جاهز (${opencodeCli.version}) — يستخدم بروتوكول DRVO-Agent-Control`
          : has("OPENCODE_API_URL")
            ? "OpenCode endpoint مفعّل"
            : "المحول جاهز (DRVO-Agent-Control opencode.ts) — ثبّت opencode CLI على الـ VPS لتفعيله",
        ...(!opencodeCli?.installed && !has("OPENCODE_API_URL") ? { actionRequired: "ثبّت opencode CLI على الـ VPS أو اضبط DRVO_OPENCODE_BIN." } : {}),
        checkedAt: now,
      },
      {
        id: "kilo",
        name: "Kilo CLI (DRVO-Agent-Control Layer 1)",
        nameAr: "Kilo CLI للتطوير",
        category: "coding_agent",
        status: kiloCli?.installed ? "READY" : "NEEDS_CONFIGURATION",
        capabilities: ["code", "qa"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: Boolean(kiloCli?.installed),
        details: kiloCli?.installed
          ? `Layer 1 CLI جاهز (${kiloCli.version}) — يستخدم بروتوكول DRVO-Agent-Control`
          : "المحول جاهز (DRVO-Agent-Control kilo.ts) — ثبّت kilo CLI على الـ VPS لتفعيله",
        ...(!kiloCli?.installed ? { actionRequired: "ثبّت kilo CLI على الـ VPS أو اضبط DRVO_KILO_BIN." } : {}),
        checkedAt: now,
      },
      {
        id: "claude_cli",
        name: "Claude Code CLI (Subscription Layer 1)",
        nameAr: "Claude Code CLI (اشتراك بدون API)",
        category: "coding_agent",
        status: claudeCli?.installed ? "READY" : "NEEDS_CONFIGURATION",
        capabilities: ["code", "qa", "plan", "review"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: Boolean(claudeCli?.installed),
        details: claudeCli?.installed
          ? `Layer 1 CLI جاهز (${claudeCli.version}) — يستخدم تسجيل دخول Claude Pro/Max بدون حفظ مفاتيح`
          : "المحول جاهز (DRVO-Agent-Control claude.ts) — ثبّت claude CLI وسجّل دخولك على الـ VPS",
        ...(!claudeCli?.installed ? { actionRequired: "ثبّت @anthropic-ai/claude-code على الـ VPS وسجّل دخول اشتراكك." } : {}),
        checkedAt: now,
      },
      {
        id: "freebuff",
        name: "Freebuff CLI (Layer 1)",
        nameAr: "Freebuff CLI",
        category: "coding_agent",
        status: freebuffCli?.installed ? "READY" : "NEEDS_CONFIGURATION",
        capabilities: ["code"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: Boolean(freebuffCli?.installed),
        details: freebuffCli?.installed
          ? `Layer 1 CLI جاهز (${freebuffCli.version})`
          : "لم يوجد محول مسبق في DRVO-Agent-Control وثنائي freebuff غير مثبت على السيرفر حالياً",
        ...(!freebuffCli?.installed ? { actionRequired: "ثبّت freebuff CLI على الـ VPS أو اضبط DRVO_FREEBUFF_BIN." } : {}),
        checkedAt: now,
      },
      {
        id: "instinct_browser_computer",
        name: "Instinct Browser & Desktop",
        nameAr: "متصفح وكمبيوتر Instinct",
        category: "browser_computer",
        status: ctx.desktopAvailable ? "READY" : "TEMPORARILY_UNAVAILABLE",
        capabilities: ["browser", "research", "qa", "design"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: ctx.desktopAvailable,
        details: ctx.desktopAvailable ? "متصفح Chrome المعزول + CDP + Set-of-Marks جاهز ويعمل بـ Exclusive Lease" : "حاوية المتصفح غير متصلة حالياً",
        checkedAt: now,
      },
      {
        id: "google_drive",
        name: "Google Drive (5TB Asset Vault)",
        nameAr: "Google Drive (مكتبة الأصول 5TB)",
        category: "storage",
        status: ctx.googleDriveConnected ? "READY" : "NEEDS_USER_AUTHORIZATION",
        capabilities: ["storage"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: ctx.googleDriveConnected,
        details: ctx.googleDriveConnected
          ? `متصل وجاهز للمزامنة${ctx.googleDriveQuotaText ? ` (${ctx.googleDriveQuotaText})` : ""}`
          : "يحتاج ربط OAuth من صفحة المكتبة والتخزين",
        ...(!ctx.googleDriveConnected ? { actionRequired: "اربط Google Drive OAuth من صفحة المكتبة." } : {}),
        checkedAt: now,
      },
      {
        id: "business_connectors",
        name: "Business Connectors (MCP & WhatsApp)",
        nameAr: "موصلات الأعمال (MCP و WhatsApp)",
        category: "business",
        status: ctx.mcpConnectedCount > 0 || ctx.whatsappConnected ? "READY" : "NEEDS_CONFIGURATION",
        capabilities: ["comms", "customer_triage"],
        estimatedCostTier: "free",
        authorizedProgrammaticAccess: ctx.mcpConnectedCount > 0 || ctx.whatsappConnected,
        details: `MCP متصل: ${ctx.mcpConnectedCount} · WhatsApp: ${ctx.whatsappConnected ? "متصل (Draft-Only)" : "غير متصل"}`,
        ...(!ctx.whatsappConnected && ctx.mcpConnectedCount === 0 ? { actionRequired: "اربط موصل MCP أو جسر WhatsApp من الإعدادات." } : {}),
        checkedAt: now,
      },
    ];
  }

  /**
   * Selects the best READY execution resource for a given capability requirement & employee,
   * respecting budgets and avoiding unauthorized paid credits.
   */
  selectResource(
    audit: readonly ConnectorAuditEntry[],
    input: {
      requiredCapability: string;
      employee?: AiEmployeeRecord;
      allowPaid?: boolean;
    },
  ): ResourceSelectionResult {
    const matching = audit.filter((c) => c.capabilities.includes(input.requiredCapability));
    const ready = matching.filter((c) => {
      if (c.status !== "READY") return false;
      if (c.estimatedCostTier === "paid_authorized_only" && !input.allowPaid) return false;
      return true;
    });

    if (ready.length === 0) {
      const first = matching[0];
      return {
        ok: false,
        reason: `No READY authorized connector for capability "${input.requiredCapability}".`,
        unavailableReason: first
          ? `${first.name} (${first.status}): ${first.details}`
          : `Capability "${input.requiredCapability}" has no registered connector.`,
      };
    }

    // Prefer free/low-cost READY connectors first, keeping employee model-independent
    const costRank = { free: 0, low: 1, paid_authorized_only: 2 };
    ready.sort((a, b) => costRank[a.estimatedCostTier] - costRank[b.estimatedCostTier]);
    const chosen = ready[0]!;
    const modelSpec = input.employee?.preferredModels[0] || "gemini-2.5-flash";
    return {
      ok: true,
      connector: chosen,
      modelSpec,
      reason: `Selected ${chosen.name} (${chosen.status}, ${chosen.estimatedCostTier}) for "${input.requiredCapability}".`,
    };
  }
}
