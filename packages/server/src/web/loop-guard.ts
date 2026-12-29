/**
 * Repetition, Visual-Stagnation & Runaway-Turn Circuit Breaker for Instinct Agent Loops.
 *
 * Defends against ALL classes of agent loops:
 *  1. Duplicate `browser_open` to the same normalized URL & duplicate `browser_fill` submissions.
 *  2. Volatile metadata stripping (`timing_ms`, etc.) so `computer` JSON responses never fake progress.
 *  3. Visual screenshot fingerprinting (`image.data` FNV-1a sampled hash) so identical screens across
 *     `computer` actions (`left_click`, `scroll`, `wait`, `key`, `screenshot`) are detected immediately.
 *  4. Wait-polling loops (`wait` repeated without screen progress), same-spot pixel clicks (±24px),
 *     blind pixel-only streaks without DOM reads, and oscillating `A -> B -> A -> B` action cycles.
 *  5. Per-turn tool-call and wall-clock budgets with a 2-stage defense:
 *     - Stage 1 (Soft Hint via `afterTool`): actionable pivot advice.
 *     - Stage 2 (HARD Circuit Breaker via `checkBeforeTool` / `beforeToolCall`): blocks the looping
 *       tool so the model MUST pivot (e.g., `browser_read` / new URL) or report clearly to the owner.
 *     - Stage 3 (Emergency Abort): if a broken model ignores HARD BLOCKs 3 times in a row, aborts the turn.
 */
import type { LatencyProfiler } from "./profiler.js";

export interface TurnBudgetOptions {
  level?: "L0" | "L1" | "L2" | "L3";
  kind?: "chat" | "task";
  softToolCalls?: number;
  maxToolCalls?: number;
  softWallMs?: number;
  maxWallMs?: number;
}

export interface LoopGuardOptions {
  now?: () => number;
  onHardAbort?: (key: string, reason: string) => void;
}

interface ActionRecord {
  tool: string;
  actionKind: string;
  sig: string;
  url?: string;
  fillText?: string;
  coord?: [number, number];
  pageHash: string;
  imageHash?: string;
  at: number;
}

interface ConvLoopState {
  history: ActionRecord[];
  lastUrl?: string;
  lastPageHash?: string;
  lastImageHash?: string;
  repeatedCount: number;
  noProgressStreak: number;
  visualStagnationStreak: number;
  waitStreak: number;
  pixelOnlyStreak: number;
  sameSpotClickStreak: number;
  turnToolCalls: number;
  turnStartedAt: number;
  pausedWaitMs: number;
  pausedAt?: number;
  softToolCalls: number;
  maxToolCalls: number;
  softWallMs: number;
  maxWallMs: number;
  turnWarnedSoft: boolean;
  computerBlockedReason?: string;
  waitBlockedReason?: string;
  browserBlockedSig?: string;
  takeoverFailedCount: number;
  takeoverBlockedReason?: string;
  hardStopReason?: string;
  blockedStreak: number;
}

const NEVER_BLOCK_TOOLS = new Set(["task_finish", "ask_owner"]);
const PIXEL_TOOLS = new Set(["computer", "computer_batch"]);
const DOM_TOOLS = new Set(["browser_open", "browser_read", "browser_click", "browser_fill", "browser_dialog", "browser_key"]);

function normalizeUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw.trim() : `https://${raw.trim()}`);
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}${u.search}`.toLowerCase();
  } catch {
    return raw.trim().toLowerCase();
  }
}

function extractUrlFromText(text: string): string | undefined {
  const m = /Address:\s*(https?:\/\/\S+)/i.exec(text);
  return m?.[1] ? normalizeUrl(m[1]) : undefined;
}

/** Strips volatile per-call fields (e.g. timing_ms) so metadata JSON never fakes page progress. */
export function stripVolatileMetadata(text: string): string {
  return text
    .replace(/"(?:timing_ms|elapsed_ms|duration_ms|timestamp|ts)"\s*:\s*\d+/gi, '"timing_ms":0')
    .replace(/\s+/g, " ")
    .trim();
}

function quickHash(text: string): string {
  const clean = stripVolatileMetadata(text).slice(0, 1200);
  let h = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${clean.length}:${(h >>> 0).toString(16)}`;
}

