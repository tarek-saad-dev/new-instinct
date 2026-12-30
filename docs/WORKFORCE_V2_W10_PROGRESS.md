# Instinct AI Workforce V2 — Real Multi-Agent AI Company (W10–W15)

## 1. W10 Gap Analysis — What Previously Used Templates vs. Real AI

An audit of the W0–W9 codebase (`9b96448`) identified the exact locations where organizational scaffolding fell back to deterministic templates or shallow heuristics:

| File & Function | Previous Behavior (W0–W9) | Classification | Replacement Plan |
|---|---|---|---|
| `workforce-orchestrator.ts::decomposeOwnerObjective()` | Hardcoded regexes for 6 campaign keywords (`wantsCompetitors`, `wantsAdIdeas`, `wantsReels`, `wantsDesign`, `wantsVoiceover`, `wantsPublishingPlan`) + 1 engineering regex + 2-task generic fallback. | `TEMPLATE_OUTPUT` / `DETERMINISTIC_EXECUTION` | **W11 (`workforce-planner.ts`)**: General-purpose AI Executive DAG Planner using `deep` thinking tier + full org roster + strict DAG/cycle/permission validation. |
| `workforce-orchestrator.ts::invokeWorker()` | Default fallback wrote a static markdown summary + hardcoded `"ADVANCED CUT"` SVG stub whenever `deps.executeWorker` was omitted. | `TEMPLATE_OUTPUT` | **W10 (`workforce-agent-runner.ts`)**: Real autonomous, tool-using employee loop with 3 thinking tiers (`fast`/`smart`/`deep`), scoped memory, upstream asset reading, live `web_search`/`fetch_url`/`asset_save`/`memory_*`/`check_connector` tools, and hard call/time budgets. |
| `workforce-orchestrator.ts::invokeReview()` | Shallow check (`assetIds.length > 0 && summary.length >= 10`) without reading saved file contents or performing AI verification. | `DETERMINISTIC_EXECUTION` | **W10/W14**: Reads actual saved file contents from `AssetVault` + deterministic integrity checks + independent AI Quality Controller review. |
| `app.ts` (`new WorkforceOrchestrator(...)`) | Instantiated orchestrator **without** `executeWorker`, `executePlan`, or `executeReview`, causing live production runs to hit the template defaults. | Wiring gap | **Gate 1 (`app.ts`)**: Wire live `ProviderHub` / `streamFn` / `AssetVault` / `ScopedMemoryStore` / `CapabilityRouter` into `WorkforceOrchestrator`. |
| `ai_delegated_tasks` & `ai_workforce_runs` | No persisted provenance fields (`execution_classification`, `execution_layer`, `provider_used`, `model_used`, `model_calls`, `tool_calls`, `tool_evidence_json`, `review_status`). | Observability gap | **Gate 1**: Additive WAL-safe schema columns + provenance exposed in API & UI. |
| `workforce-comms.ts` | Backend messaging & channels existed, but employees had no callable collaboration tools (`employee_ask`, `employee_reply`, etc.). | Missing tool layer | **Gate 3 (W13)**: Callable collaboration tools with `max_hops = 3` and asset/task references. |
| `capability-router.ts` | Classified `antigravity`/`freebuff` as `UNSUPPORTED` before auditing `DRVO-Agent-Control` and without live CLI probes. | Premature status | **Gate 2 (W12)**: Audit `DRVO-Agent-Control`, implement 3-layer VPS worker manager (Headless CLIs, Shared Browser Pool, On-Demand Virtual Desktop), and probe live readiness honestly. |

---

## 2. Phased Delivery Gates

- **Gate 1 (PR #48 — MERGED `3b93436`):** W10 Real Employee Intelligence Engine + W11 Dynamic Executive DAG Planner + Additive Provenance Schema + Live Wiring in `app.ts`.
- **Gate 2 (PR #49 — MERGED `672e402`):** `DRVO-Agent-Control` Audit + W12 3-Layer VPS Zero-API Worker Architecture + Live Capability Probing (`vps-worker-manager.ts`).
- **Gate 3 (PR #50 — In Progress):** W13 Callable Collaboration Tools (`workforce-collab-tools.ts`, `max_hops=3`) + W14 Independent AI Quality Controller (`workforce-qa-reviewer.ts`) + W15 Real-Time Employee SSE, Direct Employee AI Chat, Provenance Badges & 3-Layer VPS Worker / noVNC Takeover UI.

---

## 2.1 DRVO-Agent-Control Audit Findings (W12)

Audited `tarek-saad-dev/DRVO-Agent-Control` directly via GitHub API:
- **Reusable Native CLI Adapters Found:**
  - `backend/src/claude.ts`: `claude -p --output-format stream-json --verbose --model <model> --permission-mode bypassPermissions [--resume <id>]` (uses Claude Pro/Max subscription login; zero stored credentials).
  - `backend/src/opencode.ts`: `opencode run --format json --model opencode/deepseek-v4.1-flash-free [--session <id>]`.
  - `backend/src/kilo.ts`: `kilo run --format json --model kilo/upstage/solar-mini-4-5-free [--session <id>]`.
  - `backend/src/cli-jobs.ts`: shared durable CLI job lifecycle, JSON event streaming, isolated git worktrees, rate-limit detection.
- **Not Yet Implemented in `DRVO-Agent-Control`:** `freebuff`, `antigravity`, `codex`, `gemini` CLI adapters — classified honestly as `NEEDS_CONFIGURATION` (NOT prematurely `UNSUPPORTED`) with exact installation/Layer-3 requirements documented.
- **Implemented in `packages/server/src/web/vps-worker-manager.ts`:**
  - Layer 1: Live CLI binary probing (`claude`, `opencode`, `kilo`, `gemini`, `codex`, `freebuff`, `ollama`).
  - Layer 2: Persistent shared browser profile pool (`profile_chatgpt`, `profile_claude`, `profile_gemini`, `profile_muse_1..3`) with per-profile locks & least-used Round-Robin Muse scheduling.
  - Layer 3: On-demand Virtual Desktop lifecycle with strict RAM guard (`>= 1536 MB` free) and 15m idle auto-shutdown.

---

## 3. Anti-Simulation & Provenance Contract

Every delegated task and executive plan records explicit provenance:
- `executionClassification`: `REAL_AI_EXECUTION | DETERMINISTIC_EXECUTION | TEMPLATE_OUTPUT | MOCK_TEST | BLOCKED | HUMAN_INPUT_REQUIRED`
- `executionLayer`: e.g. `drvo_providers_api`, `vps_cli`, `vps_browser_profile`, `virtual_desktop`, `deterministic_fallback`
- `providerUsed`, `modelUsed`, `thinkingTier`
- `modelCalls`, `toolCalls`, `toolEvidence` (structured log of each tool invocation & result summary)
- `outputAssetIds`, `reviewStatus`, `activeMs`

No template or deterministic fallback is ever mislabeled as `REAL_AI_EXECUTION`.
