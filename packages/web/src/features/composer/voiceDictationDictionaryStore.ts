/**
 * Shared client store and REST adapter for the user's personal voice dictation
 * dictionary (#wg-live:#47).
 *
 * Syncs Settings › Voice dictation › Personal dictionary and the composer
 * post-send edit-learning hook without redundant GET requests, clears on
 * logout/user switch, and purges local candidate learning storage whenever
 * `autoLearnEnabled` is turned OFF or the dictionary is cleared.
 */
import { create } from "zustand";
import type { IntlShape } from "react-intl";
import type {
  VoiceDictationDictionaryClearResponse,
  VoiceDictationDictionaryEntry,
  VoiceDictationDictionaryResponse,
  VoiceDictationDictionarySettings,
  VoiceDictationDictionarySettingsResponse,
  VoiceDictationDictionaryUpsertResponse,
} from "@botiverse/raft-shared";
import {
  normalizeVoiceDictationDictionaryKey,
  VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS,
  VOICE_DICTATION_DICTIONARY_LIMITS,
  VOICE_DICTATION_DICTIONARY_MAX_WORDS,
} from "@botiverse/raft-shared/src/voiceDictationDictionary";
import type {
  VoiceDictationDictionaryInvalidTermReason,
  VoiceDictationDictionaryLimits,
  VoiceDictationDictionarySource,
} from "@botiverse/raft-shared/src/voiceDictationDictionary";
import api from "../../api/client";
import { useAuthStore } from "../../store/authStore";
import {
  hasStoredVoiceDictationDictionaryLearning,
  purgeVoiceDictationDictionaryLearningStorage,
} from "../../store/voiceDictationDictionaryPurge";
import { notifyVoiceDictationDictionaryChanged } from "../../store/voiceDictationReusablePoolSignals";

const DICTIONARY_API_BASE = "/voice/dictation/dictionary";

export const DEFAULT_VOICE_DICTATION_DICTIONARY_SETTINGS: VoiceDictationDictionarySettings =
  Object.freeze({
    enabled: true,
    autoLearnEnabled: true,
  });

export type VoiceDictationDictionaryApiError =
  | { readonly kind: "invalid_term"; readonly reason: VoiceDictationDictionaryInvalidTermReason }
  | { readonly kind: "auto_learn_disabled" }
  | { readonly kind: "dictionary_full"; readonly maxEntries: number }
  | { readonly kind: "disabled" }
  | { readonly kind: "not_found" }
  | { readonly kind: "rate_limited" }
  | { readonly kind: "unknown" };

export type VoiceDictationDictionaryAddResult =
  | { readonly ok: true; readonly entry: VoiceDictationDictionaryEntry; readonly created: boolean }
  | { readonly ok: false; readonly error: VoiceDictationDictionaryApiError };

export type VoiceDictationDictionaryDeleteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: VoiceDictationDictionaryApiError };

export type VoiceDictationDictionaryClearResult =
  | { readonly ok: true; readonly deletedCount: number }
  | { readonly ok: false; readonly error: VoiceDictationDictionaryApiError };

export type VoiceDictationDictionarySettingsResult =
  | { readonly ok: true; readonly settings: VoiceDictationDictionarySettings }
  | { readonly ok: false; readonly error: VoiceDictationDictionaryApiError };

const INVALID_TERM_REASON_SET = new Set<string>(VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS);

function isInvalidTermReason(value: unknown): value is VoiceDictationDictionaryInvalidTermReason {
  return typeof value === "string" && INVALID_TERM_REASON_SET.has(value);
}

