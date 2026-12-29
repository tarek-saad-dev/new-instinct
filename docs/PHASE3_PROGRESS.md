# Instinct Phase 3 — Cumulative Execution & Performance Report

This report tracks all Phase 3 milestones, architecture invariants, real benchmark numbers, and deployment verification for `new-instinct`.

---

## Roadmap Status

| Phase | Scope | PR | Status | Live Verified |
|---|---|---|---|---|
| **3.0** | Data Safety, Zero-Pruning, SQLite WAL Source of Truth, Encrypted Backup + Isolated Restore Verification, Baseline Telemetry | PR #32 (`26de6a5`) | 🟢 Merged | ✅ Live (`schemaVersion=2`, `fts5=true`, `integrity=ok`) |
| **3.1** | Projects + Multi-Chat + Project State Foundation + My Projects Dashboard | PR #33 (`2adca40`) | 🟢 Merged | ✅ Live (`المشاريع` + `.proj-bar` + `57` msgs migrated) |
| **3.2A** | Local Asset Vault + `BlobStorageBackend` + Storage Policies + Auto-Ingestion + Versioning + 8 Scoped Tools + Telemetry | PR #34 (`ecd9689`) | 🟢 Merged | ✅ Live (`GET /api/storage/stats` 200) |
| **3.3** | Project Context Engine + Memory Inheritance (`Personal → Business → Project → Task`) + Atomic Continue Engine | PR #35 (`5c5b337`) | 🟢 Merged | ✅ Live (`5c5b337`) |
| **3.2B** | Google Drive 5TB Multi-Account Adapter + Resumable Uploads + Smart Cache + Two-Way Changes + Library/Storage/Backup UI | PR #36 (`f1fb992`), PR #38 (`7319f6e`) | 🟢 Merged | ✅ Live (`4/4` real files synced to 5TB Drive) |
| **3.2C** | Streaming Binary Upload (`O(1)` RAM), Bounded-Chunk Drive Sync, Cold Range Proxy, Auto-Offload, Offsite Drive Backup + Remote Restore Verify | PR #39 | 🟢 Implemented & Tested | Pending deploy |

---

## Phase 3.0 — Data Safety & Performance Foundation (PR #32)

### Delivered
- Removed destructive `MAX_KEPT = 200` task deletion (`durable.deleteTask(id)`) in `packages/server/src/web/tasks.ts`.
- Added soft-archival (`archived_at` column via safe v1 → v2 migration, `POST /api/tasks/:id/archive|restore`) and indexed SQLite pagination (`GET /api/tasks?limit=50&offset=0&businessId=...&projectId=...&status=...`).
- Retired full-array synchronous `tasks.json` dual-write when `DurableStore` is active; one-time idempotent migration (`tasks_json_migrated_v1`) prevents deleted tasks from resurrecting.
- Built `packages/server/src/web/backup-manager.ts`: online WAL-safe `VACUUM INTO ?` snapshot + gzip + AES-256-GCM authenticated encryption + automated isolated temp-dir restore verification (`PRAGMA integrity_check`, `PRAGMA foreign_key_check`, SHA-256 & row-count parity) + encrypted download endpoint (`GET /api/durable/backups/:filename`).
- Enriched `GET /api/durable/health` with `fts5Supported` (`true` on Node 22.23.2), real `fs.statfsSync` disk metrics, RSS/heap memory, and `monitorEventLoopDelay` P50/P95/Max.

### Verified Benchmarks (1,050 Tasks — Automated Test Suite)
| Metric | Before (Legacy `tasks.json` + `MAX_KEPT=200`) | After (Phase 3.0 SQLite WAL) | Result |
|---|---:|---:|---|
| Tasks retained without data loss | Capped at `200` (destructive delete) | **Unlimited (`1,050+` verified)** | 🟢 Zero data loss |
| Task write latency (P50 / P95) | O(N) full JSON rewrite per save | **0.16ms–0.31ms / 0.31ms–0.66ms** | 🟢 Sub-ms |
| Paginated read latency (50 rows, P50 / P95) | Full in-memory array scan | **0.49ms–0.55ms / 0.66ms–0.93ms** | 🟢 Sub-ms |
| Encrypted backup + isolated restore verify | Unavailable | **~309ms** (`integrity_check=ok`, `fk=0`, exact parity) | 🟢 Verified |
| SQLite FTS5 support (Node 22 built-in) | Unverified | **Supported (`true`)** | 🟢 Ready |

