/**
 * Autonomous Account Vault & Multi-Provider Mailbox Library for Instinct.
 *
 * Gives Instinct a persistent, AES-256-GCM-encrypted library of:
 * 1. `agent_mailboxes`: programmatic email inboxes (mail.tm, maildrop.cc, guerrillamail,
 *    tempmail.lol, or owner-added Gmail) that can receive and parse OTP codes & verification links.
 * 2. `site_accounts`: every website account Instinct signed into (Google SSO, Email+OTP,
 *    or Email+Password) so future visits reuse the exact saved account automatically.
 *
 * Security & Safety:
 * - Secrets (mailbox tokens & generated site passwords) are encrypted at rest with AES-256-GCM
 *   using a per-instance 32-byte key stored in `<state>/secrets/vault.key` (mode 0600).
 * - Never attempts to solve/bypass CAPTCHAs, SMS 2FA, or payment screens; hands over via
 *   request_takeover only when those hard human gates appear.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { defineTool, textResult, type RegisteredTool, type StateDir } from "@open-instinct/core";
import type { DurableStore } from "./durable-store.js";
import { fetchGmailImapMessages, normalizeAppPassword, verifyGmailImap, type ImapVerifyResult } from "./gmail-imap.js";

export type MailboxProvider = "mail.tm" | "maildrop" | "guerrillamail" | "tempmail.lol" | "owner";
export type SiteAuthMethod = "google_sso" | "email_otp" | "email_password";
export type MailboxReadiness = "ready_full" | "ready_imap" | "ready_chrome" | "ready_temp" | "error" | "unverified";

export interface MailboxRecord {
  id: string;
  email: string;
  provider: MailboxProvider;
  businessId: string;
  status: "active" | "expired";
  notes: string;
  hasAppPassword: boolean;
  chromeVerified: boolean;
  imapVerified: boolean;
  isPrimary: boolean;
  lastVerifiedAt: string;
  lastError: string;
  authUserIndex: number;
  readiness: MailboxReadiness;
  createdAt: string;
  lastUsedAt: string;
}

export interface SiteAccountRecord {
  id: string;
  domain: string;
  siteName: string;
  businessId: string;
  authMethod: SiteAuthMethod;
  email: string;
  mailboxId: string | null;
  hasPassword: boolean;
  status: "active" | "needs_reauth";
  notes: string;
  createdAt: string;
  lastUsedAt: string;
}

export interface IncomingEmailMessage {
  id: string;
  from: string;
  subject: string;
  date: string;
  text: string;
  otpCodes: string[];
  verifyLinks: string[];
}

export function normalizeDomain(raw: string): string {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
    return u.hostname.replace(/^www\./, "");
  } catch {
    return s.replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0] || s;
  }
}

export function generateStrongPassword(len = 16): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const syms = "!@#$%&*";
  const all = upper + lower + digits + syms;
  const bytes = randomBytes(len);
  const chars = [
    upper[bytes[0]! % upper.length]!,
    lower[bytes[1]! % lower.length]!,
    digits[bytes[2]! % digits.length]!,
    syms[bytes[3]! % syms.length]!,
  ];
  for (let i = 4; i < len; i++) {
    chars.push(all[bytes[i]! % all.length]!);
  }
  return chars.join("");
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extracts OTP verification codes (4-8 digits) and confirmation/magic-login links from an email.
 */