/** Map an Axios / REST failure from `/api/voice/dictation/dictionary` to a typed error. */
export function parseVoiceDictationDictionaryApiError(
  error: unknown,
): VoiceDictationDictionaryApiError {
  const response = (error as {
    response?: {
      status?: number;
      data?: {
        code?: unknown;
        errorCode?: unknown;
        details?: { reason?: unknown; maxEntries?: unknown };
      };
    };
  } | null)?.response;
  const status = response?.status;
  const data = response?.data;
  const code = typeof data?.code === "string"
    ? data.code
    : typeof data?.errorCode === "string"
      ? data.errorCode
      : undefined;

  if (code === "invalid_term" && isInvalidTermReason(data?.details?.reason)) {
    return { kind: "invalid_term", reason: data.details.reason };
  }
  if (code === "auto_learn_disabled") {
    return { kind: "auto_learn_disabled" };
  }
  if (
    status === 409
    || code === "dictionary_limit_reached"
    || code === "dictionary_full"
  ) {
    const rawMax = data?.details?.maxEntries;
    const maxEntries = typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
      ? Math.floor(rawMax)
      : VOICE_DICTATION_DICTIONARY_LIMITS.maxEntries;
    return { kind: "dictionary_full", maxEntries };
  }
  if (code === "voice_dictation_dictionary_disabled") {
    return { kind: "disabled" };
  }
  if (code === "dictionary_entry_not_found") {
    return { kind: "not_found" };
  }
  if (status === 429 || code === "dictionary_rate_limited") {
    return { kind: "rate_limited" };
  }
  return { kind: "unknown" };
}

/** Map a closed-set `invalid_term` reason to a specific localized inline message. */
export function formatVoiceDictationDictionaryInvalidTermReason(
  reason: VoiceDictationDictionaryInvalidTermReason,
  intl: Pick<IntlShape, "formatMessage">,
  limits: Pick<VoiceDictationDictionaryLimits, "maxTermCodePoints"> = VOICE_DICTATION_DICTIONARY_LIMITS,
): string {
  switch (reason) {
    case "empty":
      return intl.formatMessage({ id: "settings.voiceDictation.dictionary.error.empty" });
    case "too_long":
      return intl.formatMessage(
        { id: "settings.voiceDictation.dictionary.error.tooLong" },
        { maxChars: limits.maxTermCodePoints },
      );
    case "control_chars":
      return intl.formatMessage({ id: "settings.voiceDictation.dictionary.error.controlChars" });
    case "forbidden_chars":
      return intl.formatMessage({ id: "settings.voiceDictation.dictionary.error.forbiddenChars" });
    case "too_many_words":
      return intl.formatMessage(
        { id: "settings.voiceDictation.dictionary.error.tooManyWords" },
        { maxWords: VOICE_DICTATION_DICTIONARY_MAX_WORDS },
      );
    case "not_useful":
      return intl.formatMessage({ id: "settings.voiceDictation.dictionary.error.notUseful" });
  }
}

/** Map any parsed personal-dictionary API error to a clear localized inline message. */
export function formatVoiceDictationDictionaryApiError(
  error: VoiceDictationDictionaryApiError,
  intl: Pick<IntlShape, "formatMessage">,
  limits: Pick<VoiceDictationDictionaryLimits, "maxEntries" | "maxTermCodePoints"> = VOICE_DICTATION_DICTIONARY_LIMITS,
): string {
  switch (error.kind) {
    case "invalid_term":
      return formatVoiceDictationDictionaryInvalidTermReason(error.reason, intl, limits);
    case "dictionary_full":
      return intl.formatMessage(
        { id: "settings.voiceDictation.dictionary.error.full" },
        { limit: error.maxEntries || limits.maxEntries },
      );
    case "rate_limited":
      return intl.formatMessage({ id: "settings.voiceDictation.dictionary.error.rateLimited" });
    case "disabled":
      return intl.formatMessage({ id: "settings.voiceDictation.dictionary.error.disabled" });
    case "auto_learn_disabled":
    case "not_found":
    case "unknown":
      return intl.formatMessage({ id: "settings.voiceDictation.dictionary.error.addFailed" });
  }
}

function isValidDictionaryResponse(data: unknown): data is VoiceDictationDictionaryResponse {
  if (!data || typeof data !== "object") return false;
  const obj = data as Partial<VoiceDictationDictionaryResponse>;
  return (
    !!obj.settings
    && typeof obj.settings.enabled === "boolean"
    && typeof obj.settings.autoLearnEnabled === "boolean"
    && Array.isArray(obj.entries)
    && !!obj.limits
    && typeof obj.limits.maxEntries === "number"
  );
}

