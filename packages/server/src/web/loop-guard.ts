/**
 * Repetition & No-Progress Guard for Instinct Agent Loops.
 *
 * Prevents costly duplicate actions (such as re-opening an already-loaded URL
 * or double-submitting a paid image/video generation prompt) and detects
 * consecutive no-progress steps by comparing normalized page fingerprints.
 */
import type { LatencyProfiler } from "./profiler.js";

interface ActionRecord {
  tool: string;
  sig: string;
  url?: string;
  fillText?: string;
  pageHash: string;
  at: number;
}

interface ConvLoopState {
  history: ActionRecord[];
  lastUrl?: string;
  lastPageHash?: string;
  repeatedCount: number;
  noProgressStreak: number;
}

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

function quickHash(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim().slice(0, 1200);
  let h = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${clean.length}:${(h >>> 0).toString(16)}`;
}

export class LoopGuard {
  private readonly state = new Map<string, ConvLoopState>();

  constructor(private readonly profiler?: LatencyProfiler) {}

  reset(key: string): void {
    this.state.delete(key);
  }

  repeatedCount(key: string): number {
    return this.state.get(key)?.repeatedCount ?? 0;
  }

  /**
   * Inspects every completed tool step and returns an actionable guard hint
   * when duplicate navigation, duplicate form submission, or no-progress loops occur.
   */
  inspectAfterTool(
    key: string,
    tool: string,
    args: unknown,
    isError: boolean,
    content: unknown,
  ): string | undefined {
    const conv: ConvLoopState = this.state.get(key) ?? {
      history: [],
      repeatedCount: 0,
      noProgressStreak: 0,
    };
    this.state.set(key, conv);
    if (this.state.size > 100) this.state.delete(this.state.keys().next().value!);

    const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const parts = Array.isArray(content) ? (content as Array<Record<string, any>>) : [];
    const text = parts
      .filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    const pageUrl = extractUrlFromText(text);
    const pageHash = quickHash(text);

    const reqUrl = tool === "browser_open" ? normalizeUrl(a.url) : undefined;
    const fillText = tool === "browser_fill" && typeof a.text === "string" ? a.text.trim().slice(0, 200) : undefined;
    const sig = `${tool}:${reqUrl ?? fillText ?? JSON.stringify(a).slice(0, 120)}`;

    const recentWindow = conv.history.slice(-6);
    const warnings: string[] = [];

    // 1. Duplicate browser_open to the exact same URL we were already on
    if (tool === "browser_open" && reqUrl && !isError) {
      const alreadyOpened = recentWindow.some((r) => r.tool === "browser_open" && r.url === reqUrl);
      if (alreadyOpened || (conv.lastUrl && conv.lastUrl === reqUrl)) {
        conv.repeatedCount += 1;
        warnings.push(
          `[LoopGuard] You already opened ${reqUrl} and are already on this page. Do NOT re-open it or restart the workflow; read/act on the current page or wait for pending output.`,
        );
      }
    }

    // 2. Duplicate browser_fill with the exact same prompt text (prevents double-submitting paid generation!)
    if (tool === "browser_fill" && fillText && fillText.length >= 6) {
      const alreadyFilled = recentWindow.some((r) => r.tool === "browser_fill" && r.fillText === fillText);
      if (alreadyFilled) {
        conv.repeatedCount += 1;
        warnings.push(
          `[LoopGuard] You already entered/submitted this exact text ("${fillText.slice(0, 60)}"). Do NOT submit it again (avoid duplicate generation); check the existing result or wait.`,
        );
      }
    }

    // 3. No-progress detection across consecutive non-wait browser actions
    const isWait = tool === "computer" && a.action === "wait";
    if (!isWait && text.length > 40 && conv.lastPageHash && conv.lastPageHash === pageHash) {
      conv.noProgressStreak += 1;
      if (conv.noProgressStreak >= 2) {
        conv.repeatedCount += 1;
        warnings.push(
          `[LoopGuard] Page state has not changed across ${conv.noProgressStreak} consecutive actions. Try a different control, click an explicit Send/Submit button, or conclude with the verified page state.`,
        );
      }
    } else if (!isWait) {
      conv.noProgressStreak = 0;
    }

    conv.history.push({
      tool,
      sig,
      ...(reqUrl ? { url: reqUrl } : {}),
      ...(fillText ? { fillText } : {}),
      pageHash,
      at: Date.now(),
    });
    if (conv.history.length > 20) conv.history = conv.history.slice(-20);
    if (pageUrl) conv.lastUrl = pageUrl;
    if (text.length > 40) conv.lastPageHash = pageHash;

    if (warnings.length > 0) {
      this.profiler?.record({
        stage: "verify",
        ms: 0,
        label: `loop-guard:${tool}`,
        ok: false,
        meta: { repeatedCount: conv.repeatedCount, noProgressStreak: conv.noProgressStreak },
      });
      return warnings.join("\n");
    }
    return undefined;
  }
}
