import tls from "node:tls";

export interface ImapVerifyResult {
  ok: boolean;
  inboxCount?: number;
  unseenCount?: number;
  latencyMs: number;
  error?: string;
}

export interface ImapRawMessage {
  uid: string;
  from: string;
  subject: string;
  date: string;
  body: string;
}

/** Normalize a Google 16-char App Password (users copy it with spaces like "abcd efgh ijkl mnop"). */
export function normalizeAppPassword(raw: string): string {
  return raw.replace(/\s+/g, "").trim();
}

/** Decode RFC 2047 encoded words in email headers, e.g. =?UTF-8?B?...?= or =?UTF-8?Q?...?= */
export function decodeMimeHeader(input: string): string {
  if (!input) return "";
  return input.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, _charset, enc, payload) => {
    try {
      if (enc.toUpperCase() === "B") {
        return Buffer.from(payload, "base64").toString("utf8");
      }
      const q = payload
        .replace(/_/g, " ")
        .replace(/=([0-9A-Fa-f]{2})/g, (_h: string, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      return Buffer.from(q, "latin1").toString("utf8");
    } catch {
      return payload;
    }
  });
}

/** Decode quoted-printable text bodies into readable UTF-8 for OTP/link extraction. */
export function decodeQuotedPrintable(input: string): string {
  if (!input) return "";
  const joined = input.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === "=" && i + 2 < joined.length && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(joined.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function escapeImapString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Minimal, zero-dependency IMAP4rev1 TLS client for Gmail (imap.gmail.com:993).
 * Used strictly for live connection verification and read-only OTP/verification email retrieval.
 */
class MiniImapClient {
  private socket: tls.TLSSocket | null = null;
  private buffer = "";
  private tagNum = 0;
  private waiters: Array<{
    check: (buf: string) => { done: boolean; result?: string; rest?: string };
    resolve: (v: string) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(
    private readonly host = "imap.gmail.com",
    private readonly port = 993,
    private readonly timeoutMs = 12_000,
  ) {}

  async connect(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      const sock = tls.connect(
        {
          host: this.host,
          port: this.port,
          servername: this.host,
          rejectUnauthorized: true,
        },
        () => resolve(),
      );
      this.socket = sock;
      sock.setEncoding("utf8");
      sock.setTimeout(this.timeoutMs);
      sock.once("error", (err) => {
        this.failAll(err);
        reject(err);
      });
      sock.once("timeout", () => {
        const err = new Error(`IMAP connection timed out (${this.host}:${this.port})`);
        sock.destroy(err);
        this.failAll(err);
        reject(err);
      });
      sock.on("data", (chunk: string) => {
        this.buffer += chunk;
        this.drainWaiters();
      });
      sock.on("close", () => {
        this.failAll(new Error("IMAP connection closed unexpectedly"));
      });
    });

    // Wait for initial server greeting (* OK ...)
    return this.waitFor((buf) => {
      const idx = buf.indexOf("\r\n");
      if (idx === -1) return { done: false };
      return { done: true, result: buf.slice(0, idx), rest: buf.slice(idx + 2) };
    });
  }

  private failAll(err: Error): void {
    while (this.waiters.length) {
      const w = this.waiters.shift()!;
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  private drainWaiters(): void {
    while (this.waiters.length) {
      const w = this.waiters[0]!;
      const res = w.check(this.buffer);
      if (!res.done) break;
      this.waiters.shift();
      clearTimeout(w.timer);
      this.buffer = res.rest ?? "";
      w.resolve(res.result ?? "");
    }
  }

  private waitFor(check: (buf: string) => { done: boolean; result?: string; rest?: string }): Promise<string> {
    const immediate = check(this.buffer);
    if (immediate.done) {
      this.buffer = immediate.rest ?? "";
      return Promise.resolve(immediate.result ?? "");
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("IMAP command timed out"));
      }, this.timeoutMs);
      this.waiters.push({ check, resolve, reject, timer });
    });
  }

  async command(cmd: string): Promise<{ status: "OK" | "NO" | "BAD"; raw: string; statusLine: string }> {
    if (!this.socket || this.socket.destroyed) throw new Error("IMAP socket not connected");
    const tag = `A${++this.tagNum}`;
    this.socket.write(`${tag} ${cmd}\r\n`);
    const tagRe = new RegExp(`(?:^|\\r\\n)(${tag} (OK|NO|BAD)[^\\r\\n]*)\\r\\n`);
    const raw = await this.waitFor((buf) => {
      const m = tagRe.exec(buf);
      if (!m) return { done: false };
      const end = m.index + m[0].length;
      return { done: true, result: buf.slice(0, end), rest: buf.slice(end) };
    });
    const m = tagRe.exec(raw);
    const status = (m?.[2] as "OK" | "NO" | "BAD") ?? "BAD";
    const statusLine = m?.[1] ?? raw.trim();
    return { status, raw, statusLine };
  }

  async logout(): Promise<void> {
    try {
      if (this.socket && !this.socket.destroyed) {
        this.socket.write(`A${++this.tagNum} LOGOUT\r\n`);
        this.socket.end();
      }
    } catch {
      /* ignore */
    } finally {
      this.socket = null;
    }
  }
}

function humanizeImapError(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes("application-specific password required") || s.includes("invalid credentials") || s.includes("authenticationfailed")) {
    return "بيانات App Password غير صحيحة — أنشئ App Password جديد من myaccount.google.com/apppasswords (16 حرف) وتأكد من تفعيل 2-Step Verification.";
  }
  if (s.includes("web login required") || s.includes("alert")) {
    return "جوجل طلب تأكيد أمني — فعّل 2-Step Verification واستخدم App Password.";
  }
  if (s.includes("imap") && s.includes("disabled")) {
    return "الـ IMAP غير مفعّل في إعدادات Gmail.";
  }
  return raw.slice(0, 220);
}

