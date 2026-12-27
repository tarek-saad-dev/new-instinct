/**
 * One owner, one password. The first password needs the setup code the server generated at
 * install time, so a stranger who finds the address first cannot claim it.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import type { StateDir } from "@open-instinct/core";
import { writeSecretJson } from "./settings.js";

const AUTH_FILE = "secrets/web-auth.json";
const SESSIONS_FILE = "secrets/web-sessions.json";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
export const MIN_PASSWORD = 10;

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const same = (a: string, b: string): boolean => timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));

export class WebAuth {
  private failures = new Map<string, { count: number; since: number }>();
  private readonly cookie: string;
  constructor(
    private readonly state: StateDir,
    private readonly opts: { setupCode?: string; open?: boolean; secureCookie: boolean; now?: () => number },
  ) {
    this.cookie = opts.secureCookie ? "__Host-instinct" : "instinct";
  }
  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }
  configured(): boolean {
    return Boolean(this.state.readJson<{ hash?: string }>(AUTH_FILE, {}).hash);
  }
  /** Too many wrong attempts from one address, or from everywhere together. */
  limited(ip: string): boolean {
    for (const [k, v] of this.failures) if (this.now() - v.since > WINDOW_MS) this.failures.delete(k);
    return (this.failures.get(ip)?.count ?? 0) >= 8 || (this.failures.get("*")?.count ?? 0) >= 60;
  }
  fail(ip: string): void {
    for (const k of [ip, "*"]) {
      const f = this.failures.get(k) ?? { count: 0, since: this.now() };
      f.count++;
      this.failures.set(k, f);
    }
  }
  setup(code: string, password: string, ip: string): "ok" | "exists" | "code" | "weak" {
    if (this.configured()) return "exists";
    if (!this.opts.setupCode || !same(code.trim(), this.opts.setupCode)) {
      this.fail(ip);
      return "code";
    }
    if (password.length < MIN_PASSWORD) return "weak";
    const salt = randomBytes(16).toString("hex");
    writeSecretJson(this.state, AUTH_FILE, { salt, hash: scryptSync(password, salt, 64).toString("hex") });
    return "ok";
  }
  check(password: string, ip: string): boolean {
    const saved = this.state.readJson<{ salt?: string; hash?: string }>(AUTH_FILE, {});
    if (!saved.salt || !saved.hash) return false;
    const ok = timingSafeEqual(scryptSync(password, saved.salt, 64), Buffer.from(saved.hash, "hex"));
    if (!ok) this.fail(ip);
    return ok;
  }
  private sessions(): Record<string, number> {
    const all = this.state.readJson<Record<string, number>>(SESSIONS_FILE, {});
    return Object.fromEntries(Object.entries(all).filter(([, until]) => until > this.now()));
  }
  /** Start a session and return the Set-Cookie value. */
  start(): string {
    const token = randomBytes(32).toString("base64url");
    writeSecretJson(this.state, SESSIONS_FILE, { ...this.sessions(), [sha(token)]: this.now() + SESSION_MS });
    return this.cookieLine(token, SESSION_MS / 1000);
  }
  end(req: http.IncomingMessage): string {
    const all = this.sessions();
    const token = this.token(req);
    if (token) delete all[sha(token)];
    writeSecretJson(this.state, SESSIONS_FILE, all);
    return this.cookieLine("", 0);
  }
  private cookieLine(value: string, age: number): string {
    return `${this.cookie}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict${this.opts.secureCookie ? "; Secure" : ""}`;
  }
  private token(req: http.IncomingMessage): string | undefined {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === this.cookie) return part.slice(i + 1).trim() || undefined;
    }
    return undefined;
  }
  /** `open` is the owner's choice of a site with no sign-in: whoever has the address is in. */
  authenticated(req: http.IncomingMessage): boolean {
    if (this.opts.open) return true;
    const token = this.token(req);
    return Boolean(token && this.sessions()[sha(token)]);
  }
}
