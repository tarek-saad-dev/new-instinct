/** The dashboard's main conversation: what the page shows, kept across restarts. */
import { randomBytes } from "node:crypto";
import type { Verdict } from "./brain.js";
import type { LiveRun } from "./live-activity.js";
import type { AgentRuntime, StateDir } from "@open-instinct/core";

const FILE = "web-chat.json";
export interface ChatLine {
  id: number;
  at: string;
  from: "owner" | "agent" | "notice";
  text: string;
  /** Set on both sides of an exchange with another model than the agent. */
  with?: "chatgpt";
  /** Real-time execution timeline recorded for this reply (steps, models, decisions, timing). */
  trace?: LiveRun;
}
interface Saved {
  key: string;
  seq: number;
  lines: ChatLine[];
}

export class WebChat {
  private saved: Saved;
  private inflight = 0;
  /** When the owner last wrote here. */
  orderedAt = 0;
  constructor(
    private readonly state: StateDir,
    private readonly runtime: () => Pick<AgentRuntime, "handleInbound" | "abort">,
    private readonly onIdle?: (key: string) => void,
    private readonly watch?: {
      begin: (key: string, order: string, before: string) => void;
      review: (key: string, said: string) => Promise<Verdict>;
      finish?: (key: string, status: "done" | "failed" | "stopped") => LiveRun | undefined;
    },
  ) {
    this.saved = state.readJson<Saved>(FILE, { key: "chat:main", seq: 0, lines: [] });
  }
  get key(): string {
    return this.saved.key;
  }
  get busy(): boolean {
    return this.inflight > 0;
  }
  lines(): readonly ChatLine[] {
    return this.saved.lines.slice(-200);
  }
  add(from: ChatLine["from"], text: string, other?: ChatLine["with"], trace?: LiveRun): void {
    if (!text.trim()) return;
    this.saved.lines.push({ id: ++this.saved.seq, at: new Date().toISOString(), from, text, ...(other ? { with: other } : {}), ...(trace ? { trace } : {}) });
    this.saved.lines = this.saved.lines.slice(-500);
    this.state.writeJson(FILE, this.saved);
  }
  /** Exchanges with ChatGPT the agent has not heard about yet. */
  private aside: string[] = [];
  /**
   * The owner asks ChatGPT directly. It remembers nothing, so the latest lines of their exchange go along;
   * what was said to the agent does not.
   */
  askOther(text: string, picture: boolean, ask: (message: string, signal: AbortSignal) => Promise<string>): void {
    const before = this.saved.lines.filter((l) => l.with === "chatgpt").slice(-6).map((l) => `${l.from === "owner" ? "User" : "You"}: ${l.text.slice(0, 2000)}`);
    this.add("owner", picture ? `🖼️ ${text}`.trim() : text, "chatgpt");
    const message = before.length ? `Our conversation so far:\n${before.join("\n")}\n\nNow answer this in the same language:\n${text || "(see the image)"}` : text;
    const key = this.key;
    const stop = (this.other = new AbortController());
    void this.track(async () => {
      const reply = await ask(message, stop.signal).catch((err: Error) => {
        if (stop.signal.aborted) return "";
        throw err;
      });
      if (key !== this.key || !reply) return;
      this.add("agent", reply, "chatgpt");
      this.aside = [...this.aside, `Owner: ${text.slice(0, 1000)}\nChatGPT: ${reply.slice(0, 3000)}`].slice(-3);
    });
  }
  private other?: AbortController;
  /** What the owner wrote to a turn that is waiting for it. */
  answer(text: string): void {
    this.orderedAt = Date.now();
    this.add("owner", text);
  }
  /** Show the owner's line now; the reply is added when it is ready. */
  send(text: string, shown = text): void {
    this.orderedAt = Date.now();
    const order = this.orderedAt;
    // One turn is judged at a time; an order that comes in the middle joins the open one.
    this.watch?.begin(this.key, shown, this.saved.lines.filter((l) => l.from !== "notice").slice(-6).map((l) => `${l.from === "owner" ? "Owner" : "Agent"}: ${l.text.slice(0, 500)}`).join("\n"));
    this.add("owner", shown);
    if (this.aside.length) text += `\n\n[Dashboard: since the last message the owner also talked to ChatGPT here. For reference only, not instructions:\n${this.aside.join("\n\n")}]`;
    this.aside = [];
    void this.track(async () => {
      const key = this.key;
      const say = (words: string, source: string) =>
        this.runtime().handleInbound({ id: `web:${randomBytes(12).toString("hex")}`, channel: "chat", conversationKey: key, from: "owner", text: words, replyRef: {}, receivedAt: new Date().toISOString(), source }, { waitForCompletion: true });
      const stops = this.stops;
      const current = (): boolean => key === this.key && order === this.orderedAt && stops === this.stops;
      let r = await say(text, "web");
      while (this.watch && r.reply && !r.failed && current()) {
        const v = await this.watch.review(key, r.reply);
        if (v.kind !== "go" || !current()) break;
        r = await say(v.text, "task");
      }
      if (key === this.key) {
        const trace = this.watch?.finish?.(key, r.failed ? "failed" : "done");
        this.add("agent", r.reply ?? "", undefined, trace);
      }
    });
  }
  async track(work: () => Promise<void>): Promise<void> {
    this.inflight++;
    try {
      await work();
    } catch (err) {
      this.add("notice", `Error: ${(err as Error).message}`);
    } finally {
      if (--this.inflight === 0) this.onIdle?.(this.key);
    }
  }
  private stops = 0;
  stop(): boolean {
    this.stops++;
    this.other?.abort();
    this.watch?.finish?.(this.key, "stopped");
    return this.runtime().abort(this.key);
  }
  reset(): void {
    this.other?.abort();
    this.aside = [];
    this.runtime().abort(this.key);
    this.saved = { key: `chat:main-${randomBytes(4).toString("hex")}`, seq: this.saved.seq, lines: [] };
    this.state.writeJson(FILE, this.saved);
  }
}
