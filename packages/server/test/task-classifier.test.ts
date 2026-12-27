import { describe, expect, it } from "vitest";
import { classifyRisk, classifyTask } from "../src/web/task-classifier.js";

describe("Adaptive Brain Task Classifier (L0/L1/L2/L3 + Independent Risk)", () => {
  it("classifies direct text & single-step tasks as L1 without pre-plan overhead", () => {
    const c1 = classifyTask("لخصلي الفرق بين REST و GraphQL في 4 نقاط بدون فتح المتصفح");
    expect(c1.level).toBe("L1");
    expect(c1.risk).toBe("low");
    expect(c1.shouldPrePlan).toBe(false);
    expect(c1.shouldPostReview).toBe("never");

    const c2 = classifyTask("افتح موقع https://example.com وقولي عنوانه");
    expect(c2.level).toBe("L1");
    expect(c2.shouldPrePlan).toBe(false);
  });

  it("classifies multi-step interactive workflows as L2 (fast start, review only on question/error)", () => {
    const c = classifyTask("افتح Google Gemini واعمل صورة تعبر عن الطموح");
    expect(c.level).toBe("L2");
    expect(c.shouldPrePlan).toBe(false);
    expect(c.shouldPostReview).toBe("on_question_or_error");
  });

  it("classifies complex/long-running projects as L3 (full Brain planning & review)", () => {
    const c1 = classifyTask("راجع إيرادات الشهر بالكامل واعمل تقرير شامل");
    expect(c1.level).toBe("L3");
    expect(c1.shouldPrePlan).toBe(true);
    expect(c1.shouldPostReview).toBe("always");

    const c2 = classifyTask("اعمل خطة تسويق شهر كامل لشركة CUT");
    expect(c2.level).toBe("L3");
    expect(c2.shouldPrePlan).toBe(true);
  });

  it("keeps Risk Classification completely independent of Complexity Level", () => {
    // Simple 2-word action ("delete invoice") is low complexity (L1) yet HIGH risk!
    const c = classifyTask("احذف الفاتورة رقم 44");
    expect(c.level).toBe("L1");
    expect(c.risk).toBe("high");
    expect(classifyRisk("pay $500 now")).toBe("high");
    expect(classifyRisk("احجز موعد بكره")).toBe("medium");
    expect(classifyRisk("اقرأ التقرير")).toBe("low");
  });

  it("classifies verified Hot Path matches as L0", () => {
    const c = classifyTask("حالة المهام", { isHotPath: true });
    expect(c.level).toBe("L0");
    expect(c.shouldPrePlan).toBe(false);
    expect(c.shouldPostReview).toBe("never");
  });
});
