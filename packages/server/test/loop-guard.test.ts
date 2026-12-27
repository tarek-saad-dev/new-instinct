import { describe, expect, it } from "vitest";
import { LoopGuard } from "../src/web/loop-guard.js";
import { LatencyProfiler } from "../src/web/profiler.js";

describe("LoopGuard (Repetition & No-Progress Detection)", () => {
  it("flags duplicate browser_open to the same normalized URL", () => {
    const profiler = new LatencyProfiler();
    const guard = new LoopGuard(profiler);
    const key = "chat:task-dup1";
    const page1 = [{ type: "text", text: "Page: Google Gemini\nAddress: https://gemini.google.com/app\n[12] textbox Ask Gemini" }];

    expect(guard.inspectAfterTool(key, "browser_open", { url: "https://gemini.google.com/app/" }, false, page1)).toBeUndefined();
    const warn = guard.inspectAfterTool(key, "browser_open", { url: "https://gemini.google.com/app" }, false, page1);
    expect(warn).toContain("[LoopGuard]");
    expect(warn).toContain("already opened");
    expect(guard.repeatedCount(key)).toBe(1);
    expect(profiler.summary().stages.verify?.count).toBe(1);
  });

  it("flags duplicate browser_fill prompt submission to prevent double generation", () => {
    const guard = new LoopGuard();
    const key = "chat:task-dup2";
    const p1 = [{ type: "text", text: "Page: Gemini\nAddress: https://gemini.google.com/app\nThinking..." }];
    const p2 = [{ type: "text", text: "Page: Gemini\nAddress: https://gemini.google.com/app\nStill loading image..." }];

    expect(guard.inspectAfterTool(key, "browser_fill", { element: 12, text: "اعمل صورة تعبر عن الطموح" }, false, p1)).toBeUndefined();
    const warn = guard.inspectAfterTool(key, "browser_fill", { element: 12, text: "اعمل صورة تعبر عن الطموح" }, false, p2);
    expect(warn).toContain("[LoopGuard]");
    expect(warn).toContain("duplicate generation");
    expect(guard.repeatedCount(key)).toBe(1);
  });

  it("detects consecutive no-progress steps and resets cleanly", () => {
    const guard = new LoopGuard();
    const key = "chat:task-dup3";
    const staticPage = [{ type: "text", text: "Page: Static App\nAddress: https://example.com/static\nNothing changed here at all." }];

    expect(guard.inspectAfterTool(key, "browser_click", { element: 1 }, false, staticPage)).toBeUndefined();
    expect(guard.inspectAfterTool(key, "browser_click", { element: 2 }, false, staticPage)).toBeUndefined();
    const warn = guard.inspectAfterTool(key, "browser_click", { element: 3 }, false, staticPage);
    expect(warn).toContain("Page state has not changed");
    expect(guard.repeatedCount(key)).toBe(1);

    guard.reset(key);
    expect(guard.repeatedCount(key)).toBe(0);
  });
});
