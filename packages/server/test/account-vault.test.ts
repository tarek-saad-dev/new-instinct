import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { AccountVault, extractVerificationFromEmail } from "../src/web/account-vault.js";
import { decodeMimeHeader, decodeQuotedPrintable, normalizeAppPassword } from "../src/web/gmail-imap.js";

const dirs: string[] = [];
const stores: DurableStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setupVault(fakeFetch: typeof fetch) {
  const dir = mkdtempSync(join(tmpdir(), "vault-test-"));
  dirs.push(dir);
  const state = new StateDir(dir);
  state.ensure();
  const durable = new DurableStore(state);
  stores.push(durable);
  return { state, durable, vault: new AccountVault(state, durable, fakeFetch) };
}

describe("AccountVault & Multi-Provider Mailbox Library", () => {
  it("extracts OTP codes (EN & AR) and verification links cleanly from HTML/text emails", () => {
    const en = extractVerificationFromEmail(
      "SkyReels Verification Code",
      "<p>Welcome to SkyReels 2026! Your verification code is <b>849201</b>. Or click <a href=\"https://skyreels.ai/auth/verify?token=abc123\">Verify</a>.</p>",
    );
    expect(en.otpCodes).toContain("849201");
    expect(en.verifyLinks).toEqual(["https://skyreels.ai/auth/verify?token=abc123"]);

    const ar = extractVerificationFromEmail("رمز التحقق", "رمز التحقق الخاص بك هو 472910 صالح لمدة 5 دقائق.");
    expect(ar.otpCodes).toContain("472910");
  });

  it("provisions mailbox with automatic provider failover (mail.tm empty -> maildrop) and polls OTP", async () => {
    let pollCount = 0;
    const fakeFetch: typeof fetch = (async (url, init) => {
      const u = String(url);
      if (u.includes("api.mail.tm/domains")) {
        return new Response("[]", { status: 200 }); // Simulate empty mail.tm domains -> failover!
      }
      if (u.includes("api.maildrop.cc/graphql")) {
        const body = JSON.parse(String(init?.body || "{}"));
        const q = String(body.query || "");
        if (q.includes("inbox(")) {
          pollCount += 1;
          if (pollCount >= 3) {
            return new Response(
              JSON.stringify({ data: { inbox: [{ id: "m1", headerfrom: "noreply@skyreels.ai", subject: "Your SkyReels OTP", date: "2026-12-28" }] } }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ data: { inbox: [] } }), { status: 200 });
        }
        if (q.includes("message(")) {
          return new Response(
            JSON.stringify({ data: { message: { data: "Your verification code is 619044.", html: "" } } }),
            { status: 200 },
          );
        }
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { vault, durable } = setupVault(fakeFetch);
    const created = await vault.createMailbox({ businessId: "drvo", notes: "SkyReels signup" });
    expect(created.mailbox.provider).toBe("maildrop");
    expect(created.mailbox.email).toMatch(/@maildrop\.cc$/);
    expect(created.suggestedPassword.length).toBeGreaterThanOrEqual(16);

    const otp = await vault.waitForVerification(created.mailbox.email, { fromContains: "skyreels", timeoutSec: 5, pollMs: 200 });
    expect(otp.found).toBe(true);
    expect(otp.message?.otpCodes).toContain("619044");

    // Save site account & verify password is encrypted at rest in SQLite
    const acc = vault.saveAccount({
      domain: "https://www.skyreels.ai/studio",
      siteName: "SkyReels",
      authMethod: "email_otp",
      email: created.mailbox.email,
      password: created.suggestedPassword,
      businessId: "drvo",
    });
    expect(acc.domain).toBe("skyreels.ai");
    expect(acc.mailboxId).toBe(created.mailbox.id);
    expect(acc.hasPassword).toBe(true);
    expect(vault.getAccountPassword(acc.id)).toBe(created.suggestedPassword);

    // Ensure raw plaintext password is NOT stored in DB file
    const rawRow = durable.db.prepare("SELECT password_enc FROM site_accounts WHERE id = ?").get(acc.id) as { password_enc: string };
    expect(rawRow.password_enc).not.toContain(created.suggestedPassword);
    expect(rawRow.password_enc.split(".")).toHaveLength(3); // iv.tag.ciphertext
  });

  it("exposes all 4 agent tools cleanly (account_lookup, mailbox_create, mailbox_wait_otp, account_save)", async () => {
    const fakeFetch: typeof fetch = (async (url) => {
      if (String(url).includes("api.mail.tm/domains")) return new Response("[]", { status: 200 });
      if (String(url).includes("api.maildrop.cc/graphql")) return new Response(JSON.stringify({ data: { inbox: [] } }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const { state, vault } = setupVault(fakeFetch);
    const tools = vault.tools();
    expect(tools.map((t) => t.spec.name)).toEqual(["account_lookup", "mailbox_create", "mailbox_wait_otp", "account_save"]);

    const createTool = tools.find((t) => t.spec.name === "mailbox_create")!;
    const createRes = await createTool.spec.execute({ domain: "skyreels.ai" }, {} as any);
    const createdJson = JSON.parse((createRes.content[0] as any).text);
    expect(createdJson.email).toMatch(/@maildrop\.cc$/);

    const saveTool = tools.find((t) => t.spec.name === "account_save")!;
    await saveTool.spec.execute({ domain: "skyreels.ai", authMethod: "email_otp", email: createdJson.email, password: createdJson.suggestedPassword }, {} as any);

    const lookupTool = tools.find((t) => t.spec.name === "account_lookup")!;
    const lookupRes = await lookupTool.spec.execute({ domain: "skyreels.ai" }, {} as any);
    const lookupJson = JSON.parse((lookupRes.content[0] as any).text);
    expect(lookupJson.savedAccounts).toHaveLength(1);
    expect(lookupJson.savedAccounts[0].email).toBe(createdJson.email);
    expect(lookupJson.savedAccounts[0].password).toBe(createdJson.suggestedPassword);
    // Vault key file created inside secrets/
    expect(readFileSync(state.path("secrets", "vault.key"), "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);
  });

  it("supports Multi-Gmail Pool: encrypted App Passwords, bulk import, IMAP/Chrome readiness & sorted gmailPool lookup", async () => {
    expect(normalizeAppPassword("abcd efgh ijkl mnop")).toBe("abcdefghijklmnop");
    expect(decodeMimeHeader(`=?UTF-8?B?${Buffer.from("رمز التحقق", "utf8").toString("base64")}?=`)).toBe("رمز التحقق");
    expect(decodeQuotedPrintable("Code=3A=20493386=\r\n!")).toBe("Code: 493386!");

    const fakeFetch: typeof fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const { vault, durable } = setupVault(fakeFetch);

    const bulk = vault.registerBulkOwnerMailboxes(
      "alpha.drvo@gmail.com:abcd efgh ijkl mnop\nbeta.drvo@gmail.com\ngamma.drvo@gmail.com, Marketing",
      "drvo",
    );
    expect(bulk).toHaveLength(3);
    expect(bulk[0]!.hasAppPassword).toBe(true);
    expect(bulk[1]!.hasAppPassword).toBe(false);
    expect(bulk[2]!.notes).toBe("Marketing");

    // Ensure App Password is encrypted at rest in SQLite and never exposed in MailboxRecord
    const rawSecret = durable.db.prepare("SELECT secret_enc FROM agent_mailboxes WHERE id = ?").get(bulk[0]!.id) as { secret_enc: string };
    expect(rawSecret.secret_enc).not.toContain("abcdefghijklmnop");
    expect(rawSecret.secret_enc.split(".")).toHaveLength(3);

    // Mark beta as Chrome-verified, and verify alpha IMAP + Chrome -> ready_full + primary
    vault.updateMailbox(bulk[1]!.id, { chromeVerified: true, authUserIndex: 1 });
    vault.updateMailbox(bulk[0]!.id, { chromeVerified: true, authUserIndex: 0, isPrimary: true });
    const check = await vault.verifyMailboxImap(bulk[0]!.id, async (email, pass) => {
      expect(email).toBe("alpha.drvo@gmail.com");
      expect(pass).toBe("abcdefghijklmnop");
      return { ok: true, inboxCount: 42, unseenCount: 3, latencyMs: 120 };
    });
    expect(check.ok).toBe(true);
    expect(check.mailbox?.imapVerified).toBe(true);
    expect(check.mailbox?.readiness).toBe("ready_full");

    // account_lookup returns gmailPool sorted: primary+ready_full first, then ready_chrome, then unverified
    const lookupTool = vault.tools().find((t) => t.spec.name === "account_lookup")!;
    const res = await lookupTool.spec.execute({ domain: "muse.ai", businessId: "drvo" }, {} as any);
    const json = JSON.parse((res.content[0] as any).text);
    expect(json.gmailPool.map((g: any) => g.email)).toEqual([
      "alpha.drvo@gmail.com",
      "beta.drvo@gmail.com",
      "gamma.drvo@gmail.com",
    ]);
    expect(json.gmailPool[0].readiness).toBe("ready_full");
    expect(json.gmailPool[1].readiness).toBe("ready_chrome");
    expect(json.gmailPool[2].readiness).toBe("unverified");
  });
});