/** Verifies live Gmail IMAP login + INBOX access using a Google App Password. */
export async function verifyGmailImap(email: string, appPassword: string): Promise<ImapVerifyResult> {
  const t0 = Date.now();
  const cleanPass = normalizeAppPassword(appPassword);
  if (!email.includes("@") || cleanPass.length < 8) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      error: "يلزم إدخال إيميل Gmail صحيح و App Password (16 حرف).",
    };
  }
  const client = new MiniImapClient();
  try {
    await client.connect();
    const login = await client.command(`LOGIN ${escapeImapString(email)} ${escapeImapString(cleanPass)}`);
    if (login.status !== "OK") {
      return { ok: false, latencyMs: Date.now() - t0, error: humanizeImapError(login.statusLine) };
    }
    const sel = await client.command("EXAMINE INBOX");
    if (sel.status !== "OK") {
      return { ok: false, latencyMs: Date.now() - t0, error: humanizeImapError(sel.statusLine) };
    }
    const existsMatch = /\*\s+(\d+)\s+EXISTS/i.exec(sel.raw);
    const inboxCount = existsMatch ? Number(existsMatch[1]) : 0;
    let unseenCount = 0;
    try {
      const status = await client.command("STATUS INBOX (UNSEEN)");
      const unseenMatch = /UNSEEN\s+(\d+)/i.exec(status.raw);
      if (unseenMatch) unseenCount = Number(unseenMatch[1]);
    } catch {
      /* optional */
    }
    return { ok: true, inboxCount, unseenCount, latencyMs: Date.now() - t0 };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      error: humanizeImapError(err instanceof Error ? err.message : String(err)),
    };
  } finally {
    await client.logout();
  }
}

/** Parses IMAP FETCH output blocks into raw messages. */
function parseFetchResponse(raw: string): ImapRawMessage[] {
  const messages: ImapRawMessage[] = [];
  // Split on untagged fetch responses: "* <seq> FETCH ("
  const chunks = raw.split(/\r\n(?=\*\s+\d+\s+FETCH\s+\()/);
  for (const chunk of chunks) {
    const seqMatch = /\*\s+(\d+)\s+FETCH\s+\(/i.exec(chunk);
    if (!seqMatch) continue;
    const uidMatch = /UID\s+(\d+)/i.exec(chunk);
    const uid = uidMatch?.[1] ?? seqMatch[1]!;

    // Extract header block
    const fromMatch = /^From:\s*(.+)$/im.exec(chunk);
    const subjMatch = /^Subject:\s*(.+)$/im.exec(chunk);
    const dateMatch = /^Date:\s*(.+)$/im.exec(chunk);

    // Extract BODY[TEXT]<0> literal if present
    let body = "";
    const bodyIdx = chunk.search(/BODY\[TEXT\](?:<\d+>)?\s*\{(\d+)\}\r\n/i);
    if (bodyIdx >= 0) {
      const m = /BODY\[TEXT\](?:<\d+>)?\s*\{(\d+)\}\r\n/i.exec(chunk.slice(bodyIdx));
      if (m) {
        const start = bodyIdx + m[0].length;
        const len = Number(m[1]);
        body = chunk.slice(start, start + len);
      }
    }
    // Decode quoted-printable if it looks QP-encoded
    if (/=[0-9A-Fa-f]{2}/.test(body)) {
      body = decodeQuotedPrintable(body);
    }

    messages.push({
      uid,
      from: decodeMimeHeader((fromMatch?.[1] ?? "").trim()),
      subject: decodeMimeHeader((subjMatch?.[1] ?? "").trim()),
      date: (dateMatch?.[1] ?? "").trim(),
      body: body.slice(0, 12_000),
    });
  }
  return messages.reverse(); // Newest first
}

/**
 * Read-only fetch of the latest `limit` messages from Gmail INBOX over IMAP TLS.
 * Uses EXAMINE + BODY.PEEK so unread flags are never altered.
 */
export async function fetchGmailImapMessages(
  email: string,
  appPassword: string,
  limit = 8,
): Promise<ImapRawMessage[]> {
  const cleanPass = normalizeAppPassword(appPassword);
  if (!email.includes("@") || cleanPass.length < 8) return [];
  const client = new MiniImapClient();
  try {
    await client.connect();
    const login = await client.command(`LOGIN ${escapeImapString(email)} ${escapeImapString(cleanPass)}`);
    if (login.status !== "OK") {
      throw new Error(humanizeImapError(login.statusLine));
    }
    const sel = await client.command("EXAMINE INBOX");
    if (sel.status !== "OK") {
      throw new Error(humanizeImapError(sel.statusLine));
    }
    const existsMatch = /\*\s+(\d+)\s+EXISTS/i.exec(sel.raw);
    const total = existsMatch ? Number(existsMatch[1]) : 0;
    if (total === 0) return [];
    const fromSeq = Math.max(1, total - Math.max(1, Math.min(20, limit)) + 1);
    const fetched = await client.command(
      `FETCH ${fromSeq}:${total} (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)] BODY.PEEK[TEXT]<0.12000>)`,
    );
    if (fetched.status !== "OK") return [];
    return parseFetchResponse(fetched.raw);
  } finally {
    await client.logout();
  }
}
