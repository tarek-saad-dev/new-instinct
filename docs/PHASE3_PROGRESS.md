# Instinct Phase 3 — Cumulative Execution & Performance Report

This report tracks all Phase 3 milestones, architecture invariants, real benchmark numbers, and deployment verification for `new-instinct`.

---

## Roadmap Status

| Phase | Scope | PR / Commit | Status | Live Verified |
|---|---|---|---|---|
| **3.0** | Data Safety, Zero-Pruning, SQLite WAL Source of Truth, Encrypted Backup + Isolated Restore Verification, Baseline Telemetry | PR #32 (`26de6a5`) | 🟢 Merged | Deploying |
| **3.1** | Projects + Multi-Chat + Project State Foundation + My Projects Dashboard | PR #33 | 🟢 Implemented & In CI | Pending merge |
| **3.2A** | Local Asset Vault + `BlobStorageBackend` + Storage Policies + Auto-Ingestion + Versioning + Telemetry | `feat/phase3-2a-asset-vault` | 🟢 Implemented & Tested | Pending PR |
| **3.3** | Project Context Engine + Memory Inheritance (`Personal → Business → Project → Task`) + Continue Engine | — | 🟡 Next | — |
| **3.2B** | Google Drive Multi-Account Adapter + Background Sync + Offsite Encrypted Backup | — | ⚪ Queued (on Drive account readiness) | — |

---

## Phase 3.0 — Data Safety & Performance Foundation

### What Was Implemented
1. **Eliminated Destructive Task Pruning (`MAX_KEPT = 200`):**
   - Removed automatic `durable.deleteTask(id)` truncation in `packages/server/src/web/tasks.ts` (which previously cascaded into `task_checkpoints` via `ON DELETE CASCADE`).
   - Added non-destructive soft-archival (`archived_at` column via safe `PRAGMA table_info` + `ALTER TABLE` v1 → v2 migration, plus `POST /api/tasks/:id/archive` & `POST /api/tasks/:id/restore`).
   - Added indexed SQLite pagination (`GET /api/tasks?limit=50&offset=0&businessId=...&status=...&includeArchived=false`) and capped dashboard snapshot task payload to the latest `100` active/recent tasks (`tasksTotal` included).
2. **SQLite WAL as Single Source of Truth (Zero Full-Array JSON Rewrites):**
   - Retired synchronous full-array `tasks.json` dual-write when `DurableStore` is active (eliminating O(N) `JSON.stringify` + `writeFileSync` stalls on every heartbeat).
   - Enforced one-time idempotent migration (`schema_meta['tasks_json_migrated_v1']`) so legacy `tasks.json` cannot resurrect deleted/archived tasks after migration, while preserving `tasks.json.bak-pre2b` for rollback.
3. **Encrypted Offsite-Ready Backup & Isolated Restore Verification (`packages/server/src/web/backup-manager.ts`):**
   - Online, WAL-safe atomic SQLite snapshot via `VACUUM INTO ?` (zero DB lock for readers).
   - Gzip compression + AES-256-GCM authenticated encryption (`scrypt` key derivation, zero external dependencies).
   - Automated isolated temp-directory restore verification (`PRAGMA integrity_check`, `PRAGMA foreign_key_check`, SHA-256 checksum match, and exact row-count parity across all tables) with guaranteed temp cleanup.
   - Endpoints: `POST /api/durable/backup`, `GET /api/durable/backups`, `GET /api/durable/backups/:filename` (encrypted download for offsite storage), `POST /api/durable/backups/:filename/verify`, `GET /api/durable/integrity`.
4. **Baseline & Runtime Telemetry:**
   - Enriched `GET /api/durable/health` with `fts5Supported` (verified `true` on Node 22.23.2), `archivedTaskCount`, real disk metrics (`fs.statfsSync` total/free/used/pressure), RSS/heap memory, and event-loop lag (`P50/P95/Max` via `monitorEventLoopDelay`).

### Verified Benchmarks (1,050 Tasks — Automated Test Suite)
| Metric | Before (Legacy `tasks.json` + `MAX_KEPT=200`) | After (Phase 3.0 SQLite WAL) | Result |
|---|---:|---:|---|
| Tasks retained without data loss | Capped at `200` (destructive delete) | **Unlimited (`1,050+` verified)** | 🟢 Zero data loss |
| Task write latency (P50 / P95) | O(N) full JSON rewrite per save | **0.161ms / 0.311ms** | 🟢 Sub-ms |
| Paginated read latency (50 rows, P50 / P95) | Full array in-memory scan | **0.502ms / 0.662ms** | 🟢 Sub-ms |
| Encrypted backup + isolated restore verify | Not available | **~305ms** (`integrity_check=ok`, `fk=0`, exact parity) | 🟢 Verified |
| SQLite FTS5 support (Node 22 built-in) | Unverified | **Supported (`true`)** | 🟢 Ready |
