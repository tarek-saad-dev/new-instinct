/**
 * Phase 2B.2 Action Ledger, Idempotency & External Operation Reconciliation.
 *
 * Prevents duplicate execution of side-effecting actions across retries, crashes,
 * network disconnects, and restarts:
 * - Every action gets a deterministic SHA-256 idempotency key.
 * - Completed side-effecting actions are skipped (`skip_already_succeeded`) on replay.
 * - Side-effecting actions that were mid-flight during a crash or network disconnect
 *   are marked `uncertain` and MUST be reconciled against external state before retry.
 */
import { createHash } from "node:crypto";
import type { DurableStore } from "./durable-store.js";

export type ActionStatus = "planned" | "executing" | "succeeded" | "failed" | "uncertain" | "reconciled";

export interface ActionLedgerRecord {
  idempotencyKey: string;
  taskId: string | null;
  businessId: string;
  toolName: string;
  argsHash: string;
  sideEffect: boolean;
  status: ActionStatus;
  externalRef: string | null;
  resultSummary: string | null;
  errorText: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

const SIDE_EFFECT_TOOL_RE =
  /^(browser_fill|browser_click|send_message|whatsapp_send|atomicmail_send|email_send|mail_send|pay_|wallet_|schedule_create|schedule_delete|write|edit|bash|phone_call|pc_click|pc_type)/i;

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function hashArgs(args: unknown): string {
  return createHash("sha256").update(canonicalJson(args ?? {})).digest("hex").slice(0, 24);
}

export function isSideEffectTool(toolName: string): boolean {
  return SIDE_EFFECT_TOOL_RE.test(toolName);
}

export function buildIdempotencyKey(input: {
  taskId?: string;
  businessId?: string;
  toolName: string;
  args?: unknown;
  stepBucket?: string;
}): string {
  const payload = [
    input.businessId || "default",
    input.taskId || "chat",
    input.toolName,
    input.stepBucket || "default",
    hashArgs(input.args),
  ].join("|");
  return `idem_${createHash("sha256").update(payload).digest("hex").slice(0, 32)}`;
}

export class ActionLedger {
  constructor(private readonly store: DurableStore) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS action_ledger (
        idempotency_key TEXT PRIMARY KEY,
        task_id TEXT,
        business_id TEXT NOT NULL DEFAULT 'default',
        tool_name TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        side_effect INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        external_ref TEXT,
        result_summary TEXT,
        error_text TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ledger_task ON action_ledger(task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_ledger_business_status ON action_ledger(business_id, status);
    `);
  }

  private mapRow(r: Record<string, any>): ActionLedgerRecord {
    return {
      idempotencyKey: String(r.idempotency_key),
      taskId: r.task_id ? String(r.task_id) : null,
      businessId: String(r.business_id),
      toolName: String(r.tool_name),
      argsHash: String(r.args_hash),
      sideEffect: Number(r.side_effect) === 1,
      status: String(r.status) as ActionStatus,
      externalRef: r.external_ref ? String(r.external_ref) : null,
      resultSummary: r.result_summary ? String(r.result_summary) : null,
      errorText: r.error_text ? String(r.error_text) : null,
      attempts: Number(r.attempts),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  get(idempotencyKey: string): ActionLedgerRecord | undefined {
    const r = this.store.db
      .prepare("SELECT * FROM action_ledger WHERE idempotency_key = ?")
      .get(idempotencyKey) as Record<string, any> | undefined;
    return r ? this.mapRow(r) : undefined;
  }

  list(filter: { taskId?: string; businessId?: string; status?: ActionStatus; limit?: number } = {}): ActionLedgerRecord[] {
    const clauses: string[] = [];
    const params: any[] = [];
    if (filter.taskId) {
      clauses.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.businessId) {
      clauses.push("business_id = ?");
      params.push(filter.businessId);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
    params.push(limit);
    const rows = this.store.db
      .prepare(`SELECT * FROM action_ledger ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params) as Array<Record<string, any>>;
    return rows.map((r) => this.mapRow(r));
  }

  /**
   * Checks idempotency before executing an action.
   * - Already succeeded/reconciled -> `skip_already_succeeded` (zero duplicate execution!)
   * - Uncertain external state -> `reconcile_required` (must verify externally before retry!)
   * - New or previously verified failed -> marks `executing` and permits execution.
   */
  beginAction(input: {
    idempotencyKey?: string;
    taskId?: string;
    businessId?: string;
    toolName: string;
    args?: unknown;
    sideEffect?: boolean;
    stepBucket?: string;
  }): {
    proceed: boolean;
    decision: "execute" | "skip_already_succeeded" | "reconcile_required";
    record: ActionLedgerRecord;
  } {
    const key =
      input.idempotencyKey ||
      buildIdempotencyKey({
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.businessId ? { businessId: input.businessId } : {}),
        toolName: input.toolName,
        args: input.args,
        ...(input.stepBucket ? { stepBucket: input.stepBucket } : {}),
      });
    const existing = this.get(key);
    const now = new Date().toISOString();

    if (existing) {
      if (existing.status === "succeeded" || existing.status === "reconciled") {
        return { proceed: false, decision: "skip_already_succeeded", record: existing };
      }
      if (existing.status === "uncertain" || (existing.status === "executing" && existing.sideEffect)) {
        return { proceed: false, decision: "reconcile_required", record: existing };
      }
      // Previously verified failed -> safe retry
      this.store.db
        .prepare("UPDATE action_ledger SET status = 'executing', attempts = attempts + 1, updated_at = ? WHERE idempotency_key = ?")
        .run(now, key);
      return { proceed: true, decision: "execute", record: this.get(key)! };
    }

