import {
  extractVoiceDictationDictionaryCandidates,
  normalizeVoiceDictationDictionaryKey,
} from "@botiverse/raft-shared/src/voiceDictationDictionary";
import { useAuthStore } from "../../store/authStore";
import { privacyModeState } from "../../store/privacyMode";
import {
  purgeVoiceDictationDictionaryLearning,
  recordVoiceDictationDictionaryCandidates,
  removeVoiceDictationDictionaryCandidate,
} from "./voiceDictationDictionaryLearning";
import type { DictionaryLearningStorageLike } from "./voiceDictationDictionaryLearning";
import { useVoiceDictationDictionaryStore } from "./voiceDictationDictionaryStore";
import type { VoiceDictationDictionaryAddResult } from "./voiceDictationDictionaryStore";

// Cross-composer in-flight deduplication keyed by `<encodedUserId>:<normalizedTerm>` so rapid
// sends or simultaneous main+thread sends never issue duplicate/retried learned POSTs (#wg-live:#53).
const inFlightAutoLearnTerms = new Set<string>();

function buildInFlightAutoLearnKey(userId: string, normalizedTerm: string): string {
  return `${encodeURIComponent(userId)}:${normalizedTerm}`;
}

export interface RunVoiceDictationDictionaryAutoLearnInput {
  dictatedText: string;
  sentText: string;
  userId: string;
  serverId: string;
  now?: () => number;
  dictionaryLearningStorage?: DictionaryLearningStorageLike | null;
  onAddDictionaryTerm?: (term: string) => Promise<VoiceDictationDictionaryAddResult>;
  isStillEnabled: () => boolean;
  onAutoLearnDisabled: (userId: string) => void;
}

/**
 * Extract post-dictation manual edits, track repeat counts in local storage,
 * and silently POST ready learned terms (#wg-live:#53). Kept in a dynamically
 * imported module so cold boot pays 0 KB for `voiceDictationDictionary` and
 * `voiceDictationDictionaryLearning`.
 */
export async function runVoiceDictationDictionaryAutoLearn({
  dictatedText,
  sentText,
  userId,
  serverId,
  now,
  dictionaryLearningStorage,
  onAddDictionaryTerm,
  isStillEnabled,
  onAutoLearnDisabled,
}: RunVoiceDictationDictionaryAutoLearnInput): Promise<void> {
  const dictState = useVoiceDictationDictionaryStore.getState();
  if (
    !isStillEnabled()
    || privacyModeState() !== "off"
    || useAuthStore.getState().user?.id !== userId
    || dictState.status !== "ready"
    || dictState.userId !== userId
    || !dictState.settings.enabled
    || !dictState.settings.autoLearnEnabled
  ) {
    return;
  }

  const existingTerms = dictState.entries.map((entry) => entry.term);
  const existingNormalizedTerms = new Set(
    dictState.entries.map((entry) => normalizeVoiceDictationDictionaryKey(entry.term)),
  );
  const candidates = extractVoiceDictationDictionaryCandidates({
    dictatedText,
    sentText,
    existingTerms,
  });
  if (candidates.length === 0) {
    return;
  }

  const submitNowMs = now ? now() : Date.now();
  const readyCandidates = recordVoiceDictationDictionaryCandidates({
    userId,
    serverId,
    candidates,
    existingNormalizedTerms,
    nowMs: submitNowMs,
    storage: dictionaryLearningStorage,
  });
  if (readyCandidates.length === 0) {
    return;
  }

  const learningUserId = userId;
  const learningServerId = serverId;
  const dropCandidate = (normalizedTerm: string) => {
    if (useAuthStore.getState().user?.id !== learningUserId) return;
    removeVoiceDictationDictionaryCandidate({
      userId: learningUserId,
      serverId: learningServerId,
      normalizedTerm,
      nowMs: now ? now() : Date.now(),
      storage: dictionaryLearningStorage,
    });
  };

  for (let i = 0; i < readyCandidates.length; i += 1) {
    const liveDictState = useVoiceDictationDictionaryStore.getState();
    if (
      !isStillEnabled()
      || privacyModeState() !== "off"
      || useAuthStore.getState().user?.id !== learningUserId
      || liveDictState.status !== "ready"
      || liveDictState.userId !== learningUserId
      || !liveDictState.settings.enabled
      || !liveDictState.settings.autoLearnEnabled
    ) {
      return;
    }

    const candidate = readyCandidates[i]!;
    const inFlightKey = buildInFlightAutoLearnKey(learningUserId, candidate.normalizedTerm);
    if (inFlightAutoLearnTerms.has(inFlightKey)) {
      continue;
    }
    if (liveDictState.entries.some((entry) => normalizeVoiceDictationDictionaryKey(entry.term) === candidate.normalizedTerm)) {
      dropCandidate(candidate.normalizedTerm);
      continue;
    }

    inFlightAutoLearnTerms.add(inFlightKey);
    let result: VoiceDictationDictionaryAddResult;
    try {
      result = onAddDictionaryTerm
        ? await onAddDictionaryTerm(candidate.term)
        : await useVoiceDictationDictionaryStore.getState().addTerm(candidate.term, "learned");
    } catch {
      dropCandidate(candidate.normalizedTerm);
      continue;
    } finally {
      inFlightAutoLearnTerms.delete(inFlightKey);
    }

    if (result.ok) {
      dropCandidate(candidate.normalizedTerm);
      continue;
    }

    if (result.error.kind === "auto_learn_disabled") {
      const storeState = useVoiceDictationDictionaryStore.getState();
      if (
        storeState.userId === learningUserId
        && useAuthStore.getState().user?.id === learningUserId
        && storeState.settings.autoLearnEnabled
      ) {
        useVoiceDictationDictionaryStore.setState((prev) => ({
          settings: {
            ...prev.settings,
            autoLearnEnabled: false,
          },
        }));
      }
      purgeVoiceDictationDictionaryLearning({
        userId: learningUserId,
        storage: dictionaryLearningStorage,
      });
      onAutoLearnDisabled(learningUserId);
      return;
    }

    // Silent drop with NO retry on 409 dictionary_limit_reached, 400 invalid_term,
    // 404 voice_dictation_dictionary_disabled, 429, or network/unknown error.
    dropCandidate(candidate.normalizedTerm);
    if (
      result.error.kind === "dictionary_full"
      || result.error.kind === "disabled"
      || result.error.kind === "rate_limited"
    ) {
      for (let j = i + 1; j < readyCandidates.length; j += 1) {
        dropCandidate(readyCandidates[j]!.normalizedTerm);
      }
      return;
    }
  }
}
