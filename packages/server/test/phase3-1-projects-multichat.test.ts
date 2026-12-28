import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { DEFAULT_CONVERSATION_ID, ProjectStore } from "../src/web/projects.js";
import { WebChat } from "../src/web/chat.js";

const tempDirs: string[] = [];

function mkEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-p31-"));
  tempDirs.push(dir);
  const state = new StateDir(dir);
  const durable = new DurableStore(state);
  const projects = new ProjectStore(durable);
  return { dir, state, durable, projects };
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("Phase 3.1 — Projects, Multi-Chat, Project State & Non-Cancelling Switching", () => {
  it("supports 6 concurrent projects across multiple businesses with multiple independent chats and zero leakage", () => {
    const { durable, projects } = mkEnv();
    try {
      const cut = projects.createBusiness({ id: "cut", name: "CUT", icon: "💈" });
      const drvo = projects.createBusiness({ id: "drvo", name: "DRVO", icon: "💻" });
      const eh = projects.createBusiness({ id: "elegant-home", name: "Elegant Home", icon: "🏠" });
      const casher = projects.createBusiness({ id: "casher", name: "Casher ERP", icon: "💰" });

      const p1 = projects.createProject({ businessId: cut.id, name: "CUT Marketing", goal: "Increase bookings" });
      const p2 = projects.createProject({ businessId: cut.id, name: "CUT CLUB", goal: "Launch VIP club" });
      const p3 = projects.createProject({ businessId: drvo.id, name: "DRVO Website", goal: "Ship landing" });
      const p4 = projects.createProject({ businessId: eh.id, name: "Elegant Home Reels", goal: "10 reels" });
      const p5 = projects.createProject({ businessId: casher.id, name: "Casher Docs", goal: "User guide" });
      const p6 = projects.createProject({ name: "Personal Research", goal: "AI benchmarks" });

      expect(projects.listProjects().length).toBe(7); // 6 created + default general

      // Multiple chats in p1 and p4
      const p1c1 = projects.listConversations(p1.id)[0]!;
      const p1c2 = projects.createConversation(p1.id, "Reels Scripts");
      const p4c1 = projects.listConversations(p4.id)[0]!;

      projects.appendMessage(p1c1.id, { from: "owner", text: "CUT secret campaign alpha" });
      projects.appendMessage(p1c2.id, { from: "owner", text: "CUT reels hook 1" });
      projects.appendMessage(p4c1.id, { from: "owner", text: "Elegant Home sofa ad" });

      expect(projects.listMessages(p1c1.id).map((m) => m.text)).toEqual(["CUT secret campaign alpha"]);
      expect(projects.listMessages(p1c2.id).map((m) => m.text)).toEqual(["CUT reels hook 1"]);
      expect(projects.listMessages(p4c1.id).map((m) => m.text)).toEqual(["Elegant Home sofa ad"]);
      expect(projects.listConversations(p1.id).length).toBe(2);
      expect(projects.listConversations(p4.id).length).toBe(1);

      // Archive & restore project
      expect(projects.archiveProject(p6.id)).toBe(true);
      expect(projects.listProjects().some((p) => p.id === p6.id)).toBe(false);
      expect(projects.listProjects({ includeArchived: true }).some((p) => p.id === p6.id)).toBe(true);
      expect(projects.restoreProject(p6.id)).toBe(true);
      expect(projects.listProjects().some((p) => p.id === p6.id)).toBe(true);
      expect([p2.id, p3.id, p5.id].length).toBe(3);
    } finally {
      durable.close();
    }
  });

  it("migrates legacy web-chat.json without losing history and tracks project state, decisions & unread events", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-p31-mig-"));
    tempDirs.push(dir);
    const state = new StateDir(dir);
    state.writeJson("web-chat.json", {
      key: "chat:main",
      seq: 2,
      lines: [
        { id: 1, at: "2026-12-01T10:00:00Z", from: "owner", text: "Legacy question" },
        { id: 2, at: "2026-12-01T10:00:05Z", from: "agent", text: "Legacy answer" },
      ],
    });
    const durable = new DurableStore(state);
    const projects = new ProjectStore(durable);
    try {
      const imported = projects.migrateLegacyWebChat(state);
      expect(imported).toBe(2);
      expect(projects.listMessages(DEFAULT_CONVERSATION_ID).map((m) => m.text)).toEqual([
        "Legacy question",
        "Legacy answer",
      ]);

      // Idempotent second call imports 0
      expect(projects.migrateLegacyWebChat(state)).toBe(0);

      // Project state updates + optimistic revision lock + read cursor
      const p = projects.createProject({ name: "CUT State Test", goal: "v1 goal" });
      const u1 = projects.updateProject(p.id, {
        stage: "production",
        addDecision: { text: "Use Alexandria font for Arabic", by: "tarek" },
        nextActions: ["Generate Reel #1", "Review script"],
        expectedRevision: 1,
      });
      expect(u1?.revision).toBe(2);
      expect(u1?.approvedDecisions.length).toBe(1);
      expect(u1?.nextActions).toEqual(["Generate Reel #1", "Review script"]);

      // Stale revision throws conflict
      expect(() => projects.updateProject(p.id, { stage: "stale", expectedRevision: 1 })).toThrow(/revision conflict/);

      // Unread events -> markRead -> 0 unread
      const wn1 = projects.whatsNew(p.id);
      expect(wn1!.unreadEvents.length).toBeGreaterThanOrEqual(2);
      projects.markRead(p.id);
      expect(projects.unreadCount(p.id)).toBe(0);
    } finally {
      durable.close();
    }
  });

  it("switches projects and conversations WITHOUT cancelling background in-flight work", async () => {
    const { state, durable, projects } = mkEnv();
    try {
      const pA = projects.createProject({ name: "Project A" });
      const pB = projects.createProject({ name: "Project B" });

      let releaseA!: () => void;
      const waitA = new Promise<void>((r) => {
        releaseA = r;
      });
      const abortedKeys: string[] = [];

      const chat = new WebChat(
        state,
        () => ({
          handleInbound: async (msg) => {
            if (msg.text === "slow task in A") {
              await waitA;
              return { reply: "Result for Project A" } as any;
            }
            return { reply: `Fast reply for: ${msg.text}` } as any;
          },
          abort: (k) => {
            abortedKeys.push(k);
            return true;
          },
        }),
        undefined,
        undefined,
        projects,
      );

      // Select Project A and send slow message
      const convA = chat.selectProject(pA.id)!;
      chat.send("slow task in A");
      expect(chat.isBusy(convA.id)).toBe(true);

      // Switch to Project B while A is still running!
      const convB = chat.selectProject(pB.id)!;
      expect(abortedKeys.length).toBe(0); // Switching NEVER aborts A!
      expect(chat.isBusy(convA.id)).toBe(true);

      // Send fast message in Project B
      chat.send("fast task in B");
      await new Promise((r) => setTimeout(r, 40));

      // Now finish A's background turn
      releaseA();
      await new Promise((r) => setTimeout(r, 40));

      // Verify replies landed in their OWN originating conversations with zero cross-contamination!
      expect(chat.lines(convA.id).map((l) => l.text)).toEqual(["slow task in A", "Result for Project A"]);
      expect(chat.lines(convB.id).map((l) => l.text)).toEqual(["fast task in B", "Fast reply for: fast task in B"]);
      expect(chat.busyConversationIds()).toEqual([]);
    } finally {
      durable.close();
    }
  });
});
