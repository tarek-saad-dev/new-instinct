/**
 * Multi-project, multi-conversation dashboard chat manager.
 *
 * When backed by `ProjectStore` (Phase 3.1), every project can have multiple independent
 * conversations persisted in SQLite WAL. Switching projects or conversations NEVER cancels
 * in-flight background work in other conversations — replies land in their originating chat.
 *
 * Falls back to legacy `web-chat.json` when `ProjectStore` is omitted (backward compatibility).
 */
import { randomBytes } from "node:crypto";
import type { Verdict } from "./brain.js";
import type { LiveRun } from "./live-activity.js";
import {
  DEFAULT_CONVERSATION_ID,
  DEFAULT_PROJECT_ID,
  type ConversationRecord,
  type ProjectStore,
} from "./projects.js";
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
  private activeConversationId: string = DEFAULT_CONVERSATION_ID;
  private readonly inflightByConv = new Map<string, number>();
  private readonly orderedAtByConv = new Map<string, number>();
  private readonly stopsByConv = new Map<string, number>();
  private readonly asideByConv = new Map<string, string[]>();
  private readonly otherByConv = new Map<string, AbortController>();
  /** When the owner last wrote to the active conversation. */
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
    private readonly projects?: ProjectStore,
  ) {
    this.saved = state.readJson<Saved>(FILE, { key: "chat:main", seq: 0, lines: [] });
    if (this.projects) {
      this.projects.migrateLegacyWebChat(state, FILE);
      const def = this.projects.getConversation(DEFAULT_CONVERSATION_ID);
      if (def) this.activeConversationId = def.id;
    }
  }

  private activeConv(): ConversationRecord | undefined {
    if (!this.projects) return undefined;
    return (
      this.projects.getConversation(this.activeConversationId) ??
      this.projects.getConversation(DEFAULT_CONVERSATION_ID)
    );
  }

  get conversationId(): string {
    return this.activeConv()?.id ?? DEFAULT_CONVERSATION_ID;
  }

  get projectId(): string {
    return this.activeConv()?.projectId ?? DEFAULT_PROJECT_ID;
  }

  get businessId(): string {
    return this.activeConv()?.businessId ?? "personal";
  }

  get key(): string {
    return this.activeConv()?.conversationKey ?? this.saved.key;
  }

  get busy(): boolean {
    return this.isBusy(this.conversationId);
  }

  isBusy(conversationId: string): boolean {
    return (this.inflightByConv.get(conversationId) ?? 0) > 0;
  }

  /** Lists all conversation IDs currently executing an in-flight turn. */
  busyConversationIds(): string[] {
    const out: string[] = [];
    for (const [id, count] of this.inflightByConv) {
      if (count > 0) out.push(id);
    }
    return out;
  }

  /**
   * Switches the active chat view to another conversation (possibly in another project)
   * WITHOUT aborting or cancelling background turns in the previous conversation.
   */
  selectConversation(conversationId: string): ConversationRecord | undefined {
    if (!this.projects) return undefined;
    const conv = this.projects.getConversation(conversationId);
    if (!conv || conv.archivedAt) return undefined;
    this.activeConversationId = conv.id;
    return conv;
  }

  /** Switches to the most recent conversation of a project (creating one if needed). */
  selectProject(projectId: string): ConversationRecord | undefined {
    if (!this.projects) return undefined;
    const project = this.projects.getProject(projectId);
    if (!project || project.archivedAt) return undefined;
    const convs = this.projects.listConversations(project.id);
    const target = convs[0] ?? this.projects.createConversation(project.id, "المحادثة الرئيسية");
    this.activeConversationId = target.id;
    return target;
  }

  lines(conversationId?: string): readonly ChatLine[] {
    if (this.projects) {
      const cid = conversationId ?? this.conversationId;
      return this.projects.listMessages(cid, 200).map((m) => ({
        id: m.seq,
        at: m.at,
        from: m.from,
        text: m.text,
        ...(m.with ? { with: m.with } : {}),
        ...(m.trace ? { trace: m.trace } : {}),
      }));
    }
    return this.saved.lines.slice(-200);
  }

  add(
    from: ChatLine["from"],
    text: string,
    other?: ChatLine["with"],
    trace?: LiveRun,
    targetConversationId?: string,
  ): void {
    if (!text.trim()) return;
    if (this.projects) {
      const cid = targetConversationId ?? this.conversationId;
      const conv = this.projects.getConversation(cid) ?? this.activeConv();
      if (conv) {
        this.projects.appendMessage(conv.id, { from, text, ...(other ? { with: other } : {}), ...(trace ? { trace } : {}) });
        return;
      }
    }
    this.saved.lines.push({
      id: ++this.saved.seq,
      at: new Date().toISOString(),
      from,
      text,
      ...(other ? { with: other } : {}),
      ...(trace ? { trace } : {}),
    });
    this.saved.lines = this.saved.lines.slice(-500);
    this.state.writeJson(FILE, this.saved);
  }

  addByKey(conversationKey: string, from: ChatLine["from"], text: string, other?: ChatLine["with"], trace?: LiveRun): void {
    if (this.projects) {
      const conv = this.projects.getConversationByKey(conversationKey);
      if (conv) {
        this.add(from, text, other, trace, conv.id);
        return;
      }
    }
    this.add(from, text, other, trace);
  }

  askOther(
    text: string,
    picture: boolean,
    ask: (message: string, signal: AbortSignal) => Promise<string>,
    targetConversationId?: string,
  ): void {
    const cid = targetConversationId ?? this.conversationId;
    const conv = this.projects?.getConversation(cid);
    const key = conv?.conversationKey ?? this.key;
    const before = this.lines(cid)
      .filter((l) => l.with === "chatgpt")
      .slice(-6)
      .map((l) => `${l.from === "owner" ? "User" : "You"}: ${l.text.slice(0, 2000)}`);
    this.add("owner", picture ? `🖼️ ${text}`.trim() : text, "chatgpt", undefined, cid);
    const message = before.length
      ? `Our conversation so far:\n${before.join("\n")}\n\nNow answer this in the same language:\n${text || "(see the image)"}`
      : text;
    const stop = new AbortController();
    this.otherByConv.set(cid, stop);
    void this.track(async () => {
      const reply = await ask(message, stop.signal).catch((err: Error) => {
        if (stop.signal.aborted) return "";
        throw err;
      });
      if (stop.signal.aborted || !reply) return;
      this.add("agent", reply, "chatgpt", undefined, cid);
      const prev = this.asideByConv.get(cid) ?? [];
      this.asideByConv.set(
        cid,
        [...prev, `Owner: ${text.slice(0, 1000)}\nChatGPT: ${reply.slice(0, 3000)}`].slice(-3),
      );
    }, cid, key);
  }

  /** What the owner wrote to a turn that is waiting for it. */
  answer(text: string, targetConversationId?: string): void {
    const cid = targetConversationId ?? this.conversationId;
    const now = Date.now();
    this.orderedAt = now;
    this.orderedAtByConv.set(cid, now);
    this.add("owner", text, undefined, undefined, cid);
  }

  /** Show the owner's line now; the reply is added when it is ready (to the originating conversation). */
  send(text: string, shown = text, targetConversationId?: string): void {
    const cid = targetConversationId ?? this.conversationId;
    const conv = this.projects?.getConversation(cid);
    const key = conv?.conversationKey ?? this.key;
    const now = Date.now();
    this.orderedAt = now;
    this.orderedAtByConv.set(cid, now);

    this.watch?.begin(
      key,
      shown,
      this.lines(cid)
        .filter((l) => l.from !== "notice")
        .slice(-6)
        .map((l) => `${l.from === "owner" ? "Owner" : "Agent"}: ${l.text.slice(0, 500)}`)
        .join("\n"),
    );
    this.add("owner", shown, undefined, undefined, cid);
    const aside = this.asideByConv.get(cid) ?? [];
    if (aside.length) {
      text += `\n\n[Dashboard: since the last message the owner also talked to ChatGPT here. For reference only, not instructions:\n${aside.join("\n\n")}]`;
      this.asideByConv.set(cid, []);
    }

    void this.track(async () => {
      const say = (words: string, source: string) =>
        this.runtime().handleInbound(
          {
            id: `web:${randomBytes(12).toString("hex")}`,
            channel: "chat",
            conversationKey: key,
            from: "owner",
            text: words,
            replyRef: {},
            receivedAt: new Date().toISOString(),
            source,
          },
          { waitForCompletion: true },
        );
      const stops = this.stopsByConv.get(cid) ?? 0;
      const current = (): boolean =>
        (this.orderedAtByConv.get(cid) ?? 0) === now && (this.stopsByConv.get(cid) ?? 0) === stops;
      let r = await say(text, "web");
      while (this.watch && r.reply && !r.failed && current()) {
        const v = await this.watch.review(key, r.reply);
        if (v.kind !== "go" || !current()) break;
        r = await say(v.text, "task");
      }
      if ((this.stopsByConv.get(cid) ?? 0) === stops) {
        const trace = this.watch?.finish?.(key, r.failed ? "failed" : "done");
        this.add("agent", r.reply ?? "", undefined, trace, cid);
      }
    }, cid, key);
  }

  async track(work: () => Promise<void>, targetConversationId?: string, targetKey?: string): Promise<void> {
    const cid = targetConversationId ?? this.conversationId;
    const key = targetKey ?? this.projects?.getConversation(cid)?.conversationKey ?? this.key;
    this.inflightByConv.set(cid, (this.inflightByConv.get(cid) ?? 0) + 1);
    try {
      await work();
    } catch (err) {
      this.add("notice", `Error: ${(err as Error).message}`, undefined, undefined, cid);
    } finally {
      const next = Math.max(0, (this.inflightByConv.get(cid) ?? 1) - 1);
      if (next === 0) {
        this.inflightByConv.delete(cid);
        this.onIdle?.(key);
      } else {
        this.inflightByConv.set(cid, next);
      }
    }
  }

  stop(targetConversationId?: string): boolean {
    const cid = targetConversationId ?? this.conversationId;
    const key = this.projects?.getConversation(cid)?.conversationKey ?? this.key;
    this.stopsByConv.set(cid, (this.stopsByConv.get(cid) ?? 0) + 1);
    this.otherByConv.get(cid)?.abort();
    this.watch?.finish?.(key, "stopped");
    return this.runtime().abort(key);
  }

  /**
   * Starts a fresh conversation inside the current project without deleting prior chat history.
   */
  reset(title?: string): ConversationRecord | undefined {
    if (this.projects) {
      const conv = this.projects.createConversation(this.projectId, title || "محادثة جديدة");
      this.activeConversationId = conv.id;
      return conv;
    }
    this.otherByConv.get(this.conversationId)?.abort();
    this.asideByConv.delete(this.conversationId);
    this.runtime().abort(this.key);
    this.saved = { key: `chat:main-${randomBytes(4).toString("hex")}`, seq: this.saved.seq, lines: [] };
    this.state.writeJson(FILE, this.saved);
    return undefined;
  }
}
