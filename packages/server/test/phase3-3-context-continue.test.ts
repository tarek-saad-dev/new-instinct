import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { ResourceLeaseManager } from "../src/web/resource-leases.js";
import { ScopedMemoryStore } from "../src/web/scoped-memory.js";
import { ProjectStore } from "../src/web/projects.js";
import { AssetVault } from "../src/web/asset-vault.js";
import { TaskRunner } from "../src/web/tasks.js";
import { ProjectContextEngine } from "../src/web/project-context.js";

const tempDirs: string[] = [];

function mkStack() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-p33-"));
  tempDirs.push(dir);
  const state = new StateDir(dir);
  const durable = new DurableStore(state);
  const leases = new ResourceLeaseManager(durable);
  const memory = new ScopedMemoryStore(durable);
  const projects = new ProjectStore(durable);
  const vault = new AssetVault(durable, dir);
  const tasks = new TaskRunner({
    state,
    durable,
    approvals: { pending: () => [], resolve: () => undefined } as any,
    runtime: () => ({
      handleInbound: async () => ({ reply: "ok" }),
      afterApproval: async () => ({ reply: "ok" }),
      abort: () => false,
    }),
    heldFor: () => undefined,
    log: () => {},
  });
  const engine = new ProjectContextEngine(projects, memory, vault, tasks, leases);
  return { dir, state, durable, leases, memory, projects, vault, tasks, engine };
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

