/**
 * Phase 2B.1 Resource Lease Manager (Independent Scopes + Heartbeat + Safe Stale Recovery).
 *
 * Solves the Phase 2A stale-takeover bug where an abandoned `phone-takeover.json`
 * blocked unrelated browser/memory/task Hot Path requests and caused 71.99s lock contention.
 *
 * Guarantees:
 * 1. Independent resource scopes: `browser`, `phone`, `pc` never block each other or text/memory ops.
 * 2. Active Human Takeover Protection: a human lease with an active `reason` (e.g. login/CAPTCHA)
 *    or recent heartbeat is NEVER auto-evicted by an agent worker.
 * 3. Stale Lease Expiration & Recovery: passive manual looks (`reason === ""`) expire after
 *    `staleLookMs` (default 2 min), and crashed agent leases expire after `agentLeaseMs` (90s).
 */
import type { DurableStore, ResourceLeaseRecord } from "./durable-store.js";

export type ResourceScope = "browser" | "phone" | "pc" | (string & {});

export interface LeasePolicy {
  /** Agent worker lease TTL without heartbeat (default 90s). */
  agentLeaseMs?: number;
  /** Passive manual look (`reason === ""`) TTL without touch (default 2 min). */
  staleLookMs?: number;
  /** Active human takeover (`reason !== ""`) TTL without heartbeat (default 30 min). */
  activeHumanMs?: number;
  now?: () => number;
}

export class ResourceLeaseManager {
  private readonly agentLeaseMs: number;
  private readonly staleLookMs: number;
  private readonly activeHumanMs: number;
  private readonly now: () => number;

  constructor(
    private readonly store: DurableStore,
    policy: LeasePolicy = {},
  ) {
    this.agentLeaseMs = policy.agentLeaseMs ?? 90_000;
    this.staleLookMs = policy.staleLookMs ?? 120_000;
    this.activeHumanMs = policy.activeHumanMs ?? 30 * 60_000;
    this.now = policy.now ?? Date.now;
  }

  private ttlFor(ownerKind: "agent" | "human", reason: string): number {
    if (ownerKind === "agent") return this.agentLeaseMs;
    return reason.trim().length > 0 ? this.activeHumanMs : this.staleLookMs;
  }

  /**
   * Acquires a lease on a single independent resource.
   * NEVER preempts an active non-expired human takeover or another active owner.
   */
  acquire(input: {
    resource: ResourceScope;
    ownerKey: string;
    ownerKind: "agent" | "human";
    reason?: string;
    ttlMs?: number;
  }): { acquired: boolean; lease: ResourceLeaseRecord; conflict?: ResourceLeaseRecord } {
    const t = this.now();
    const existing = this.getActive(input.resource);
    const reason = (input.reason ?? "").trim();

    if (existing) {
      const sameOwner = existing.ownerKey === input.ownerKey && existing.ownerKind === input.ownerKind;
      // Active human takeover ALWAYS overrides agent leases, while an agent NEVER steals an active human lease
      const humanPreemptsAgent = input.ownerKind === "human" && existing.ownerKind === "agent";
      if (!sameOwner && !humanPreemptsAgent) {
        return { acquired: false, lease: existing, conflict: existing };
      }
    }

    const rawPrev = this.store.getLease(input.resource);
    const prevFence = Number(rawPrev?.fencingToken ?? 0);
    const sameOwner = Boolean(existing && existing.ownerKey === input.ownerKey && existing.ownerKind === input.ownerKind);
    const fencingToken = sameOwner ? Math.max(1, prevFence) : prevFence + 1;

    const ttl = input.ttlMs ?? this.ttlFor(input.ownerKind, reason);
    const nowIso = new Date(t).toISOString();
    const expiresIso = new Date(t + ttl).toISOString();
    const lease: ResourceLeaseRecord = {
      resource: input.resource,
      ownerKey: input.ownerKey,
      ownerKind: input.ownerKind,
      reason,
      fencingToken,
      acquiredAt: existing && existing.ownerKey === input.ownerKey ? existing.acquiredAt : nowIso,
      heartbeatAt: nowIso,
      expiresAt: expiresIso,
      releasedAt: null,
    };
    this.store.upsertLease(lease);
    return { acquired: true, lease };
  }

  /**
   * Verifies that a caller still holds the exact active lease with the matching monotonic fencing token.
   * Rejects stale workers whose lease expired or was preempted by a human takeover.
   */
  verifyFence(resource: ResourceScope, ownerKey: string, fencingToken: number): boolean {
    const active = this.getActive(resource);
    if (!active) return false;
    return active.ownerKey === ownerKey && Number(active.fencingToken ?? 0) === fencingToken;
  }

