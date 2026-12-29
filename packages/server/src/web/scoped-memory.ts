/**
 * Phase 2B.2 Scoped, Versioned Memory & Identity Validation Guard.
 *
 * Enforces strict multi-tenant isolation across:
 * - businessId (e.g., "cut", "drvo", "elegant-home")
 * - userId (e.g., "owner", "staff-1")
 * - projectId (e.g., "casher", "reels-q4")
 * - conversationKey (optional conversation-level scope)
 *
 * Also closes the Phase 2A identity finding ("تامر" vs "طارق") by injecting explicit
 * canonical owner/tenant identity anchors and validating replies against swapped names
 * or cross-tenant data leakage.
 */
import type { DurableStore } from "./durable-store.js";

export interface MemoryScope {
  businessId: string;
  userId?: string;
  projectId?: string;
  conversationKey?: string;
  /** W7 Workforce scopes (strictly isolated via canonical userId namespaces). */
  departmentId?: string;
  employeeId?: string;
  customerId?: string;
}

export interface ScopedMemoryEntry {
  id: number;
  businessId: string;
  userId: string;
  projectId: string;
  conversationKey: string;
  memKey: string;
  version: number;
  valueText: string;
  verified: boolean;
  source: string;
  supersededAt: string | null;
  createdAt: string;
}

export interface IdentityProfile {
  ownerName: string;
  ownerNameAr?: string;
  businessId?: string;
  businessName?: string;
  forbiddenCrossTenantTerms?: string[];
}

const KNOWN_NAME_ALIASES_AR: Record<string, string> = {
  tarek: "طارق",
  tariq: "طارق",
  tamer: "تامر",
  ahmed: "أحمد",
  mohamed: "محمد",
  saad: "سعد",
};

const COMMON_WRONG_AR_NAMES = ["تامر", "أحمد", "محمد", "خالد", "كريم", "عمر", "علي", "يوسف", "مصطفى", "محمود"];

export function canonicalArabicName(ownerName: string, explicitAr?: string): string | undefined {
  if (explicitAr?.trim()) return explicitAr.trim();
  const first = ownerName.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return KNOWN_NAME_ALIASES_AR[first];
}

/**
 * Compact canonical identity anchor injected into the system prompt so models
 * NEVER mis-transliterate the owner's name (e.g. "Tarek" -> "تامر") or mix businesses.
 */
export function buildIdentityAnchor(profile: IdentityProfile): string {
  const ar = canonicalArabicName(profile.ownerName, profile.ownerNameAr);
  const lines = [
    "## Canonical Identity & Tenant Scope",
    `Owner name: "${profile.ownerName}"${ar ? ` (بالعربية: "${ar}" — لا تناديه بأي اسم آخر مثل تامر أو أحمد)` : ""}.`,
  ];
  if (profile.businessId && profile.businessId !== "default") {
    lines.push(
      `Active business scope: "${profile.businessId}"${profile.businessName ? ` (${profile.businessName})` : ""}. Keep all facts, prices, branches, and customer data strictly isolated to this business.`,
    );
  }
  return lines.join("\n");
}

/**
 * Deterministic identity & cross-tenant leak validator for replies.
 */
