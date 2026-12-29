import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "../src/web/durable-store.js";
import { BackupManager } from "../src/web/backup-manager.js";
import { AssetVault } from "../src/web/asset-vault.js";
import { GoogleDriveManager } from "../src/web/gdrive-storage.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

/**
 * Real in-process HTTP mock of Google OAuth2 + Google Drive API v3 supporting:
 * - /token (code exchange + refresh_token)
 * - /drive/v3/about (5TB quota)
 * - /drive/v3/files (folder list/create + alt=media download)
 * - /upload/drive/v3/files?uploadType=resumable (chunked 308 Resume Incomplete + MD5 verification)
 * - /drive/v3/changes/startPageToken & /drive/v3/changes
 */
async function startMockDriveServer() {
  const folders = new Map<string, { id: string; name: string; parents: string[] }>();
  const files = new Map<string, { id: string; name: string; data: Buffer; md5: string }>();
  const sessions = new Map<string, { name: string; total: number; chunks: Buffer[]; received: number }>();
  let failOnceOnSecondChunk = false;
  let quotaLimit = 5 * 1024 * 1024 * 1024 * 1024; // 5 TB
  let quotaUsed = 12 * 1024 * 1024 * 1024; // 12 GB
  const pendingChanges: Array<{ fileId: string; removed?: boolean; file?: { id: string; name?: string; trashed?: boolean } }> = [];
  let seq = 1;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const bodyBuf = Buffer.concat(chunks);
    const jsonOut = (code: number, obj: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      return jsonOut(200, {
        access_token: `access-tok-${seq++}`,
        refresh_token: "refresh-tok-permanent",
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/drive.file",
      });
    }
    if (req.method === "GET" && url.pathname === "/drive/v3/about") {
      return jsonOut(200, {
        user: { emailAddress: "tarek5tb@gmail.com", displayName: "Tarek 5TB" },
        storageQuota: { limit: String(quotaLimit), usage: String(quotaUsed) },
      });
    }
    if (req.method === "GET" && url.pathname === "/drive/v3/changes/startPageToken") {
      return jsonOut(200, { startPageToken: "100" });
    }
    if (req.method === "GET" && url.pathname === "/drive/v3/changes") {
      const out = pendingChanges.splice(0, pendingChanges.length);
      return jsonOut(200, { newStartPageToken: String(100 + seq++), changes: out });
    }
    if (req.method === "GET" && url.pathname === "/drive/v3/files") {
      const q = url.searchParams.get("q") || "";
      const nameM = /name='([^']+)'/.exec(q);
      const parentM = /'([^']+)' in parents/.exec(q);
      const found = Array.from(folders.values()).filter(
        (f) => (!nameM || f.name === nameM[1]) && (!parentM || f.parents.includes(parentM[1]!)),
      );
      return jsonOut(200, { files: found.map((f) => ({ id: f.id, name: f.name })) });
    }
    if (req.method === "POST" && url.pathname === "/drive/v3/files") {
      const meta = JSON.parse(bodyBuf.toString("utf8") || "{}");
      const id = `fld-${seq++}`;
      folders.set(id, { id, name: meta.name, parents: meta.parents || [] });
      return jsonOut(200, { id, name: meta.name });
    }
    if (req.method === "POST" && url.pathname === "/upload/drive/v3/files") {
      const meta = JSON.parse(bodyBuf.toString("utf8") || "{}");
      const total = Number(req.headers["x-upload-content-length"] || 0);
      const sid = `sess-${seq++}`;
      sessions.set(sid, { name: meta.name, total, chunks: [], received: 0 });
      const addr = server.address() as { port: number };
      res.writeHead(200, { location: `http://127.0.0.1:${addr.port}/upload/session/${sid}` });
      res.end();
      return;
    }
    if (req.method === "PUT" && url.pathname.startsWith("/upload/session/")) {
      const sid = url.pathname.split("/").pop()!;
      const sess = sessions.get(sid);
      if (!sess) return jsonOut(404, { error: "session not found" });
      const cr = String(req.headers["content-range"] || "");
      const m = /bytes (\d+)-(\d+)\/(\d+)/.exec(cr);
      if (m) {
        const start = Number(m[1]);
        const end = Number(m[2]);
        const total = Number(m[3]);
        if (failOnceOnSecondChunk && start > 0) {
          failOnceOnSecondChunk = false;
          return jsonOut(503, { error: "simulated network interruption" });
        }
        sess.chunks.push(bodyBuf);
        sess.received = end + 1;
        if (sess.received < total) {
          res.writeHead(308, { range: `bytes=0-${end}` });
          res.end();
          return;
        }
      } else {
        sess.chunks.push(bodyBuf);
        sess.received = bodyBuf.length;
      }
      const full = Buffer.concat(sess.chunks);
      const md5 = crypto.createHash("md5").update(full).digest("hex");
      const id = `file-${seq++}`;
      files.set(id, { id, name: sess.name, data: full, md5 });
      return jsonOut(200, { id, size: String(full.length), md5Checksum: md5 });
    }
    if (req.method === "GET" && url.pathname.startsWith("/drive/v3/files/") && url.searchParams.get("alt") === "media") {
      const fid = url.pathname.split("/").pop()!;
      const f = files.get(fid);
      if (!f) return jsonOut(404, { error: "file not found" });
      const range = String(req.headers.range || "");
      const rm = /bytes=(\d+)-(\d*)/.exec(range);
      if (rm) {
        const start = Number(rm[1]);
        const end = rm[2] ? Math.min(f.data.length - 1, Number(rm[2])) : f.data.length - 1;
        const slice = f.data.subarray(start, end + 1);
        res.writeHead(206, {
          "content-type": "application/octet-stream",
          "content-length": String(slice.length),
          "content-range": `bytes ${start}-${end}/${f.data.length}`,
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(f.data.length) });
      res.end(f.data);
      return;
    }
    jsonOut(404, { error: "unhandled mock route", path: url.pathname });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    endpoints: {
      oauthBase: `${base}/oauth`,
      authUrl: `${base}/auth`,
      driveApi: `${base}/drive/v3`,
      uploadApi: `${base}/upload/drive/v3`,
      chunkBytes: 256 * 1024, // 256 KiB chunks for fast multi-chunk resumable test
    },
    folders,
    files,
    pendingChanges,
    setFailOnceOnSecondChunk: (v: boolean) => { failOnceOnSecondChunk = v; },
    setQuota: (limit: number, used: number) => { quotaLimit = limit; quotaUsed = used; },
  };
}