---

## Phase 3.1 — Projects, Multi-Chat & Project State Foundation (PR #33)

### Delivered
- `packages/server/src/web/projects.ts` (`ProjectStore` inside existing `DurableStore` SQLite WAL):
  - `businesses` (Personal + company scopes with `default_backend_id` for Multi-Backend readiness).
  - `projects` with structured state (`goal`, `stage`, `status`, `status_summary`, `latest_result`, `blockers`, `next_actions`, `approved_decisions`, `rejected_approaches`, `default_backend_id`, optimistic `revision` locking).
  - `conversations` & `conversation_messages`: multiple independent chats per project, migrating legacy `web-chat.json` once with zero history loss.
  - `project_events` & `project_read_cursors`: append-only event stream powering «إيه الجديد النهارده؟».
- Upgraded `WebChat` (`packages/server/src/web/chat.ts`) for non-cancelling project/conversation switching (per-conversation in-flight tracking; replies always land in their originating chat).
- Added responsive Arabic RTL **My Projects Dashboard** (`المشاريع`) and **Project/Chat Switcher Bar** in `packages/server/web/app.js` & `style.css`.

---

## Phase 3.2A — Local Asset Vault, Auto-Ingestion, Versioning & Telemetry (PR #34)

### Delivered
- `packages/server/src/web/asset-vault.ts`:
  - Multi-backend `BlobStorageBackend` interface + `LocalFsBackend` stored privately in `<state>/vault/blobs` (completely outside `/data/workspace`).
  - Tenant-scoped SHA-256 content-addressed deduplication, atomic `.tmp → fsync → rename`, interrupted-write `.tmp` recovery on boot, and `DISK_PRESSURE_LIMIT` disk-full safety guard.
  - Immutable `asset_revisions` with separate `head_revision_id` vs `approved_revision_id`, plus Business Shared Library (`scope = 'business_shared'`).
  - Storage Policies (`user_asset`, `deliverable`, `working`, `agent_screenshot`, `temp`, `cache`, `backup`) — safe cleanup NEVER deletes `user_asset`, `deliverable`, or pinned assets.
  - Isolated per-run staging directories (`<state>/staging/<runId>` with `.run-manifest.json`) for concurrent browser downloads (skips `.crdownload`/`.part`/`.tmp`/0-byte files).
  - HTTP `Range` streaming (`GET /api/assets/:id/content?approved=true`), Storage Telemetry (`GET /api/storage/stats`), and 8 scoped agent tools (`asset_save/get/search/list/approve/versions/restore/attach`).
- **Acceptance Test Passed:** CUT Advanced Cut V1 approved → V2 unapproved → rename & move → full restart → new chat → request approved version → exact original V1 SHA-256 checksum verified, with cross-business access denied!

---

## Phase 3.3 — Project Context Engine, Memory Inheritance & Atomic Continue Engine (PR #35)

### Delivered
- `packages/server/src/web/project-context.ts` (`ProjectContextEngine`):
  - Strict Memory Inheritance (`Personal → Business → Project`) with higher-specificity overrides and zero cross-business leakage (`CUT` vs `Elegant Home` verified).
  - Dynamic compact Project Context builder (`< 50ms` from SQLite, never dumps full project history).
  - Deterministic System-0 Project Commands:
    - `«إيه الجديد النهارده؟»` / `«إحنا وصلنا لفين؟»` (from `project_events` + `read_cursor` + active tasks)
    - `«كمّل»` / `«نفذ اللي بعده»` (atomic single-execution lock via `ResourceLeaseManager` + in-process mutex — verified simultaneous calls from two clients execute **EXACTLY ONCE**)
    - `«هات آخر نسخة معتمدة»` (returns approved revisions + SHA-256 + download URLs)
    - `«اشتغل بنفس الستايل السابق»` (loads approved brand decisions + inherited style memory + approved assets)
- Full test suite: **29/29 passed across 7 test files in 4.85s**.