function upsertNewestFirst(
  entries: readonly VoiceDictationDictionaryEntry[],
  next: VoiceDictationDictionaryEntry,
): VoiceDictationDictionaryEntry[] {
  const normalized = normalizeVoiceDictationDictionaryKey(next.term);
  const filtered = entries.filter(
    (entry) => entry.id !== next.id && normalizeVoiceDictationDictionaryKey(entry.term) !== normalized,
  );
  return [next, ...filtered];
}

export interface VoiceDictationDictionaryStoreState {
  userId: string | null;
  status: "idle" | "loading" | "ready" | "error";
  settings: VoiceDictationDictionarySettings;
  entries: readonly VoiceDictationDictionaryEntry[];
  limits: VoiceDictationDictionaryLimits;
  lastLoadedAt: number | null;
  ensureLoaded: (options?: { force?: boolean; quiet?: boolean }) => Promise<VoiceDictationDictionaryResponse | null>;
  addTerm: (term: string, source?: VoiceDictationDictionarySource) => Promise<VoiceDictationDictionaryAddResult>;
  deleteEntry: (entryId: string) => Promise<VoiceDictationDictionaryDeleteResult>;
  clearAll: () => Promise<VoiceDictationDictionaryClearResult>;
  updateSettings: (
    patch: { enabled?: boolean; autoLearnEnabled?: boolean },
  ) => Promise<VoiceDictationDictionarySettingsResult>;
  reset: (nextUserId?: string | null) => void;
}

let sessionGeneration = 0;
let inFlightLoad: { generation: number; userId: string; promise: Promise<VoiceDictationDictionaryResponse | null> } | null = null;

function initialState(userId: string | null) {
  return {
    userId,
    status: "idle" as const,
    settings: { ...DEFAULT_VOICE_DICTATION_DICTIONARY_SETTINGS },
    entries: [] as readonly VoiceDictationDictionaryEntry[],
    limits: { ...VOICE_DICTATION_DICTIONARY_LIMITS },
    lastLoadedAt: null as number | null,
  };
}