export function validateReplyIdentity(
  reply: string,
  profile: IdentityProfile,
): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  const text = String(reply || "");
  const expectedAr = canonicalArabicName(profile.ownerName, profile.ownerNameAr);

  if (expectedAr) {
    for (const wrong of COMMON_WRONG_AR_NAMES) {
      if (wrong === expectedAr) continue;
      // Detect direct owner greeting with a wrong name (e.g. "أهلاً يا تامر", "يا تامر")
      const re = new RegExp(`(?:أهلاً|اهلا|مرحباً|مرحبا|صباح الخير|مساء الخير|حاضر|تمام)?\\s*يا\\s+${wrong}(?=[\\s،,!؟?.:]|$)`);
      if (re.test(text)) {
        violations.push(`wrong_owner_name:addressed_as_${wrong}_expected_${expectedAr}`);
      }
    }
  }

  if (Array.isArray(profile.forbiddenCrossTenantTerms)) {
    for (const term of profile.forbiddenCrossTenantTerms) {
      const clean = term.trim();
      if (clean.length >= 3 && text.toLowerCase().includes(clean.toLowerCase())) {
        violations.push(`cross_tenant_leak:${clean}`);
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

export class ScopedMemoryStore {
  constructor(private readonly store: DurableStore) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS scoped_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        business_id TEXT NOT NULL,
        user_id TEXT NOT NULL DEFAULT 'owner',
        project_id TEXT NOT NULL DEFAULT 'default',
        conversation_key TEXT NOT NULL DEFAULT '*',
        mem_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        value_text TEXT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'agent',
        superseded_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(business_id, user_id, project_id, conversation_key, mem_key, version)
      );

      CREATE INDEX IF NOT EXISTS idx_scoped_mem_lookup
        ON scoped_memory(business_id, user_id, project_id, conversation_key, mem_key, superseded_at);
    `);
  }

  private normScope(scope: MemoryScope) {
    const businessId = scope.businessId.trim();
    if (!businessId) throw new Error("businessId is required for scoped memory");
    let userId = scope.userId?.trim() || "owner";
    if (scope.customerId?.trim()) userId = `customer:${scope.customerId.trim()}`;
    else if (scope.employeeId?.trim()) userId = `employee:${scope.employeeId.trim()}`;
    else if (scope.departmentId?.trim()) userId = `department:${scope.departmentId.trim()}`;
    return {
      businessId,
      userId,
      projectId: scope.projectId?.trim() || "default",
      conversationKey: scope.conversationKey?.trim() || "*",
    };
  }

  /**
   * W7 — Authorized Workforce & Customer Memory Retrieval.
   * Strictly enforces tenant and customer boundaries:
   * - External customer context ONLY sees that customer's own records inside that businessId.
   * - Employee context sees business + department + employee + project knowledge inside that businessId.
   */
  listAuthorizedContext(input: {
    businessId: string;
    departmentId?: string;
    employeeId?: string;
    projectId?: string;
    customerId?: string;
  }): ScopedMemoryEntry[] {
    if (input.customerId?.trim()) {
      // Strict isolation: external customer NEVER receives owner/department/employee/other-customer memory!
      return this.listActive({
        businessId: input.businessId,
        customerId: input.customerId.trim(),
        ...(input.projectId ? { projectId: input.projectId } : {}),
      });
    }
    const out: ScopedMemoryEntry[] = [];
    const seen = new Set<number>();
    const pushAll = (entries: ScopedMemoryEntry[]) => {
      for (const e of entries) {
        if (!seen.has(e.id)) {
          seen.add(e.id);
          out.push(e);
        }
      }
    };
    pushAll(this.listActive({ businessId: input.businessId }));
    if (input.departmentId) pushAll(this.listActive({ businessId: input.businessId, departmentId: input.departmentId }));
    if (input.employeeId) pushAll(this.listActive({ businessId: input.businessId, employeeId: input.employeeId }));
    if (input.projectId) pushAll(this.listActive({ businessId: input.businessId, projectId: input.projectId }));
    return out;
  }

  private mapRow(r: Record<string, any>): ScopedMemoryEntry {
    return {
      id: Number(r.id),
      businessId: String(r.business_id),
      userId: String(r.user_id),
      projectId: String(r.project_id),
      conversationKey: String(r.conversation_key),
      memKey: String(r.mem_key),
      version: Number(r.version),
      valueText: String(r.value_text),
      verified: Number(r.verified) === 1,
      source: String(r.source),
      supersededAt: r.superseded_at ? String(r.superseded_at) : null,
      createdAt: String(r.created_at),
    };
  }

  /**
   * Writes a new versioned entry strictly inside the given (business, user, project, conversation) scope.
   * Supersedes the previous active version cleanly without deleting history.
   */
  put(
    scope: MemoryScope,
    memKey: string,
    valueText: string,
    opts: { verified?: boolean; source?: string } = {},
  ): ScopedMemoryEntry {
    const s = this.normScope(scope);
    const key = memKey.trim();
    if (!key) throw new Error("memKey is required");
    const now = new Date().toISOString();

    const prev = this.store.db
      .prepare(
        `SELECT COALESCE(MAX(version), 0) AS max_ver FROM scoped_memory
         WHERE business_id = ? AND user_id = ? AND project_id = ? AND conversation_key = ? AND mem_key = ?`,
      )
      .get(s.businessId, s.userId, s.projectId, s.conversationKey, key) as { max_ver: number } | undefined;
    const nextVer = Number(prev?.max_ver ?? 0) + 1;

    this.store.db.exec("BEGIN");
    try {
      this.store.db
        .prepare(
          `UPDATE scoped_memory SET superseded_at = ?
           WHERE business_id = ? AND user_id = ? AND project_id = ? AND conversation_key = ? AND mem_key = ? AND superseded_at IS NULL`,
        )
        .run(now, s.businessId, s.userId, s.projectId, s.conversationKey, key);

      const ins = this.store.db
        .prepare(
          `INSERT INTO scoped_memory (
            business_id, user_id, project_id, conversation_key, mem_key,
            version, value_text, verified, source, superseded_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          s.businessId,
          s.userId,
          s.projectId,
          s.conversationKey,
          key,
          nextVer,
          valueText,
          opts.verified ? 1 : 0,
          opts.source || "agent",
          now,
        );
      this.store.db.exec("COMMIT");
      const row = this.store.db.prepare("SELECT * FROM scoped_memory WHERE id = ?").get(Number(ins.lastInsertRowid)) as Record<string, any>;
      return this.mapRow(row);
    } catch (err) {
      this.store.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Reads ONLY active (non-superseded) entries strictly within the caller's isolated scope. */
  listActive(scope: MemoryScope, memKey?: string): ScopedMemoryEntry[] {
    const s = this.normScope(scope);
    if (memKey) {
      const rows = this.store.db
        .prepare(
          `SELECT * FROM scoped_memory
           WHERE business_id = ? AND user_id = ? AND project_id = ? AND conversation_key = ? AND mem_key = ? AND superseded_at IS NULL
           ORDER BY version DESC`,
        )
        .all(s.businessId, s.userId, s.projectId, s.conversationKey, memKey.trim()) as Array<Record<string, any>>;
      return rows.map((r) => this.mapRow(r));
    }
    const rows = this.store.db
      .prepare(
        `SELECT * FROM scoped_memory
         WHERE business_id = ? AND user_id = ? AND project_id = ? AND conversation_key = ? AND superseded_at IS NULL
         ORDER BY mem_key ASC`,
      )
      .all(s.businessId, s.userId, s.projectId, s.conversationKey) as Array<Record<string, any>>;
    return rows.map((r) => this.mapRow(r));
  }

  /** Returns full version history (including superseded versions) for audit & rollback. */
  history(scope: MemoryScope, memKey: string): ScopedMemoryEntry[] {
    const s = this.normScope(scope);
    const rows = this.store.db
      .prepare(
        `SELECT * FROM scoped_memory
         WHERE business_id = ? AND user_id = ? AND project_id = ? AND conversation_key = ? AND mem_key = ?
         ORDER BY version ASC`,
      )
      .all(s.businessId, s.userId, s.projectId, s.conversationKey, memKey.trim()) as Array<Record<string, any>>;
    return rows.map((r) => this.mapRow(r));
  }

  /** Rolls back a key to a prior verified version by writing a new head version preserving full history. */
  rollback(scope: MemoryScope, memKey: string, targetVersion: number): ScopedMemoryEntry | undefined {
    const hist = this.history(scope, memKey);
    const target = hist.find((h) => h.version === targetVersion);
    if (!target) return undefined;
    return this.put(scope, memKey, target.valueText, {
      verified: target.verified,
      source: `rollback_v${targetVersion}`,
    });
  }

  /** Renders an isolated prompt digest ONLY for the active business/user/project scope. */
  renderScopeDigest(scope: MemoryScope, maxChars = 2000): string {
    const active = this.listActive(scope);
    if (active.length === 0) return "";
    const header = `## Scoped Memory [${scope.businessId}/${scope.projectId || "default"}]`;
    const lines = active.map(
      (e) => `- ${e.memKey} (v${e.version}${e.verified ? ", verified" : ""}): ${e.valueText}`,
    );
    return `${header}\n${lines.join("\n")}`.slice(0, maxChars);
  }
}
