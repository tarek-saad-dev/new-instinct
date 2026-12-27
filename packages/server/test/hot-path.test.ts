import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { LatencyProfiler } from "../src/web/profiler.js";
import { HotPathEngine } from "../src/web/hot-path.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempState(): StateDir {
  const dir = mkdtempSync(join(tmpdir(), "hotpath-"));
  dirs.push(dir);
  return new StateDir(dir);
}

describe("HotPathEngine (System 0 Zero-LLM Reflex + Execution Guard)", () => {
  it("executes a verified low-risk skill in <150ms without LLM calls and records profiler telemetry", async () => {
    const state = tempState();
    const profiler = new LatencyProfiler(state);
    let capturedAuth: string | undefined;

    const fakeFetch: typeof fetch = (async (_url, init) => {
      capturedAuth = (init?.headers as Record<string, string>)?.authorization;
      return new Response(JSON.stringify({ ok: true, revenueToday: 14500 }), { status: 200 });
    }) as typeof fetch;

    const engine = new HotPathEngine(state, profiler, fakeFetch, {
      CASHER_TOKEN: "secret-casher-token",
    });

    engine.register({
      id: "casher-revenue",
      businessId: "cut",
      title: "Casher Daily Revenue",
      matchPattern: "(ايراد|revenue).*اليوم|today",
      status: "verified",
      risk: "low",
      kind: "http_get",
      url: "https://casher.internal/api/revenue/today",
      authHeaderEnv: "CASHER_TOKEN",
    });

    // Tenant isolation: wrong businessId must NOT match
    const wrongTenant = await engine.tryExecute("ايراد اليوم", "other-company");
    expect(wrongTenant.matched).toBe(false);

    // Matching tenant executes fast with zero LLM calls
    const res = await engine.tryExecute("ايراد اليوم", "cut");
    expect(res.matched).toBe(true);
    expect(res.skillId).toBe("casher-revenue");
    expect(res.totalMs).toBeLessThan(150);
    expect(res.reply).toContain("14500");
    expect(capturedAuth).toBe("Bearer secret-casher-token");

    const summary = profiler.summary();
    expect(summary.stages.hotPath?.okCount).toBe(1);
    expect(summary.stages.localExec?.okCount).toBe(1);
    expect(summary.stages.stateValidation?.okCount).toBe(1);
  });

  it("blocks draft/candidate skills (Promotion Gate) and high-risk skills (Risk Gate)", async () => {
    const state = tempState();
    const profiler = new LatencyProfiler(state);
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = (async () => {
      fetchCalls++;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const engine = new HotPathEngine(state, profiler, fakeFetch, {});

    engine.register({
      id: "draft-skill",
      businessId: "default",
      title: "Draft Skill",
      matchPattern: "run draft",
      status: "draft",
      risk: "low",
      kind: "http_get",
      url: "https://example.com/draft",
    });

    engine.register({
      id: "danger-skill",
      businessId: "default",
      title: "High Risk Skill",
      matchPattern: "delete all",
      status: "active",
      risk: "high",
      kind: "http_get",
      url: "https://example.com/danger",
    });

    const r1 = await engine.tryExecute("run draft");
    expect(r1.matched).toBe(false);
    expect(r1.blockedReason).toBe("skill_status_draft");

    const r2 = await engine.tryExecute("delete all");
    expect(r2.matched).toBe(false);
    expect(r2.blockedReason).toBe("high_risk_requires_guard_approval");

    expect(fetchCalls).toBe(0);

    // Remove works cleanly and persists
    expect(engine.remove("draft-skill", "default")).toBe(true);
    expect(engine.remove("draft-skill", "default")).toBe(false);
    expect(new HotPathEngine(state).list().map((s) => s.id)).toEqual(["danger-skill"]);
  });
});