/**
 * Fast, deterministic screenshot fingerprint across evenly-spaced slices of base64 image data.
 * Detects identical or unchanged frames in <0.1ms with zero external image decoding dependencies.
 */
export function fingerprintImage(base64: string): string {
  const len = base64.length;
  if (len === 0) return "0:0";
  const samples = 48;
  const sliceLen = 32;
  let h = 2166136261;
  if (len <= samples * sliceLen) {
    for (let i = 0; i < len; i++) {
      h ^= base64.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  } else {
    const step = Math.floor((len - sliceLen) / (samples - 1));
    for (let s = 0; s < samples; s++) {
      const start = s * step;
      const end = Math.min(len, start + sliceLen);
      for (let i = start; i < end; i++) {
        h ^= base64.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
    }
  }
  // Bucket length to nearest 64 chars to be mildly resilient while distinguishing real visual updates
  const bucket = Math.round(len / 64) * 64;
  return `img:${bucket}:${(h >>> 0).toString(16)}`;
}

function extractCoord(args: Record<string, unknown>): [number, number] | undefined {
  const c = args.coordinate;
  if (Array.isArray(c) && c.length === 2 && typeof c[0] === "number" && typeof c[1] === "number") {
    return [c[0], c[1]];
  }
  return undefined;
}

function nearCoord(a?: [number, number], b?: [number, number], tolerancePx = 24): boolean {
  if (!a || !b) return false;
  return Math.abs(a[0] - b[0]) <= tolerancePx && Math.abs(a[1] - b[1]) <= tolerancePx;
}

function defaultBudgets(opts: TurnBudgetOptions = {}): {
  softToolCalls: number;
  maxToolCalls: number;
  softWallMs: number;
  maxWallMs: number;
} {
  const isDeep = opts.kind === "task" || opts.level === "L3";
  return {
    softToolCalls: opts.softToolCalls ?? (isDeep ? 36 : 26),
    maxToolCalls: opts.maxToolCalls ?? (isDeep ? 52 : 38),
    softWallMs: opts.softWallMs ?? (isDeep ? 420_000 : 180_000),
    maxWallMs: opts.maxWallMs ?? (isDeep ? 540_000 : 300_000),
  };
}

function isPureScreenshotMetadata(text: string): boolean {
  const t = text.trim();
  return t.startsWith("{") && t.endsWith("}") && /"format"\s*:\s*"(jpeg|png)"/i.test(t) && t.length < 220;
}

export class LoopGuard {
  private readonly state = new Map<string, ConvLoopState>();
  private readonly now: () => number;
  private readonly onHardAbort?: (key: string, reason: string) => void;

  constructor(
    private readonly profiler?: LatencyProfiler,
    opts: LoopGuardOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.onHardAbort = opts.onHardAbort;
  }

  private ensure(key: string): ConvLoopState {
    let conv = this.state.get(key);
    if (!conv) {
      const b = defaultBudgets();
      conv = {
        history: [],
        repeatedCount: 0,
        noProgressStreak: 0,
        visualStagnationStreak: 0,
        waitStreak: 0,
        pixelOnlyStreak: 0,
        sameSpotClickStreak: 0,
        turnToolCalls: 0,
        turnStartedAt: this.now(),
        pausedWaitMs: 0,
        ...b,
        turnWarnedSoft: false,
        takeoverFailedCount: 0,
        blockedStreak: 0,
      };
      this.state.set(key, conv);
      if (this.state.size > 100) this.state.delete(this.state.keys().next().value!);
    }
    return conv;
  }

  /** Resets all loop state for a conversation (used on chat reset / tests). */
  reset(key: string): void {
    this.state.delete(key);
  }

  /**
   * Starts a fresh turn budget for a new owner message or task turn while keeping lastUrl awareness.
   */
  beginTurn(key: string, opts: TurnBudgetOptions = {}): void {
    const prev = this.state.get(key);
    const b = defaultBudgets(opts);
    this.state.set(key, {
      history: [],
      ...(prev?.lastUrl ? { lastUrl: prev.lastUrl } : {}),
      repeatedCount: 0,
      noProgressStreak: 0,
      visualStagnationStreak: 0,
      waitStreak: 0,
      pixelOnlyStreak: 0,
      sameSpotClickStreak: 0,
      turnToolCalls: 0,
      turnStartedAt: this.now(),
      pausedWaitMs: 0,
      ...b,
      turnWarnedSoft: false,
      takeoverFailedCount: 0,
      blockedStreak: 0,
    });
    if (this.state.size > 100) this.state.delete(this.state.keys().next().value!);
  }

  /** Clears visual/action stagnation streaks after a human takeover returns a fresh screen. */
  resetStreaks(key: string): void {
    const conv = this.state.get(key);
    if (!conv) return;
    conv.noProgressStreak = 0;
    conv.visualStagnationStreak = 0;
    conv.waitStreak = 0;
    conv.pixelOnlyStreak = 0;
    conv.sameSpotClickStreak = 0;
    conv.computerBlockedReason = undefined;
    conv.waitBlockedReason = undefined;
    conv.browserBlockedSig = undefined;
    conv.takeoverBlockedReason = undefined;
    conv.takeoverFailedCount = 0;
    conv.blockedStreak = 0;
    conv.lastImageHash = undefined;
    conv.lastPageHash = undefined;
  }

  repeatedCount(key: string): number {
    return this.state.get(key)?.repeatedCount ?? 0;
  }

  /** Pauses the wall-clock budget while legitimately waiting for owner input or OTP delivery. */
  pauseTimer(key: string): void {
    const conv = this.state.get(key);
    if (!conv || conv.pausedAt !== undefined) return;
    conv.pausedAt = this.now();
  }

  /** Resumes the wall-clock budget after a legitimate wait ends. */
  resumeTimer(key: string): void {
    const conv = this.state.get(key);
    if (!conv || conv.pausedAt === undefined) return;
    conv.pausedWaitMs += Math.max(0, this.now() - conv.pausedAt);
    conv.pausedAt = undefined;
  }

  private effectiveElapsedMs(conv: ConvLoopState): number {
    const livePause = conv.pausedAt !== undefined ? Math.max(0, this.now() - conv.pausedAt) : 0;
    return Math.max(0, this.now() - conv.turnStartedAt - conv.pausedWaitMs - livePause);
  }

  /**
   * True when the turn has hit (or is 1 call away from) its hard safety cap.
   * Callers (like Brain post-review) MUST accept the agent's wrap-up reply instead of forcing another loop!
   */
  isBudgetExhausted(key: string): boolean {
    const conv = this.state.get(key);
    if (!conv) return false;
    if (conv.hardStopReason) return true;
    if (conv.turnToolCalls >= conv.maxToolCalls - 1) return true;
    return this.effectiveElapsedMs(conv) >= conv.maxWallMs;
  }

  /**
   * HARD Circuit Breaker called inside `beforeToolCall` (via `refuseTool`).
   * Returns a block reason string when a runaway loop or turn budget cap is tripped; undefined otherwise.
   */
  checkBeforeTool(key: string, tool: string, args?: unknown): string | undefined {
    if (NEVER_BLOCK_TOOLS.has(tool)) return undefined;
    const conv = this.state.get(key);
    if (!conv) return undefined;

    const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const elapsedMs = this.effectiveElapsedMs(conv);

    // 1. Hard turn budget (tool-call cap or wall-clock cap) -> force immediate wrap-up!
    if (conv.turnToolCalls >= conv.maxToolCalls || elapsedMs >= conv.maxWallMs) {
      const reason =
        conv.hardStopReason ??
        (conv.turnToolCalls >= conv.maxToolCalls
          ? `[LoopGuard HARD STOP] Turn reached the safety limit of ${conv.maxToolCalls} tool calls. STOP calling tools right now and reply to the owner summarizing what succeeded, what got stuck, and the clearest next step.`
          : `[LoopGuard HARD STOP] Turn reached the safety time limit (${Math.round(elapsedMs / 1000)}s). STOP calling tools right now and reply to the owner with the current status and next option.`);
      conv.hardStopReason = reason;
      return this.registerBlock(key, conv, tool, reason);
    }

    // 2. Hard block on repeated pc_takeover / request_takeover spam after owner declined/failed
    if ((tool === "pc_takeover" || tool === "request_takeover") && conv.takeoverBlockedReason) {
      return this.registerBlock(key, conv, tool, conv.takeoverBlockedReason);
    }

    // 3. Hard block on repeated `computer(wait)` polling with no progress
    if (tool === "computer" && a.action === "wait" && conv.waitBlockedReason) {
      return this.registerBlock(key, conv, tool, conv.waitBlockedReason);
    }

    // 3. Hard block on `computer` / `computer_batch` when stuck in visual stagnation / pixel loop
    if (PIXEL_TOOLS.has(tool) && conv.computerBlockedReason) {
      return this.registerBlock(key, conv, tool, conv.computerBlockedReason);
    }

    // 4. Hard block on repeating the exact same stalled DOM browser tool
    if (DOM_TOOLS.has(tool) && tool !== "browser_open" && conv.browserBlockedSig) {
      const sig = `${tool}:${JSON.stringify(a).slice(0, 120)}`;
      if (sig === conv.browserBlockedSig) {
        return this.registerBlock(
          key,
          conv,
          tool,
          `[LoopGuard HARD STOP] "${tool}" produced no page change across ${conv.noProgressStreak} consecutive attempts. Do NOT repeat it; try a different element/URL or explain the blocker to the owner.`,
        );
      }
    }

    // Any allowed tool call resets consecutive blocked-attempt counter
    conv.blockedStreak = 0;
    if (tool === "mailbox_wait_otp") this.pauseTimer(key);
    return undefined;
  }

  private registerBlock(key: string, conv: ConvLoopState, tool: string, reason: string): string {
    conv.blockedStreak += 1;
    conv.repeatedCount += 1;
    this.profiler?.record({
      stage: "verify",
      ms: 0,
      label: `loop-guard-block:${tool}`,
      ok: false,
      meta: {
        repeatedCount: conv.repeatedCount,
        blockedStreak: conv.blockedStreak,
        visualStagnationStreak: conv.visualStagnationStreak,
        turnToolCalls: conv.turnToolCalls,
      },
    });
    if (conv.blockedStreak >= 3 && this.onHardAbort) {
      this.onHardAbort(key, reason);
    }
    return reason;
  }

  /**
   * Inspects every completed tool step and returns an actionable guard hint when duplicate
   * navigation, duplicate form submission, visual stagnation, wait polling, or turn limits occur.
   */
  inspectAfterTool(
    key: string,
    tool: string,
    args: unknown,
    isError: boolean,
    content: unknown,
  ): string | undefined {
    if (tool === "mailbox_wait_otp") this.resumeTimer(key);
    const conv = this.ensure(key);
    conv.turnToolCalls += 1;
    conv.blockedStreak = 0;

    const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const parts = Array.isArray(content) ? (content as Array<Record<string, any>>) : [];
    const text = parts
      .filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    const imgBlock = parts.find((c) => c?.type === "image" && typeof c.data === "string" && c.data.length > 0);
    const imageHash = imgBlock ? fingerprintImage(imgBlock.data as string) : undefined;

    const pageUrl = extractUrlFromText(text);
    const hasMeaningfulDomText = text.length > 40 && !isPureScreenshotMetadata(text);
    const pageHash = hasMeaningfulDomText ? quickHash(text) : "";

    const reqUrl = tool === "browser_open" ? normalizeUrl(a.url) : undefined;
    const fillText = tool === "browser_fill" && typeof a.text === "string" ? a.text.trim().slice(0, 200) : undefined;
    const actionName = tool === "computer" && typeof a.action === "string" ? a.action : "";
    const actionKind = actionName ? `${tool}:${actionName}` : tool;
    const coord = tool === "computer" ? extractCoord(a) : undefined;
    const sig = `${tool}:${reqUrl ?? fillText ?? JSON.stringify(a).slice(0, 120)}`;

    const recentWindow = conv.history.slice(-8);
    const warnings: string[] = [];

    const urlChanged = Boolean(pageUrl && conv.lastUrl && pageUrl !== conv.lastUrl);
    const imageChanged = Boolean(imageHash && conv.lastImageHash && imageHash !== conv.lastImageHash);
    const imageUnchanged = Boolean(imageHash && conv.lastImageHash && imageHash === conv.lastImageHash);
    const domChanged = Boolean(hasMeaningfulDomText && conv.lastPageHash && pageHash !== conv.lastPageHash);
    const domUnchanged = Boolean(hasMeaningfulDomText && conv.lastPageHash && pageHash === conv.lastPageHash);

    // Clear pixel/browser blocks immediately when the model genuinely pivots (e.g. browser_open new URL or browser_read)
    if ((tool === "browser_open" && (!reqUrl || reqUrl !== conv.lastUrl)) || tool === "browser_read" || urlChanged) {
      conv.computerBlockedReason = undefined;
      conv.waitBlockedReason = undefined;
      conv.browserBlockedSig = undefined;
      conv.pixelOnlyStreak = 0;
      conv.visualStagnationStreak = 0;
      conv.waitStreak = 0;
      conv.sameSpotClickStreak = 0;
    }

    // 0. Takeover anti-spam: stop dumping routine UI work onto the owner after a takeover failed/was declined
    if (tool === "pc_takeover" || tool === "request_takeover") {
      const rejected = isError || /could not do this step|owner_active/i.test(text);
      if (rejected) {
        conv.takeoverFailedCount += 1;
        conv.repeatedCount += 1;
        const hint =
          tool === "pc_takeover"
            ? `[LoopGuard] pc_takeover failed or was declined by the owner. Do NOT call pc_takeover again! Use the \`pc\` tool (\`open_app\`, \`screenshot\`, \`click\`, \`type\`, \`key\`) to complete the UI steps yourself, or check another surface (server browser / apps).`
            : `[LoopGuard] request_takeover failed or was declined by the owner. Do NOT call request_takeover again; complete the steps autonomously or pivot to another surface/tool.`;
        if (conv.takeoverFailedCount >= 1) {
          conv.takeoverBlockedReason = `[LoopGuard HARD STOP] ${tool} already failed or was declined in this turn. Complete the task yourself using \`pc\` (\`open_app\` / \`screenshot\` / \`click\` / \`type\` / \`key\`) or \`browser_*\` tools instead of asking the owner to do it.`;
        }
        warnings.push(hint);
      }
    }

    // 1. Duplicate browser_open to the exact same URL we were already on
    if (tool === "browser_open" && reqUrl && !isError) {
      const alreadyOpened = recentWindow.slice(-6).some((r) => r.tool === "browser_open" && r.url === reqUrl);
      if (alreadyOpened || (conv.lastUrl && conv.lastUrl === reqUrl)) {
        conv.repeatedCount += 1;
        warnings.push(
          `[LoopGuard] You already opened ${reqUrl} and are already on this page. Do NOT re-open it or restart the workflow; read/act on the current page or wait for pending output.`,
        );
      }
    }

    // 2. Duplicate browser_fill with the exact same prompt text (prevents double-submitting paid generation!)
    if (tool === "browser_fill" && fillText && fillText.length >= 6) {
      const alreadyFilled = recentWindow.slice(-6).some((r) => r.tool === "browser_fill" && r.fillText === fillText);
      if (alreadyFilled) {
        conv.repeatedCount += 1;
        warnings.push(
          `[LoopGuard] You already entered/submitted this exact text ("${fillText.slice(0, 60)}"). Do NOT submit it again (avoid duplicate generation); check the existing result or wait.`,
        );
      }
    }

    // 3. DOM No-Progress detection across consecutive non-wait browser actions
    const isWait = tool === "computer" && actionName === "wait";
    if (!isWait && hasMeaningfulDomText && domUnchanged) {
      conv.noProgressStreak += 1;
      if (conv.noProgressStreak >= 2) {
        conv.repeatedCount += 1;
        warnings.push(
          `[LoopGuard] Page state has not changed across ${conv.noProgressStreak} consecutive actions. Try a different control, click an explicit Send/Submit button, or conclude with the verified page state.`,
        );
      }
      if (conv.noProgressStreak >= 5 && DOM_TOOLS.has(tool) && tool !== "browser_open") {
        conv.browserBlockedSig = sig;
      }
    } else if (!isWait && domChanged) {
      conv.noProgressStreak = 0;
      conv.browserBlockedSig = undefined;
    }

    // 4. Visual Screenshot Stagnation (catches blind `computer` click/scroll/wait/key loops!)
    if (PIXEL_TOOLS.has(tool)) {
      conv.pixelOnlyStreak += 1;

      if (imageUnchanged && !urlChanged && !domChanged) {
        conv.visualStagnationStreak += 1;
        if (conv.visualStagnationStreak === 2 || conv.visualStagnationStreak === 3) {
          conv.repeatedCount += 1;
          warnings.push(
            `[LoopGuard] The screen has NOT visually changed across ${conv.visualStagnationStreak} consecutive computer actions (${actionKind}). STOP blind clicking/scrolling/waiting. Switch to DOM controls (browser_read + browser_click/browser_fill), try a different site/approach, or explain the blocker to the owner.`,
          );
        } else if (conv.visualStagnationStreak >= 4) {
          conv.repeatedCount += 1;
          conv.computerBlockedReason =
            `[LoopGuard HARD STOP] Screen remained visually unchanged across ${conv.visualStagnationStreak} consecutive computer actions. Pixel actions are paused so you don't spin in a loop — use browser_read / browser_open (a different URL) or reply to the owner with what happened.`;
          warnings.push(conv.computerBlockedReason);
        }
      } else if (imageChanged || urlChanged || domChanged) {
        conv.visualStagnationStreak = 0;
        conv.waitStreak = 0;
        conv.sameSpotClickStreak = 0;
        conv.waitBlockedReason = undefined;
      }

      // 5. Wait-polling guard (stops infinite wait loops on slow GPU / video queues!)
      if (isWait) {
        conv.waitStreak += 1;
        if (conv.waitStreak === 3) {
          conv.repeatedCount += 1;
          warnings.push(
            `[LoopGuard] You called wait ${conv.waitStreak} times without screen progress. Do NOT poll a slow queue/generator indefinitely — check with browser_read, try a faster alternative, or inform the owner that it is queued/stuck.`,
          );
        } else if (conv.waitStreak >= 4) {
          conv.repeatedCount += 1;
          conv.waitBlockedReason =
            `[LoopGuard HARD STOP] Too many wait calls (${conv.waitStreak}) with no progress. Stop waiting and either switch approach/site or tell the owner the current status.`;
          warnings.push(conv.waitBlockedReason);
        }
      }

      // 6. Same-spot pixel click guard (clicking within ±24px repeatedly without screen progress)
      if (coord && /click/i.test(actionName)) {
        const hitSameSpot = recentWindow.some((r) => r.tool === "computer" && nearCoord(r.coord, coord));
        if (hitSameSpot && !imageChanged && !urlChanged) {
          conv.sameSpotClickStreak += 1;
          if (conv.sameSpotClickStreak === 1) {
            conv.repeatedCount += 1;
            warnings.push(
              `[LoopGuard] You clicked nearly the exact same spot [${coord[0]}, ${coord[1]}] again without the screen changing. Use browser_read + browser_click instead of guessing pixels, or conclude.`,
            );
          } else if (conv.sameSpotClickStreak >= 2) {
            conv.repeatedCount += 1;
            conv.computerBlockedReason =
              `[LoopGuard HARD STOP] Repeated dead clicks near [${coord[0]}, ${coord[1]}] produced no visual change. Use browser_read/browser_open or explain the blocker to the owner.`;
            warnings.push(conv.computerBlockedReason);
          }
        }
      }

      // 7. Blind pixel-only streak guard (e.g. 12+ computer actions without ever checking DOM or changing URL)
      if (conv.pixelOnlyStreak === 8) {
        conv.repeatedCount += 1;
        warnings.push(
          `[LoopGuard] You ran ${conv.pixelOnlyStreak} consecutive pixel-level computer actions without reading the page DOM or navigating. Prefer browser_read + browser_click/browser_fill, or wrap up if this site is unresponsive.`,
        );
      } else if (conv.pixelOnlyStreak >= 12) {
        conv.repeatedCount += 1;
        conv.computerBlockedReason =
          `[LoopGuard HARD STOP] ${conv.pixelOnlyStreak} consecutive pixel-level computer actions without a DOM read or URL change. Switch to browser_read / browser_open or summarize what is blocking the site for the owner.`;
        warnings.push(conv.computerBlockedReason);
      }

      // 8. Oscillating A -> B -> A -> B pixel action cycle detector
      const recentKinds = [...recentWindow.slice(-5).map((r) => r.actionKind), actionKind];
      if (recentKinds.length >= 6) {
        const [a0, b0, a1, b1, a2, b2] = recentKinds.slice(-6);
        const isCycle = Boolean(a0 && b0 && a0 === a1 && a1 === a2 && b0 === b1 && b1 === b2 && a0 !== b0 && a0.startsWith("computer:") && b0.startsWith("computer:"));
        if (isCycle && !urlChanged) {
          conv.repeatedCount += 1;
          conv.computerBlockedReason =
            `[LoopGuard HARD STOP] Detected repeating action cycle (${a0} ↔ ${b0}) with no URL progress. Stop repeating pixel actions; use browser_read / a different site or report the status to the owner.`;
          warnings.push(conv.computerBlockedReason);
        }
      }
    } else if (DOM_TOOLS.has(tool)) {
      conv.pixelOnlyStreak = 0;
    }

    // 9. Per-turn tool-call & wall-clock soft nudge (and preemptive hard-stop notice)
    const elapsedMs = this.now() - conv.turnStartedAt;
    if (!conv.turnWarnedSoft && (conv.turnToolCalls >= conv.softToolCalls || elapsedMs >= conv.softWallMs)) {
      conv.turnWarnedSoft = true;
      warnings.push(
        `[LoopGuard Budget] You have used ${conv.turnToolCalls}/${conv.maxToolCalls} tool calls (${Math.round(elapsedMs / 1000)}s). Wrap up within the next few steps and give the owner a clear summary of results or blockers.`,
      );
    } else if (conv.turnToolCalls >= conv.maxToolCalls || elapsedMs >= conv.maxWallMs) {
      conv.hardStopReason =
        `[LoopGuard HARD STOP] Safety limit reached (${conv.turnToolCalls} tool calls, ${Math.round(elapsedMs / 1000)}s). Do NOT call more tools — reply to the owner right now with what you completed, what got stuck, and the clearest next option.`;
      warnings.push(conv.hardStopReason);
    }

    conv.history.push({
      tool,
      actionKind,
      sig,
      ...(reqUrl ? { url: reqUrl } : {}),
      ...(fillText ? { fillText } : {}),
      ...(coord ? { coord } : {}),
      pageHash,
      ...(imageHash ? { imageHash } : {}),
      at: this.now(),
    });
    if (conv.history.length > 24) conv.history = conv.history.slice(-24);
    if (pageUrl) conv.lastUrl = pageUrl;
    if (hasMeaningfulDomText) conv.lastPageHash = pageHash;
    if (imageHash) conv.lastImageHash = imageHash;

    if (warnings.length > 0) {
      this.profiler?.record({
        stage: "verify",
        ms: 0,
        label: `loop-guard:${tool}`,
        ok: false,
        meta: {
          repeatedCount: conv.repeatedCount,
          noProgressStreak: conv.noProgressStreak,
          visualStagnationStreak: conv.visualStagnationStreak,
          waitStreak: conv.waitStreak,
          pixelOnlyStreak: conv.pixelOnlyStreak,
          turnToolCalls: conv.turnToolCalls,
        },
      });
      return warnings.join("\n");
    }
    return undefined;
  }
}
