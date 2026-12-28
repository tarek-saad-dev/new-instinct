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
  | "classify"
  | "brainPlan"
  | "brainReview"
  | "observe"
  | "stateValidation"
  | "routing"
  | "fastModel"
  | "visionModel"
  | "deepModel"
  | "toolExec"
  | "localExec"
  | "verify"
  | "hotPath";

/** Agreed Latency Budget ceilings (ms) per execution stage. */
export const LATENCY_BUDGET_MS: Record<ProfileStage, number> = {
  ack: 100,
  classify: 10,
  brainPlan: 5000,
  brainReview: 5000,
  observe: 50,
  stateValidation: 20,
  routing: 15,
  fastModel: 1000,
  visionModel: 2000,
  deepModel: 10000,
  toolExec: 3000,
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

export interface StepTrace {
  at: string;
  model: string;
  actualProvider?: string;
  actualModel?: string;
  queueWaitMs?: number;
  providerAttempts?: number;
  fallbackReason?: string;
  visionReason?: string;
  stage: ProfileStage;
  toolCount: number;
  scopedFromTools?: number;
  payloadChars: number;
  systemPromptChars?: number;
  systemPromptBeforeChars?: number;
  historyChars?: number;
  toolSchemaChars?: number;
  promptTokens?: number;
  outputTokens?: number;
  hasImage: boolean;
  ttftMs?: number;
  modelMs: number;
  totalMs: number;
  transportSuccess: boolean;
  protocolSuccess: boolean;
  taskSuccess?: boolean;
  errorClassification?: string;
}

export interface LlmLiveHooks {
  onStart?: (info: {
    modelLabel: string;
    stage: ProfileStage;
    hasImage: boolean;
    toolCount: number;
    scopedFromTools?: number;
    visionReason?: string;
  }) => string | undefined;
  onHeaders?: (
    stepId: string,
    meta: { actualProvider?: string; actualModel?: string; fallbackReason?: string; queueWaitMs?: number },
  ) => void;
  onDone?: (
    stepId: string,
    info: {
      ok: boolean;
      durationMs: number;
      ttftMs?: number;
      actualProvider?: string;
      actualModel?: string;
      fallbackReason?: string;
      tokensIn?: number;
      tokensOut?: number;
      costUsd?: number;
      toolCalls: Array<{ name: string; arguments: unknown }>;
      error?: string;
    },
  ) => void;
}
const FILE = "profiler.json";
const MAX_EVENTS = 500;
const MAX_TRACES = 100;

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))]!;
}

export class LatencyProfiler {
  private events: ProfileEvent[];
  private traces: StepTrace[] = [];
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

  recordStepTrace(trace: StepTrace): StepTrace {
    this.traces.push(trace);
    if (this.traces.length > MAX_TRACES) {
      this.traces = this.traces.slice(-MAX_TRACES);
    }
    return trace;
  }