export function extractVerificationFromEmail(subject: string, rawBody: string): {
  otpCodes: string[];
  verifyLinks: string[];
  cleanText: string;
} {
  const body = String(rawBody || "");
  const cleanText = /<[a-z][\s\S]*>/i.test(body) ? stripHtml(body) : body.replace(/\s+/g, " ").trim();
  const combined = `${subject}\n${cleanText}`;

  const links = new Set<string>();
  const linkRe = /https?:\/\/[^\s"'<>)\]]+/gi;
  for (const m of body.matchAll(linkRe)) {
    const url = m[0].replace(/[.,;!?]+$/, "");
    if (/(verify|confirm|activate|auth|magic|login|signin|sign-in|token|code|callback|validate)/i.test(url)) {
      links.add(url);
    }
  }

  // Prioritize codes that appear next to verification keywords, then standalone 6-digit codes
  const codes = new Set<string>();
  const nearRe = /(?:code|otp|pin|verify|verification|passcode|رمز|كود|التحقق|تأكيد)[^0-9A-Za-z]{0,24}([0-9]{4,8})\b/gi;
  for (const m of combined.matchAll(nearRe)) {
    if (m[1]) codes.add(m[1]);
  }
  const standalone6 = /\b([0-9]{6})\b/g;
  for (const m of combined.matchAll(standalone6)) {
    const val = m[1]!;
    // Avoid matching obvious years like 2025/2026 or hex-like color numbers
    if (!/^20[23][0-9]/.test(val)) codes.add(val);
  }
  if (codes.size === 0) {
    const standalone4to8 = /\b([0-9]{4,8})\b/g;
    for (const m of combined.matchAll(standalone4to8)) {
      const val = m[1]!;
      if (!/^(19|20)[0-9]{2}$/.test(val)) codes.add(val);
    }
  }

  return {
    otpCodes: [...codes].slice(0, 5),
    verifyLinks: [...links].slice(0, 5),
    cleanText: cleanText.slice(0, 1500),
  };
}

/**
 * Autonomous login guidance injected into the agent's prompt so Instinct tries
 * existing saved accounts -> Google SSO -> autonomous programmatic mailbox + OTP
 * BEFORE ever asking the owner for a takeover.
 */
export function autonomousAuthGuidance(): string {
  return [
    "## Autonomous Sign-In & Account Library",
    "This section overrides any earlier generic instruction to call request_takeover immediately on ordinary sign-in/sign-up screens. When a website asks you to sign in or sign up (for free AI tools, video/image generators, trials, SaaS apps), DO NOT immediately call request_takeover. Follow this autonomous ladder first:",
    "1. **Check Saved Library & Gmail Pool**: Call `account_lookup` with the site's domain first. It returns `savedAccounts`, `gmailPool` (real owner Gmail accounts with `chromeVerified` and `imapVerified` flags), and `reusableMailboxes` (temp-mail). If an account is already saved for that site, sign in with it (and use `mailbox_wait_otp` if it asks for an email code).",
    "2. **Prefer Real Verified Gmail Accounts First (Never Blocked by Sites)**:",
    "   - **Google SSO**: If the login modal offers 'Join with Google', 'Continue with Google', or 'Sign in with Google', click it first — pick a `chromeVerified: true` Gmail from `gmailPool` (or the active Google session). When signed in, call `account_save` with `authMethod: \"google_sso\"`.",
    "   - **Email + OTP / Password with Real Gmail**: If `gmailPool` has a Gmail with `imapVerified: true` or `hasAppPassword: true`, USE THAT REAL GMAIL FIRST instead of disposable temp-mail (sites like Meta, Muse, SaaS never reject `@gmail.com`). Submit it, then call `mailbox_wait_otp(email)` — Instinct reads the real Gmail inbox directly over IMAP in <1s without leaving the page!",
    "   - **Gmail Web Fallback**: If a Gmail has `chromeVerified: true` (but no IMAP App Password), you can also open `https://mail.google.com/mail/?authuser=<email>` in a new tab (`browser_open` with `new_tab: true`) to read the OTP directly from Gmail Web, then switch back.",
    "3. **Autonomous Temp-Mail + OTP Sign-Up (Fallback or Fresh Extra Account)**: If no real Gmail is available or the user specifically wants a brand-new separate account and existing Gmails are already used on that site:",
    "   - Call `mailbox_create` (it creates a real inbox in <1s and saves it to the Mailbox Library, plus returns a strong `suggestedPassword`).",
    "   - Prefer 'Verification Code' / 'Continue with Email' / 'Sign up with Email' tabs. Fill the email (and `suggestedPassword` if required), accept terms if needed, and click Sign up / Send code.",
    "   - Call `mailbox_wait_otp` with that email to automatically fetch the 4–8 digit OTP code or verification link (waits up to 45s).",
    "   - Enter the OTP or open the verification link to complete login. If a site rejects a disposable domain OR OTP does not arrive, DO NOT create another inbox from the SAME provider — call `mailbox_create` with `excludeProviders` containing the failed provider to rotate to a DIFFERENT domain/provider (e.g. `mail.tm`, `maildrop`, `tempmail.lol`), OR pivot to 'Continue with Google' / another saved Gmail.",
    "   - **Self-Healing Form & Obstacle Rules**:",
    "     * NEVER restart a sign-up from scratch if you already passed OTP or are halfway through a form! Call `browser_read` to inspect the current screen and finish the remaining fields.",
    "     * If `browser_fill` fails with `use browser_click on it` (e.g. Month/Day/Year dropdowns), immediately call `browser_click` on that element, read the options, and select. Use a sensible adult default birthdate (e.g. January 15, 1995) unless the owner specified one — do NOT ask the owner for routine signup fields.",
    "     * If `web_search` returns no results, stop searching and act directly on `browser_read` of the live page.",
    "   - As soon as login succeeds, call `account_save` so the account is permanently saved in the Account Library for future reuse.",
    "4. **Hard Safety Gates (When to call `request_takeover`)**: NEVER attempt to solve or bypass a CAPTCHA / anti-bot puzzle, NEVER enter payment/credit card details, and NEVER bypass SMS phone 2FA. Only call `request_takeover` if you hit a CAPTCHA, SMS 2FA, payment wall, or after trying both Google SSO and Email+OTP without success — and state clearly what you already tried.",
  ].join("\n");
}

export class AccountVault {
  private readonly key: Buffer;

  constructor(
    private readonly state: StateDir,
    private readonly store: DurableStore,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.key = this.loadOrCreateKey();
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_mailboxes (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        business_id TEXT NOT NULL DEFAULT 'default',
        secret_enc TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_mailboxes_business ON agent_mailboxes(business_id, status);

      CREATE TABLE IF NOT EXISTS site_accounts (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        site_name TEXT NOT NULL DEFAULT '',
        business_id TEXT NOT NULL DEFAULT 'default',
        auth_method TEXT NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        mailbox_id TEXT,
        password_enc TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        UNIQUE(domain, business_id, email)
      );

      CREATE INDEX IF NOT EXISTS idx_accounts_domain ON site_accounts(domain, business_id);
    `);
    this.ensureMailboxColumns();
  }

  private ensureMailboxColumns(): void {
    const cols = new Set(
      (this.store.db.prepare("PRAGMA table_info(agent_mailboxes)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const additions: Array<[string, string]> = [
      ["chrome_verified", "INTEGER NOT NULL DEFAULT 0"],
      ["imap_verified", "INTEGER NOT NULL DEFAULT 0"],
      ["is_primary", "INTEGER NOT NULL DEFAULT 0"],
      ["last_verified_at", "TEXT NOT NULL DEFAULT ''"],
      ["last_error", "TEXT NOT NULL DEFAULT ''"],
      ["auth_user_index", "INTEGER NOT NULL DEFAULT -1"],
    ];
    for (const [col, def] of additions) {
      if (!cols.has(col)) {
        this.store.db.exec(`ALTER TABLE agent_mailboxes ADD COLUMN ${col} ${def}`);
      }
    }
  }

  private loadOrCreateKey(): Buffer {
    const keyPath = this.state.path("secrets", "vault.key");
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    if (fs.existsSync(keyPath)) {
      const hex = fs.readFileSync(keyPath, "utf8").trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
    }
    const raw = randomBytes(32);
    fs.writeFileSync(keyPath, raw.toString("hex") + "\n", { mode: 0o600 });
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      /* Windows */
    }
    return raw;
  }

  private encrypt(plain: string): string {
    if (!plain) return "";
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("base64")}.${tag.toString("base64")}.${enc.toString("base64")}`;
  }

  private decrypt(packed: string): string {
    if (!packed) return "";
    const parts = packed.split(".");
    if (parts.length !== 3) return "";
    try {
      const iv = Buffer.from(parts[0]!, "base64");
      const tag = Buffer.from(parts[1]!, "base64");
      const data = Buffer.from(parts[2]!, "base64");
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch {
      return "";
    }
  }

  private mapMailbox(r: Record<string, any>): MailboxRecord {
    const provider = String(r.provider) as MailboxProvider;
    const secretObj = this.decodeSecret(String(r.secret_enc ?? ""));
    const hasAppPassword = provider === "owner" && Boolean(secretObj.appPassword);
    const chromeVerified = Boolean(r.chrome_verified);
    const imapVerified = Boolean(r.imap_verified);
    const isPrimary = Boolean(r.is_primary);
    const lastError = String(r.last_error ?? "");
    let readiness: MailboxReadiness;
    if (provider !== "owner") {
      readiness = r.status === "expired" ? "error" : "ready_temp";
    } else if (chromeVerified && imapVerified) {
      readiness = "ready_full";
    } else if (imapVerified) {
      readiness = "ready_imap";
    } else if (chromeVerified) {
      readiness = "ready_chrome";
    } else if (lastError) {
      readiness = "error";
    } else {
      readiness = "unverified";
    }
    return {
      id: String(r.id),
      email: String(r.email),
      provider,
      businessId: String(r.business_id),
      status: r.status === "expired" ? "expired" : "active",
      notes: String(r.notes ?? ""),
      hasAppPassword,
      chromeVerified,
      imapVerified,
      isPrimary,
      lastVerifiedAt: String(r.last_verified_at ?? ""),
      lastError,
      authUserIndex: Number.isFinite(Number(r.auth_user_index)) ? Number(r.auth_user_index) : -1,
      readiness,
      createdAt: String(r.created_at),
      lastUsedAt: String(r.last_used_at),
    };
  }

  private decodeSecret(enc: string): Record<string, any> {
    if (!enc) return {};
    try {
      const raw = this.decrypt(enc);
      return raw ? (JSON.parse(raw) as Record<string, any>) : {};
    } catch {
      return {};
    }
  }

  private mapAccount(r: Record<string, any>): SiteAccountRecord {
    return {
      id: String(r.id),
      domain: String(r.domain),
      siteName: String(r.site_name ?? ""),
      businessId: String(r.business_id),
      authMethod: String(r.auth_method) as SiteAuthMethod,
      email: String(r.email ?? ""),
      mailboxId: r.mailbox_id ? String(r.mailbox_id) : null,
      hasPassword: Boolean(r.password_enc),
      status: r.status === "needs_reauth" ? "needs_reauth" : "active",
      notes: String(r.notes ?? ""),
      createdAt: String(r.created_at),
      lastUsedAt: String(r.last_used_at),
    };
  }

  listMailboxes(businessId?: string): MailboxRecord[] {
    const rows = businessId
      ? (this.store.db
          .prepare("SELECT * FROM agent_mailboxes WHERE business_id = ? ORDER BY last_used_at DESC")
          .all(businessId) as Array<Record<string, any>>)
      : (this.store.db.prepare("SELECT * FROM agent_mailboxes ORDER BY last_used_at DESC").all() as Array<Record<string, any>>);
    return rows.map((r) => this.mapMailbox(r));
  }

  findMailbox(emailOrId: string): MailboxRecord | undefined {
    const needle = emailOrId.trim().toLowerCase();
    if (!needle) return undefined;
    const row = this.store.db
      .prepare("SELECT * FROM agent_mailboxes WHERE id = ? OR lower(email) = ? LIMIT 1")
      .get(emailOrId.trim(), needle) as Record<string, any> | undefined;
    return row ? this.mapMailbox(row) : undefined;
  }

  listAccounts(filter: { domain?: string; businessId?: string } = {}): SiteAccountRecord[] {
    const clauses: string[] = [];
    const params: any[] = [];
    if (filter.domain) {
      clauses.push("domain = ?");
      params.push(normalizeDomain(filter.domain));
    }
    if (filter.businessId) {
      clauses.push("business_id = ?");
      params.push(filter.businessId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.store.db
      .prepare(`SELECT * FROM site_accounts ${where} ORDER BY last_used_at DESC`)
      .all(...params) as Array<Record<string, any>>;
    return rows.map((r) => this.mapAccount(r));
  }

  getAccountPassword(id: string): string | undefined {
    const r = this.store.db.prepare("SELECT password_enc FROM site_accounts WHERE id = ?").get(id) as
      | { password_enc?: string }
      | undefined;
    if (!r?.password_enc) return undefined;
    return this.decrypt(r.password_enc) || undefined;
  }

  deleteMailbox(id: string): boolean {
    const r = this.store.db.prepare("DELETE FROM agent_mailboxes WHERE id = ?").run(id);
    return Number(r.changes) > 0;
  }

  deleteAccount(id: string): boolean {
    const r = this.store.db.prepare("DELETE FROM site_accounts WHERE id = ?").run(id);
    return Number(r.changes) > 0;
  }

  /** Registers or updates an owner-owned email (e.g. dedicated Gmail) with optional encrypted App Password. */
  registerOwnerMailbox(input: {
    email: string;
    appPassword?: string;
    businessId?: string;
    notes?: string;
    isPrimary?: boolean;
  }): MailboxRecord {
    const email = input.email.trim().toLowerCase();
    if (!email.includes("@")) throw new Error("valid email is required");
    const now = new Date().toISOString();
    const cleanPass = input.appPassword ? normalizeAppPassword(input.appPassword) : "";
    const existing = this.store.db.prepare("SELECT * FROM agent_mailboxes WHERE email = ?").get(email) as
      | Record<string, any>
      | undefined;

    if (input.isPrimary) {
      this.store.db.prepare("UPDATE agent_mailboxes SET is_primary = 0 WHERE provider = 'owner'").run();
    }

    if (existing) {
      const prevSecret = this.decodeSecret(String(existing.secret_enc ?? ""));
      const nextSecret = cleanPass ? this.encrypt(JSON.stringify({ ...prevSecret, appPassword: cleanPass })) : String(existing.secret_enc ?? "");
      this.store.db
        .prepare(
          `UPDATE agent_mailboxes
           SET notes = ?,
               secret_enc = ?,
               is_primary = CASE WHEN ? THEN 1 ELSE is_primary END,
               imap_verified = CASE WHEN ? THEN 0 ELSE imap_verified END,
               last_error = CASE WHEN ? THEN '' ELSE last_error END,
               last_used_at = ?,
               status = 'active'
           WHERE id = ?`,
        )
        .run(
          input.notes !== undefined ? input.notes.slice(0, 240) : existing.notes ?? "",
          nextSecret,
          input.isPrimary ? 1 : 0,
          cleanPass ? 1 : 0,
          cleanPass ? 1 : 0,
          now,
          existing.id,
        );
      return this.mapMailbox(this.store.db.prepare("SELECT * FROM agent_mailboxes WHERE id = ?").get(existing.id) as Record<string, any>);
    }

    const id = `mb_${randomBytes(5).toString("hex")}`;
    const secretEnc = cleanPass ? this.encrypt(JSON.stringify({ appPassword: cleanPass })) : "";
    this.store.db
      .prepare(
        `INSERT INTO agent_mailboxes (
          id, email, provider, business_id, secret_enc, status, notes, is_primary, created_at, last_used_at
        ) VALUES (?, ?, 'owner', ?, ?, 'active', ?, ?, ?, ?)`,
      )
      .run(
        id,
        email,
        input.businessId?.trim() || "default",
        secretEnc,
        (input.notes ?? "Owner Gmail").slice(0, 240),
        input.isPrimary ? 1 : 0,
        now,
        now,
      );
    return this.mapMailbox(this.store.db.prepare("SELECT * FROM agent_mailboxes WHERE id = ?").get(id) as Record<string, any>);
  }

  /** Bulk-registers multiple owner Gmail accounts. Accepts lines of "email" or "email:appPassword" or "email, appPassword". */
  registerBulkOwnerMailboxes(rawText: string, businessId = "default"): MailboxRecord[] {
    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const added: MailboxRecord[] = [];
    for (const line of lines) {
      const m = /^([^\s,:;|]+@[^\s,:;|]+)(?:[\s,:;|]+(.+))?$/.exec(line);
      if (!m) continue;
      const email = m[1]!;
      const rest = (m[2] ?? "").trim();
      const looksLikeAppPass = rest && normalizeAppPassword(rest).length === 16 && /^[a-zA-Z0-9\s]+$/.test(rest);
      added.push(
        this.registerOwnerMailbox({
          email,
          ...(looksLikeAppPass ? { appPassword: rest } : {}),
          ...(!looksLikeAppPass && rest ? { notes: rest } : {}),
          businessId,
        }),
      );
    }
    return added;
  }

  /** Updates metadata, App Password, primary flag, or live verification status for a mailbox. */
  updateMailbox(
    id: string,
    patch: {
      appPassword?: string;
      clearAppPassword?: boolean;
      notes?: string;
      businessId?: string;
      isPrimary?: boolean;
      chromeVerified?: boolean;
      imapVerified?: boolean;
      authUserIndex?: number;
      lastVerifiedAt?: string;
      lastError?: string;
    },
  ): MailboxRecord | undefined {
    const existing = this.store.db.prepare("SELECT * FROM agent_mailboxes WHERE id = ?").get(id) as Record<string, any> | undefined;
    if (!existing) return undefined;
    if (patch.isPrimary) {
      this.store.db.prepare("UPDATE agent_mailboxes SET is_primary = 0 WHERE provider = 'owner'").run();
    }
    let nextSecret = String(existing.secret_enc ?? "");
    if (patch.clearAppPassword) {
      const prev = this.decodeSecret(nextSecret);
      delete prev.appPassword;
      nextSecret = Object.keys(prev).length ? this.encrypt(JSON.stringify(prev)) : "";
    } else if (patch.appPassword !== undefined && patch.appPassword.trim()) {
      const prev = this.decodeSecret(nextSecret);
      nextSecret = this.encrypt(JSON.stringify({ ...prev, appPassword: normalizeAppPassword(patch.appPassword) }));
    }
    this.store.db
      .prepare(
        `UPDATE agent_mailboxes
         SET secret_enc = ?,
             notes = ?,
             business_id = ?,
             is_primary = ?,
             chrome_verified = ?,
             imap_verified = ?,
             auth_user_index = ?,
             last_verified_at = ?,
             last_error = ?
         WHERE id = ?`,
      )
      .run(
        nextSecret,
        patch.notes !== undefined ? patch.notes.slice(0, 240) : String(existing.notes ?? ""),
        patch.businessId !== undefined ? patch.businessId.trim() || "default" : String(existing.business_id ?? "default"),
        patch.isPrimary !== undefined ? (patch.isPrimary ? 1 : 0) : Number(existing.is_primary ?? 0),
        patch.chromeVerified !== undefined ? (patch.chromeVerified ? 1 : 0) : Number(existing.chrome_verified ?? 0),
        patch.imapVerified !== undefined ? (patch.imapVerified ? 1 : 0) : Number(existing.imap_verified ?? 0),
        patch.authUserIndex !== undefined ? patch.authUserIndex : Number(existing.auth_user_index ?? -1),
        patch.lastVerifiedAt !== undefined ? patch.lastVerifiedAt : String(existing.last_verified_at ?? ""),
        patch.lastError !== undefined ? patch.lastError.slice(0, 240) : String(existing.last_error ?? ""),
        id,
      );
    return this.mapMailbox(this.store.db.prepare("SELECT * FROM agent_mailboxes WHERE id = ?").get(id) as Record<string, any>);
  }

  /** Live-tests Gmail IMAP connectivity using the mailbox's encrypted App Password and updates verification state. */
  async verifyMailboxImap(
    idOrEmail: string,
    verifier: (email: string, appPassword: string) => Promise<ImapVerifyResult> = verifyGmailImap,
  ): Promise<ImapVerifyResult & { mailbox?: MailboxRecord }> {
    const row = this.store.db
      .prepare("SELECT * FROM agent_mailboxes WHERE id = ? OR lower(email) = ? LIMIT 1")
      .get(idOrEmail.trim(), idOrEmail.trim().toLowerCase()) as Record<string, any> | undefined;
    if (!row) {
      return { ok: false, latencyMs: 0, error: "الإيميل غير موجود في المكتبة." };
    }
    const secret = this.decodeSecret(String(row.secret_enc ?? ""));
    const appPass = String(secret.appPassword ?? "");
    if (!appPass) {
      const updated = this.updateMailbox(String(row.id), {
        imapVerified: false,
        lastError: "لا يوجد App Password محفوظ لهذا الجيميل.",
      });
      return { ok: false, latencyMs: 0, error: "أضف App Password أولاً (16 حرف من إعدادات جوجل) لتفعيل قراءة الـ OTP تلقائياً.", mailbox: updated };
    }
    const res = await verifier(String(row.email), appPass);
    const now = new Date().toISOString();
    const updated = this.updateMailbox(String(row.id), {
      imapVerified: res.ok,
      lastVerifiedAt: now,
      lastError: res.ok ? "" : (res.error ?? "فشل الاتصال بـ Gmail IMAP"),
    });
    return { ...res, mailbox: updated };
  }

  /** Batch-verifies all owner Gmail mailboxes that have an App Password configured. */
  async verifyAllOwnerMailboxesImap(): Promise<Array<{ id: string; email: string; ok: boolean; error?: string; inboxCount?: number; latencyMs: number }>> {
    const owners = this.listMailboxes().filter((m) => m.provider === "owner" && m.hasAppPassword);
    const results = await Promise.all(
      owners.map(async (m) => {
        const r = await this.verifyMailboxImap(m.id);
        return {
          id: m.id,
          email: m.email,
          ok: r.ok,
          ...(r.error ? { error: r.error } : {}),
          ...(r.inboxCount !== undefined ? { inboxCount: r.inboxCount } : {}),
          latencyMs: r.latencyMs,
        };
      }),
    );
    return results;
  }

  /**
   * Provisions a real programmatic email inbox across multiple free REST providers with automatic failover:
   * mail.tm -> maildrop.cc -> guerrillamail (sharklasers.com) -> tempmail.lol
   */
  async createMailbox(opts: {
    businessId?: string;
    notes?: string;
    preferredProvider?: MailboxProvider;
    excludeProviders?: MailboxProvider[];
  } = {}): Promise<{ mailbox: MailboxRecord; suggestedPassword: string }> {
    const excluded = new Set(opts.excludeProviders ?? []);
    const defaultOrder: MailboxProvider[] = ["mail.tm", "maildrop", "guerrillamail", "tempmail.lol"];
    const order = opts.preferredProvider
      ? [opts.preferredProvider, ...defaultOrder.filter((p) => p !== opts.preferredProvider)]
      : defaultOrder;

    const errors: string[] = [];
    for (const provider of order) {
      if (provider === "owner" || excluded.has(provider)) continue;
      try {
        const provisioned = await this.provisionOnProvider(provider);
        const now = new Date().toISOString();
        const id = `mb_${randomBytes(5).toString("hex")}`;
        this.store.db
          .prepare(
            `INSERT INTO agent_mailboxes (id, email, provider, business_id, secret_enc, status, notes, created_at, last_used_at)
             VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
          )
          .run(
            id,
            provisioned.email.toLowerCase(),
            provider,
            opts.businessId?.trim() || "default",
            this.encrypt(JSON.stringify(provisioned.secret)),
            (opts.notes ?? "").slice(0, 240),
            now,
            now,
          );
        const row = this.store.db.prepare("SELECT * FROM agent_mailboxes WHERE id = ?").get(id) as Record<string, any>;
        return { mailbox: this.mapMailbox(row), suggestedPassword: generateStrongPassword(16) };
      } catch (err) {
        errors.push(`${provider}: ${(err as Error).message}`);
      }
    }
    throw new Error(`Could not provision mailbox across providers (${errors.join("; ")})`);
  }

  private async provisionOnProvider(
    provider: Exclude<MailboxProvider, "owner">,
  ): Promise<{ email: string; secret: Record<string, string> }> {
    const slug = `drvo${randomBytes(4).toString("hex")}`;
    if (provider === "mail.tm") {
      const domRes = await this.fetchImpl("https://api.mail.tm/domains", {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (!domRes.ok) throw new Error(`domains HTTP ${domRes.status}`);
      const domJson = (await domRes.json()) as any;
      const list = Array.isArray(domJson) ? domJson : domJson?.["hydra:member"] ?? [];
      const active = list.find((d: any) => d?.domain && d.isActive !== false);
      if (!active?.domain) throw new Error("no active domains");
      const email = `${slug}@${active.domain}`;
      const password = generateStrongPassword(18);
      const createRes = await this.fetchImpl("https://api.mail.tm/accounts", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ address: email, password }),
        signal: AbortSignal.timeout(8000),
      });
      if (!createRes.ok) throw new Error(`account HTTP ${createRes.status}`);
      const tokRes = await this.fetchImpl("https://api.mail.tm/token", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ address: email, password }),
        signal: AbortSignal.timeout(8000),
      });
      if (!tokRes.ok) throw new Error(`token HTTP ${tokRes.status}`);
      const tokJson = (await tokRes.json()) as { token?: string };
      if (!tokJson.token) throw new Error("missing token");
      return { email, secret: { token: tokJson.token, password } };
    }

    if (provider === "maildrop") {
      // Verify maildrop GraphQL is reachable; any <slug>@maildrop.cc inbox is immediately live & reusable!
      const q = `query { inbox(mailbox: ${JSON.stringify(slug)}) { id } }`;
      const res = await this.fetchImpl("https://api.maildrop.cc/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: q }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`graphql HTTP ${res.status}`);
      return { email: `${slug}@maildrop.cc`, secret: { mailbox: slug } };
    }

    if (provider === "guerrillamail") {
      const res = await this.fetchImpl("https://api.guerrillamail.com/ajax.php?f=get_email_address&lang=en", {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = (await res.json()) as { email_addr?: string; sid_token?: string };
      if (!j.email_addr || !j.sid_token) throw new Error("missing email_addr/sid_token");
      // Swap domain to sharklasers.com (same GuerrillaMail inbox, higher site acceptance!)
      const user = j.email_addr.split("@")[0]!;
      return { email: `${user}@sharklasers.com`, secret: { sidToken: j.sid_token, rawEmail: j.email_addr } };
    }

    // tempmail.lol v2
    const res = await this.fetchImpl("https://api.tempmail.lol/v2/inbox/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = (await res.json()) as { address?: string; token?: string };
    if (!j.address || !j.token) throw new Error("missing address/token");
    return { email: j.address, secret: { token: j.token } };
  }

  /** Fetches current messages from a stored mailbox and automatically extracts OTP codes & verification links. */
  async fetchMessages(emailOrId: string): Promise<IncomingEmailMessage[]> {
    const clean = emailOrId.trim().toLowerCase();
    const row = this.store.db
      .prepare("SELECT * FROM agent_mailboxes WHERE id = ? OR email = ?")
      .get(emailOrId.trim(), clean) as Record<string, any> | undefined;
    if (!row) throw new Error(`Mailbox not found: ${emailOrId}`);

    const provider = String(row.provider) as MailboxProvider;
    const secret = (() => {
      try {
        return JSON.parse(this.decrypt(String(row.secret_enc || "")) || "{}") as Record<string, string>;
      } catch {
        return {};
      }
    })();

    const now = new Date().toISOString();
    this.store.db.prepare("UPDATE agent_mailboxes SET last_used_at = ? WHERE id = ?").run(now, row.id);

    if (provider === "owner") {
      const appPass = String(secret.appPassword ?? "");
      if (!appPass) return [];
      try {
        const rawMsgs = await fetchGmailImapMessages(String(row.email), appPass, 8);
        this.store.db
          .prepare("UPDATE agent_mailboxes SET imap_verified = 1, last_verified_at = ?, last_error = '' WHERE id = ?")
          .run(now, row.id);
        return rawMsgs.map((m) => {
          const parsed = extractVerificationFromEmail(m.subject, m.body);
          return {
            id: m.uid,
            from: m.from,
            subject: m.subject,
            date: m.date || now,
            text: parsed.cleanText,
            otpCodes: parsed.otpCodes,
            verifyLinks: parsed.verifyLinks,
          };
        });
      } catch (err) {
        this.store.db
          .prepare("UPDATE agent_mailboxes SET imap_verified = 0, last_error = ? WHERE id = ?")
          .run((err instanceof Error ? err.message : String(err)).slice(0, 240), row.id);
        throw err;
      }
    }

    if (provider === "mail.tm") {
      const token = secret.token;
      if (!token) return [];
      const res = await this.fetchImpl("https://api.mail.tm/messages", {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return [];
      const j = (await res.json()) as any;
      const items = (Array.isArray(j) ? j : j?.["hydra:member"] ?? []).slice(0, 8);
      const out: IncomingEmailMessage[] = [];
      for (const m of items) {
        let bodyText = String(m.intro || "");
        try {
          const fullRes = await this.fetchImpl(`https://api.mail.tm/messages/${m.id}`, {
            headers: { authorization: `Bearer ${token}`, accept: "application/json" },
            signal: AbortSignal.timeout(8000),
          });
          if (fullRes.ok) {
            const full = (await fullRes.json()) as any;
            bodyText = String(full.text || (Array.isArray(full.html) ? full.html.join("\n") : full.html) || bodyText);
          }
        } catch {
          /* keep intro */
        }
        const parsed = extractVerificationFromEmail(String(m.subject || ""), bodyText);
        out.push({
          id: String(m.id),
          from: String(m.from?.address || ""),
          subject: String(m.subject || ""),
          date: String(m.createdAt || now),
          text: parsed.cleanText,
          otpCodes: parsed.otpCodes,
          verifyLinks: parsed.verifyLinks,
        });
      }
      return out;
    }

    if (provider === "maildrop") {
      const mailbox = secret.mailbox || String(row.email).split("@")[0]!;
      const q = `query { inbox(mailbox: ${JSON.stringify(mailbox)}) { id headerfrom subject date } }`;
      const res = await this.fetchImpl("https://api.maildrop.cc/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: q }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return [];
      const j = (await res.json()) as any;
      const items = (j?.data?.inbox ?? []).slice(0, 8);
      const out: IncomingEmailMessage[] = [];
      for (const m of items) {
        let bodyText = "";
        try {
          const mq = `query { message(mailbox: ${JSON.stringify(mailbox)}, id: ${JSON.stringify(m.id)}) { data html } }`;
          const mRes = await this.fetchImpl("https://api.maildrop.cc/graphql", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ query: mq }),
            signal: AbortSignal.timeout(8000),
          });
          if (mRes.ok) {
            const mj = (await mRes.json()) as any;
            bodyText = String(mj?.data?.message?.html || mj?.data?.message?.data || "");
          }
        } catch {
          /* ignore */
        }
        const parsed = extractVerificationFromEmail(String(m.subject || ""), bodyText);
        out.push({
          id: String(m.id),
          from: String(m.headerfrom || ""),
          subject: String(m.subject || ""),
          date: String(m.date || now),
          text: parsed.cleanText,
          otpCodes: parsed.otpCodes,
          verifyLinks: parsed.verifyLinks,
        });
      }
      return out;
    }

    if (provider === "guerrillamail") {
      const sid = secret.sidToken;
      if (!sid) return [];
      const res = await this.fetchImpl(
        `https://api.guerrillamail.com/ajax.php?f=get_email_list&offset=0&sid_token=${encodeURIComponent(sid)}`,
        { signal: AbortSignal.timeout(8000) },
      );
      if (!res.ok) return [];
      const j = (await res.json()) as { list?: Array<Record<string, any>> };
      const items = (j.list ?? []).filter((m) => !/Welcome to Guerrilla Mail/i.test(String(m.mail_subject || ""))).slice(0, 8);
      const out: IncomingEmailMessage[] = [];
      for (const m of items) {
        let bodyText = String(m.mail_excerpt || "");
        try {
          const fRes = await this.fetchImpl(
            `https://api.guerrillamail.com/ajax.php?f=fetch_email&email_id=${encodeURIComponent(String(m.mail_id))}&sid_token=${encodeURIComponent(sid)}`,
            { signal: AbortSignal.timeout(8000) },
          );
          if (fRes.ok) {
            const fj = (await fRes.json()) as { mail_body?: string };
            if (fj.mail_body) bodyText = fj.mail_body;
          }
        } catch {
          /* keep excerpt */
        }
        const parsed = extractVerificationFromEmail(String(m.mail_subject || ""), bodyText);
        out.push({
          id: String(m.mail_id),
          from: String(m.mail_from || ""),
          subject: String(m.mail_subject || ""),
          date: String(m.mail_date || now),
          text: parsed.cleanText,
          otpCodes: parsed.otpCodes,
          verifyLinks: parsed.verifyLinks,
        });
      }
      return out;
    }

    // tempmail.lol
    if (provider === "tempmail.lol" && secret.token) {
      const res = await this.fetchImpl(`https://api.tempmail.lol/v2/inbox?token=${encodeURIComponent(secret.token)}`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return [];
      const j = (await res.json()) as { emails?: Array<Record<string, any>> };
      return (j.emails ?? []).slice(0, 8).map((m, idx) => {
        const parsed = extractVerificationFromEmail(String(m.subject || ""), String(m.html || m.body || ""));
        return {
          id: String(m.id || idx),
          from: String(m.from || ""),
          subject: String(m.subject || ""),
          date: String(m.date || now),
          text: parsed.cleanText,
          otpCodes: parsed.otpCodes,
          verifyLinks: parsed.verifyLinks,
        };
      });
    }

    return [];
  }

  /** Polls a mailbox until a matching verification email (OTP or confirm link) arrives. */
  async waitForVerification(
    emailOrId: string,
    opts: { fromContains?: string; timeoutSec?: number; pollMs?: number } = {},
  ): Promise<{ found: boolean; message?: IncomingEmailMessage; checkedCount: number }> {
    const deadline = Date.now() + Math.max(3, Math.min(90, opts.timeoutSec ?? 45)) * 1000;
    const pollMs = Math.max(200, opts.pollMs ?? 3000);
    const needle = (opts.fromContains ?? "").trim().toLowerCase();
    let checkedCount = 0;

    while (Date.now() <= deadline) {
      checkedCount += 1;
      const msgs = await this.fetchMessages(emailOrId);
      const match = msgs.find((m) => {
        if (needle && !m.from.toLowerCase().includes(needle) && !m.subject.toLowerCase().includes(needle)) {
          return false;
        }
        return m.otpCodes.length > 0 || m.verifyLinks.length > 0 || msgs.length > 0;
      });
      if (match) return { found: true, message: match, checkedCount };
      if (Date.now() + pollMs > deadline) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }

    return { found: false, checkedCount };
  }

  /** Saves or updates a website account permanently in the Site Account Library. */
  saveAccount(input: {
    domain: string;
    siteName?: string;
    businessId?: string;
    authMethod: SiteAuthMethod;
    email?: string;
    mailboxId?: string;
    password?: string;
    notes?: string;
  }): SiteAccountRecord {
    const domain = normalizeDomain(input.domain);
    if (!domain) throw new Error("valid domain is required");
    const businessId = input.businessId?.trim() || "default";
    const email = (input.email ?? "").trim().toLowerCase();
    const now = new Date().toISOString();

    let mailboxId = input.mailboxId?.trim() || null;
    if (!mailboxId && email) {
      const mb = this.store.db.prepare("SELECT id FROM agent_mailboxes WHERE email = ?").get(email) as { id?: string } | undefined;
      if (mb?.id) mailboxId = mb.id;
    }

    const existing = this.store.db
      .prepare("SELECT * FROM site_accounts WHERE domain = ? AND business_id = ? AND email = ?")
      .get(domain, businessId, email) as Record<string, any> | undefined;

    if (existing) {
      const nextPass = input.password ? this.encrypt(input.password) : existing.password_enc;
      this.store.db
        .prepare(
          `UPDATE site_accounts
           SET site_name = COALESCE(NULLIF(?, ''), site_name),
               auth_method = ?,
               mailbox_id = COALESCE(?, mailbox_id),
               password_enc = ?,
               status = 'active',
               notes = COALESCE(NULLIF(?, ''), notes),
               last_used_at = ?
           WHERE id = ?`,
        )
        .run(input.siteName ?? "", input.authMethod, mailboxId, nextPass, input.notes ?? "", now, existing.id);
      return this.mapAccount(this.store.db.prepare("SELECT * FROM site_accounts WHERE id = ?").get(existing.id) as Record<string, any>);
    }

    const id = `acc_${randomBytes(5).toString("hex")}`;
    this.store.db
      .prepare(
        `INSERT INTO site_accounts (
          id, domain, site_name, business_id, auth_method, email, mailbox_id,
          password_enc, status, notes, created_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(
        id,
        domain,
        (input.siteName ?? domain).slice(0, 80),
        businessId,
        input.authMethod,
        email,
        mailboxId,
        input.password ? this.encrypt(input.password) : "",
        (input.notes ?? "").slice(0, 240),
        now,
        now,
      );
    return this.mapAccount(this.store.db.prepare("SELECT * FROM site_accounts WHERE id = ?").get(id) as Record<string, any>);
  }

  /** Registers the 4 autonomous account/mailbox tools for Instinct's agent loop. */
  tools(): RegisteredTool[] {
    const meta = { capabilities: ["computer.use" as const], group: "computer" as const };
    return [
      defineTool({
        name: "account_lookup",
        label: "Lookup saved account",
        description:
          "Check Instinct's Account & Mailbox Library for an already-saved account on a website domain (returns saved email, auth method, password if stored, and available reusable mailboxes).",
        parameters: Type.Object({
          domain: Type.String({ description: "Website domain or URL, e.g. skyreels.ai" }),
          businessId: Type.Optional(Type.String()),
        }),
        meta: { ...meta, describe: (a) => `lookup account ${(a as { domain?: string }).domain ?? ""}` },
        execute: async ({ domain, businessId }) => {
          const dom = normalizeDomain(domain);
          const accounts = this.listAccounts({ domain: dom, ...(businessId ? { businessId } : {}) }).map((a) => ({
            ...a,
            ...(a.hasPassword ? { password: this.getAccountPassword(a.id) } : {}),
          }));
          const allMailboxes = this.listMailboxes(businessId);
          const rank: Record<MailboxReadiness, number> = {
            ready_full: 0,
            ready_imap: 1,
            ready_chrome: 2,
            ready_temp: 3,
            unverified: 4,
            error: 5,
          };
          const gmailPool = allMailboxes
            .filter((m) => m.provider === "owner")
            .sort((a, b) => (b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0) || rank[a.readiness] - rank[b.readiness]);
          const reusableMailboxes = allMailboxes.filter((m) => m.provider !== "owner").slice(0, 6);
          return textResult(
            JSON.stringify({ domain: dom, savedAccounts: accounts, gmailPool, reusableMailboxes }, null, 2),
          );
        },
      }),
      defineTool({
        name: "mailbox_create",
        label: "Create agent mailbox",
        description:
          "Provision a real working email inbox (mail.tm / maildrop / guerrillamail) in <1s, save it permanently to the Mailbox Library, and return `{ email, mailboxId, provider, suggestedPassword }` for autonomous sign-up + OTP verification.",
        parameters: Type.Object({
          domain: Type.Optional(Type.String({ description: "Site you are creating this inbox for (saved as note)" })),
          businessId: Type.Optional(Type.String()),
          excludeProviders: Type.Optional(Type.Array(Type.String(), { description: "Skip providers whose domain the site rejected" })),
        }),
        meta: { ...meta, describe: (a) => `create mailbox${(a as { domain?: string }).domain ? ` for ${(a as { domain?: string }).domain}` : ""}` },
        execute: async ({ domain, businessId, excludeProviders }) => {
          const { mailbox, suggestedPassword } = await this.createMailbox({
            ...(businessId ? { businessId } : {}),
            ...(domain ? { notes: `Created for ${normalizeDomain(domain)}` } : {}),
            ...(excludeProviders ? { excludeProviders: excludeProviders as MailboxProvider[] } : {}),
          });
          return textResult(
            JSON.stringify(
              {
                mailboxId: mailbox.id,
                email: mailbox.email,
                provider: mailbox.provider,
                suggestedPassword,
                note: "Saved permanently in Mailbox Library. Use mailbox_wait_otp after submitting sign-up to read the OTP or verification link.",
              },
              null,
              2,
            ),
          );
        },
      }),
      defineTool({
        name: "mailbox_wait_otp",
        label: "Wait for OTP / verification email",
        description:
          "Poll a mailbox from the Mailbox Library until a verification email arrives and automatically extract OTP codes (4-8 digits) and verification links.",
        parameters: Type.Object({
          email: Type.String({ description: "Mailbox email address or mailboxId" }),
          fromContains: Type.Optional(Type.String({ description: "Optional sender/subject filter, e.g. skyreels" })),
          timeoutSec: Type.Optional(Type.Integer({ minimum: 5, maximum: 90, description: "Max seconds to wait (default 45)" })),
        }),
        meta: { ...meta, describe: (a) => `wait OTP for ${(a as { email?: string }).email ?? ""}` },
        execute: async ({ email, fromContains, timeoutSec }) => {
          const r = await this.waitForVerification(email, {
            ...(fromContains ? { fromContains } : {}),
            ...(timeoutSec ? { timeoutSec } : {}),
          });
          if (!r.found || !r.message) {
            const mb = this.findMailbox(email);
            const failedProv = mb?.provider ?? "unknown";
            return textResult(
              JSON.stringify({
                found: false,
                checkedCount: r.checkedCount,
                failedProvider: failedProv,
                hint: `No verification email received on ${failedProv} (${email}). Do NOT retry the same provider.`,
                recoveryAction:
                  failedProv !== "unknown" && failedProv !== "owner"
                    ? `Call mailbox_create with excludeProviders: ["${failedProv}"] to rotate to a DIFFERENT email provider/domain, OR pivot to 'Continue with Google' / another saved account.`
                    : "Check the page with browser_read for a Resend button, domain rejection error, or pivot to 'Continue with Google'.",
              }),
            );
          }
          return textResult(
            JSON.stringify(
              {
                found: true,
                from: r.message.from,
                subject: r.message.subject,
                otpCodes: r.message.otpCodes,
                verifyLinks: r.message.verifyLinks,
                snippet: r.message.text.slice(0, 600),
              },
              null,
              2,
            ),
          );
        },
      }),
      defineTool({
        name: "account_save",
        label: "Save site account",
        description:
          "Permanently save a signed-in website account (Google SSO, Email+OTP, or Email+Password) in Instinct's Account Library so future visits reuse it automatically.",
        parameters: Type.Object({
          domain: Type.String({ description: "Website domain, e.g. skyreels.ai" }),
          siteName: Type.Optional(Type.String()),
          authMethod: Type.Unsafe<SiteAuthMethod>({ type: "string", enum: ["google_sso", "email_otp", "email_password"] }),
          email: Type.Optional(Type.String()),
          password: Type.Optional(Type.String()),
          mailboxId: Type.Optional(Type.String()),
          businessId: Type.Optional(Type.String()),
          notes: Type.Optional(Type.String()),
        }),
        meta: { ...meta, describe: (a) => `save account ${(a as { domain?: string }).domain ?? ""}` },
        execute: async (args) => {
          const saved = this.saveAccount(args);
          return textResult(JSON.stringify({ ok: true, account: saved }, null, 2));
        },
      }),
    ];
  }
}
