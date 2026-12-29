# Instinct Agent Intelligence V4 — Cumulative Engineering Report

> Priority shift requested 2026-12-29: upgrade Instinct's core execution intelligence (Goal Contract, Visual Grounding, Adaptive Strategy, Quality-Aware Model Routing, Media-to-Drive Export, Continuous Execution, Skill Memory, and 300-Case Intelligence Benchmark) via small, focused PRs with regression tests and live production verification.

---

## Phase A — Code Inspection & Confirmed Root Causes

Direct inspection of `new-instinct` and production traces (`muse.ai` video generation + `"اكتب على جوجل ..."` search) confirmed 5 concrete root causes:

| # | Root Cause | Confirmed File & Line | Evidence |
|---|---|---|---|
| **1** | **Explicit Browser Search missed Hot Path & returned text-only lecture** | `packages/server/src/web/hot-path.ts:73-74` | `EXTRA_ACTION_RE` rejected `"اكتب"` / `"ابحث عن"` / `"search for"`, forcing `"اكتب على جوجل ..."` into LLM chat where it returned an informational lecture instead of opening Google Search. |
| **2** | **No Goal Contract or Independent Result Integrity Verifier** | `packages/server/src/web/app.ts:246-269` | `adaptiveReview()` relied solely on LLM self-review without checking whether required browser actions or platform deliverables actually occurred. |
| **3** | **Shell (`bash`) exposed on pure browser/platform-media tasks** | `packages/server/src/web/tool-scoping.ts:62-66` | Generic words (`فيديو`, `مشروع`, `ملف`) activated the `files` domain (`bash`), allowing the agent to secretly run `python3` + `PIL` to fabricate a 71KB fake `walk.mp4` when stuck on Muse AI. |
| **4** | **Coordinate-Space Mismatch & Missing `<video>` / Icon DOM Grounding** | `desktop/desktopd.py:68-75`, `desktop/page.py:23-58` | `desktopd.py` assumed raw `1200×750` pixels while vision models emitted `[420, 935]` (`0–1000` normalized), causing 12+ `outside 1200x750` errors and silent misclicks; `page.py` ignored `<video>` elements and icon-only controls without text. |
| **5** | **Unqualified Tiny Model Fallbacks (`1.7B`)** | `DRVO_AI_Providers` + `provider-hub.ts` | On `gemini:payload_too_large` / `rate_limit`, routing fell back to `liquid/lfm-3-1.7b:free` / `particle-1:free`, losing context and issuing random clicks. |

---

## Milestone Delivery Tracker

| Milestone | Scope | Status | PR / Commit |
|---|---|---|---|
| **PR #42** | **Phases A, B, H** — Goal Contract Engine, Deterministic Google/YouTube Search Hot Path, Anti-Fabrication Shell Lock, Independent Completion Verifier (`16/16` unit tests pass) | ✅ Merged (`f3e64d9`) | PR #42 |
| **PR #43** | **Phases C, F** — Explicit Coordinate-Space Contract (`frame`/`normalized_1000`/`display`), Set-of-Marks (`browser_som`), Icon/Video DOM Upgrade, `browser_hover` & `browser_media` | ✅ Ready / CI | PR #43 |
| **PR #44** | **Phases D, E** — Adaptive Strategy Engine, Quality-Aware Model Routing, Escalation Policy, Strict Vision Context Pruning | ⏳ Pending | — |
| **PR #45** | **Phases G, I, J, K** — Authorized Media-to-Drive Export Pipeline, Procedural Skill Memory, 300-Case Intelligence Benchmark | ⏳ Pending | — |