export const useVoiceDictationDictionaryStore = create<VoiceDictationDictionaryStoreState>((set, get) => ({
  ...initialState(useAuthStore.getState().user?.id ?? null),

  ensureLoaded: async (options) => {
    const userId = useAuthStore.getState().user?.id ?? null;
    if (!userId) return null;

    // Prune >14d expired local learning buckets & >90d expired delete cooldowns whenever
    // dictionary settings load, even when the feature flag or privacy mode is off (#17802).
    const prunePromise = hasStoredVoiceDictationDictionaryLearning({ userId })
      ? import("./voiceDictationDictionaryLearning").then((mod) => {
        mod.pruneExpiredVoiceDictationDictionaryLearning({ userId });
      })
      : null;

    const current = get();
    if (current.userId !== userId) {
      sessionGeneration += 1;
      inFlightLoad = null;
      set(initialState(userId));
    } else if (!options?.force && current.status === "ready") {
      if (prunePromise) await prunePromise;
      return {
        settings: current.settings,
        entries: [...current.entries],
        limits: current.limits,
      };
    }

    if (inFlightLoad && inFlightLoad.generation === sessionGeneration && inFlightLoad.userId === userId) {
      if (prunePromise) await prunePromise;
      return inFlightLoad.promise;
    }

    const gen = sessionGeneration;
    if (!options?.quiet && get().status !== "ready") {
      set({ status: "loading", userId });
    }

    const promise = (async (): Promise<VoiceDictationDictionaryResponse | null> => {
      try {
        const { data } = await api.get<VoiceDictationDictionaryResponse>(DICTIONARY_API_BASE);
        if (gen !== sessionGeneration || useAuthStore.getState().user?.id !== userId) {
          return null;
        }
        if (!isValidDictionaryResponse(data)) {
          if (get().status !== "ready") set({ status: "error" });
          return null;
        }
        set({
          userId,
          status: "ready",
          settings: {
            enabled: data.settings.enabled,
            autoLearnEnabled: data.settings.autoLearnEnabled,
          },
          entries: [...data.entries],
          limits: { ...data.limits },
          lastLoadedAt: Date.now(),
        });
        if (!data.settings.autoLearnEnabled) {
          purgeVoiceDictationDictionaryLearningStorage({ userId });
        }
        if (prunePromise) await prunePromise;
        return data;
      } catch {
        if (gen === sessionGeneration && useAuthStore.getState().user?.id === userId) {
          if (get().status !== "ready") set({ status: "error" });
        }
        if (prunePromise) await prunePromise;
        return null;
      } finally {
        if (inFlightLoad?.generation === gen && inFlightLoad.userId === userId) {
          inFlightLoad = null;
        }
      }
    })();

    inFlightLoad = { generation: gen, userId, promise };
    return promise;
  },

  addTerm: async (term, source = "manual") => {
    const userId = useAuthStore.getState().user?.id ?? get().userId;
    const gen = sessionGeneration;
    try {
      const { data } = await api.post<VoiceDictationDictionaryUpsertResponse>(
        DICTIONARY_API_BASE,
        { term, source },
      );
      if (gen === sessionGeneration) {
        set((state) => ({
          status: "ready",
          entries: upsertNewestFirst(state.entries, data.entry),
        }));
      }
      notifyVoiceDictationDictionaryChanged(userId, "dictionary_term_added");
      if (
        userId
        && gen === sessionGeneration
        && useAuthStore.getState().user?.id === userId
        && hasStoredVoiceDictationDictionaryLearning({ userId })
      ) {
        const learning = await import("./voiceDictationDictionaryLearning");
        learning.removeVoiceDictationDictionaryTermForUser({ userId, term: data.entry.term });
        if (source === "manual") {
          learning.clearVoiceDictationDictionaryDeleteCooldown({ userId, term: data.entry.term });
        }
      }
      return { ok: true, entry: data.entry, created: data.created };
    } catch (error) {
      const parsed = parseVoiceDictationDictionaryApiError(error);
      if (parsed.kind === "auto_learn_disabled") {
        if (gen === sessionGeneration && (!userId || useAuthStore.getState().user?.id === userId)) {
          set((state) => ({
            settings: {
              ...state.settings,
              autoLearnEnabled: false,
            },
          }));
        }
        if (userId) {
          purgeVoiceDictationDictionaryLearningStorage({ userId });
        }
      }
      return { ok: false, error: parsed };
    }
  },

  deleteEntry: async (entryId) => {
    const userId = useAuthStore.getState().user?.id ?? get().userId;
    const deletedEntry = get().entries.find((entry) => entry.id === entryId);
    const gen = sessionGeneration;
    const recordManualDeleteCleanup = async () => {
      if (!userId || !deletedEntry) return;
      if (gen !== sessionGeneration || useAuthStore.getState().user?.id !== userId) return;
      const shouldRecordCooldown = get().settings.autoLearnEnabled;
      if (!shouldRecordCooldown && !hasStoredVoiceDictationDictionaryLearning({ userId })) return;
      const learning = await import("./voiceDictationDictionaryLearning");
      if (gen !== sessionGeneration || useAuthStore.getState().user?.id !== userId) return;
      learning.removeVoiceDictationDictionaryTermForUser({ userId, term: deletedEntry.term });
      if (get().settings.autoLearnEnabled) {
        learning.recordVoiceDictationDictionaryDeleteCooldown({ userId, term: deletedEntry.term });
      }
    };
    try {
      await api.delete(`${DICTIONARY_API_BASE}/${encodeURIComponent(entryId)}`);
      if (gen === sessionGeneration) {
        set((state) => ({
          entries: state.entries.filter((entry) => entry.id !== entryId),
        }));
      }
      await recordManualDeleteCleanup();
      notifyVoiceDictationDictionaryChanged(userId, "dictionary_term_deleted");
      return { ok: true };
    } catch (error) {
      const parsed = parseVoiceDictationDictionaryApiError(error);
      if (parsed.kind === "not_found") {
        if (gen === sessionGeneration) {
          set((state) => ({
            entries: state.entries.filter((entry) => entry.id !== entryId),
          }));
        }
        await recordManualDeleteCleanup();
        notifyVoiceDictationDictionaryChanged(userId, "dictionary_term_deleted");
        return { ok: true };
      }
      return { ok: false, error: parsed };
    }
  },

  clearAll: async () => {
    const userId = useAuthStore.getState().user?.id ?? get().userId;
    const gen = sessionGeneration;
    try {
      const { data } = await api.delete<VoiceDictationDictionaryClearResponse>(DICTIONARY_API_BASE);
      if (gen === sessionGeneration) {
        set({ entries: [] });
      }
      purgeVoiceDictationDictionaryLearningStorage({ userId });
      notifyVoiceDictationDictionaryChanged(userId, "dictionary_cleared");
      return { ok: true, deletedCount: data?.deletedCount ?? 0 };
    } catch (error) {
      return { ok: false, error: parseVoiceDictationDictionaryApiError(error) };
    }
  },

  updateSettings: async (patch) => {
    const userId = useAuthStore.getState().user?.id ?? get().userId;
    const gen = sessionGeneration;
    try {
      const { data } = await api.patch<VoiceDictationDictionarySettingsResponse>(
        `${DICTIONARY_API_BASE}/settings`,
        patch,
      );
      const nextSettings: VoiceDictationDictionarySettings = {
        enabled: data.settings.enabled,
        autoLearnEnabled: data.settings.autoLearnEnabled,
      };
      if (gen === sessionGeneration) {
        set({ status: "ready", settings: nextSettings });
      }
      if (patch.autoLearnEnabled === false || nextSettings.autoLearnEnabled === false) {
        purgeVoiceDictationDictionaryLearningStorage({ userId });
      }
      notifyVoiceDictationDictionaryChanged(userId, "dictionary_settings_updated");
      return { ok: true, settings: nextSettings };
    } catch (error) {
      return { ok: false, error: parseVoiceDictationDictionaryApiError(error) };
    }
  },

  reset: (nextUserId = null) => {
    sessionGeneration += 1;
    inFlightLoad = null;
    set(initialState(nextUserId));
  },
}));

