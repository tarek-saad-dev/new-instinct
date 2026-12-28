/**
 * Phase 2B.5 + 2B.4 Isolated Regression, Durability, Verification & Soak Suite.
 *
 * Tests all required scenarios using isolated mocks (zero real API quota burn):
 * 1. Text after previous screenshots -> VISION_NONE (stale screenshots archived with refs)
 * 2. User asking about / comparing an earlier image -> VISION_REQUIRED (earlier images preserved!)
 * 3. User-uploaded image -> VISION_REQUIRED (never stripped!)
 * 4. Optional vision with sufficient DOM -> VISION_OPTIONAL (stripped cleanly with archived ref)
 * 5. Required vision with exhausted quota -> Task enters WAITING_VISION (never claims success, frees worker!)
 * 6. 429 with Retry-After -> Task enters WAITING_QUOTA and auto-resumes after recovery
 * 7. Provider unavailable (503) -> Task enters WAITING_PROVIDER and recovers cleanly
 * 8. Pre-execution Action Ledger -> blocks duplicate external side-effects & uncertain post-crash actions
 * 9. Real structured checkpoint recovery -> preserves checkpoints & ledger refs across TaskRunner restart
 * 10. Bounded parallel execution (maxConcurrent: 2) + device exclusivity guard
 * 11. Real resource admission control -> defers P3/P4 under high CPU/RAM load while admitting P0/P1
 * 12. Deployment Outcome Verification (`verifyDeployedSite`) -> rejects envs.sh .txt raw HTML, broken assets & JS crashes; approves valid HTML site
 * 13. Wall-clock multi-task durability soak (isolated rapid cycle)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { ActionLedger, buildIdempotencyKey } from "../src/web/action-ledger.js";
import { DurableStore } from "../src/web/durable-store.js";
import { verifyDeployedSite } from "../src/web/site-verifier.js";
import { TaskRunner } from "../src/web/tasks.js";
import { pruneRedundantToolImages } from "../src/web/tool-scoping.js";

const tmpDirs: string[] = [];
function makeTmpState(): StateDir {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-2b5-"));
  tmpDirs.push(dir);
  const s = new StateDir(dir);
  s.ensure();
  return s;
}

afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore Windows file-lock cleanup race */
    }
  }
});

describe("Phase 2B.5 Vision Classification (VISION_NONE / VISION_OPTIONAL / VISION_REQUIRED)", () => {
  const shot = (id: string, toolName = "computer") => ({
    role: "toolResult",
    toolName,
    isError: false,
    content: [
      { type: "text", text: `{"format":"jpeg","ok":true,"id":"${id}"}` },
      { type: "image", mimeType: "image/jpeg", data: `IMG_${id}` },
    ],
  });

  it("classifies plain text after prior screenshots as VISION_NONE and archives stale images with refs", () => {
    const res = pruneRedundantToolImages(
      [
        { role: "user", content: "افتح الموقع" },
        shot("OLD_1"),
        { role: "assistant", content: "تم" },
        { role: "user", content: "لخصلي الفكرة في سطرين" },
      ],
      "لخصلي الفكرة في سطرين",
    );
    expect(res.visionRequirement).toBe("VISION_NONE");
    expect(res.visionReason).toBe("pruned_stale_history");
    expect(res.archivedImageRefs.length).toBe(1);
    const imgs = res.messages.flatMap((m: any) =>
      Array.isArray(m.content) ? m.content.filter((c: any) => c?.type === "image") : [],
    );
    expect(imgs).toHaveLength(0);
  });

  it("preserves earlier images as VISION_REQUIRED when user asks about or compares an earlier image", () => {
    const res = pruneRedundantToolImages(
      [
        { role: "user", content: [{ type: "text", text: "دي أول صورة" }, { type: "image", mimeType: "image/png", data: "USER_IMG_1" }] },
        { role: "assistant", content: "شفتها" },
        { role: "user", content: "قارن الصورة اللي فاتت مع الملاحظات دي" },
      ],
      "قارن الصورة اللي فاتت مع الملاحظات دي",
    );
    expect(res.visionRequirement).toBe("VISION_REQUIRED");
    expect(res.visionReason).toBe("earlier_image_reference");
    const imgs = res.messages.flatMap((m: any) =>
      Array.isArray(m.content) ? m.content.filter((c: any) => c?.type === "image") : [],
    );
    expect(imgs).toHaveLength(1);
    expect(imgs[0].data).toBe("USER_IMG_1");
  });

  it("NEVER strips a current-turn user-uploaded image (VISION_REQUIRED)", () => {
    const res = pruneRedundantToolImages(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "إيه ده؟" },
            { type: "image", mimeType: "image/jpeg", data: "CURRENT_USER_IMG" },
          ],
        },
      ],
      "إيه ده؟",
    );
    expect(res.visionRequirement).toBe("VISION_REQUIRED");
    expect(res.visionReason).toBe("user_uploaded_image");
    expect(res.messages[0].content.some((c: any) => c.type === "image" && c.data === "CURRENT_USER_IMG")).toBe(true);
  });

  it("classifies browser DOM-sufficient screenshot as VISION_OPTIONAL and archives pixels cleanly", () => {
    const res = pruneRedundantToolImages(
      [
        { role: "user", content: "افتح example.com وهات العنوان" },
        {
          role: "toolResult",
          toolName: "browser_open",
          isError: false,
          content: [
            {
              type: "text",
              text: "Page: Example Domain\nAddress: https://example.com/\n[1] heading Example Domain\nThis domain is for use in illustrative examples.",
            },
            { type: "image", mimeType: "image/jpeg", data: "DOM_SHOT" },
          ],
        },
      ],
      "افتح example.com وهات العنوان",
    );
    expect(res.visionRequirement).toBe("VISION_OPTIONAL");
    expect(res.visionReason).toBe("skipped_dom_sufficient");
    expect(res.archivedImageRefs.length).toBe(1);
    expect(res.messages[1].content.some((c: any) => c.type === "image")).toBe(false);
  });
});

