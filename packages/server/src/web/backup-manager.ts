/**
 * Phase 3.0 — Encrypted Offsite-Ready Backup Manager & Isolated Restore Verification.
 *
 * Uses zero external dependencies:
 * - SQLite `VACUUM INTO ?` for atomic, online, WAL-consistent DB snapshots
 * - Node `zlib` gzip compression + `crypto` AES-256-GCM authenticated encryption (scrypt key derivation)
 * - Isolated temp-directory restore verification (`PRAGMA integrity_check`, `PRAGMA foreign_key_check`,
 *   SHA-256 checksum & row-count parity verification) with guaranteed temp cleanup.
 * - Real disk/memory/event-loop telemetry via `fs.statfsSync` and `perf_hooks.monitorEventLoopDelay`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import type { DurableStore } from "./durable-store.js";

const MAGIC = Buffer.from("INSTBKP1", "ascii"); // 8-byte header
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;

export interface BackupManifest {
  formatVersion: 1;
  createdAt: string;
  schemaVersion: number;
  host: string;
  dbFilename: string;
  dbSha256: string;
  dbSizeBytes: number;
  tableCounts: Record<string, number>;
  auxiliaryFiles: Array<{ name: string; sha256: string; sizeBytes: number }>;
}

export interface BackupResult {
  ok: true;
  filename: string;
  path: string;
  encrypted: boolean;
  sizeBytes: number;
  createdAt: string;
  manifest: BackupManifest;
  durationMs: number;
  verification?: RestoreVerificationResult;
}

export interface RestoreVerificationResult {
  ok: boolean;
  integrityCheck: string;
  foreignKeyErrors: number;
  checksumMatch: boolean;
  parityMatch: boolean;
  tableCounts: Record<string, number>;
  expectedCounts: Record<string, number>;
  durationMs: number;
  error?: string;
}

export interface BackupInfo {
  filename: string;
  sizeBytes: number;
  createdAt: string;
  encrypted: boolean;
}

export interface DiskMetrics {
  path: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPct: number;
  pressure: "ok" | "warn" | "critical";
}

export interface SystemBaselineMetrics {
  disk: DiskMetrics | null;
  memoryRssMb: number;
  memoryHeapUsedMb: number;
  eventLoopLagP50Ms: number;
  eventLoopLagP95Ms: number;
  eventLoopLagMaxMs: number;
  fts5Supported: boolean;
}

function sha256Buf(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
}

function encryptBundle(plain: Buffer, passphrase: string): Buffer {
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, salt, iv, tag, enc]);
}

function decryptBundle(payload: Buffer, passphrase: string): Buffer {
  const minLen = MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN + 1;
  if (payload.length < minLen || !payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("Invalid backup header or corrupted file");
  }
  let offset = MAGIC.length;
  const salt = payload.subarray(offset, offset + SALT_LEN);
  offset += SALT_LEN;
  const iv = payload.subarray(offset, offset + IV_LEN);
  offset += IV_LEN;
  const tag = payload.subarray(offset, offset + TAG_LEN);
  offset += TAG_LEN;
  const ciphertext = payload.subarray(offset);
  const key = deriveKey(passphrase, salt);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function countAllTables(db: DatabaseSync): Record<string, number> {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name ASC",
    )
    .all() as Array<{ name: string }>;
  const counts: Record<string, number> = {};
  for (const t of tables) {
    if (!/^[a-zA-Z0-9_]+$/.test(t.name)) continue;
    try {
      const row = db.prepare(`SELECT COUNT(*) AS c FROM "${t.name}"`).get() as { c: number } | undefined;
      counts[t.name] = Number(row?.c ?? 0);
    } catch {
      /* ignore virtual/shadow tables */
    }
  }
  return counts;
}

export function readDiskMetrics(targetPath: string): DiskMetrics | null {
  try {
    const stat = fs.statfsSync(targetPath);
    const blockSize = Number(stat.bsize || 4096);
    const totalBytes = Number(stat.blocks) * blockSize;
    const freeBytes = Number(stat.bavail ?? stat.bfree) * blockSize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
    const pressure: DiskMetrics["pressure"] =
      usedPct >= 90 || freeBytes < 1024 * 1024 * 1024
        ? "critical"
        : usedPct >= 80 || freeBytes < 3 * 1024 * 1024 * 1024
          ? "warn"
          : "ok";
    return { path: targetPath, totalBytes, freeBytes, usedBytes, usedPct, pressure };
  } catch {
    return null;
  }
}

