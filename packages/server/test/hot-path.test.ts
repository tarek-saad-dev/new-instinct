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

  it("supports real operational System 0 skills: file_read (confined), memory_read, task_status, and browser_open", async () => {
    const state = tempState();
    state.ensure();
    state.writeText("workspace/branches.txt", "CUT Nasr City\nCUT Maadi\nCUT Zamalek");
    state.writeText("memory/MEMORY.md", "# Facts\nCUT hours: 10am-11pm\nCasher port: 3000");

    const openedUrls: string[] = [];
    const profiler = new LatencyProfiler(state);
    const engine = new HotPathEngine(state, profiler, fetch, {}, {
      listTasks: () => [{ id: "t1", title: "Daily Audit", status: "done", createdAt: "2026-12-27T00:00:00Z" }],
      openBrowserUrl: async (url) => {
        openedUrls.push(url);
        return { ok: true, final_url: url, text: `Page: Gemini\nAddress: ${url}` };
      },
    });

    engine.register({ id: "cut-branches", businessId: "cut", title: "CUT Branches", matchPattern: "فروع CUT", status: "verified", risk: "low", kind: "file_read", filePath: "branches.txt" });
    engine.register({ id: "bad-traversal", businessId: "cut", title: "Escape", matchPattern: "escape file", status: "verified", risk: "low", kind: "file_read", filePath: "../../etc/passwd" });
    engine.register({ id: "mem-hours", businessId: "cut", title: "CUT Hours Memory", matchPattern: "مواعيد CUT", status: "verified", risk: "low", kind: "memory_read", memoryQuery: "CUT hours" });
    engine.register({ id: "task-board", businessId: "default", title: "Task Status", matchPattern: "حالة المهام", status: "verified", risk: "low", kind: "task_status" });
    engine.register({ id: "open-gemini", businessId: "default", title: "Open Gemini", matchPattern: "^افتح جيميناي$", status: "verified", risk: "low", kind: "browser_open", url: "https://gemini.google.com/app" });

    const rFile = await engine.tryExecute("فروع CUT", "cut");
    expect(rFile.matched).toBe(true);
    expect(rFile.reply).toContain("CUT Maadi");

    const rEscape = await engine.tryExecute("escape file", "cut");
    expect(rEscape.matched).toBe(false);
    expect(rEscape.blockedReason).toBe("file_not_found_or_outside_workspace");

    const rMem = await engine.tryExecute("مواعيد CUT", "cut");
    expect(rMem.matched).toBe(true);
    expect(rMem.reply).toContain("10am-11pm");

    const rTask = await engine.tryExecute("حالة المهام", "default");
    expect(rTask.matched).toBe(true);
    expect(rTask.reply).toContain("Daily Audit");

    const rBrowser = await engine.tryExecute("افتح جيميناي", "default");
    expect(rBrowser.matched).toBe(true);
    expect(openedUrls).toEqual(["https://gemini.google.com/app"]);
    expect(rBrowser.reply).toContain("Page: Gemini");
  });

  it("auto-routes safe built-in commands (Google/URL/Tasks/Memory) while falling through on multi-step/risky prompts", async () => {
    const state = tempState();
    state.ensure();
    state.writeText("memory/MEMORY.md", "# Saved\nDRVO HQ: Cairo");
    const opened: string[] = [];
    const engine = new HotPathEngine(state, new LatencyProfiler(state), fetch, {}, {
      listTasks: () => [{ id: "abc", title: "Demo", status: "done", createdAt: "2026-12-28T00:00:00Z" }],
      openBrowserUrl: async (url) => {
        opened.push(url);
        return { ok: true, final_url: url, text: `Page: Example Domain\nAddress: ${url}` };
      },
    });

    const r1 = await engine.tryExecute("افتح Google");
    expect(r1.matched).toBe(true);
    expect(r1.autoMatched).toBe(true);
    expect(opened.at(-1)).toBe("https://www.google.com/");

    const r2 = await engine.tryExecute("افتح موقع https://example.com في المتصفح الداخلي وقولي الرابط النهائي وعنوان الصفحة في سطر واحد");
    expect(r2.matched).toBe(true);
    expect(r2.autoMatched).toBe(true);
    expect(r2.reply).toContain("Page: Example Domain");

    const r3 = await engine.tryExecute("اعرض المهام الحالية");
    expect(r3.matched).toBe(true);
    expect(r3.reply).toContain("Demo");

    const r4 = await engine.tryExecute("اقرأ الذاكرة المحفوظة");
    expect(r4.matched).toBe(true);
    expect(r4.reply).toContain("DRVO HQ: Cairo");

    // Multi-step / extraction / image generation MUST NOT auto-match Hot Path
    expect((await engine.tryExecute("افتح Gemini واعمل صورة تعبر عن الطموح")).matched).toBe(false);
    expect((await engine.tryExecute("افتح https://news.ycombinator.com واستخرج أول 3 أخبار")).matched).toBe(false);
    expect((await engine.tryExecute("افتح https://example.com واضغط على More information")).matched).toBe(false);
  });
});
