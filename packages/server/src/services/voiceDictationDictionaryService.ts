/**
 * User personal voice dictation dictionary service (#wg-live:#47).
 *
 * Scope & privacy invariants:
 * - User-scoped (`user_id`), across Servers: entries belong strictly to the
 *   authenticated user and are only injected into that user's own dictation
 *   permits.
 * - Never cached in `contextCache`: adds, edits, deletes, clears, and toggles
 *   take effect immediately on the very next permit across all replicas.
 * - Concurrency-safe 200-entry cap: every upsert locks the user's
 *   `user_voice_dictation_settings` row (`INSERT ... ON CONFLICT DO NOTHING`
 *   followed by `SELECT ... FOR UPDATE`) inside the transaction before
 *   checking/inserting into `user_voice_dictation_terms`.
 * - Zero-term logging: term text and `normalized_term` MUST NEVER appear in
 *   logs, error messages, or trace attributes.
 */
import { randomUUID } from "node:crypto";
import {
  asServerId,
  validateVoiceDictationDictionaryTerm,
  VOICE_DICTATION_DICTIONARY_FLAG_KEY,
  VOICE_DICTATION_DICTIONARY_LIMITS,
  type ServerId,
  type VoiceDictationDictionaryEntry,
  type VoiceDictationDictionaryInvalidTermReason,
  type VoiceDictationDictionaryResponse,
  type VoiceDictationDictionarySettings,
  type VoiceDictationDictionarySource,
} from "@botiverse/raft-shared";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { serverMembers, servers, userVoiceDictationSettings, userVoiceDictationTerms, users } from "../db/schema";
import { addTraceEvent } from "../tracing/semanticTrace";
import { evaluateFeatureFlag } from "./featureFlagService";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_SETTINGS: VoiceDictationDictionarySettings = {
  enabled: true,
  autoLearnEnabled: true,
};