// Keep cache & local candidate learning isolated across logout and user switches.
let observedAuthUserId: string | null = useAuthStore.getState().user?.id ?? null;
useAuthStore.subscribe((state) => {
  const nextUserId = state.user?.id ?? null;
  if (nextUserId === observedAuthUserId) return;
  const previousUserId = observedAuthUserId;
  observedAuthUserId = nextUserId;
  if (previousUserId) {
    purgeVoiceDictationDictionaryLearningStorage({ userId: previousUserId });
  }
  useVoiceDictationDictionaryStore.getState().reset(nextUserId);
});

/** Test helper: reset dictionary store and in-flight load state between tests. */
export function resetVoiceDictationDictionaryStoreForTests(): void {
  observedAuthUserId = useAuthStore.getState().user?.id ?? null;
  useVoiceDictationDictionaryStore.getState().reset(observedAuthUserId);
}

/** Test / visual-proof helper: seed dictionary state directly without HTTP. */
export function seedVoiceDictationDictionaryStoreForTests(seed: {
  userId?: string | null;
  status?: VoiceDictationDictionaryStoreState["status"];
  settings?: Partial<VoiceDictationDictionarySettings>;
  entries?: readonly VoiceDictationDictionaryEntry[];
  limits?: Partial<VoiceDictationDictionaryLimits>;
}): void {
  sessionGeneration += 1;
  inFlightLoad = null;
  const userId = seed.userId !== undefined ? seed.userId : (useAuthStore.getState().user?.id ?? null);
  observedAuthUserId = userId;
  useVoiceDictationDictionaryStore.setState({
    userId,
    status: seed.status ?? "ready",
    settings: {
      ...DEFAULT_VOICE_DICTATION_DICTIONARY_SETTINGS,
      ...seed.settings,
    },
    entries: seed.entries ? [...seed.entries] : [],
    limits: {
      ...VOICE_DICTATION_DICTIONARY_LIMITS,
      ...seed.limits,
    },
    lastLoadedAt: Date.now(),
  });
}
