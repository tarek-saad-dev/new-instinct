/**
 * Phase 1 Timing Profiler & Latency Budget Tracker for Instinct.
 *
 * Records per-phase latency (observe, stateValidation, routing, fastModel, visionModel,
 * deepModel, localExec, verify, hotPath) against explicit Latency Budgets and computes
 * rolling P50 / P95 / Avg / Max / Breach Rate statistics without external dependencies.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { StateDir } from "@open-instinct/core";

export type ProfileStage =
  | "ack"
  | "observe"
  | "stateValidation"
  | "routing"
  | "fastModel"
  | "visionModel"
  | "deepModel"
  | "localExec"
  | "verify"
  | "hotPath";

/** Agreed Latency Budget ceilings (ms) per execution stage. */
export const LATENCY_BUDGET_MS: Record<ProfileStage, number> = {
  ack: 100,
  observe: 50,
  stateValidation: 20,
  routing: 15,
  fastModel: 1000,
  visionModel: 2000,
  deepModel: 10000,
  localExec: 150,
  verify: 500,
  hotPath: 150,
};

export interface ProfileEvent {
  at: string;
  stage: ProfileStage;
  ms: number;
  ttftMs?: number;
  budgetMs: number;
  exceeded: boolean;
  label?: string;
  ok: boolean;
  meta?: Record<string, string | number | boolean>;
}

export interface StageSummary {
  count: number;
  okCount: number;
  breachCount: number;
  breachPct: number;
  budgetMs: number;
  minMs: number | null;
  p50Ms: number | null;
  avgMs: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  p50TtftMs: number | null;
}

const FILE = "profiler.json";
const MAX_EVENTS = 500;

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))]!;
}

export class LatencyProfiler {
  private events: ProfileEvent[];
  private dirty = 0;

  constructor(private readonly state?: StateDir) {
    this.events = state ? state.readJson<ProfileEvent[]>(FILE, []).slice(-MAX_EVENTS) : [];
  }