function toEntryDto(row: typeof userVoiceDictationTerms.$inferSelect): VoiceDictationDictionaryEntry {
  return {
    id: row.id,
    term: row.term,
    source: row.source,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toSettingsDto(
  row: typeof userVoiceDictationSettings.$inferSelect | undefined,
): VoiceDictationDictionarySettings {
  if (!row) return { ...DEFAULT_SETTINGS };
  return {
    enabled: row.enabled,
    autoLearnEnabled: row.autoLearnEnabled,
  };
}

/**
 * Verify an optional `X-Server-Id` header on user-scoped dictionary routes.
 * Only forwards a canonical lowercase `serverId` into feature-flag evaluation
 * when the authenticated caller holds an active membership on an active,
 * non-joint-storage server (any role, including guest). Canonicalizing the
 * UUID prevents uppercase/mixed-case headers from bypassing `deny` rules,
 * farming percentage buckets, or failing server-rule matches from Swift/iOS.
 */
export async function resolveVerifiedOptionalDictionaryServerId(
  userId: string,
  rawServerId: string | undefined,
): Promise<ServerId | null> {
  if (typeof rawServerId !== "string") return null;
  const normalized = rawServerId.trim().toLowerCase();
  if (!UUID_RE.test(normalized)) return null;
  try {
    const [row] = await getDb()
      .select({ serverId: serverMembers.serverId })
      .from(serverMembers)
      .innerJoin(servers, eq(servers.id, serverMembers.serverId))
      .innerJoin(users, eq(users.id, serverMembers.userId))
      .where(and(
        eq(serverMembers.serverId, normalized),
        eq(serverMembers.userId, userId),
        isNull(servers.deletedAt),
        ne(servers.kind, "joint_storage"),
        isNull(users.retiredAt),
      ))
      .limit(1);
    return row ? asServerId(row.serverId.toLowerCase()) : null;
  } catch {
    return null;
  }
}

export async function isVoiceDictationDictionaryEnabled(input: {
  userId: string;
  serverId?: ServerId | null;
}): Promise<boolean> {
  try {
    const result = await evaluateFeatureFlag({
      key: VOICE_DICTATION_DICTIONARY_FLAG_KEY,
      userId: input.userId,
      ...(input.serverId ? { serverId: input.serverId } : {}),
    });
    return result.enabled === true;
  } catch {
    return false;
  }
}

export async function getVoiceDictationDictionary(
  userId: string,
): Promise<VoiceDictationDictionaryResponse> {
  const db = getDb();
  const [settingsRows, termRows] = await Promise.all([
    db
      .select()
      .from(userVoiceDictationSettings)
      .where(eq(userVoiceDictationSettings.userId, userId))
      .limit(1),
    db
      .select()
      .from(userVoiceDictationTerms)
      .where(eq(userVoiceDictationTerms.userId, userId))
      .orderBy(desc(userVoiceDictationTerms.updatedAt), desc(userVoiceDictationTerms.id))
      .limit(VOICE_DICTATION_DICTIONARY_LIMITS.maxEntries),
  ]);
  const settings = toSettingsDto(settingsRows[0]);
  const entries = termRows.map(toEntryDto);
  addTraceEvent("voice.dictation.dictionary.read", {
    user_id: userId,
    entry_count: entries.length,
    enabled: settings.enabled,
    auto_learn_enabled: settings.autoLearnEnabled,
  });
  return {
    settings,
    entries,
    limits: { ...VOICE_DICTATION_DICTIONARY_LIMITS },
  };
}

export type UpsertVoiceDictationDictionaryEntryResult =
  | { ok: true; created: boolean; entry: VoiceDictationDictionaryEntry }
  | { ok: false; code: "invalid_term"; reason: VoiceDictationDictionaryInvalidTermReason }
  | { ok: false; code: "auto_learn_disabled" }
  | { ok: false; code: "dictionary_limit_reached"; maxEntries: number };

export async function upsertVoiceDictationDictionaryEntry(input: {
  userId: string;
  term: string;
  source?: VoiceDictationDictionarySource;
  now?: Date;
  /** Test seam: invoked inside the write transaction after acquiring the per-user FOR UPDATE row lock. */
  afterLockAcquired?: () => Promise<void>;
}): Promise<UpsertVoiceDictationDictionaryEntryResult> {
  const source: VoiceDictationDictionarySource = input.source ?? "manual";
  const validated = validateVoiceDictationDictionaryTerm(input.term);
  if (!validated.ok) {
    addTraceEvent("voice.dictation.dictionary.upsert", {
      user_id: input.userId,
      outcome: "invalid_term",
      reason: validated.reason,
      source,
    });
    return { ok: false, code: "invalid_term", reason: validated.reason };
  }

  const now = input.now ?? new Date();
  const db = getDb();
  const txResult = await db.transaction(async (tx): Promise<UpsertVoiceDictationDictionaryEntryResult> => {
    // 1. Ensure a per-user settings row exists (idempotent; preserves any existing toggles).
    await tx
      .insert(userVoiceDictationSettings)
      .values({ userId: input.userId })
      .onConflictDoNothing({ target: userVoiceDictationSettings.userId });

    // 2. Serialize all dictionary writes for this user on their settings row so
    //    concurrent POSTs cannot race past the 200-entry cap or stale auto-learn state.
    const [settingsRow] = await tx
      .select({
        userId: userVoiceDictationSettings.userId,
        autoLearnEnabled: userVoiceDictationSettings.autoLearnEnabled,
      })
      .from(userVoiceDictationSettings)
      .where(eq(userVoiceDictationSettings.userId, input.userId))
      .for("update");

    if (input.afterLockAcquired) {
      await input.afterLockAcquired();
    }

    if (source === "learned" && settingsRow && !settingsRow.autoLearnEnabled) {
      return { ok: false, code: "auto_learn_disabled" };
    }

    // 3. Upsert by (user_id, normalized_term): lock the existing row FOR UPDATE
    //    so a concurrent DELETE cannot race between SELECT and UPDATE. Updating
    //    an existing entry's casing always succeeds even at 200 entries.
    const [existing] = await tx
      .select()
      .from(userVoiceDictationTerms)
      .where(and(
        eq(userVoiceDictationTerms.userId, input.userId),
        eq(userVoiceDictationTerms.normalizedTerm, validated.normalizedTerm),
      ))
      .for("update")
      .limit(1);

    if (existing) {
      const nextSource: VoiceDictationDictionarySource =
        existing.source === "manual" || source === "manual" ? "manual" : "learned";
      const [updated] = await tx
        .update(userVoiceDictationTerms)
        .set({
          term: validated.term,
          source: nextSource,
          updatedAt: now,
        })
        .where(eq(userVoiceDictationTerms.id, existing.id))
        .returning();
      if (updated) {
        return { ok: true, created: false, entry: toEntryDto(updated) };
      }
    }

    // 4. Enforce the 200-entry cap under the exclusive per-user row lock.
    const [countRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(userVoiceDictationTerms)
      .where(eq(userVoiceDictationTerms.userId, input.userId));
    const currentCount = Number(countRow?.count ?? 0);
    if (currentCount >= VOICE_DICTATION_DICTIONARY_LIMITS.maxEntries) {
      return {
        ok: false,
        code: "dictionary_limit_reached",
        maxEntries: VOICE_DICTATION_DICTIONARY_LIMITS.maxEntries,
      };
    }

    const [inserted] = await tx
      .insert(userVoiceDictationTerms)
      .values({
        id: randomUUID(),
        userId: input.userId,
        term: validated.term,
        normalizedTerm: validated.normalizedTerm,
        source,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return { ok: true, created: true, entry: toEntryDto(inserted!) };
  });

  if (txResult.ok) {
    addTraceEvent("voice.dictation.dictionary.upsert", {
      user_id: input.userId,
      outcome: txResult.created ? "created" : "updated",
      source: txResult.entry.source,
    });
  } else {
    addTraceEvent("voice.dictation.dictionary.upsert", {
      user_id: input.userId,
      outcome: txResult.code,
      source,
    });
  }
  return txResult;
}

export async function deleteVoiceDictationDictionaryEntry(input: {
  userId: string;
  entryId: string;
}): Promise<{ ok: true } | { ok: false; code: "dictionary_entry_not_found" }> {
  const db = getDb();
  const deleted = await db
    .delete(userVoiceDictationTerms)
    .where(and(
      eq(userVoiceDictationTerms.id, input.entryId),
      eq(userVoiceDictationTerms.userId, input.userId),
    ))
    .returning({ id: userVoiceDictationTerms.id });
  const found = deleted.length > 0;
  addTraceEvent("voice.dictation.dictionary.delete", {
    user_id: input.userId,
    outcome: found ? "deleted" : "not_found",
  });
  return found ? { ok: true } : { ok: false, code: "dictionary_entry_not_found" };
}

export async function clearVoiceDictationDictionary(
  userId: string,
): Promise<{ deletedCount: number }> {
  const db = getDb();
  const deleted = await db
    .delete(userVoiceDictationTerms)
    .where(eq(userVoiceDictationTerms.userId, userId))
    .returning({ id: userVoiceDictationTerms.id });
  const deletedCount = deleted.length;
  addTraceEvent("voice.dictation.dictionary.clear", {
    user_id: userId,
    deleted_count: deletedCount,
  });
  return { deletedCount };
}

export async function updateVoiceDictationDictionarySettings(input: {
  userId: string;
  enabled?: boolean;
  autoLearnEnabled?: boolean;
  now?: Date;
}): Promise<{ settings: VoiceDictationDictionarySettings }> {
  const now = input.now ?? new Date();
  const db = getDb();
  const [row] = await db
    .insert(userVoiceDictationSettings)
    .values({
      userId: input.userId,
      enabled: input.enabled ?? DEFAULT_SETTINGS.enabled,
      autoLearnEnabled: input.autoLearnEnabled ?? DEFAULT_SETTINGS.autoLearnEnabled,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userVoiceDictationSettings.userId,
      set: {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.autoLearnEnabled !== undefined ? { autoLearnEnabled: input.autoLearnEnabled } : {}),
        updatedAt: now,
      },
    })
    .returning();
  const settings = toSettingsDto(row);
  addTraceEvent("voice.dictation.dictionary.settings_updated", {
    user_id: input.userId,
    enabled: settings.enabled,
    auto_learn_enabled: settings.autoLearnEnabled,
  });
  return { settings };
}

/**
 * Load the user's active personal dictionary terms ordered by `updated_at DESC,
 * id DESC` for injection into a single dictation permit. Returns `[]` when the
 * user has paused personal dictionary injection (`enabled: false`).
 * Never cached so deletions/toggles apply immediately on the next permit.
 */
export async function loadActiveVoiceDictationDictionaryTerms(
  userId: string,
): Promise<readonly string[]> {
  const db = getDb();
  const [settingsRows, termRows] = await Promise.all([
    db
      .select({ enabled: userVoiceDictationSettings.enabled })
      .from(userVoiceDictationSettings)
      .where(eq(userVoiceDictationSettings.userId, userId))
      .limit(1),
    db
      .select({ term: userVoiceDictationTerms.term })
      .from(userVoiceDictationTerms)
      .where(eq(userVoiceDictationTerms.userId, userId))
      .orderBy(desc(userVoiceDictationTerms.updatedAt), desc(userVoiceDictationTerms.id))
      .limit(VOICE_DICTATION_DICTIONARY_LIMITS.maxEntries),
  ]);
  const settings = settingsRows[0];
  if (settings && !settings.enabled) {
    return [];
  }
  return termRows.map((row) => row.term);
}
