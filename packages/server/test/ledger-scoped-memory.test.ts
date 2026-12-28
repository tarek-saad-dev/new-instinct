import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { ActionLedger, buildIdempotencyKey } from "../src/web/action-ledger.js";
import { buildIdentityAnchor, ScopedMemoryStore, validateReplyIdentity } from "../src/web/scoped-memory.js";
import { scopeSystemPrompt } from "../src/web/tool-scoping.js";

const dirs: string[] = [];
const stores: DurableStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempStore(): DurableStore {
  const dir = mkdtempSync(join(tmpdir(), "phase2b2-"));
  dirs.push(dir);
  const st = new StateDir(dir);
  st.ensure();
  const d = new DurableStore(st);
  stores.push(d);
  return d;
}

describe("Phase 2B.2 — Action Ledger (Idempotency & Reconciliation) + Scoped Memory & Identity Guard", () => {
  it("prevents duplicate side-effecting execution after success and across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "phase2b2-idem-"));
    dirs.push(dir);
    const st = new StateDir(dir);
    st.ensure();

    const d1 = new DurableStore(st);
    const ledger1 = new ActionLedger(d1);
    const key = buildIdempotencyKey({
      taskId: "t-cut-1",
      businessId: "cut",
      toolName: "whatsapp_send",
      args: { to: "+201000000001", text: "Booking confirmed" },
    });

    const first = ledger1.beginAction({ idempotencyKey: key, taskId: "t-cut-1", businessId: "cut", toolName: "whatsapp_send", args: { to: "+201000000001", text: "Booking confirmed" } });
    expect(first.proceed).toBe(true);
    expect(first.decision).toBe("execute");

    ledger1.completeAction(key, { ok: true, externalRef: "wamid-9988", resultSummary: "Sent" });
    d1.close();

    // Simulate process restart -> replay attempt with exact same idempotency key MUST be skipped!
    const d2 = new DurableStore(st);
    stores.push(d2);
    const ledger2 = new ActionLedger(d2);
    const replay = ledger2.beginAction({ idempotencyKey: key, taskId: "t-cut-1", businessId: "cut", toolName: "whatsapp_send", args: { to: "+201000000001", text: "Booking confirmed" } });
    expect(replay.proceed).toBe(false);
    expect(replay.decision).toBe("skip_already_succeeded");
    expect(replay.record.externalRef).toBe("wamid-9988");
  });

  it("handles disconnect/crash mid-external-operation via uncertain state + external reconciliation", () => {
    const dir = mkdtempSync(join(tmpdir(), "phase2b2-recon-"));
    dirs.push(dir);
    const st = new StateDir(dir);
    st.ensure();

    // Start an external side-effecting action and crash before completion!
    const d1 = new DurableStore(st);
    const ledger1 = new ActionLedger(d1);
    const key = buildIdempotencyKey({ taskId: "t-pay-1", businessId: "drvo", toolName: "pay_invoice", args: { invoiceId: "INV-42", amount: 500 } });
    const start = ledger1.beginAction({ idempotencyKey: key, taskId: "t-pay-1", businessId: "drvo", toolName: "pay_invoice", args: { invoiceId: "INV-42", amount: 500 } });
    expect(start.proceed).toBe(true);
    d1.close(); // Crash!

    // Boot #2 -> reconcileInFlightOnBoot marks it `uncertain`, blocking blind retry!
    const d2 = new DurableStore(st);
    stores.push(d2);
    const ledger2 = new ActionLedger(d2);
    expect(ledger2.reconcileInFlightOnBoot()).toBe(1);

    const retryAttempt = ledger2.beginAction({ idempotencyKey: key, taskId: "t-pay-1", businessId: "drvo", toolName: "pay_invoice", args: { invoiceId: "INV-42", amount: 500 } });
    expect(retryAttempt.proceed).toBe(false);
    expect(retryAttempt.decision).toBe("reconcile_required");
    expect(retryAttempt.record.status).toBe("uncertain");

    // External check verifies the invoice WAS paid -> mark reconciled -> retry stays permanently blocked!
    const reconciled = ledger2.reconcileExternal(key, { verifiedSucceeded: true, externalRef: "stripe_ch_42", evidence: "Invoice INV-42 status=paid" });
    expect(reconciled?.status).toBe("reconciled");

    const afterRecon = ledger2.beginAction({ idempotencyKey: key, taskId: "t-pay-1", businessId: "drvo", toolName: "pay_invoice", args: { invoiceId: "INV-42", amount: 500 } });
    expect(afterRecon.proceed).toBe(false);
    expect(afterRecon.decision).toBe("skip_already_succeeded");
  });

  it("enforces strict multi-tenant Scoped Memory isolation (CUT vs DRVO vs Elegant Home) with versioning & rollback", () => {
    const store = tempStore();
    const mem = new ScopedMemoryStore(store);

    // Write distinct facts for 3 separate companies
    mem.put({ businessId: "cut", projectId: "pricing" }, "haircut_price", "250 EGP", { verified: true, source: "owner" });
    mem.put({ businessId: "cut", projectId: "pricing" }, "haircut_price", "300 EGP", { verified: true, source: "owner" }); // v2
    mem.put({ businessId: "drvo", projectId: "casher" }, "api_port", "3055", { verified: true, source: "owner" });
    mem.put({ businessId: "elegant-home", projectId: "catalog" }, "sofa_price", "28000 EGP", { verified: true, source: "owner" });

    // Isolation assertions: CUT sees ONLY CUT, never DRVO or Elegant Home
    const cutEntries = mem.listActive({ businessId: "cut", projectId: "pricing" });
    expect(cutEntries).toHaveLength(1);
    expect(cutEntries[0]?.valueText).toBe("300 EGP");
    expect(cutEntries[0]?.version).toBe(2);

    const drvoEntries = mem.listActive({ businessId: "drvo", projectId: "casher" });
    expect(drvoEntries).toHaveLength(1);
    expect(drvoEntries[0]?.valueText).toBe("3055");

    const elegantEntries = mem.listActive({ businessId: "elegant-home", projectId: "catalog" });
    expect(elegantEntries).toHaveLength(1);
    expect(elegantEntries[0]?.valueText).toBe("28000 EGP");

    // Wrong project/user scope returns empty (no leakage)
    expect(mem.listActive({ businessId: "cut", userId: "staff-2", projectId: "pricing" })).toHaveLength(0);

    // Full version history + rollback from v2 -> v1 creates v3 with v1's value
    expect(mem.history({ businessId: "cut", projectId: "pricing" }, "haircut_price")).toHaveLength(2);
    const rolled = mem.rollback({ businessId: "cut", projectId: "pricing" }, "haircut_price", 1);
    expect(rolled?.version).toBe(3);
    expect(rolled?.valueText).toBe("250 EGP");
  });

  it("closes the 'تامر vs طارق' identity bug with Canonical Identity Anchor and cross-tenant leak validator", () => {
    const anchor = buildIdentityAnchor({ ownerName: "Tarek", businessId: "cut", businessName: "CUT Grooming" });
    expect(anchor).toContain('Owner name: "Tarek"');
    expect(anchor).toContain("طارق");
    expect(anchor).toContain('Active business scope: "cut"');

    // Verify Dynamic System Prompt scoping NEVER strips Canonical Identity or Scoped Memory!
    const full = `# You are Instinct\nCore\n\n${anchor}\n\n## Scoped Memory [cut/default]\n- branch: Nasr City\n\n## Models\n- a/b\n`;
    const scoped = scopeSystemPrompt(full, ["text_only"]);
    expect(scoped).toContain("## Canonical Identity & Tenant Scope");
    expect(scoped).toContain("## Scoped Memory [cut/default]");
    expect(scoped).not.toContain("## Models");

    // Catch "أهلاً يا تامر" violation when owner is Tarek!
    const bad = validateReplyIdentity("أهلاً يا تامر، دي 5 أفكار Reels لبراند Elegant Home", {
      ownerName: "Tarek",
      businessId: "cut",
      forbiddenCrossTenantTerms: ["Elegant Home", "Casher"],
    });
    expect(bad.ok).toBe(false);
    expect(bad.violations).toContain("wrong_owner_name:addressed_as_تامر_expected_طارق");
    expect(bad.violations).toContain("cross_tenant_leak:Elegant Home");

    // Clean reply passes 100%
    const good = validateReplyIdentity("أهلاً يا طارق، دي 5 أفكار Reels لبراند CUT", {
      ownerName: "Tarek",
      businessId: "cut",
      forbiddenCrossTenantTerms: ["Elegant Home", "Casher"],
    });
    expect(good.ok).toBe(true);
    expect(good.violations).toHaveLength(0);
  });
});