  /** Refreshes a lease TTL while the owner (worker or human) is actively using the resource. */
  heartbeat(resource: ResourceScope, ownerKey: string, ttlMs?: number, fencingToken?: number): boolean {
    const active = this.getActive(resource);
    if (!active || active.ownerKey !== ownerKey) return false;
    if (fencingToken !== undefined && Number(active.fencingToken ?? 0) !== fencingToken) return false;
    const t = this.now();
    const ttl = ttlMs ?? this.ttlFor(active.ownerKind, active.reason);
    this.store.upsertLease({
      ...active,
      heartbeatAt: new Date(t).toISOString(),
      expiresAt: new Date(t + ttl).toISOString(),
    });
    return true;
  }

  /** Releases a lease cleanly. If `ownerKey` (or `fencingToken`) is supplied, only releases if matching. */
  release(resource: ResourceScope, ownerKey?: string, fencingToken?: number): boolean {
    const existing = this.store.getLease(resource);
    if (!existing || existing.releasedAt) return false;
    if (ownerKey && existing.ownerKey !== ownerKey) return false;
    if (fencingToken !== undefined && Number(existing.fencingToken ?? 0) !== fencingToken) return false;
    this.store.upsertLease({
      ...existing,
      releasedAt: new Date(this.now()).toISOString(),
    });
    return true;
  }

  /**
   * Returns the active (non-released, non-expired) lease for a resource.
   * Automatically reconciles expired leases cleanly without touching active human takeovers.
   */
  getActive(resource: ResourceScope): ResourceLeaseRecord | undefined {
    const rec = this.store.getLease(resource);
    if (!rec || rec.releasedAt) return undefined;
    const exp = Date.parse(rec.expiresAt);
    if (!Number.isFinite(exp) || exp <= this.now()) {
      // Safe recovery: lease expired without heartbeat -> mark released
      this.store.upsertLease({
        ...rec,
        releasedAt: new Date(this.now()).toISOString(),
      });
      return undefined;
    }
    return rec;
  }

  /** Checks whether a specific resource is actively held by a human (protects active takeovers!). */
  isHeldByHuman(resource: ResourceScope): boolean {
    const active = this.getActive(resource);
    return Boolean(active && active.ownerKind === "human");
  }

  /** Sweeps all expired leases across every resource (legacy + dynamic account scopes) and returns recovered keys. */
  reconcileExpired(): ResourceScope[] {
    const recovered: ResourceScope[] = [];
    const seen = new Set<string>(["browser", "phone", "pc"]);
    for (const row of this.store.listLeases()) seen.add(row.resource);
    for (const res of seen) {
      const raw = this.store.getLease(res);
      if (raw && !raw.releasedAt && Date.parse(raw.expiresAt) <= this.now()) {
        this.getActive(res);
        recovered.push(res);
      }
    }
    return recovered;
  }

  /**
   * Reconciles a legacy JSON takeover state (`takeover.json` / `phone-takeover.json`) on boot:
   * - If stale passive look (`reason === ""` and older than `staleLookMs`), returns `undefined` (auto-recovered!).
   * - If still valid active human takeover, registers it in SQLite WAL so heartbeats & expiration track it cleanly.
   */
  reconcileLegacyHeld(
    resource: ResourceScope,
    legacy: { key?: string; reason?: string; at?: number } | undefined,
  ): { key?: string; reason: string; at?: number } | undefined {
    if (!legacy) return undefined;
    const reason = (legacy.reason ?? "").trim();
    const at = typeof legacy.at === "number" ? legacy.at : 0;
    const ageMs = Math.max(0, this.now() - at);
    const maxAge = reason.length > 0 ? this.activeHumanMs : this.staleLookMs;

    if (ageMs >= maxAge) {
      this.release(resource);
      return undefined;
    }

    const remainingMs = Math.max(1000, maxAge - ageMs);
    this.acquire({
      resource,
      ownerKey: legacy.key || `human:${resource}`,
      ownerKind: "human",
      reason,
      ttlMs: remainingMs,
    });
    return { ...(legacy.key ? { key: legacy.key } : {}), reason, ...(at ? { at } : {}) };
  }

  snapshot(): {
    active: Partial<Record<string, ResourceLeaseRecord>>;
    all: ResourceLeaseRecord[];
  } {
    this.reconcileExpired();
    const active: Partial<Record<string, ResourceLeaseRecord>> = {};
    for (const row of this.store.listLeases()) {
      const a = this.getActive(row.resource);
      if (a) active[row.resource] = a;
    }
    return { active, all: this.store.listLeases() };
  }
}
