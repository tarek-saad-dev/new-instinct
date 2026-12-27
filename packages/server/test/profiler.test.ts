import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { LATENCY_BUDGET_MS, LatencyProfiler } from "../src/web/profiler.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempState(): StateDir {
  const dir = mkdtempSync(join(tmpdir(), "profiler-"));
  dirs.push(dir);
  return new StateDir(dir);
}

describe("LatencyProfiler (Phase 1 Timing Profiler & Latency Budget)", () => {
  it("computes P50, P95, Avg, Max and budget breaches accurately", () => {
    const state = tempState();
    const profiler = new LatencyProfiler(state);

    // Budget for fastModel is 1000ms
    const samples = [200, 400, 600, 800, 1200];
    for (const ms of samples) {
      profiler.record({ stage: "fastModel", ms, ttftMs: Math.round(ms / 2), label: "groq/llama", ok: true });
    }
    // Failed event should not pollute successful P50/P95 but does count in total/breaches
    profiler.record({ stage: "fastModel", ms: 2500, label: "groq/llama", ok: false });

    const summary = profiler.summary();
    expect(summary.totalEvents).toBe(6);
    expect(summary.budgets.fastModel).toBe(LATENCY_BUDGET_MS.fastModel);

    const fast = summary.stages.fastModel!;
    expect(fast.count).toBe(6);
    expect(fast.okCount).toBe(5);
    expect(fast.minMs).toBe(200);
    expect(fast.p50Ms).toBe(600);
    expect(fast.avgMs).toBe(640);
    expect(fast.p95Ms).toBe(1200);
    expect(fast.maxMs).toBe(1200);
    expect(fast.p50TtftMs).toBe(300);
    expect(fast.breachCount).toBe(2); // 1200ms and 2500ms both exceed 1000ms
    expect(fast.breachPct).toBe(33.3);
  });

  it("persists events via StateDir and resets cleanly", () => {
    const state = tempState();
    const p1 = new LatencyProfiler(state);
    p1.record({ stage: "ack", ms: 12, label: "chat", ok: true });
    p1.flush();

    const p2 = new LatencyProfiler(state);
    expect(p2.summary().totalEvents).toBe(1);
    expect(p2.summary().stages.ack?.p50Ms).toBe(12);

    p2.reset();
    expect(p2.summary().totalEvents).toBe(0);
    expect(new LatencyProfiler(state).summary().totalEvents).toBe(0);
  });

  it("wraps StreamFn non-intrusively and captures TTFT + total latency by model stage", async () => {
    const profiler = new LatencyProfiler();

    const fakeStreamFn = async () => {
      const events = [
        { type: "text_delta", delta: "hi" },
        { type: "done", reason: "stop" },
      ];
      return {
        async *[Symbol.asyncIterator]() {
          for (const e of events) yield e;
        },
        async result() {
          return { stopReason: "stop", content: [{ type: "text", text: "hi" }] };
        },
      };
    };

    const wrapped = profiler.wrapStreamFn(fakeStreamFn as any);

    // 1) Fast model call
    const s1 = await wrapped(
      { provider: "drvo", id: "role:agent-act" } as any,
      { messages: [{ role: "user", content: "hello" }] } as any,
    );
    for await (const _ of s1 as any) {
      // consume stream to trigger TTFT
    }
    await s1.result();

    // 2) Vision model call (message includes an image)
    const s2 = await wrapped(
      { provider: "drvo", id: "gemini" } as any,
      { messages: [{ role: "user", content: [{ type: "image", data: "AAA" }] }] } as any,
    );
    await s2.result();

    // 3) Deep planner model call
    const s3 = await wrapped(
      { provider: "drvo", id: "deepseek-chat" } as any,
      { messages: [{ role: "user", content: "plan" }] } as any,
    );
    await s3.result();

    // Allow microtasks from stream.result().then(...) to settle
    await new Promise((r) => setTimeout(r, 10));

    const summary = profiler.summary();
    expect(summary.stages.fastModel?.okCount).toBe(1);
    expect(summary.stages.fastModel?.p50TtftMs).not.toBeNull();
    expect(summary.stages.visionModel?.okCount).toBe(1);
    expect(summary.stages.deepModel?.okCount).toBe(1);
    expect(summary.traces.length).toBe(3);
    expect(summary.traces[0]?.transportSuccess).toBe(true);
    expect(summary.traces[0]?.protocolSuccess).toBe(true);
    expect(summary.traces[0]?.ttftMs).toBeTypeOf("number");
  });

  it("captures X-DRVO-* Gateway trace headers via options.onResponse and token usage in StepTrace", async () => {
    const profiler = new LatencyProfiler();
    const fakeStreamFn = async (_m: any, _ctx: any, opts: any) => {
      await opts?.onResponse?.(
        {
          status: 200,
          headers: {
            "x-drvo-provider": "groq",
            "x-drvo-model": "llama-3.3-70b-versatile",
            "x-drvo-queue-wait-ms": "12",
            "x-drvo-attempts": "2",
            "x-drvo-fallback-reason": "gemini:429",
          },
        },
        _m,
      );
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "done", reason: "stop" };
        },
        async result() {
          return { stopReason: "stop", content: [], usage: { input: 640, output: 85 } };
        },
      };
    };

    const wrapped = profiler.wrapStreamFn(fakeStreamFn as any);
    const s = await wrapped(
      { provider: "ai", id: "role:agent-act" } as any,
      { messages: [{ role: "user", content: "ping" }], __toolScope: { originalCount: 55, systemPromptBeforeChars: 22000, visionReason: "skipped_dom_sufficient" } } as any,
    );
    await s.result();
    await new Promise((r) => setTimeout(r, 10));

    const trace = profiler.summary().traces[0]!;
    expect(trace.actualProvider).toBe("groq");
    expect(trace.actualModel).toBe("llama-3.3-70b-versatile");
    expect(trace.queueWaitMs).toBe(12);
    expect(trace.providerAttempts).toBe(2);
    expect(trace.fallbackReason).toBe("gemini:429");
    expect(trace.visionReason).toBe("skipped_dom_sufficient");
    expect(trace.systemPromptBeforeChars).toBe(22000);
    expect(trace.promptTokens).toBe(640);
    expect(trace.outputTokens).toBe(85);
  });
});