export class BackupManager {
  readonly backupDir: string;
  private lastVerifiedAt: string | null = null;
  private lastBackupFilename: string | null = null;
  private readonly loopMonitor = monitorEventLoopDelay({ resolution: 10 });

  constructor(
    private readonly durable: DurableStore,
    private readonly stateDir: string,
    private readonly options: {
      passphrase?: string;
      maxRetained?: number;
      auxiliaryFiles?: string[];
    } = {},
  ) {
    this.backupDir = path.join(stateDir, "backups");
    fs.mkdirSync(this.backupDir, { recursive: true });
    this.loopMonitor.enable();
  }

  private resolvePassphrase(override?: string): string {
    const pass =
      override?.trim() ||
      this.options.passphrase?.trim() ||
      process.env.INSTINCT_BACKUP_KEY?.trim() ||
      this.ensureLocalBackupKey();
    return pass;
  }

  private ensureLocalBackupKey(): string {
    const keyFile = path.join(this.stateDir, ".backup-key");
    if (fs.existsSync(keyFile)) {
      const existing = fs.readFileSync(keyFile, "utf8").trim();
      if (existing.length >= 16) return existing;
    }
    const generated = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(keyFile, generated, { mode: 0o600 });
    return generated;
  }

  /**
   * Creates an atomic, online SQLite snapshot via `VACUUM INTO ?`, bundles auxiliary JSON state,
   * compresses and encrypts with AES-256-GCM, and optionally runs immediate isolated restore verification.
   */
  createBackup(opts: { verify?: boolean; passphrase?: string; label?: string } = {}): BackupResult {
    const t0 = performance.now();
    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const safeLabel = opts.label ? `-${opts.label.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24)}` : "";
    const filename = `instinct-backup-${stamp}${safeLabel}.enc`;
    const destPath = path.join(this.backupDir, filename);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-bkp-"));

    try {
      // 1. Atomic online SQLite snapshot (WAL-safe, non-blocking for readers)
      const snapDbPath = path.join(tmpDir, "instinct-durable.db");
      this.durable.vacuumInto(snapDbPath);
      const dbBuf = fs.readFileSync(snapDbPath);
      const snapDb = new DatabaseSync(snapDbPath, { readOnly: true });
      let tableCounts: Record<string, number> = {};
      try {
        tableCounts = countAllTables(snapDb);
      } finally {
        snapDb.close();
      }

      // 2. Capture optional auxiliary state JSON files (non-destructive read)
      const auxNames = this.options.auxiliaryFiles ?? ["web-chat.json", "settings.json"];
      const auxPayloads: Record<string, string> = {};
      const auxMeta: BackupManifest["auxiliaryFiles"] = [];
      for (const name of auxNames) {
        const full = path.join(this.stateDir, name);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          const buf = fs.readFileSync(full);
          auxPayloads[name] = buf.toString("base64");
          auxMeta.push({ name, sha256: sha256Buf(buf), sizeBytes: buf.length });
        }
      }

      const manifest: BackupManifest = {
        formatVersion: 1,
        createdAt: now.toISOString(),
        schemaVersion: this.durable.health().schemaVersion,
        host: os.hostname(),
        dbFilename: "instinct-durable.db",
        dbSha256: sha256Buf(dbBuf),
        dbSizeBytes: dbBuf.length,
        tableCounts,
        auxiliaryFiles: auxMeta,
      };

      const rawBundle = Buffer.from(
        JSON.stringify({
          manifest,
          dbBase64: dbBuf.toString("base64"),
          auxPayloads,
        }),
        "utf8",
      );
      const compressed = zlib.gzipSync(rawBundle, { level: 6 });
      const encrypted = encryptBundle(compressed, this.resolvePassphrase(opts.passphrase));

      // Atomic write (.tmp -> rename)
      const tmpOut = `${destPath}.tmp`;
      fs.writeFileSync(tmpOut, encrypted, { mode: 0o600 });
      fs.renameSync(tmpOut, destPath);

      this.lastBackupFilename = filename;
      this.pruneOldBackups();

      const verification = opts.verify !== false ? this.verifyBackup(destPath, opts.passphrase) : undefined;
      if (verification?.ok) {
        this.lastVerifiedAt = new Date().toISOString();
      }

      return {
        ok: true,
        filename,
        path: destPath,
        encrypted: true,
        sizeBytes: encrypted.length,
        createdAt: now.toISOString(),
        manifest,
        durationMs: Math.round((performance.now() - t0) * 10) / 10,
        ...(verification ? { verification } : {}),
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /**
   * Decrypts and restores a backup into a completely isolated temp directory,
   * runs `PRAGMA integrity_check` + `PRAGMA foreign_key_check` + SHA-256 + row-count parity,
   * and cleans up the isolated temp directory automatically.
   */
  verifyBackup(backupPath: string, passphrase?: string): RestoreVerificationResult {
    const t0 = performance.now();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "instinct-restore-verify-"));
    try {
      const payload = fs.readFileSync(backupPath);
      const compressed = decryptBundle(payload, this.resolvePassphrase(passphrase));
      const jsonStr = zlib.gunzipSync(compressed).toString("utf8");
      const parsed = JSON.parse(jsonStr) as {
        manifest: BackupManifest;
        dbBase64: string;
        auxPayloads?: Record<string, string>;
      };

      const dbBuf = Buffer.from(parsed.dbBase64, "base64");
      const actualSha = sha256Buf(dbBuf);
      const checksumMatch = actualSha === parsed.manifest.dbSha256;

      const restoredDbPath = path.join(tmpDir, "restored.db");
      fs.writeFileSync(restoredDbPath, dbBuf);

      const db = new DatabaseSync(restoredDbPath, { readOnly: true });
      let integrityCheck = "error";
      let foreignKeyErrors = -1;
      let tableCounts: Record<string, number> = {};
      try {
        const ic = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined;
        integrityCheck = String(ic?.integrity_check ?? "unknown");
        const fkRows = db.prepare("PRAGMA foreign_key_check").all();
        foreignKeyErrors = fkRows.length;
        tableCounts = countAllTables(db);
      } finally {
        db.close();
      }

      const expectedCounts = parsed.manifest.tableCounts ?? {};
      let parityMatch = true;
      for (const [tbl, expected] of Object.entries(expectedCounts)) {
        if (tableCounts[tbl] !== expected) {
          parityMatch = false;
          break;
        }
      }

      const ok = checksumMatch && integrityCheck === "ok" && foreignKeyErrors === 0 && parityMatch;
      return {
        ok,
        integrityCheck,
        foreignKeyErrors,
        checksumMatch,
        parityMatch,
        tableCounts,
        expectedCounts,
        durationMs: Math.round((performance.now() - t0) * 10) / 10,
      };
    } catch (err) {
      return {
        ok: false,
        integrityCheck: "failed",
        foreignKeyErrors: -1,
        checksumMatch: false,
        parityMatch: false,
        tableCounts: {},
        expectedCounts: {},
        durationMs: Math.round((performance.now() - t0) * 10) / 10,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  listBackups(): BackupInfo[] {
    if (!fs.existsSync(this.backupDir)) return [];
    const entries = fs
      .readdirSync(this.backupDir)
      .filter((f) => f.endsWith(".enc") && !f.endsWith(".tmp"))
      .map((filename) => {
        const st = fs.statSync(path.join(this.backupDir, filename));
        return {
          filename,
          sizeBytes: st.size,
          createdAt: st.mtime.toISOString(),
          encrypted: true,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return entries;
  }

  resolveBackupPath(filename: string): string | null {
    if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..")) return null;
    if (!filename.endsWith(".enc")) return null;
    const full = path.join(this.backupDir, filename);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
    return full;
  }

  private pruneOldBackups(): void {
    const maxRetained = Math.max(3, this.options.maxRetained ?? 14);
    const list = this.listBackups();
    for (const old of list.slice(maxRetained)) {
      try {
        fs.unlinkSync(path.join(this.backupDir, old.filename));
      } catch {
        /* ignore */
      }
    }
  }

  baselineMetrics(): SystemBaselineMetrics {
    const mem = process.memoryUsage();
    const toMs = (ns: number) => Math.round((ns / 1e6) * 100) / 100;
    return {
      disk: readDiskMetrics(this.stateDir),
      memoryRssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
      memoryHeapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
      eventLoopLagP50Ms: toMs(this.loopMonitor.percentile(50) || 0),
      eventLoopLagP95Ms: toMs(this.loopMonitor.percentile(95) || 0),
      eventLoopLagMaxMs: toMs(this.loopMonitor.max || 0),
      fts5Supported: this.durable.isFts5Supported(),
    };
  }

  status(): {
    backupDir: string;
    backupCount: number;
    lastBackupFilename: string | null;
    lastVerifiedAt: string | null;
  } {
    const list = this.listBackups();
    return {
      backupDir: this.backupDir,
      backupCount: list.length,
      lastBackupFilename: this.lastBackupFilename ?? list[0]?.filename ?? null,
      lastVerifiedAt: this.lastVerifiedAt,
    };
  }

  close(): void {
    try {
      this.loopMonitor.disable();
    } catch {
      /* ignore */
    }
  }
}