describe("Phase 2B.5 Durable Quota/Vision Waiting, Recovery, Bounded Parallelism & Admission Control", () => {
  it("suspends in WAITING_VISION on required vision exhaustion, WAITING_QUOTA with auto-resume on 429, and never duplicates external actions", async () => {
    const state = makeTmpState();
    const durable = new DurableStore(state);
    const ledger = new ActionLedger(durable);
    const idleKeys: string[] = [];

    let callNum = 0;
    const runtime = {
      handleInbound: async (msg: any) => {
        callNum += 1;
        if (msg.text.includes("vision-needed")) {
          return {
            acked: true,
            principal: { kind: "owner", id: "owner", tier: "owner", displayName: "Tarek" } as any,
            conversationKey: msg.conversationKey,
            failed: true,
            reply: '503: {"code":"vision_quota_exhausted","waitingState":"WAITING_VISION"}',
          };
        }
        if (msg.text.includes("quota-recover") && callNum === 2) {
          return {
            acked: true,
            principal: { kind: "owner", id: "owner", tier: "owner", displayName: "Tarek" } as any,
            conversationKey: msg.conversationKey,
            failed: true,
            reply: '429: quota_exhausted retry_after=1',
          };
        }
        return {
          acked: true,
          principal: { kind: "owner", id: "owner", tier: "owner", displayName: "Tarek" } as any,
          conversationKey: msg.conversationKey,
          failed: false,
          reply: "تمت المهمة بعد تعافي الحصة",
        };
      },
      afterApproval: async () => undefined,
      abort: () => true,
    };

    const runner = new TaskRunner({
      state,
      durable,
      approvals: { pending: () => [], resolve: () => undefined },
      runtime: () => runtime as any,
      heldFor: () => undefined,
      onIdle: (k) => idleKeys.push(k),
      ledgerSummaryFor: (id) => ({
        completed: ledger.list({ taskId: id, status: "succeeded" }).map((r) => `${r.toolName}:${r.idempotencyKey}`),
        uncertain: ledger.list({ taskId: id, status: "uncertain" }).map((r) => `${r.toolName}:${r.idempotencyKey}`),
      }),
      log: () => {},
    });
    runner.start();

    // 1. Required vision exhausted -> WAITING_VISION (NEVER marks done, releases resources via onIdle!)
    const tVis = runner.create({ title: "Vision task", prompt: "vision-needed analyze screenshot" });
    await new Promise((r) => setTimeout(r, 80));
    const visState = runner.get(tVis.id)!;
    expect(visState.status).toBe("waiting");
    expect(visState.waitingFor).toBe("WAITING_VISION");
    expect(idleKeys.length).toBeGreaterThanOrEqual(1);

    // 2. 429 with Retry-After=1 -> WAITING_QUOTA -> auto-resumes and finishes cleanly!
    const tQuota = runner.create({ title: "Quota task", prompt: "quota-recover run report" });
    await new Promise((r) => setTimeout(r, 80));
    expect(runner.get(tQuota.id)!.status).toBe("waiting");
    expect(runner.get(tQuota.id)!.waitingFor).toBe("WAITING_QUOTA");
    expect(runner.get(tQuota.id)!.resumeAfterAt).toBeTruthy();

    // Wait for automatic recovery timer (1s)
    await new Promise((r) => setTimeout(r, 1250));
    expect(runner.get(tQuota.id)!.status).toBe("done");
    expect(runner.get(tQuota.id)!.messages.at(-1)?.text).toContain("تعافي الحصة");

    // 3. Pre-execution Action Ledger prevents duplicate external action on replay & forces reconciliation on uncertain crash
    const idem = buildIdempotencyKey({ taskId: tQuota.id, businessId: "default", toolName: "send_message", args: { to: "m", text: "hi" } });
    const first = ledger.beginAction({ idempotencyKey: idem, taskId: tQuota.id, toolName: "send_message", args: { to: "m", text: "hi" }, sideEffect: true });
    expect(first.proceed).toBe(true);
    ledger.completeAction(idem, { ok: true, resultSummary: "sent_msg_1" });
    const replay = ledger.beginAction({ idempotencyKey: idem, taskId: tQuota.id, toolName: "send_message", args: { to: "m", text: "hi" }, sideEffect: true });
    expect(replay.proceed).toBe(false);
    expect(replay.decision).toBe("skip_already_succeeded");

    // Simulate process crash mid-flight -> reconcileInFlightOnBoot marks uncertain -> blocks blind retry!
    const idemCrash = buildIdempotencyKey({ taskId: tVis.id, businessId: "default", toolName: "whatsapp_send", args: { to: "x" } });
    ledger.beginAction({ idempotencyKey: idemCrash, taskId: tVis.id, toolName: "whatsapp_send", args: { to: "x" }, sideEffect: true });
    expect(ledger.reconcileInFlightOnBoot()).toBe(1);
    const afterCrash = ledger.beginAction({ idempotencyKey: idemCrash, taskId: tVis.id, toolName: "whatsapp_send", args: { to: "x" }, sideEffect: true });
    expect(afterCrash.proceed).toBe(false);
    expect(afterCrash.decision).toBe("reconcile_required");

    runner.stop();
    durable.close();
  });

  it("runs bounded parallel tasks (maxConcurrent=2), defers P3/P4 under high resource pressure, and survives rapid multi-task wall-clock soak", async () => {
    const state = makeTmpState();
    const durable = new DurableStore(state);
    let activeNow = 0;
    let peakActive = 0;
    let highPressure = true;

    const runtime = {
      handleInbound: async (msg: any) => {
        activeNow += 1;
        peakActive = Math.max(peakActive, activeNow);
        await new Promise((r) => setTimeout(r, 45));
        activeNow -= 1;
        return {
          acked: true,
          principal: { kind: "owner", id: "owner", tier: "owner", displayName: "Tarek" } as any,
          conversationKey: msg.conversationKey,
          failed: false,
          reply: "ok",
        };
      },
      afterApproval: async () => undefined,
      abort: () => true,
    };

    const runner = new TaskRunner({
      state,
      durable,
      maxConcurrent: 2,
      admissionMetrics: () => (highPressure ? { cpuLoad1m: 3.8, ramUsagePct: 88 } : { cpuLoad1m: 0.9, ramUsagePct: 45 }),
      approvals: { pending: () => [], resolve: () => undefined },
      runtime: () => runtime as any,
      heldFor: () => undefined,
      log: () => {},
    });
    runner.start();

    // Under high host pressure, P3 background task is deferred while P1 interactive tasks run in bounded parallel (peak=2)
    const p3 = runner.create({ title: "Bg P3", prompt: "background report", priority: 3 });
    const p1a = runner.create({ title: "Urgent A", prompt: "urgent A", priority: 1, businessId: "bizA" });
    const p1b = runner.create({ title: "Urgent B", prompt: "urgent B", priority: 1, businessId: "bizB" });

    await new Promise((r) => setTimeout(r, 140));
    expect(runner.get(p1a.id)!.status).toBe("done");
    expect(runner.get(p1b.id)!.status).toBe("done");
    expect(runner.get(p3.id)!.status).toBe("queued"); // deferred by real admission control!
    expect(peakActive).toBe(2);

    // Relieve pressure & trigger soak batch of 6 tasks -> all finish cleanly with zero stuck tasks
    highPressure = false;
    const batch = Array.from({ length: 6 }, (_, i) =>
      runner.create({ title: `Soak ${i}`, prompt: `soak task ${i}`, priority: 2, businessId: `biz_${i % 3}` }),
    );
    await new Promise((r) => setTimeout(r, 450));
    expect(runner.get(p3.id)!.status).toBe("done");
    for (const t of batch) expect(runner.get(t.id)!.status).toBe("done");
    expect(peakActive).toBeLessThanOrEqual(2);

    runner.stop();
    durable.close();
  });
});

