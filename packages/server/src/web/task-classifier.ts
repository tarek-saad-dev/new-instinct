/**
 * Adaptive Brain Task Classifier (L0 / L1 / L2 / L3) with Separate Risk Classification.
 *
 * Zero-LLM deterministic heuristic (<1ms) so simple L1 answers & single-step actions
 * never pay 25-50s of unnecessary deep planning/review overhead, while complex L3
 * projects get full Brain planning & review. Risk is ALWAYS classified independently
 * so approvals and Execution Guards are never bypassed regardless of complexity level.
 */

export type TaskComplexity = "L0" | "L1" | "L2" | "L3";
export type TaskRiskLevel = "low" | "medium" | "high";

export interface TaskClassification {
  level: TaskComplexity;
  risk: TaskRiskLevel;
  reason: string;
  shouldPrePlan: boolean;
  shouldPostReview: "never" | "on_question_or_error" | "always";
}

const HIGH_RISK_RE =
  /\b(delete|remove|drop|truncate|pay|purchase|buy|transfer|wire|refund|charge|publish|deploy|send email|submit application|accept terms|cancel subscription|password|credit card)\b|احذف|امسح|حذف|ادفع|دفع|شراء|تحويل|انشر|نشر|ارفع للانتاج|باسورد|كلمة السر|فاتورة/i;

const MEDIUM_RISK_RE =
  /\b(send|post|reply|book|reserve|schedule|create|update|edit|modify|upload|write)\b|ابعت|ارسل|رد على|احجز|جدول|عدل|اكتب ملف|ارفع/i;

const L3_COMPLEX_RE =
  /\b(full plan|marketing plan|month|weekly report|audit all|refactor|build and test|deploy|implement feature|end-to-end|compare 5|analyze 10|analyze 50|for a month|hours|project)\b|خطة تسويق|شهر كامل|راجع ايرادات الشهر|إيرادات الشهر|طور ميزة|واختبرها|وانشرها|ادارة شركة|إدارة شركة|حلل 10|حلل 50|50 رابط|مشروع كامل|تقرير شامل/i;

const L2_MULTISTEP_RE =
  /\b(generate image|create image|draw|gemini|and then|after that|multiple|several|scrape|collect|compare|fill|login|sign in|download|upload|search and summarize)\b|اعمل صورة|ارسم|صورة تعبر|جيميناي|وبعدين|ثم|اجمع معلومات|افتح 5|حلل فيديو|استخرج السكريبت|املا|سجل دخول|حمل ملف/i;

const NO_BROWSER_SIMPLE_RE =
  /\b(without browser|no browser|explain|summarize|translate|rewrite|write \d+ ideas|caption|difference between)\b|بدون فتح المتصفح|بدون متصفح|لخصلي|اشرحلي|الفرق بين|ترجم|اكتبلي|أفكار|كابشن/i;

export function classifyRisk(order: string): TaskRiskLevel {
  const t = order.trim();
  if (HIGH_RISK_RE.test(t)) return "high";
  if (MEDIUM_RISK_RE.test(t)) return "medium";
  return "low";
}

/**
 * Classifies an owner order into L1/L2/L3 (L0 is matched directly by HotPathEngine)
 * plus independent Risk level.
 */
export function classifyTask(order: string, { isHotPath = false }: { isHotPath?: boolean } = {}): TaskClassification {
  const text = String(order || "").trim();
  const risk = classifyRisk(text);

  if (isHotPath) {
    return {
      level: "L0",
      risk,
      reason: "matched_verified_hot_path",
      shouldPrePlan: false,
      shouldPostReview: "never",
    };
  }

  if (L3_COMPLEX_RE.test(text) || text.length > 650) {
    return {
      level: "L3",
      risk,
      reason: "complex_or_long_running_project",
      shouldPrePlan: true,
      shouldPostReview: "always",
    };
  }

  if (NO_BROWSER_SIMPLE_RE.test(text) && !L2_MULTISTEP_RE.test(text)) {
    return {
      level: "L1",
      risk,
      reason: "direct_text_or_simple_generation",
      shouldPrePlan: false,
      shouldPostReview: "never",
    };
  }

  if (L2_MULTISTEP_RE.test(text)) {
    return {
      level: "L2",
      risk,
      reason: "multi_step_interactive_workflow",
      shouldPrePlan: false, // Fast Actor starts immediately; Brain intervenes only on errors/questions
      shouldPostReview: "on_question_or_error",
    };
  }

  // Default for short direct single-step orders (e.g., "open example.com and tell me its title")
  return {
    level: "L1",
    risk,
    reason: "simple_single_step_order",
    shouldPrePlan: false,
    shouldPostReview: "on_question_or_error",
  };
}