  /** Wraps a Pi StreamFn to automatically profile LLM TTFT, total turn latency, and full Step Trace. */
  wrapStreamFn(inner: StreamFn, liveHooks?: LlmLiveHooks): StreamFn {
    return (async (model, context, options) => {
      const t0 = performance.now();
      const msgs = Array.isArray(context?.messages) ? (context.messages as any[]) : [];
      const hasImage = msgs.some(
        (m) => Array.isArray(m?.content) && m.content.some((c: any) => c?.type === "image"),
      );
      let toolCount = 0;
      let payloadChars = 0;
      let systemPromptChars = 0;
      let historyChars = 0;
      let toolSchemaChars = 0;
      for (const m of msgs) {
        if (m?.role === "system" && Array.isArray(m.toolsAdded)) {
          toolCount += m.toolsAdded.length;
          try {
            toolSchemaChars += JSON.stringify(m.toolsAdded).length;
          } catch {
            toolSchemaChars += m.toolsAdded.length * 450;
          }
        }
        let msgChars = 0;
        if (typeof m?.content === "string") msgChars += m.content.length;
        else if (Array.isArray(m?.content)) {
          for (const c of m.content) {
            if (c?.type === "text" && typeof c.text === "string") msgChars += c.text.length;
          }
        }
        if (m?.role === "system" && m.sections && typeof m.sections === "object") {
          for (const v of Object.values(m.sections as Record<string, unknown>)) {
            if (typeof v === "string") msgChars += v.length;
          }
        }
        payloadChars += msgChars;
        if (m?.role === "system") systemPromptChars += msgChars;
        else historyChars += msgChars;
      }
      const scopeInfo = (context as any)?.__toolScope as
        | { originalCount?: number; systemPromptBeforeChars?: number; visionReason?: string }
        | undefined;
      const isDeep = /plan|deepseek|claude|qwen|pro/i.test(String(model?.id ?? ""));
      const stage: ProfileStage = hasImage ? "visionModel" : isDeep ? "deepModel" : "fastModel";
      const modelLabel = `${model?.provider ?? "unknown"}/${model?.id ?? "unknown"}`;

      const liveStepId = liveHooks?.onStart?.({
        modelLabel,
        stage,
        hasImage,
        toolCount,
        ...(scopeInfo?.originalCount ? { scopedFromTools: scopeInfo.originalCount } : {}),
        ...(scopeInfo?.visionReason ? { visionReason: scopeInfo.visionReason } : {}),
      });

      let respMeta: {
        actualProvider?: string;
        actualModel?: string;
        queueWaitMs?: number;
        providerAttempts?: number;
        fallbackReason?: string;
      } = {};
      const origOnResponse = (options as any)?.onResponse;
      const nextOptions = {
        ...(options ?? {}),
        onResponse: async (info: { status?: number; headers?: Record<string, string> }, m: unknown) => {
          const h = info?.headers ?? {};
          const getH = (k: string) => h[k] ?? h[k.toLowerCase()];
          const prov = getH("x-drvo-provider");
          const mod = getH("x-drvo-model");
          const qw = getH("x-drvo-queue-wait-ms");
          const att = getH("x-drvo-attempts");
          const fb = getH("x-drvo-fallback-reason");
          respMeta = {
            ...(prov ? { actualProvider: prov } : {}),
            ...(mod ? { actualModel: mod } : {}),
            ...(qw !== undefined && Number.isFinite(Number(qw)) ? { queueWaitMs: Number(qw) } : {}),
            ...(att !== undefined && Number.isFinite(Number(att)) ? { providerAttempts: Number(att) } : {}),
            ...(fb ? { fallbackReason: fb } : {}),
          };
          if (liveStepId) liveHooks?.onHeaders?.(liveStepId, respMeta);
          await origOnResponse?.(info, m);
        },
      };

      const stream = await inner(model, context, nextOptions);
      let ttftMs: number | undefined;
      let recordedEvent: ProfileEvent | undefined;
      let recordedTrace: StepTrace | undefined;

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
                  const roundedTtft = Math.max(0, Math.round(ttftMs));
                  if (recordedEvent && recordedEvent.ttftMs === undefined) {
                    recordedEvent.ttftMs = roundedTtft;
                  }
                  if (recordedTrace && recordedTrace.ttftMs === undefined) {
                    recordedTrace.ttftMs = roundedTtft;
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
          const totalMs = Math.round(performance.now() - t0);
          const ok = msg.stopReason !== "error" && msg.stopReason !== "aborted";
          const toolCalls = Array.isArray(msg.content)
            ? (msg.content as any[])
                .filter((c) => c?.type === "toolCall" && typeof c.name === "string")
                .map((c) => ({ name: String(c.name), arguments: c.arguments }))
            : [];
          if (liveStepId) {
            liveHooks?.onDone?.(liveStepId, {
              ok,
              durationMs: totalMs,
              ...(ttftMs !== undefined ? { ttftMs: Math.round(ttftMs) } : {}),
              ...respMeta,
              ...(typeof msg.usage?.input === "number" ? { tokensIn: msg.usage.input } : {}),
              ...(typeof msg.usage?.output === "number" ? { tokensOut: msg.usage.output } : {}),
              ...(typeof (msg.usage as any)?.cost?.total === "number" ? { costUsd: (msg.usage as any).cost.total } : {}),
              toolCalls,
              ...(!ok && (msg as any).errorMessage ? { error: String((msg as any).errorMessage).slice(0, 140) } : {}),
            });
          }
          recordedEvent = this.record({
            stage,
            ms: totalMs,
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            label: modelLabel,
            ok,
            meta: { hasImage, toolCount, payloadChars, stopReason: String(msg.stopReason ?? "stop") },
          });
          recordedTrace = this.recordStepTrace({
            at: recordedEvent.at,
            model: modelLabel,
            ...respMeta,
            ...(scopeInfo?.visionReason ? { visionReason: scopeInfo.visionReason } : {}),
            stage,
            toolCount,
            ...(scopeInfo?.originalCount ? { scopedFromTools: scopeInfo.originalCount } : {}),
            payloadChars,
            systemPromptChars,
            ...(scopeInfo?.systemPromptBeforeChars ? { systemPromptBeforeChars: scopeInfo.systemPromptBeforeChars } : {}),
            historyChars,
            toolSchemaChars,
            ...(typeof msg.usage?.input === "number" ? { promptTokens: msg.usage.input } : {}),
            ...(typeof msg.usage?.output === "number" ? { outputTokens: msg.usage.output } : {}),
            hasImage,
            ...(ttftMs !== undefined ? { ttftMs: Math.round(ttftMs) } : {}),
            modelMs: totalMs,
            totalMs,
            transportSuccess: ok,
            protocolSuccess: ok,
            ...(!ok && (msg as any).errorMessage ? { errorClassification: String((msg as any).errorMessage).slice(0, 120) } : {}),
          });
        },
        (err: unknown) => {
          const totalMs = Math.round(performance.now() - t0);
          const errMsg = err instanceof Error ? err.message : "stream_error";
          if (liveStepId) {
            liveHooks?.onDone?.(liveStepId, {
              ok: false,
              durationMs: totalMs,
              ...(ttftMs !== undefined ? { ttftMs: Math.round(ttftMs) } : {}),
              ...respMeta,
              toolCalls: [],
              error: errMsg.slice(0, 140),
            });
          }
          recordedEvent = this.record({
            stage,
            ms: totalMs,
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            label: modelLabel,
            ok: false,
            meta: { hasImage, toolCount, payloadChars },
          });
          recordedTrace = this.recordStepTrace({
            at: recordedEvent.at,
            model: modelLabel,
            ...respMeta,
            ...(scopeInfo?.visionReason ? { visionReason: scopeInfo.visionReason } : {}),
            stage,
            toolCount,
            ...(scopeInfo?.originalCount ? { scopedFromTools: scopeInfo.originalCount } : {}),
            payloadChars,
            systemPromptChars,
            ...(scopeInfo?.systemPromptBeforeChars ? { systemPromptBeforeChars: scopeInfo.systemPromptBeforeChars } : {}),
            historyChars,
            toolSchemaChars,
            hasImage,
            ...(ttftMs !== undefined ? { ttftMs: Math.round(ttftMs) } : {}),
            modelMs: totalMs,
            totalMs,
            transportSuccess: false,
            protocolSuccess: false,
            errorClassification: errMsg.slice(0, 120),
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
    this.traces = [];
    this.dirty = 0;
    this.flush();
  }

  summary(): {
    totalEvents: number;
    budgets: Record<ProfileStage, number>;
    stages: Partial<Record<ProfileStage, StageSummary>>;
    recent: ProfileEvent[];
    traces: StepTrace[];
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
      traces: this.traces.slice(-50),
    };
  }
}