  record(input: {
    stage: ProfileStage;
    ms: number;
    ttftMs?: number;
    label?: string;
    ok?: boolean;
    meta?: Record<string, string | number | boolean>;
  }): ProfileEvent {
    const budgetMs = LATENCY_BUDGET_MS[input.stage];
    const ms = Math.max(0, Math.round(input.ms));
    const event: ProfileEvent = {
      at: new Date().toISOString(),
      stage: input.stage,
      ms,
      ...(input.ttftMs !== undefined ? { ttftMs: Math.max(0, Math.round(input.ttftMs)) } : {}),
      budgetMs,
      exceeded: ms > budgetMs,
      ...(input.label ? { label: input.label.slice(0, 80) } : {}),
      ok: input.ok !== false,
      ...(input.meta ? { meta: input.meta } : {}),
    };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      this.events = this.events.slice(-MAX_EVENTS);
    }
    this.dirty += 1;
    if (this.state && this.dirty >= 5) {
      this.flush();
    }
    return event;
  }

  /** Measures an async stage and records its latency against the Latency Budget. */
  async measure<T>(
    stage: ProfileStage,
    label: string,
    fn: () => Promise<T>,
    meta?: Record<string, string | number | boolean>,
  ): Promise<T> {
    const t0 = performance.now();
    try {
      const out = await fn();
      this.record({ stage, ms: performance.now() - t0, label, ok: true, ...(meta ? { meta } : {}) });
      return out;
    } catch (err) {
      this.record({ stage, ms: performance.now() - t0, label, ok: false, ...(meta ? { meta } : {}) });
      throw err;
    }
  }

  /** Wraps a Pi StreamFn to automatically profile LLM TTFT and total turn latency. */
  wrapStreamFn(inner: StreamFn): StreamFn {
    return (async (model, context, options) => {
      const t0 = performance.now();
      const hasImage = Array.isArray(context?.messages)
        ? context.messages.some(
            (m: any) => Array.isArray(m?.content) && m.content.some((c: any) => c?.type === "image"),
          )
        : false;
      const isDeep = /plan|deepseek|claude|qwen|pro/i.test(String(model?.id ?? ""));
      const stage: ProfileStage = hasImage ? "visionModel" : isDeep ? "deepModel" : "fastModel";

      const stream = await inner(model, context, options);
      let ttftMs: number | undefined;
      let recordedEvent: ProfileEvent | undefined;

      // Capture TTFT non-intrusively when the consumer iterates stream chunks.
      const origIter = (stream as any)?.[Symbol.asyncIterator];
      if (typeof origIter === "function") {
        (stream as any)[Symbol.asyncIterator] = () => {
          const innerIter = origIter.call(stream);
          return {
            async next() {
              const step = await innerIter.next();
              if (!step.done && ttftMs === undefined) {
                const evType = String((step.value as any)?.type ?? "");
                if (evType === "text_delta" || evType === "toolcall_delta" || evType === "thinking_delta" || evType === "done") {
                  ttftMs = performance.now() - t0;
                  if (recordedEvent && recordedEvent.ttftMs === undefined) {
                    recordedEvent.ttftMs = Math.max(0, Math.round(ttftMs));
                  }
                }
              }
              return step;
            },
            return: innerIter.return ? () => innerIter.return!() : undefined,
            throw: innerIter.throw ? (e: unknown) => innerIter.throw!(e) : undefined,
            [Symbol.asyncIterator]() {
              return this;
            },
          };
        };
      }

      void stream.result().then(
        (msg) => {
          recordedEvent = this.record({
            stage,
            ms: performance.now() - t0,
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            label: `${model?.provider ?? "unknown"}/${model?.id ?? "unknown"}`,
            ok: msg.stopReason !== "error" && msg.stopReason !== "aborted",
            meta: { hasImage, stopReason: String(msg.stopReason ?? "stop") },
          });
        },
        () => {
          recordedEvent = this.record({
            stage,
            ms: performance.now() - t0,
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            label: `${model?.provider ?? "unknown"}/${model?.id ?? "unknown"}`,
            ok: false,
            meta: { hasImage },
          });
        },
      );
      return stream;
    }) as StreamFn;
  }

  flush(): void {
    if (!this.state) return;
    this.state.writeJson(FILE, this.events);
    this.dirty = 0;
  }

  reset(): void {
    this.events = [];
    this.dirty = 0;
    this.flush();
  }

  summary(): {
    totalEvents: number;
    budgets: Record<ProfileStage, number>;
    stages: Partial<Record<ProfileStage, StageSummary>>;
    recent: ProfileEvent[];
  } {
    const grouped = new Map<ProfileStage, ProfileEvent[]>();
    for (const e of this.events) {
      const list = grouped.get(e.stage) ?? [];
      list.push(e);
      grouped.set(e.stage, list);
    }

    const stages: Partial<Record<ProfileStage, StageSummary>> = {};
    for (const [stage, list] of grouped.entries()) {
      const okList = list.filter((x) => x.ok);
      const msVals = okList.map((x) => x.ms).sort((a, b) => a - b);
      const ttftVals = okList
        .map((x) => x.ttftMs)
        .filter((v): v is number => typeof v === "number")
        .sort((a, b) => a - b);
      const breachCount = list.filter((x) => x.exceeded).length;
      const sum = msVals.reduce((a, b) => a + b, 0);

      stages[stage] = {
        count: list.length,
        okCount: okList.length,
        breachCount,
        breachPct: list.length ? Number(((breachCount / list.length) * 100).toFixed(1)) : 0,
        budgetMs: LATENCY_BUDGET_MS[stage],
        minMs: msVals[0] ?? null,
        p50Ms: percentile(msVals, 50),
        avgMs: msVals.length ? Math.round(sum / msVals.length) : null,
        p95Ms: percentile(msVals, 95),
        maxMs: msVals[msVals.length - 1] ?? null,
        p50TtftMs: percentile(ttftVals, 50),
      };
    }

    return {
      totalEvents: this.events.length,
      budgets: LATENCY_BUDGET_MS,
      stages,
      recent: this.events.slice(-25),
    };
  }
}
