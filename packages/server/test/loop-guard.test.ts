import { describe, expect, it, vi } from "vitest";
import { fingerprintImage, LoopGuard, stripVolatileMetadata } from "../src/web/loop-guard.js";
import { LatencyProfiler } from "../src/web/profiler.js";

function fakeShot(seed: string, timingMs: number) {
  const b64 = (seed + "_FRAME_DATA_").repeat(120);
  return [
    { type: "image", data: b64, mimeType: "image/jpeg" },
    { type: "text", text: `{"format":"jpeg","height":750,"ok":true,"timing_ms":${timingMs},"width":1200}` },
  ];
}

describe("LoopGuard (Repetition, Visual-Stagnation & Runaway Circuit Breaker)", () => {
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

  it("strips volatile timing_ms and fingerprints identical vs changed screenshots", () => {
    const a = stripVolatileMetadata('{"format":"jpeg","timing_ms":5115,"width":1200}');
    const b = stripVolatileMetadata('{"format":"jpeg","timing_ms":15928,"width":1200}');
    expect(a).toBe(b);

    const h1 = fingerprintImage("AAAABBBBCCCC".repeat(200));
    const h2 = fingerprintImage("AAAABBBBCCCC".repeat(200));
    const h3 = fingerprintImage("XXXXYYYYZZZZ".repeat(200));
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it("detects identical screenshots across computer actions despite changing timing_ms and HARD-BLOCKS at 4", () => {
    const guard = new LoopGuard();
    const key = "chat:visual-loop";
    guard.beginTurn(key, { level: "L1", kind: "chat" });

    // Baseline frame
    expect(guard.inspectAfterTool(key, "computer", { action: "scroll", scroll_direction: "down" }, false, fakeShot("SAME", 435))).toBeUndefined();
    // 1st unchanged frame -> still allowed
    expect(guard.inspectAfterTool(key, "computer", { action: "left_click", coordinate: [300, 400] }, false, fakeShot("SAME", 720))).toBeUndefined();
    // 2nd unchanged frame -> soft warning
    const soft = guard.inspectAfterTool(key, "computer", { action: "left_click", coordinate: [500, 400] }, false, fakeShot("SAME", 15928));
    expect(soft).toContain("NOT visually changed");
    expect(guard.checkBeforeTool(key, "computer", { action: "scroll" })).toBeUndefined();
    // 3rd unchanged frame -> soft warning
    expect(guard.inspectAfterTool(key, "computer", { action: "scroll", scroll_direction: "up" }, false, fakeShot("SAME", 510))).toContain("NOT visually changed");
    // 4th unchanged frame -> HARD STOP for computer!
    const hard = guard.inspectAfterTool(key, "computer", { action: "key", text: "Return" }, false, fakeShot("SAME", 498));
    expect(hard).toContain("[LoopGuard HARD STOP]");

    // computer is now blocked before execution, while browser_read & task_finish remain open!
    expect(guard.checkBeforeTool(key, "computer", { action: "left_click", coordinate: [100, 100] })).toContain("HARD STOP");
    expect(guard.checkBeforeTool(key, "browser_read", {})).toBeUndefined();
    expect(guard.checkBeforeTool(key, "task_finish", {})).toBeUndefined();

    // Pivoting to browser_read clears the pixel block cleanly
    guard.inspectAfterTool(key, "browser_read", {}, false, [{ type: "text", text: "Page: Gradio\nAddress: https://example.hf.space/\n[1] button Generate" }]);
    expect(guard.checkBeforeTool(key, "computer", { action: "screenshot" })).toBeUndefined();
  });

  it("HARD-BLOCKS infinite wait-polling loops while allowing genuine visual progress", () => {
    const guard = new LoopGuard();
    const key = "chat:wait-loop";
    guard.beginTurn(key, { level: "L1", kind: "chat" });

    guard.inspectAfterTool(key, "computer", { action: "wait", duration: 5 }, false, fakeShot("WAIT_A", 5005));
    guard.inspectAfterTool(key, "computer", { action: "wait", duration: 5 }, false, fakeShot("WAIT_A", 5010));
    const soft = guard.inspectAfterTool(key, "computer", { action: "wait", duration: 5 }, false, fakeShot("WAIT_A", 5015));
    expect(soft).toContain("called wait 3 times");
    const hard = guard.inspectAfterTool(key, "computer", { action: "wait", duration: 5 }, false, fakeShot("WAIT_A", 5020));
    expect(hard).toContain("Too many wait calls");
    expect(guard.checkBeforeTool(key, "computer", { action: "wait", duration: 5 })).toContain("HARD STOP");

    // Genuine screen change resets streaks cleanly
    guard.resetStreaks(key);
    expect(guard.inspectAfterTool(key, "computer", { action: "wait", duration: 2 }, false, fakeShot("WAIT_B", 2001))).toBeUndefined();
    expect(guard.inspectAfterTool(key, "computer", { action: "wait", duration: 2 }, false, fakeShot("WAIT_C", 2002))).toBeUndefined();
    expect(guard.checkBeforeTool(key, "computer", { action: "wait", duration: 2 })).toBeUndefined();
  });

  it("detects same-spot dead pixel clicks within 24px and oscillating A<->B action cycles", () => {
    const guard = new LoopGuard();
    const key = "chat:same-spot";
    guard.beginTurn(key, { level: "L1", kind: "chat" });

    guard.inspectAfterTool(key, "computer", { action: "left_click", coordinate: [420, 310] }, false, fakeShot("S1", 500));
    const w1 = guard.inspectAfterTool(key, "computer", { action: "left_click", coordinate: [425, 315] }, false, fakeShot("S1", 520));
    expect(w1).toContain("nearly the exact same spot");
    const w2 = guard.inspectAfterTool(key, "computer", { action: "left_click", coordinate: [418, 308] }, false, fakeShot("S1", 530));
    expect(w2).toContain("[LoopGuard HARD STOP]");
    expect(guard.checkBeforeTool(key, "computer", { action: "left_click", coordinate: [420, 310] })).toContain("HARD STOP");

    // Oscillating cycle wait <-> scroll even with slightly different frames
    const key2 = "chat:cycle";
    guard.beginTurn(key2, { level: "L1", kind: "chat" });
    guard.inspectAfterTool(key2, "computer", { action: "wait" }, false, fakeShot("F1", 100));
    guard.inspectAfterTool(key2, "computer", { action: "scroll" }, false, fakeShot("F2", 101));
    guard.inspectAfterTool(key2, "computer", { action: "wait" }, false, fakeShot("F3", 102));
    guard.inspectAfterTool(key2, "computer", { action: "scroll" }, false, fakeShot("F4", 103));
    guard.inspectAfterTool(key2, "computer", { action: "wait" }, false, fakeShot("F5", 104));
    const cyc = guard.inspectAfterTool(key2, "computer", { action: "scroll" }, false, fakeShot("F6", 105));
    expect(cyc).toContain("repeating action cycle");
    expect(guard.checkBeforeTool(key2, "computer", { action: "wait" })).toContain("HARD STOP");
  });

  it("enforces per-turn tool-call & wall-clock caps and triggers emergency abort if ignored 3 times", () => {
    let clock = 1_000_000;
    const onHardAbort = vi.fn();
    const guard = new LoopGuard(undefined, { now: () => clock, onHardAbort });
    const key = "chat:budget";
    guard.beginTurn(key, { softToolCalls: 3, maxToolCalls: 5, softWallMs: 60_000, maxWallMs: 120_000 });

    guard.inspectAfterTool(key, "browser_read", {}, false, [{ type: "text", text: "Page: A\nAddress: https://a.com\n" + "x".repeat(60) }]);
    guard.inspectAfterTool(key, "browser_read", {}, false, [{ type: "text", text: "Page: B\nAddress: https://b.com\n" + "y".repeat(60) }]);
    const soft = guard.inspectAfterTool(key, "browser_read", {}, false, [{ type: "text", text: "Page: C\nAddress: https://c.com\n" + "z".repeat(60) }]);
    expect(soft).toContain("[LoopGuard Budget]");

    guard.inspectAfterTool(key, "browser_read", {}, false, [{ type: "text", text: "Page: D\nAddress: https://d.com\n" + "w".repeat(60) }]);
    const hard = guard.inspectAfterTool(key, "browser_read", {}, false, [{ type: "text", text: "Page: E\nAddress: https://e.com\n" + "v".repeat(60) }]);
    expect(hard).toContain("[LoopGuard HARD STOP]");

    // Now every non-finish tool is blocked; 3 ignored attempts fire emergency abort
    expect(guard.checkBeforeTool(key, "browser_open", { url: "https://f.com" })).toContain("HARD STOP");
    expect(onHardAbort).not.toHaveBeenCalled();
    expect(guard.checkBeforeTool(key, "browser_read", {})).toContain("HARD STOP");
    expect(onHardAbort).not.toHaveBeenCalled();
    expect(guard.checkBeforeTool(key, "computer", { action: "wait" })).toContain("HARD STOP");
    expect(onHardAbort).toHaveBeenCalledTimes(1);

    // Wall-clock timeout test on a fresh turn
    const keyTime = "chat:wall";
    guard.beginTurn(keyTime, { softToolCalls: 50, maxToolCalls: 60, softWallMs: 10_000, maxWallMs: 20_000 });
    clock += 25_000;
    expect(guard.checkBeforeTool(keyTime, "computer", { action: "left_click" })).toContain("safety time limit");
  });

  it("blocks repeated pc_takeover spam after failure/rejection and steers agent to use `pc` tool", () => {
    const guard = new LoopGuard();
    const key = "chat:pc-takeover-spam";
    guard.beginTurn(key, { level: "L1", kind: "chat" });

    const warn = guard.inspectAfterTool(
      key,
      "pc_takeover",
      { reason: "اضغط على مريم وابعت الرسالة" },
      false,
      [{ type: "text", text: "The owner could not do this step. Do not ask for the same step again." }],
    );
    expect(warn).toContain("Do NOT call pc_takeover again");
    expect(guard.checkBeforeTool(key, "pc_takeover", { reason: "تاني" })).toContain("HARD STOP");
    // Using `pc` UI automation itself remains completely open!
    expect(guard.checkBeforeTool(key, "pc", { action: "screenshot" })).toBeUndefined();
  });

  it("excludes paused wait time (owner hold / mailbox_wait_otp) from maxWallMs and exposes isBudgetExhausted()", () => {
    let clock = 5_000_000;
    const guard = new LoopGuard(undefined, { now: () => clock });
    const key = "chat:wait-pause";
    guard.beginTurn(key, { softToolCalls: 20, maxToolCalls: 25, softWallMs: 30_000, maxWallMs: 60_000 });

    // 10s of active work
    clock += 10_000;
    expect(guard.isBudgetExhausted(key)).toBe(false);
    expect(guard.checkBeforeTool(key, "browser_open", { url: "https://muse.ai" })).toBeUndefined();

    // 120s of owner wait (would exceed 60s maxWallMs if not paused!)
    guard.pauseTimer(key);
    clock += 120_000;
    guard.resumeTimer(key);
    expect(guard.isBudgetExhausted(key)).toBe(false);
    expect(guard.checkBeforeTool(key, "browser_read", {})).toBeUndefined();

    // 45s of automatic mailbox_wait_otp wait (auto-paused by checkBeforeTool, auto-resumed by inspectAfterTool)
    expect(guard.checkBeforeTool(key, "mailbox_wait_otp", { email: "test@sharklasers.com" })).toBeUndefined();
    clock += 45_000;
    guard.inspectAfterTool(key, "mailbox_wait_otp", { email: "test@sharklasers.com" }, false, [
      { type: "text", text: '{"found":false,"failedProvider":"guerrillamail"}' },
    ]);
    // Effective active time is still only ~10s, well below 60s maxWallMs!
    expect(guard.isBudgetExhausted(key)).toBe(false);
    expect(guard.checkBeforeTool(key, "mailbox_create", { excludeProviders: ["guerrillamail"] })).toBeUndefined();

    // Once active time actually crosses 60s, isBudgetExhausted flips to true so Brain review accepts instead of deadlocking
    clock += 55_000;
    expect(guard.isBudgetExhausted(key)).toBe(true);
    expect(guard.checkBeforeTool(key, "browser_read", {})).toContain("[LoopGuard HARD STOP]");
  });
});
