import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { VpsWorkerManager } from "../src/web/vps-worker-manager.js";
import { CapabilityRouter } from "../src/web/capability-router.js";

describe("Workforce W12 — 3-Layer VPS Zero-API Worker Manager & Capability Audit", () => {
  let tmpDir: string;
  let store: DurableStore;
  let workers: VpsWorkerManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-wf-w12-"));
    store = new DurableStore(new StateDir(tmpDir));
    workers = new VpsWorkerManager(store, {});
  });

  afterEach(() => {
    store?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("Layer 2: enforces per-profile locking and least-used Round-Robin scheduling across Muse 1..3", () => {
    const all = workers.listBrowserProfiles("muse");
    expect(all).toHaveLength(3);
    expect(all.map((p) => p.id)).toEqual(["profile_muse_1", "profile_muse_2", "profile_muse_3"]);

    workers.syncMuseAuthStatus(["saadfouad1976tt@gmail.com", "malakot004@gmail.com"]);
    expect(workers.listBrowserProfiles("muse").filter((p) => p.authStatus === "ready")).toHaveLength(2);

    const p1 = workers.acquireBrowserProfile("muse", "task-1", "emp-video-producer");
    const p2 = workers.acquireBrowserProfile("muse", "task-2", "emp-graphic-designer");
    const p3 = workers.acquireBrowserProfile("muse", "task-3", "emp-video-producer");
    const p4 = workers.acquireBrowserProfile("muse", "task-4", "emp-video-producer");

    expect(p1?.id).toBe("profile_muse_1");
    expect(p2?.id).toBe("profile_muse_2");
    expect(p3?.id).toBe("profile_muse_3");
    expect(p4).toBeUndefined(); // all 3 locked -> safely queued without collision!

    expect(workers.releaseBrowserProfile("profile_muse_2")).toBe(true);
    const p5 = workers.acquireBrowserProfile("muse", "task-4", "emp-video-producer");
    expect(p5?.id).toBe("profile_muse_2");
  });

  it("Layer 3: enforces RAM guard before starting on-demand Virtual Desktop and stops cleanly", () => {
    const blocked = workers.requestVirtualDesktopStart("antigravity", 512);
    expect(blocked.status).toBe("unavailable");
    expect(blocked.note).toContain("RAM guard");

    const started = workers.requestVirtualDesktopStart("antigravity", 4096);
    expect(started.status).toBe("running");
    expect(started.activeApp).toBe("antigravity");

    const stopped = workers.stopVirtualDesktop();
    expect(stopped.status).toBe("stopped");
  });

  it("CapabilityRouter: reflects DRVO-Agent-Control audit & live CLI probes without premature UNSUPPORTED", async () => {
    const probes = await workers.probeCliWorkers();
    expect(probes.length).toBeGreaterThanOrEqual(7);
    expect(probes.find((p) => p.id === "opencode")?.drvoAgentControlSupport).toBe("native_adapter");
    expect(probes.find((p) => p.id === "claude")?.drvoAgentControlSupport).toBe("native_adapter");
    expect(probes.find((p) => p.id === "kilo")?.drvoAgentControlSupport).toBe("native_adapter");

    const router = new CapabilityRouter();
    const audit = router.auditAll({
      env: {},
      hubModelCount: 10,
      hubModelNames: ["gemini", "groq"],
      googleDriveConnected: true,
      desktopAvailable: true,
      gmailPoolCount: 3,
      gmailVerifiedCount: 3,
      mcpConnectedCount: 0,
      whatsappConnected: false,
      cliProbes: probes,
      virtualDesktopReady: false,
    });

    // Neither antigravity nor freebuff should be blindly classified UNSUPPORTED
    expect(audit.find((c) => c.id === "antigravity")?.status).toBe("NEEDS_CONFIGURATION");
    expect(audit.find((c) => c.id === "freebuff")?.status).toBe("NEEDS_CONFIGURATION");
    expect(audit.find((c) => c.id === "claude_cli")).toBeDefined();
    expect(audit.find((c) => c.id === "kilo")).toBeDefined();
  });
});