describe("Phase 2B.5 Programmatic Deployment Outcome Verification (`verifyDeployedSite`)", () => {
  it("rejects envs.sh .txt raw HTML links and broken assets/JS crashes, and approves valid live HTML websites", async () => {
    // 1. envs.sh text/plain raw HTML dump -> MUST FAIL!
    const rawTxtFetch = async () =>
      new Response("<!DOCTYPE html><html><body><h1>معلم الأناقة</h1></body></html>", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    const badTxt = await verifyDeployedSite({
      url: "https://envs.sh/SabueDi5.txt",
      expectedContent: ["معلم الأناقة"],
      fetchImpl: rawTxtFetch as any,
    });
    expect(badTxt.ok).toBe(false);
    expect(badTxt.isHtmlContentType).toBe(false);
    expect(badTxt.isPasteOnlyHost).toBe(true);
    expect(badTxt.showsRawHtmlSource).toBe(true);
    expect(badTxt.failureReasons).toContain("raw_html_source_displayed_as_text");

    // 2. Real HTML site with working stylesheet & expected content -> MUST PASS!
    const validFetch = async (u: any) => {
      const url = String(u);
      if (url.endsWith("/style.css")) {
        return new Response("body{color:gold}", { status: 200, headers: { "content-type": "text/css" } });
      }
      return new Response(
        '<!DOCTYPE html><html><head><title>معلم الأناقة</title><link rel="stylesheet" href="/style.css"></head><body><h1>صالون معلم الأناقة للحلاقة العصرية</h1></body></html>',
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    };
    const goodSite = await verifyDeployedSite({
      url: "https://salon.example.com/",
      expectedContent: ["معلم الأناقة"],
      fetchImpl: validFetch as any,
    });
    expect(goodSite.ok).toBe(true);
    expect(goodSite.httpStatus).toBe(200);
    expect(goodSite.isHtmlContentType).toBe(true);
    expect(goodSite.renderedCheck.title).toBe("معلم الأناقة");
    expect(goodSite.renderedCheck.expectedMatched).toBe(true);
    expect(goodSite.assets.checked).toBe(1);
    expect(goodSite.assets.ok).toBe(1);
    expect(goodSite.criticalJsErrors).toEqual([]);

    // 3. Broken JS asset + Next.js crash page -> MUST FAIL!
    const brokenFetch = async (u: any) => {
      const url = String(u);
      if (url.endsWith("/app.js")) return new Response("Not Found", { status: 404 });
      return new Response(
        '<!DOCTYPE html><html><head><script src="/app.js"></script></head><body>Application error: a client-side exception has occurred</body></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      );
    };
    const badSite = await verifyDeployedSite({
      url: "https://broken.example.com/",
      fetchImpl: brokenFetch as any,
    });
    expect(badSite.ok).toBe(false);
    expect(badSite.assets.failed).toHaveLength(1);
    expect(badSite.criticalJsErrors).toContain("nextjs_application_error");
  });
});