describe("Phase 3.3 — Project Context Engine, Memory Inheritance & Atomic Continue Engine", () => {
  it("enforces Personal -> Business -> Project memory inheritance with strict zero cross-business leakage", () => {
    const { durable, memory, projects, engine } = mkStack();
    try {
      projects.createBusiness({ id: "cut", name: "CUT" });
      projects.createBusiness({ id: "elegant-home", name: "Elegant Home" });
      const cutMkt = projects.createProject({ businessId: "cut", name: "CUT Marketing", goal: "Bookings" });
      const ehReels = projects.createProject({ businessId: "elegant-home", name: "EH Reels", goal: "Views" });

      // Personal preference (inherited by all)
      memory.put({ businessId: "personal", projectId: "default" }, "language_tone", "Egyptian Arabic concise", { verified: true });
      // CUT business brand memory (must ONLY inherit into CUT projects)
      memory.put({ businessId: "cut", projectId: "default" }, "brand_font_ar", "Alexandria / LAXR", { verified: true });
      memory.put({ businessId: "cut", projectId: "default" }, "cta_style", "Book now at CUT", { verified: true });
      // Project-level override in CUT Marketing
      memory.put({ businessId: "cut", projectId: cutMkt.id }, "cta_style", "Book Advanced Cut today", { verified: true });
      // Elegant Home business memory
      memory.put({ businessId: "elegant-home", projectId: "default" }, "voice_style", "Sudanese warm voiceover", { verified: true });

      const cutMem = engine.resolveInheritedMemory("cut", cutMkt.id);
      const cutMap = Object.fromEntries(cutMem.map((m) => [m.key, m]));
      expect(cutMap.language_tone?.scopeLevel).toBe("personal");
      expect(cutMap.brand_font_ar?.scopeLevel).toBe("business");
      expect(cutMap.brand_font_ar?.value).toBe("Alexandria / LAXR");
      expect(cutMap.cta_style?.scopeLevel).toBe("project");
      expect(cutMap.cta_style?.value).toBe("Book Advanced Cut today");
      // ZERO leakage from Elegant Home!
      expect(cutMap.voice_style).toBeUndefined();

      const ehMem = engine.resolveInheritedMemory("elegant-home", ehReels.id);
      const ehMap = Object.fromEntries(ehMem.map((m) => [m.key, m]));
      expect(ehMap.language_tone?.scopeLevel).toBe("personal");
      expect(ehMap.voice_style?.scopeLevel).toBe("business");
      // ZERO leakage from CUT!
      expect(ehMap.brand_font_ar).toBeUndefined();
      expect(ehMap.cta_style).toBeUndefined();

      const ctx = engine.buildContext(cutMkt.id)!;
      expect(ctx.buildMs).toBeLessThan(50);
      expect(ctx.promptBlock).toContain("Alexandria / LAXR");
      expect(ctx.promptBlock).not.toContain("Sudanese");
    } finally {
      durable.close();
    }
  });

  it("answers 'إيه الجديد النهارده؟', 'هات آخر نسخة معتمدة', and 'اشتغل بنفس الستايل السابق' deterministically", () => {
    const { durable, memory, projects, vault, engine } = mkStack();
    try {
      projects.createBusiness({ id: "cut", name: "CUT" });
      const p = projects.createProject({
        businessId: "cut",
        name: "CUT Marketing",
        goal: "زيادة الحجوزات",
        stage: "إنتاج المحتوى",
        nextActions: ["توليد الفيديو الأول"],
      });
      projects.updateProject(p.id, { addDecision: { text: "اعتماد فكرة الالتزام بالمواعيد", by: "tarek" } });
      memory.put({ businessId: "cut", projectId: "default" }, "brand_font_ar", "Alexandria", { verified: true });

      const v1 = vault.saveAsset({
        businessId: "cut",
        projectId: p.id,
        name: "cut-hero.png",
        data: Buffer.from("CUT-V1-APPROVED"),
        approve: true,
      });

      const wn = engine.handleCommand("إيه الجديد النهارده؟", p.id);
      expect(wn.matched).toBe(true);
      expect(wn.command).toBe("whats_new");
      expect(wn.reply).toContain("CUT Marketing");
      expect(wn.reply).toContain("توليد الفيديو الأول");
      expect(wn.ms).toBeLessThan(50);

      const appCmd = engine.handleCommand("هات آخر نسخة معتمدة", p.id);
      expect(appCmd.matched).toBe(true);
      expect(appCmd.command).toBe("approved_assets");
      expect(appCmd.reply).toContain("cut-hero.png");
      expect(appCmd.reply).toContain(v1.revision.sha256.slice(0, 12));

      const styleCmd = engine.handleCommand("اشتغل بنفس الستايل السابق", p.id);
      expect(styleCmd.matched).toBe(true);
      expect(styleCmd.command).toBe("same_style");
      expect(styleCmd.reply).toContain("Alexandria");
      expect(styleCmd.reply).toContain("اعتماد فكرة الالتزام بالمواعيد");
    } finally {
      durable.close();
    }
  });

  it("executes simultaneous 'كمّل' from two clients EXACTLY ONCE without duplicating work", async () => {
    const { durable, projects, tasks, engine } = mkStack();
    try {
      projects.createBusiness({ id: "cut", name: "CUT" });
      const p = projects.createProject({
        businessId: "cut",
        name: "CUT Campaign",
        nextActions: ["Generate Design #19", "Generate Design #20"],
      });

      // Fire two simultaneous "كمّل" calls from two clients
      const [r1, r2] = await Promise.all([
        Promise.resolve().then(() => engine.executeContinue(p.id, { actor: "client-mobile" })),
        Promise.resolve().then(() => engine.executeContinue(p.id, { actor: "client-web" })),
      ]);

      const executedCount = [r1, r2].filter((r) => r.executed).length;
      const alreadyRunningCount = [r1, r2].filter((r) => r.alreadyRunning).length;

      expect(executedCount).toBe(1);
      expect(alreadyRunningCount).toBe(1);

      // Verify ONLY ONE task was created and Design #20 remains queued in nextActions!
      const projectTasks = tasks.list().filter((t) => t.projectId === p.id);
      expect(projectTasks.length).toBe(1);
      expect(projectTasks[0]!.title).toBe("Generate Design #19");
      expect(projects.getProject(p.id)!.nextActions).toEqual(["Generate Design #20"]);
    } finally {
      durable.close();
    }
  });
});
