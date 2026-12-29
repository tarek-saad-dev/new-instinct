import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { AssetVault } from "../src/web/asset-vault.js";
import { WorkforceRegistry } from "../src/web/workforce-registry.js";
import { WorkforceOrchestrator } from "../src/web/workforce-orchestrator.js";
import { CustomerInbox } from "../src/web/customer-inbox.js";

const dirs: string[] = [];
const stores: DurableStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("W6 Isolated Customer Inbox & Safe Draft-Only Outbound Workflow", () => {
  it("isolates external customer messages as untrusted, creates draft-only replies, escalates to workforce & reopens on revision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-w6-"));
    dirs.push(dir);
    const state = new StateDir(dir);
    state.ensure();
    const durable = new DurableStore(state);
    stores.push(durable);
    const assetVault = new AssetVault(durable, dir);
    const registry = new WorkforceRegistry(durable);
    const orch = new WorkforceOrchestrator({ store: durable, registry, assetVault });
    const inbox = new CustomerInbox(durable, orch);

    // 1. Ingest untrusted WhatsApp customer request -> creates draft-only reply (NEVER auto-sent!)
    const ing = inbox.ingestInboundMessage({
      businessId: "cut-marketing",
      channel: "whatsapp",
      customerExternalId: "+201000000001",
      customerName: "عميل تجريبي",
      body: "محتاج 5 أفكار إعلانية لخدمة Advanced Cut",
    });
    expect(ing.message.untrustedExternal).toBe(true);
    expect(ing.draft?.status).toBe("draft");
    expect(inbox.listPendingDrafts("cut-marketing")).toHaveLength(1);

    // 2. Escalate to internal workforce run -> executes deliverables
    const esc = await inbox.createInternalWorkforceTask(ing.thread.id, { autoExecute: true });
    expect(esc.runId).toMatch(/^wfr_/);
    expect(esc.thread.linkedRunId).toBe(esc.runId);
    const runSnap = orch.getRun(esc.runId)!;
    expect(runSnap.tasks.length).toBeGreaterThanOrEqual(1);
    expect(runSnap.tasks[0]!.status).toBe("done");

    // 3. Owner approves draft (records as approved draft — still never auto-sends to external WhatsApp!)
    const approved = inbox.reviewDraft(ing.draft!.id, "approved", "owner");
    expect(approved?.status).toBe("approved");
    expect(inbox.listPendingDrafts("cut-marketing")).toHaveLength(0);

    // 4. Customer requests a revision -> increments revisionCount & reopens linked workforce task!
    const rev = inbox.recordRevision(ing.thread.id, "غيّر اللهجة لتكون شبابية أكثر");
    expect(rev?.revisionCount).toBe(1);
    const afterRev = orch.getRun(esc.runId)!;
    expect(afterRev.tasks.some((t) => t.status === "revision_requested")).toBe(true);

    // 5. Human takeover suppresses auto-draft generation
    inbox.setHumanTakeover(ing.thread.id, true);
    const afterTakeover = inbox.ingestInboundMessage({
      businessId: "cut-marketing",
      channel: "whatsapp",
      customerExternalId: "+201000000001",
      body: "شكراً جزيلاً",
    });
    expect(afterTakeover.draft).toBeUndefined();
  });
});
