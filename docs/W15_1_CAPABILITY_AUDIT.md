# Instinct W15.1A — Actual Execution Capability & VPS Audit Report

**Audit Date:** 2026-12-30  
**Target Environment:** Production VPS (`https://instinct.drvotech.com`, commit `77ec4df`)  
**Policy Objective:** Enable isolated `subscription_only` mode (`0$` additional spend, zero external inference API keys, zero silent API fallback) while preserving existing authorized infrastructure (Google Drive 5TB OAuth, isolated Docker topology, existing modes).

---

## 1. Existing VPS & Deployment Topology Audit

Inspected `deploy/compose.yml`, `deploy/Dockerfile.agent`, `desktop/start.sh`, `DRVO-Agent-Control`, and live telemetry (`GET /api/workforce/workers?fresh=1` & `GET /api/workforce/metrics`):

| Component | Current Live Configuration / Measurement |
|---|---|
| **VPS Free / Used RAM** | `37.5%` used · **`10,329 MB` free** (~16 GB total RAM) |
| **SQLite WAL DB** | `4.89 MB` (`4,897,504` bytes) persisted in `/var/lib/new-instinct/data` |
| **Google Drive Asset Vault** | `READY` (`12.18 GB / 5.00 TB` OAuth connected) |
| **`agent` container** | `node:22-slim`, non-root `10001:10001`, `cap_drop: [ALL]`, `mem_limit: 1g`, `pids_limit: 200`, mounts `/data` & `/data/workspace` only |
| **`desktop` container** | `Xvnc :1` (`1280x800`, VncAuth) + `openbox` + `desktopd.py` (`:5911`) + persistent Chromium (`/home/desk/chrome`, CDP `:9222`), `seccomp-chromium.json`, `mem_limit: 3g`, `cpus: 2` |
| **`egress` container** | Read-only proxy (`256m` RAM, `pids_limit: 100`) mediating `inner` -> internet |
| **`phone` container** | Tailscale Android bridge (`768m` RAM, `pids_limit: 300`) |
| **DRVO-Agent-Control Reuse** | Audited `backend/src/cli-jobs.ts`, `claude.ts`, `opencode.ts`, `kilo.ts`: durable JSON job files, isolated git worktrees, stdin prompt piping, streaming JSONL parsers, rate-limit regexes, session persistence (`--session`/`--resume`) |
| **Current Layer 1 CLIs in `agent`** | All 7 probed live: `NOT_INSTALLED` inside `agent` (intentional — keep `agent` lean; deploy CLIs in isolated `worker-cli` container!) |

---

## 2. Official 10-Integration Capability Matrix

> **Strict 8-State Readiness Model:**  
> `NOT_INSTALLED` | `INSTALLED` | `NEEDS_LOGIN` | `AUTHENTICATED` | `EXECUTION_VERIFIED` | `RATE_LIMITED` | `UNAVAILABLE` | `UNSUPPORTED`  
> A worker is **ONLY** marked `EXECUTION_VERIFIED` after a real, non-mocked task execution succeeds with verifiable output. Binary detection alone yields `INSTALLED` or `NEEDS_LOGIN`, never `EXECUTION_VERIFIED`.

