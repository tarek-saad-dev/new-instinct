import { describe, expect, it } from "vitest";
import { describeToolAction, LiveActivityTracker } from "../src/web/live-activity.js";

describe("LiveActivityTracker (Real-Time Execution Timeline UX)", () => {
  it("tracks full run lifecycle with LLM headers, decisions, live tool timing, and SSE broadcasts", () => {
    const tracker = new LiveActivityTracker();
    const events: string[] = [];
    const fakeRes = {
      writableEnded: false,
      writeHead: () => {},
      flushHeaders: () => {},
      write: (chunk: string) => events.push(chunk),
      on: () => {},
      end: () => {},
    } as any;

    tracker.subscribe(fakeRes);
    const key = "chat:main";
    tracker.startRun(key, "بيحلل الطلب…", "L2");

    // 1) LLM decision starts -> headers arrive -> finishes with toolCall
    const llmStep = tracker.addStep(key, {
      kind: "llm",
      status: "running",
      title: "بيفكر وياخد القرار الجاي",
      model: "role:agent-act",
      visionMode: "dom_only",
      toolsScoped: "10/55 أداة",
    });
    tracker.updateStep(key, llmStep.id, { provider: "gemini", model: "gemini-2.5-flash" });
    tracker.updateStep(key, llmStep.id, {
      status: "done",
      durationMs: 520,
      ttftMs: 495,
      decision: "قرّر: فتح موقع في المتصفح (https://www.youtube.com)",
    });

    // 2) Tool starts live and completes
    const toolStep = tracker.startTool(key, "browser_open", { url: "https://www.youtube.com" });
    expect(toolStep.status).toBe("running");
    expect(tracker.get(key)?.currentPhase).toContain("youtube.com");

    const finishedTool = tracker.finishTool(key, "browser_open", { url: "https://www.youtube.com" }, false, "Page: YouTube");
    expect(finishedTool.id).toBe(toolStep.id);
    expect(finishedTool.status).toBe("done");
    expect(finishedTool.decision).toBe("Page: YouTube");

    // 3) Finish run and attach immutable trace snapshot
    const doneRun = tracker.finishRun(key, "done");
    expect(doneRun?.status).toBe("done");
    expect(doneRun?.steps).toHaveLength(2);
    expect(doneRun?.steps[0]?.provider).toBe("gemini");
    expect(doneRun?.steps[0]?.model).toBe("gemini-2.5-flash");
    expect(doneRun?.steps[0]?.ttftMs).toBe(495);
    expect(tracker.get(key)).toBeUndefined();
    expect(events.some((e) => e.includes("event: activity"))).toBe(true);
    tracker.close();
  });

  it("records instant Hot Path traces with 0 LLM calls and formats Arabic tool labels", () => {
    const tracker = new LiveActivityTracker();
    const hp = tracker.recordHotPath("chat:main", "Open Google", "افتح Google", 280);
    expect(hp.hotPath).toBe(true);
    expect(hp.totalMs).toBe(280);
    expect(hp.steps[0]?.decision).toBe("0 استدعاءات AI");

    const desc = describeToolAction("browser_fill", { ref: 12, text: "best free AI tools" });
    expect(desc.doing).toBe("بيكتب في حقل بالصفحة");
    expect(desc.detail).toContain("best free AI tools");
  });
});