    const sideEffect = input.sideEffect ?? isSideEffectTool(input.toolName);
    const aHash = hashArgs(input.args);
    this.store.db
      .prepare(`
        INSERT INTO action_ledger (
          idempotency_key, task_id, business_id, tool_name, args_hash,
          side_effect, status, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'executing', 1, ?, ?)
      `)
      .run(key, input.taskId ?? null, input.businessId || "default", input.toolName, aHash, sideEffect ? 1 : 0, now, now);

    return { proceed: true, decision: "execute", record: this.get(key)! };
  }

  /** Records a completed action outcome in SQLite WAL. */
  completeAction(
    idempotencyKey: string,
    outcome: { ok: boolean; externalRef?: string; resultSummary?: string; errorText?: string },
  ): ActionLedgerRecord | undefined {
    const existing = this.get(idempotencyKey);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.store.db
      .prepare(`
        UPDATE action_ledger
        SET status = ?,
            external_ref = COALESCE(?, external_ref),
            result_summary = COALESCE(?, result_summary),
            error_text = ?,
            updated_at = ?
        WHERE idempotency_key = ?
      `)
      .run(
        outcome.ok ? "succeeded" : "failed",
        outcome.externalRef ?? null,
        outcome.resultSummary ? outcome.resultSummary.slice(0, 500) : null,
        outcome.ok ? null : (outcome.errorText ?? "failed").slice(0, 300),
        now,
        idempotencyKey,
      );
    return this.get(idempotencyKey);
  }

  /**
   * Marks an in-flight external operation as `uncertain` (e.g. network drop or timeout
   * after sending request) so it is NEVER blindly re-executed without reconciliation.
   */
  markUncertain(idempotencyKey: string, reason: string): ActionLedgerRecord | undefined {
    const existing = this.get(idempotencyKey);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.store.db
      .prepare("UPDATE action_ledger SET status = 'uncertain', error_text = ?, updated_at = ? WHERE idempotency_key = ?")
      .run(reason.slice(0, 300), now, idempotencyKey);
    return this.get(idempotencyKey);
  }

  /**
   * Reconciles an `uncertain` action after checking the external system:
   * - `verifiedSucceeded: true` -> marks `reconciled` (prevents duplicate retry!)
   * - `verifiedSucceeded: false` -> marks `failed` (safe to retry cleanly!)
   */
  reconcileExternal(
    idempotencyKey: string,
    check: { verifiedSucceeded: boolean; externalRef?: string; evidence?: string },
  ): ActionLedgerRecord | undefined {
    const existing = this.get(idempotencyKey);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.store.db
      .prepare(`
        UPDATE action_ledger
        SET status = ?,
            external_ref = COALESCE(?, external_ref),
            result_summary = COALESCE(?, result_summary),
            error_text = ?,
            updated_at = ?
        WHERE idempotency_key = ?
      `)
      .run(
        check.verifiedSucceeded ? "reconciled" : "failed",
        check.externalRef ?? null,
        check.evidence ? check.evidence.slice(0, 500) : null,
        check.verifiedSucceeded ? null : "verified_not_applied_externally",
        now,
        idempotencyKey,
      );
    return this.get(idempotencyKey);
  }

  /**
   * On process boot after a crash, converts any side-effecting action still stuck
   * in `executing` into `uncertain` so external reconciliation runs before any retry.
   */
  reconcileInFlightOnBoot(): number {
    const now = new Date().toISOString();
    const res = this.store.db
      .prepare(
        "UPDATE action_ledger SET status = 'uncertain', error_text = 'process_restarted_while_executing', updated_at = ? WHERE status = 'executing' AND side_effect = 1",
      )
      .run(now);
    // Read-only actions stuck in executing are safely marked failed (idempotent to re-read)
    this.store.db
      .prepare(
        "UPDATE action_ledger SET status = 'failed', error_text = 'process_restarted_while_reading', updated_at = ? WHERE status = 'executing' AND side_effect = 0",
      )
      .run(now);
    return Number(res.changes);
  }

  /** Convenience helper for post-tool recording of executed actions into the durable ledger. */
  recordCompletedTool(input: {
    taskId?: string;
    businessId?: string;
    toolName: string;
    args?: unknown;
    isError: boolean;
    resultSummary?: string;
    stepBucket?: string;
  }): ActionLedgerRecord {
    const key = buildIdempotencyKey({
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.businessId ? { businessId: input.businessId } : {}),
      toolName: input.toolName,
      args: input.args,
      ...(input.stepBucket ? { stepBucket: input.stepBucket } : {}),
    });
    const begin = this.beginAction({
      idempotencyKey: key,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.businessId ? { businessId: input.businessId } : {}),
      toolName: input.toolName,
      args: input.args,
    });
    if (!begin.proceed) return begin.record;
    return (
      this.completeAction(key, {
        ok: !input.isError,
        ...(input.resultSummary ? { resultSummary: input.resultSummary } : {}),
        ...(input.isError ? { errorText: input.resultSummary || "tool_error" } : {}),
      }) ?? begin.record
    );
  }
}