| # | Integration | Official Execution Method | Linux & Headless | Official Auth (Subscription-Safe) | Personal Sub Compatible | Unattended Eligible | Structured Output | Tool Capabilities | Session Persistence | Est. RAM | Additional Spend | Actual Limitations & Official Docs |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | **OpenAI Codex CLI** (`@openai/codex`) | `codex exec --json --output-schema <file> --skip-git-repo-check` | ✅ Native Linux & Headless | `codex login --device-auth` (ChatGPT Plus/Pro/Team device code flow) | ✅ Yes | ✅ Yes (after 1-time device login) | ✅ `--output-schema` (strict JSON Schema) + `--json` (JSONL events) | File R/W, shell, git, tests inside isolated dir | ✅ `~/.codex/auth.json` + `codex exec resume <id>` | ~150–300 MB | \$0 (uses existing ChatGPT sub) | Subject to ChatGPT subscription usage caps; requires one-time device-code auth on persistent volume. Docs: OpenAI Codex CLI (`codex login --device-auth`, `codex exec`). |
| 2 | **Antigravity CLI** (`agy`) | `agy -p "<prompt>"` (headless print mode) | ✅ Native Linux & Headless (no GUI required!) | Remote SSH auto-URL OAuth fallback (with `GEMINI_FORCE_FILE_STORAGE=true` or `dbus-launch`) or GCP ADC | ✅ Yes | ✅ Yes (after 1-time remote OAuth) | ✅ Prompt-constrained JSON / Markdown | Full agentic code, files, search, MCP, skills | ✅ `~/.gemini/antigravity-cli/settings.json` | ~200–400 MB | \$0 (existing Google/AGY account) | Headless Linux without keyring hangs unless `GEMINI_FORCE_FILE_STORAGE=true` or `dbus-launch` is set. Docs: `https://antigravity.google/docs/cli/reference.md`. |
| 3 | **Claude Code CLI** (`@anthropic-ai/claude-code`) | `claude -p --output-format stream-json --verbose --permission-mode dontAsk` | ✅ Native Linux & Headless | `claude auth login` (Claude Pro/Max/Team OAuth) + `claude auth status` | ✅ Yes | ✅ Yes (after 1-time login) | ✅ `--output-format json` / `stream-json` | Full codebase edit, bash, tests, MCP | ✅ `~/.claude/` + `--resume <uuid>` | ~200–350 MB | \$0 (uses existing Claude sub) | Subscription rate limits apply (`rate_limit_event` detected); initial OAuth needs URL copy/browser callback. Docs: `https://docs.anthropic.com/en/docs/claude-code`. |
| 4 | **OpenCode CLI** (`opencode-ai`) | `opencode run --standalone --format json --model <id>` | ✅ Native Linux & Headless | `opencode auth login` (supports free built-in models like `opencode/deepseek-v4.1-flash-free` or connected subs) | ✅ Yes | ✅ Yes | ✅ `--format json` (NDJSON) | Code edit, bash, file tools | ✅ `~/.local/share/opencode/auth.json` + `--session <id>` | ~150–250 MB | \$0 (free models / existing sub) | Free tier models may rate-limit; `--standalone` required in containers. Reuses `DRVO-Agent-Control/backend/src/opencode.ts`. |
| 5 | **Kilo CLI** (`@kilocode/cli`) | `kilo run --format json --model <id>` | ✅ Native Linux & Headless | `kilo auth` / `~/.config/kilo/config.json` (free models like `kilo/upstage/solar-mini-4-5-free`) | ✅ Yes | ✅ Yes | ✅ `--format json` | Code edit, bash, file tools | ✅ `~/.config/kilo/config.json` + `--session <id>` | ~150–250 MB | \$0 (free models) | Reuses `DRVO-Agent-Control/backend/src/kilo.ts`; free models subject to upstream availability. |
| 6 | **Freebuff CLI** (`freebuff`) | `freebuff` (interactive TUI primary) | ⚠️ Linux yes; headless non-interactive limited | Ad/token-funded built-in flow (no API key) | ✅ Free tier | ⚠️ Limited (interactive TUI focus) | ❌ No official `--output-schema` / JSONL documented | Terminal coding assistant | ⚠️ Local CLI state | ~150 MB | \$0 | Not yet adapted in `DRVO-Agent-Control`; treat as experimental secondary worker until non-interactive flag verified. |
| 7 | **Gemini CLI** (`@google/gemini-cli`) | `gemini -p "<prompt>" --output-format json` | ✅ Native Linux & Headless | Google Account OAuth (`gemini` + SSH `-L` port forward or noVNC browser) + `GEMINI_FORCE_FILE_STORAGE=true` | ✅ Yes (Google personal free/Pro tier) | ✅ Yes (after OAuth cached) | ✅ `--output-format json` | File R/W, shell, search, MCP | ✅ `~/.gemini/` | ~150–300 MB | \$0 (Google account quota) | Requires `GEMINI_FORCE_FILE_STORAGE=true` on headless Linux to avoid `libsecret` hang. |
| 8 | **Muse AI (Authorized Browser)** | Existing `desktop` container (`Xvnc :1` + Chromium CDP + `noVNC`) | ✅ Linux via existing `desktop` container | Owner interactive login via `noVNC` (`#browser`), persistent `/home/desk/chrome` | ✅ Yes | ⚠️ Semi-unattended (human takeover if CAPTCHA/re-auth) | ❌ Visual/DOM observation | Image/video generation via web UI | ✅ Persistent Chrome profile (`profile_muse_1..3`) | Shared inside 3 GB `desktop` | \$0 | No official API; strict single-profile locking; NEVER rotate accounts to bypass quotas. |
| 9 | **ElevenLabs Web Interface** | Authorized browser in `desktop` container (no paid API key in `subscription_only`) | ✅ Linux via existing `desktop` container | Owner interactive login via `noVNC` | ✅ Yes (free/existing web sub) | ⚠️ Semi-unattended | ❌ Web UI download | Voiceover generation & audio download | ✅ Persistent Chrome profile | Shared inside 3 GB `desktop` | \$0 (API disabled in `subscription_only`) | Paid API (`ELEVENLABS_API_KEY`) strictly blocked in `subscription_only` mode; without signed-in browser session, honestly reports `NEEDS_LOGIN` / `BLOCKED`. |
| 10 | **Local Inference (`ollama`)** | `ollama run <model>` / `http://127.0.0.1:11434` | ✅ Native Linux & Headless | None (fully local) | ✅ 100% local | ✅ Yes | ✅ JSON mode | Triage, classification, lightweight summaries | Local model weights | ~2–4 GB (3B model) | \$0 | **Not installed yet** per Resource Limits ("Do not install large local AI models yet"); CPU-only VPS inference is slower than subscription CLIs. |

---

## 3. Isolated Container Architecture Decision (W15.1B)

Per the architectural requirement *"Avoid installing all tools inside the main Instinct application Docker image. Prefer isolated versioned worker runtime images"*:
- **`deploy/Dockerfile.agent`** remains lean (`node:22-slim`, `1g` RAM).
- **`deploy/Dockerfile.worker-cli`** builds a dedicated, hardened `new-instinct-worker-cli` container:
  - Dedicated non-root user `worker` (`10001:10001`), `cap_drop: [ALL]`, `no-new-privileges:true`.
  - Pre-installs `@openai/codex`, `@anthropic-ai/claude-code`, `opencode-ai`, `@kilocode/cli`, `@google/gemini-cli` (and supports mounting `agy` binary when present).
  - Mounts ONLY `/var/lib/new-instinct/cli-auth:/home/worker` (persistent official logins) and `/var/lib/new-instinct/workspace:/data/workspace` (isolated per-task working directories).
  - NEVER mounts `/` or `/var/run/docker.sock` or `agent.env` API secrets.
  - Exposes an authenticated internal-only HTTP bridge (`cli-worker-daemon`) on the isolated Docker `inner` network (`http://worker-cli:5931`), enforced by `CLI_WORKER_TOKEN`.
