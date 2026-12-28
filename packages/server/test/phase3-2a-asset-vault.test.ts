import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { ProjectStore } from "../src/web/projects.js";
import { AssetVault, LocalFsBackend } from "../src/web/asset-vault.js";

const tempDirs: string[] = [];

function mkEnv(opts?: { minFreeBytes?: number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-p32a-"));
  tempDirs.push(dir);
  const state = new StateDir(dir);
  const durable = new DurableStore(state);
  const projects = new ProjectStore(durable);
  const vault = new AssetVault(durable, dir, opts);
  return { dir, state, durable, projects, vault };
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

describe("Phase 3.2A — Local Asset Vault, Versioning, Auto-Ingestion & Isolation", () => {
  it("passes the CUT Advanced Cut V1 approved -> V2 unapproved -> rename/move -> restart -> exact V1 checksum acceptance test", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-cut-accept-"));
    tempDirs.push(dir);
    const v1Bytes = Buffer.from("PNG-FAKE-CUT-ADVANCED-CUT-V1-EXACT-BYTES-001", "utf8");
    const v1Sha = crypto.createHash("sha256").update(v1Bytes).digest("hex");
    const v2Bytes = Buffer.from("PNG-FAKE-CUT-ADVANCED-CUT-V2-DRAFT-BYTES-002", "utf8");

    let assetId = "";
    let cutProjId = "";

    // Session 1: Generate V1, approve it, generate V2 (not approved), rename & move
    {
      const state = new StateDir(dir);
      const durable = new DurableStore(state);
      const projects = new ProjectStore(durable);
      const vault = new AssetVault(durable, dir);
      try {
        const cutBiz = projects.createBusiness({ id: "cut", name: "CUT", icon: "💈" });
        const cutProj = projects.createProject({ businessId: cutBiz.id, name: "CUT Marketing" });
        cutProjId = cutProj.id;

        const savedV1 = vault.saveAsset({
          businessId: cutBiz.id,
          projectId: cutProj.id,
          name: "advanced-cut.png",
          folderPath: "/campaigns/jan",
          data: v1Bytes,
          tags: ["advanced-cut", "promo"],
          provenance: { prompt: "CUT Advanced Cut poster", provider: "gemini", model: "gemini-2.5-flash" },
          approve: true,
        });
        assetId = savedV1.asset.id;
        expect(savedV1.revision.versionNum).toBe(1);
        expect(savedV1.asset.approvedRevisionId).toBe(savedV1.revision.id);

        // Upload V2 WITHOUT approving it
        const savedV2 = vault.saveAsset({
          assetId,
          businessId: cutBiz.id,
          projectId: cutProj.id,
          name: "advanced-cut.png",
          data: v2Bytes,
          provenance: { prompt: "CUT Advanced Cut v2 experiment", provider: "groq", model: "llama-3.3" },
          approve: false,
        });
        expect(savedV2.revision.versionNum).toBe(2);
        expect(savedV2.asset.headRevisionId).toBe(savedV2.revision.id);
        expect(savedV2.asset.approvedRevisionId).toBe(savedV1.revision.id);

        // Rename and move the asset
        const moved = vault.renameOrMove(
          assetId,
          { name: "cut-final-hero-renamed.png", folderPath: "/approved/archive" },
          cutBiz.id,
        );
        expect(moved?.name).toBe("cut-final-hero-renamed.png");
        expect(moved?.folderPath).toBe("/approved/archive");
      } finally {
        durable.close();
      }
    }

    // Session 2: Full restart + new conversation -> request approved version -> exact original V1 SHA-256!
    {
      const state = new StateDir(dir);
      const durable = new DurableStore(state);
      const projects = new ProjectStore(durable);
      const vault = new AssetVault(durable, dir);
      try {
        const newConv = projects.createConversation(cutProjId, "New chat after restart");
        expect(newConv.projectId).toBe(cutProjId);

        const readApproved = vault.readAssetBytes(assetId, { businessId: "cut", preferApproved: true });
        expect(readApproved).toBeDefined();
        expect(readApproved!.revision.versionNum).toBe(1);
        expect(readApproved!.checksumValid).toBe(true);
        expect(readApproved!.revision.sha256).toBe(v1Sha);
        expect(readApproved!.data.equals(v1Bytes)).toBe(true);

        // Cross-business access must be denied!
        expect(vault.readAssetBytes(assetId, { businessId: "elegant-home", preferApproved: true })).toBeUndefined();
      } finally {
        durable.close();
      }
    }
  });

  it("isolates identical filenames across businesses, supports Business Shared Library & tenant-scoped dedup", () => {
    const { durable, vault } = mkEnv();
    try {
      const sameBytes = Buffer.from("IDENTICAL-BINARY-CONTENT", "utf8");
      const a1 = vault.saveAsset({ businessId: "cut", projectId: "cut-mkt", name: "logo.png", data: sameBytes });
      const a2 = vault.saveAsset({ businessId: "drvo", projectId: "drvo-web", name: "logo.png", data: sameBytes });

      // Tenant-scoped blobs must live under different tenant keys
      expect(a1.revision.storageKey).toContain("cut/");
      expect(a2.revision.storageKey).toContain("drvo/");
      expect(a1.revision.storageKey).not.toBe(a2.revision.storageKey);

      // Same business dedup works and saves physical bytes
      const shared = vault.saveAsset({
        businessId: "cut",
        scope: "business_shared",
        name: "cut-master-logo.png",
        data: sameBytes,
      });
      expect(shared.deduplicated).toBe(true);

      // Any project in CUT sees the Business Shared Library asset; DRVO does NOT
      const cutList = vault.listAssets({ businessId: "cut", projectId: "cut-club", includeShared: true });
      expect(cutList.some((a) => a.id === shared.asset.id)).toBe(true);
      const drvoList = vault.listAssets({ businessId: "drvo", projectId: "drvo-web", includeShared: true });
      expect(drvoList.some((a) => a.id === shared.asset.id)).toBe(false);

      const stats = vault.telemetry();
      expect(stats.dedupSavedBytes).toBe(sameBytes.length);
      expect(stats.byBusiness.length).toBe(2);
    } finally {
      durable.close();
    }
  });

  it("auto-ingests concurrent browser downloads from isolated per-run staging dirs and skips partial files", () => {
    const { durable, vault } = mkEnv();
    try {
      const s1 = vault.createRunStagingDir({ runId: "run-cut-1", businessId: "cut", projectId: "cut-mkt", taskId: "t1", prompt: "CUT reel" });
      const s2 = vault.createRunStagingDir({ runId: "run-eh-2", businessId: "elegant-home", projectId: "eh-reels", taskId: "t2", prompt: "EH video" });

      // Write completed file + partial .crdownload + 0-byte file in run 1
      fs.writeFileSync(path.join(s1.dir, "hero.png"), Buffer.from("CUT-HERO-PNG"));
      fs.writeFileSync(path.join(s1.dir, "incomplete.png.crdownload"), Buffer.from("PARTIAL"));
      fs.writeFileSync(path.join(s1.dir, "empty.png"), Buffer.alloc(0));

      // Write completed file with the SAME name in run 2 concurrently
      fs.writeFileSync(path.join(s2.dir, "hero.png"), Buffer.from("EH-HERO-PNG"));

      const r1 = vault.ingestStagingDir("run-cut-1");
      const r2 = vault.ingestStagingDir("run-eh-2");

      expect(r1.length).toBe(1);
      expect(r1[0]!.asset.businessId).toBe("cut");
      expect(r1[0]!.asset.projectId).toBe("cut-mkt");
      expect(r1[0]!.revision.provenance.prompt).toBe("CUT reel");

      expect(r2.length).toBe(1);
      expect(r2[0]!.asset.businessId).toBe("elegant-home");
      expect(r2[0]!.asset.projectId).toBe("eh-reels");
      expect(r2[0]!.revision.provenance.prompt).toBe("EH video");

      // Staging dirs cleaned up automatically
      expect(fs.existsSync(s1.dir)).toBe(false);
      expect(fs.existsSync(s2.dir)).toBe(false);
    } finally {
      durable.close();
    }
  });

  it("recovers interrupted .tmp writes, enforces disk-full guard in isolation, and respects Storage Policies on cleanup", () => {
    const { dir, durable, vault } = mkEnv();
    try {
      // Simulate interrupted .tmp write inside vault
      const orphanTmp = path.join(vault.vaultDir, "cut", "ab", "orphan.tmp");
      fs.mkdirSync(path.dirname(orphanTmp), { recursive: true });
      fs.writeFileSync(orphanTmp, "partial");
      const cleaned = vault.getBackend("local-vault").cleanupInterruptedWrites();
      expect(cleaned).toBe(1);
      expect(fs.existsSync(orphanTmp)).toBe(false);

      // Disk-full safety guard (simulated with huge minFreeBytes floor in isolation)
      const tightBackend = new LocalFsBackend(path.join(dir, "tight"), {
        id: "tight",
        minFreeBytes: Number.MAX_SAFE_INTEGER,
      });
      expect(() => tightBackend.put("cut", Buffer.from("hello"))).toThrow(/DISK_PRESSURE_LIMIT/);

      // Storage Policies: cleanup NEVER removes user_asset or deliverable, only old unpinned agent_screenshot
      const userAsset = vault.saveAsset({
        businessId: "cut",
        projectId: "cut-mkt",
        name: "brand-guide.pdf",
        assetClass: "user_asset",
        data: Buffer.from("PDF-DATA"),
      });
      const oldShot = vault.saveAsset({
        businessId: "cut",
        projectId: "cut-mkt",
        name: "step-1.jpg",
        assetClass: "agent_screenshot",
        data: Buffer.from("OLD-SCREENSHOT"),
      });
      // Backdate both to 48 hours ago
      const oldIso = new Date(Date.now() - 48 * 3600_000).toISOString();
      durable.db.prepare("UPDATE assets SET created_at = ? WHERE id IN (?, ?)").run(oldIso, userAsset.asset.id, oldShot.asset.id);

      const res = vault.cleanupSafeEphemeral(24);
      expect(res.removedAssets).toBe(1);
      expect(vault.getAsset(userAsset.asset.id)).toBeDefined();
      expect(vault.getAsset(oldShot.asset.id)).toBeUndefined();
    } finally {
      durable.close();
    }
  });
});
