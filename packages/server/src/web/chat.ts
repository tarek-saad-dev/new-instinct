/** The dashboard's main conversation: what the page shows, kept across restarts. */
import { randomBytes } from "node:crypto";
import type { AgentRuntime, StateDir } from "@open-instinct/core";

const FILE = "web-chat.json";
export interface ChatLine {
  id: number;
  at: string;
  from: "owner" | "agent" | "notice";
  text: string;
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
  constructor(private readonly state: StateDir, private readonly runtime: () => Pick<AgentRuntime, "handleInbound" | "abort">, private readonly onIdle?: (key: string) => void) {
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
  add(from: ChatLine["from"], text: string): void {
    if (!text.trim()) return;
    this.saved.lines.push({ id: ++this.saved.seq, at: new Date().toISOString(), from, text });
    this.saved.lines = this.saved.lines.slice(-500);
    this.state.writeJson(FILE, this.saved);
  }
  /** What the owner wrote to a turn that is waiting for it. */
  answer(text: string): void {
    this.orderedAt = Date.now();
    this.add("owner", text);
  }
  /** Show the owner's line now; the reply is added when it is ready. */
  send(text: string, shown = text): void {
    this.orderedAt = Date.now();
    this.add("owner", shown);
    void this.track(async () => {
      const key = this.key;
      const r = await this.runtime().handleInbound(
        { id: `web:${randomBytes(12).toString("hex")}`, channel: "chat", conversationKey: key, from: "owner", text, replyRef: {}, receivedAt: new Date().toISOString(), source: "web" },
        { waitForCompletion: true },
      );
      if (key === this.key) this.add("agent", r.reply ?? "");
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
  stop(): boolean {
    return this.runtime().abort(this.key);
  }
  reset(): void {
    this.runtime().abort(this.key);
    this.saved = { key: `chat:main-${randomBytes(4).toString("hex")}`, seq: this.saved.seq, lines: [] };
    this.state.writeJson(FILE, this.saved);
  }
}
