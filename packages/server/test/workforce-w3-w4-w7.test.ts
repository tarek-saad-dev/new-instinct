import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { WorkforceRegistry } from "../src/web/workforce-registry.js";
import { WorkforceComms } from "../src/web/workforce-comms.js";
import { CapabilityRouter } from "../src/web/capability-router.js";
import { ScopedMemoryStore } from "../src/web/scoped-memory.js";

const dirs: string[] = [];
const stores: DurableStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "wf-w3-w4-w7-"));
  dirs.push(dir);
  const state = new StateDir(dir);
  state.ensure();
  const durable = new DurableStore(state);
  stores.push(durable);
  const registry = new WorkforceRegistry(durable);
  const comms = new WorkforceComms(durable, registry);
  const router = new CapabilityRouter();
  const memory = new ScopedMemoryStore(durable);
  return { durable, registry, comms, router, memory };
}

describe("Instinct AI Workforce — W3 Comms, W4 Capability Router & W7 Scoped Memory", () => {
  it("W3: persists channels/messages, tracks read receipts, suppresses duplicates & prevents infinite chatter loops", () => {
    const { comms } = setup();
    const channels = comms.listChannels();
    expect(channels.some((c) => c.id === "ch-announcements")).toBe(true);
    expect(channels.some((c) => c.id === "ch-dept-marketing")).toBe(true);

    const sent1 = comms.postMessage({
      departmentId: "marketing",
      messageType: "handoff",
      fromEmployeeId: "emp-research-seo",
      toEmployeeId: "emp-content-writer",
      businessId: "cut",
      projectId: "cut-launch",
      taskId: "wft_1",
      body: "انتهت دراسة المنافسين — الملف جاهز لكتابة الأفكار الإعلانية",
      assetIds: ["asset_123"],
    });
    expect(sent1.sent).toBe(true);
    expect(comms.unreadInbox("emp-content-writer")).toHaveLength(1);
    expect(comms.unreadInbox("emp-software-engineer")).toHaveLength(0); // Targeted only!

    // Duplicate suppression within 60s
    const dup = comms.postMessage({
      departmentId: "marketing",
      messageType: "handoff",
      fromEmployeeId: "emp-research-seo",
      toEmployeeId: "emp-content-writer",
      businessId: "cut",
      projectId: "cut-launch",
      taskId: "wft_1",
      body: "انتهت دراسة المنافسين — الملف جاهز لكتابة الأفكار الإعلانية",
      assetIds: ["asset_123"],
    });
    expect(dup.sent).toBe(false);
    expect(dup.suppressedReason).toBe("duplicate_message_suppressed");

    // Read receipt clears unread inbox
    comms.markRead(sent1.message!.id, "emp-content-writer");
    expect(comms.unreadInbox("emp-content-writer")).toHaveLength(0);

    // Loop guard blocks >6 consecutive messages from the same non-owner employee
    for (let i = 0; i < 6; i++) {
      comms.postMessage({
        channelId: "ch-dept-engineering",
        messageType: "question",
        fromEmployeeId: "emp-qa-engineer",
        body: `Check #${i}`,
      });
    }
    const blocked = comms.postMessage({
      channelId: "ch-dept-engineering",
      messageType: "question",
      fromEmployeeId: "emp-qa-engineer",
      body: "Check #7 loop",
    });
    expect(blocked.sent).toBe(false);
    expect(blocked.suppressedReason).toBe("conversation_loop_guard_triggered");
  });

  it("W4: audits all 12 connectors honestly and refuses unauthorized paid or unconfigured connectors", () => {
    const { router, registry } = setup();
    const audit = router.auditAll({
      env: { GEMINI_API_KEY: "test-key" },
      hubModelCount: 12,
      hubModelNames: ["gemini-2.5-flash", "groq/openai/gpt-oss-20b"],
      googleDriveConnected: true,
      googleDriveQuotaText: "12.18 GB / 5.00 TB",
      desktopAvailable: true,
      gmailPoolCount: 3,
      gmailVerifiedCount: 1,
      mcpConnectedCount: 0,
      whatsappConnected: false,
    });
    expect(audit).toHaveLength(14);
    expect(audit.find((c) => c.id === "drvo_ai_providers")?.status).toBe("READY");
    expect(audit.find((c) => c.id === "google_drive")?.status).toBe("READY");
    expect(audit.find((c) => c.id === "elevenlabs")?.status).toBe("NEEDS_CONFIGURATION");
    expect(audit.find((c) => c.id === "muse")?.status).toBe("NEEDS_USER_AUTHORIZATION");
    expect(audit.find((c) => c.id === "antigravity")?.status).toBe("NEEDS_CONFIGURATION");
    expect(audit.find((c) => c.id === "freebuff")?.status).toBe("NEEDS_CONFIGURATION");

    // Audio capability fails honestly when ElevenLabs is NEEDS_CONFIGURATION
    const audioSel = router.selectResource(audit, {
      requiredCapability: "audio",
      employee: registry.getEmployee("emp-video-producer"),
    });
    expect(audioSel.ok).toBe(false);
    expect(audioSel.unavailableReason).toContain("ElevenLabs");

    // Write capability selects READY free connector while preserving employee identity
    const writeSel = router.selectResource(audit, {
      requiredCapability: "write",
      employee: registry.getEmployee("emp-content-writer"),
    });
    expect(writeSel.ok).toBe(true);
    expect(writeSel.connector?.status).toBe("READY");
  });

  it("W7: strictly isolates department, employee, and customer memory across businesses", () => {
    const { memory } = setup();
    memory.put({ businessId: "cut" }, "brand_tone", "جريء وعصري باللهجة المصرية");
    memory.put({ businessId: "cut", departmentId: "marketing" }, "cta_style", "احجز دلوقتي");
    memory.put({ businessId: "cut", employeeId: "emp-content-writer" }, "hook_pattern", "سؤال صادم في أول 3 ثواني");
    memory.put({ businessId: "cut", customerId: "cust_1" }, "order_pref", "يفضل مواعيد المساء");
    memory.put({ businessId: "cut", customerId: "cust_2" }, "order_pref", "عميل آخر — سري");
    memory.put({ businessId: "drvo" }, "secret_pricing", "أسعار DRVO السرية");

    // External customer cust_1 sees ONLY cust_1 records inside 'cut' — zero owner/dept/emp/cust_2/drvo leakage!
    const cust1Ctx = memory.listAuthorizedContext({ businessId: "cut", customerId: "cust_1" });
    expect(cust1Ctx.map((e) => e.valueText)).toEqual(["يفضل مواعيد المساء"]);

    // Content writer in 'cut' marketing sees cut business + marketing dept + own private experience, NOT drvo or cust_2
    const empCtx = memory.listAuthorizedContext({
      businessId: "cut",
      departmentId: "marketing",
      employeeId: "emp-content-writer",
    });
    const texts = empCtx.map((e) => e.valueText);
    expect(texts).toContain("جريء وعصري باللهجة المصرية");
    expect(texts).toContain("احجز دلوقتي");
    expect(texts).toContain("سؤال صادم في أول 3 ثواني");
    expect(texts).not.toContain("أسعار DRVO السرية");
    expect(texts).not.toContain("عميل آخر — سري");
  });
});