describe("Phase 3.2B — Google Drive 5TB Adapter, Resumable Uploads, Smart Cache & Two-Way Sync", () => {
  it("connects 5TB OAuth account, encrypts tokens at rest, creates Instinct Workspace hierarchy, and resumes interrupted multi-chunk upload", async () => {
    const mock = await startMockDriveServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-p32b-"));
    tempDirs.push(dir);
    const state = new StateDir(dir);
    const durable = new DurableStore(state);
    const vault = new AssetVault(durable, dir);
    const drive = new GoogleDriveManager(durable, vault, dir, { endpoints: mock.endpoints });

    try {
      drive.saveOAuthConfig({
        clientId: "cid-123",
        clientSecret: "super-secret-xyz",
        redirectUri: "https://instinct.drvotech.com/api/gdrive/callback",
      });

      const { url, state: oauthState } = drive.buildAuthUrl({ label: "Primary 5TB" });
      expect(url).toContain("access_type=offline");
      expect(url).toContain("drive.file");

      const acct = await drive.completeOAuthCallback("auth-code-ok", oauthState);
      expect(acct.email).toBe("tarek5tb@gmail.com");
      expect(acct.quotaTotalBytes).toBe(5 * 1024 * 1024 * 1024 * 1024);
      expect(acct.rootFolderId).toBeTruthy();

      // Verify credentials are encrypted on disk & never leaked in summary()
      const summaryJson = JSON.stringify(drive.summary());
      expect(summaryJson).not.toContain("super-secret-xyz");
      expect(summaryJson).not.toContain("refresh-tok-permanent");
      const encOnDisk = fs.readFileSync(path.join(dir, "secrets", "gdrive-tokens.enc")).toString("utf8");
      expect(encOnDisk).not.toContain("refresh-tok-permanent");

      // Save a 600 KiB video (3 chunks of 256 KiB) and simulate network drop on chunk 2!
      const videoBytes = crypto.randomBytes(600 * 1024);
      const videoSha = crypto.createHash("sha256").update(videoBytes).digest("hex");
      const saved = vault.saveAsset({
        businessId: "cut",
        projectId: "cut-marketing",
        name: "reel-01.mp4",
        folderPath: "/reels",
        assetClass: "deliverable",
        data: videoBytes,
        approve: true,
      });

      // Ephemeral screenshot must NOT be queued for Drive sync (Storage Policy!)
      const shot = vault.saveAsset({
        businessId: "cut",
        projectId: "cut-marketing",
        name: "step-1.jpg",
        assetClass: "agent_screenshot",
        data: Buffer.from("EPHEMERAL-SHOT"),
      });
      expect(drive.enqueueRevision(shot.revision.id)).toBeNull();

      // Queue video & simulate chunk-2 drop
      const qItem = drive.enqueueRevision(saved.revision.id)!;
      expect(qItem.status).toBe("pending");
      mock.setFailOnceOnSecondChunk(true);

      const pass1 = await drive.processSyncQueue(5);
      expect(pass1.failed).toBe(1);
      // Verify bytesUploaded persisted at chunk 1 (256 KiB) so resume continues from offset 262144!
      const afterDrop = drive.listQueue("pending")[0]!;
      expect(afterDrop.bytesUploaded).toBe(256 * 1024);
      expect(afterDrop.resumableUri).toBeTruthy();

      // Clear backoff & resume upload -> completes cleanly!
      durable.db.prepare("UPDATE gdrive_sync_queue SET next_retry_at = NULL").run();
      const pass2 = await drive.processSyncQueue(5);
      expect(pass2.succeeded).toBe(1);

      const syncedRev = vault.getRevision(saved.revision.id)!;
      expect(syncedRev.syncStatus).toBe("synced");
      expect(syncedRev.remoteFileId).toBeTruthy();

      // Smart Cache Eviction: unsynced asset must NEVER be evicted, synced unpinned video IS evicted!
      const localOnly = vault.saveAsset({
        businessId: "cut",
        projectId: "cut-marketing",
        name: "unsynced-draft.pdf",
        data: Buffer.from("LOCAL-ONLY-DRAFT"),
      });
      const evict = drive.evictLocalCache(0); // Force aggressive cache trim
      expect(evict.evictedBlobs).toBe(1);
      expect(vault.getBackend("local-vault").exists(syncedRev.storageKey)).toBe(false);
      expect(vault.getBackend("local-vault").exists(localOnly.revision.storageKey)).toBe(true);

      // Cold -> Hot Hydration: re-download evicted video from Drive & verify exact SHA-256!
      const hydrated = await drive.hydrateRevision(syncedRev);
      expect(crypto.createHash("sha256").update(hydrated).digest("hex")).toBe(videoSha);
      expect(vault.getBackend("local-vault").exists(syncedRev.storageKey)).toBe(true);

      // Two-Way Changes API: external rename preserves asset_id; external delete logs conflict without deleting local!
      mock.pendingChanges.push(
        { fileId: syncedRev.remoteFileId!, file: { id: syncedRev.remoteFileId!, name: "reel-01-final-from-mobile.mp4" } },
        { fileId: syncedRev.remoteFileId!, removed: true },
      );
      const ch = await drive.pollRemoteChanges(acct.id);
      expect(ch.renamed).toBe(1);
      expect(ch.conflicts).toBe(1);
      const updatedAsset = vault.getAsset(saved.asset.id)!;
      expect(updatedAsset.name).toBe("reel-01-final-from-mobile.mp4");
      expect(updatedAsset.approvedRevisionId).toBe(saved.revision.id);
      expect(drive.summary().conflictsCount).toBe(1);
    } finally {
      drive.stop();
      durable.close();
    }
  });

  it("streams a 6MB file in bounded RAM, proxies cold Range requests from Drive, and verifies encrypted Drive backup restore", async () => {
    const mock = await startMockDriveServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-p32c-"));
    tempDirs.push(dir);
    const state = new StateDir(dir);
    const durable = new DurableStore(state);
    const backups = new BackupManager(durable, dir, { passphrase: "p32c-backup-passphrase-strong!!" });
    const vault = new AssetVault(durable, dir);
    const drive = new GoogleDriveManager(durable, vault, dir, {
      endpoints: { ...mock.endpoints, chunkBytes: 1024 * 1024 },
    });

    try {
      drive.saveOAuthConfig({ clientId: "c", clientSecret: "s", redirectUri: "http://localhost/cb" });
      const { state: st } = drive.buildAuthUrl();
      await drive.completeOAuthCallback("code-1", st);

      // 1. Stream 6MB binary file into vault (O(1) RAM)
      const bigBuf = crypto.randomBytes(6 * 1024 * 1024);
      const bigSha = crypto.createHash("sha256").update(bigBuf).digest("hex");
      const saved = await vault.saveAssetFromStream({
        businessId: "cut",
        projectId: "cut-marketing",
        name: "promo-6mb.mp4",
        mimeType: "video/mp4",
        stream: Readable.from([bigBuf]),
        expectedBytes: bigBuf.length,
        approve: true,
      });
      expect(saved.revision.sha256).toBe(bigSha);
      expect(saved.revision.sizeBytes).toBe(6 * 1024 * 1024);

      // 2. Upload to Drive in 1MB chunks & evict local copy
      drive.enqueueRevision(saved.revision.id);
      const syncRes = await drive.processSyncQueue(5);
      expect(syncRes.succeeded).toBe(1);
      const syncedRev = vault.getRevision(saved.revision.id)!;
      const ev = drive.evictLocalCache(0);
      expect(ev.evictedBlobs).toBe(1);
      expect(vault.getBackend("local-vault").exists(syncedRev.storageKey)).toBe(false);

      // 3. Smart Streaming: proxy 1KB Range directly from Drive WITHOUT hydrating the 6MB file!
      const rangeRes = await drive.proxyRemoteRange(syncedRev, "bytes=1024-2047");
      expect(rangeRes.status).toBe(206);
      const slice = Buffer.from(await rangeRes.arrayBuffer());
      expect(slice.equals(bigBuf.subarray(1024, 2048))).toBe(true);
      expect(vault.getBackend("local-vault").exists(syncedRev.storageKey)).toBe(false);

      // 4. Encrypted backup -> upload to Instinct Workspace/Backups -> download & isolated restore verify!
      const bkp = backups.createBackup({ verify: true, label: "p32c-drive" });
      const upBkp = await drive.uploadBackupToDrive(bkp.path, bkp.filename);
      expect(upBkp?.ok).toBe(true);
      expect(upBkp?.remoteFileId).toBeTruthy();

      const remoteVerify = await drive.verifyRemoteBackupRestore(bkp.filename, backups);
      expect(remoteVerify.ok).toBe(true);
      expect(remoteVerify.integrityCheck).toBe("ok");
      expect(remoteVerify.foreignKeyErrors).toBe(0);
      expect(remoteVerify.parityMatch).toBe(true);
      expect(drive.summary().remoteBackups[0]?.lastRestoreOk).toBe(true);
    } finally {
      drive.stop();
      backups.close();
      durable.close();
    }
  }, 15_000);
});
