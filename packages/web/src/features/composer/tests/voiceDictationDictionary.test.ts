import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createIntl, createIntlCache } from "react-intl";
import { AxiosError, AxiosHeaders } from "axios";

vi.hoisted(() => {
  if (typeof globalThis.localStorage === "undefined") {
    const backing = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        get length() { return backing.size; },
        clear() { backing.clear(); },
        getItem(key: string) { return backing.get(key) ?? null; },
        key(index: number) { return [...backing.keys()][index] ?? null; },
        removeItem(key: string) { backing.delete(key); },
        setItem(key: string, value: string) { backing.set(key, String(value)); },
      },
    });
  }
});
import {
  extractVoiceDictationDictionaryCandidates,
  VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS,
  VOICE_DICTATION_DICTIONARY_LIMITS,
} from "@botiverse/raft-shared/src/voiceDictationDictionary";
import type { VoiceDictationDictionaryInvalidTermReason } from "@botiverse/raft-shared/src/voiceDictationDictionary";
import api from "../../../api/client";
import { en } from "../../../i18n/messages/en";
import { zhCn } from "../../../i18n/messages/zh-cn";
import { useAuthStore } from "../../../store/authStore";
import {
  buildVoiceDictationDeleteCooldownKey,
  buildVoiceDictationLearningBucketKey,
  purgeVoiceDictationDictionaryLearningStorage,
} from "../../../store/voiceDictationDictionaryPurge";
import {
  hasSeenVoiceDictationAutoLearnNotice,
  markVoiceDictationAutoLearnNoticeSeen,
  resetVoiceDictationAutoLearnNoticeSeenForTests,
} from "../voiceDictationAutoLearnNotice";
import {
  clearVoiceDictationDictionaryDeleteCooldown,
  pruneExpiredVoiceDictationDictionaryLearning,
  purgeVoiceDictationDictionaryLearning,
  readVoiceDictationDictionaryDeleteCooldowns,
  readVoiceDictationDictionaryLearningBucket,
  recordVoiceDictationDictionaryCandidates,
  recordVoiceDictationDictionaryDeleteCooldown,
  removeVoiceDictationDictionaryCandidate,
  VOICE_DICTATION_LEARNING_DELETE_COOLDOWN_MS,
  VOICE_DICTATION_LEARNING_MAX_ENTRIES,
  VOICE_DICTATION_LEARNING_TTL_MS,
} from "../voiceDictationDictionaryLearning";
import type { DictionaryLearningStorageLike } from "../voiceDictationDictionaryLearning";
import {
  DEFAULT_VOICE_DICTATION_DICTIONARY_SETTINGS,
  formatVoiceDictationDictionaryApiError,
  parseVoiceDictationDictionaryApiError,
  resetVoiceDictationDictionaryStoreForTests,
  useVoiceDictationDictionaryStore,
} from "../voiceDictationDictionaryStore";

function createMemoryStorage(options?: {
  throwOnSet?: boolean;
}): DictionaryLearningStorageLike & { dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (options?.throwOnSet) {
        throw new Error("QuotaExceededError");
      }
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

function makeAxiosError(status: number, data: unknown): AxiosError {
  return new AxiosError(
    `HTTP ${status}`,
    "ERR_BAD_REQUEST",
    undefined,
    undefined,
    {
      status,
      statusText: String(status),
      headers: new AxiosHeaders(),
      config: { headers: new AxiosHeaders() },
      data,
    },
  );
}

const intlCache = createIntlCache();
const enIntl = createIntl({ locale: "en", messages: en }, intlCache);
const zhIntl = createIntl({ locale: "zh-CN", messages: zhCn }, intlCache);

const originalApiGet = api.get;
const originalApiPost = api.post;
const originalApiPatch = api.patch;
const originalApiDelete = api.delete;
const originalAuthUser = useAuthStore.getState().user;

beforeEach(() => {
  purgeVoiceDictationDictionaryLearning();
  resetVoiceDictationAutoLearnNoticeSeenForTests();
  useAuthStore.setState({ user: { id: "user-1", name: "alice" } as never });
  resetVoiceDictationDictionaryStoreForTests();
});

afterEach(() => {
  api.get = originalApiGet;
  api.post = originalApiPost;
  api.patch = originalApiPatch;
  api.delete = originalApiDelete;
  purgeVoiceDictationDictionaryLearning();
  resetVoiceDictationAutoLearnNoticeSeenForTests();
  useAuthStore.setState({ user: originalAuthUser });
  resetVoiceDictationDictionaryStoreForTests();
});

test("default dictionary settings enable auto-learning by default (#wg-live:#53)", () => {
  assert.deepEqual(DEFAULT_VOICE_DICTATION_DICTIONARY_SETTINGS, {
    enabled: true,
    autoLearnEnabled: true,
  });
  assert.equal(useVoiceDictationDictionaryStore.getState().settings.autoLearnEnabled, true);
});

test("learning store isolates buckets strictly by (userId, serverId) and triggers only at count >= 2", () => {
  const storage = createMemoryStorage();
  const baseTime = 1_700_000_000_000;
  const candidate = [{ term: "ScopeDB", normalizedTerm: "scopedb" }];

  // 1st edit on (user-1, srv-a): count = 1, nothing ready yet
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({
      userId: "user-1",
      serverId: "srv-a",
      candidates: candidate,
      nowMs: baseTime,
      storage,
    }),
    [],
  );

  // Same user on a different server starts at count = 1 (strictly isolated)
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({
      userId: "user-1",
      serverId: "srv-b",
      candidates: candidate,
      nowMs: baseTime + 1_000,
      storage,
    }),
    [],
  );

  // Different user on same server starts at count = 1 (strictly isolated)
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({
      userId: "user-2",
      serverId: "srv-a",
      candidates: candidate,
      nowMs: baseTime + 2_000,
      storage,
    }),
    [],
  );

  // Duplicate candidate inside a single message still increments at most +1
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({
      userId: "user-3",
      serverId: "srv-a",
      candidates: [
        { term: "ScopeDB", normalizedTerm: "scopedb" },
        { term: "scopedb", normalizedTerm: "scopedb" },
      ],
      nowMs: baseTime + 3_000,
      storage,
    }),
    [],
  );

  // 2nd edit on (user-1, srv-a) returns ScopeDB ready to learn silently
  const ready = recordVoiceDictationDictionaryCandidates({
    userId: "user-1",
    serverId: "srv-a",
    candidates: candidate,
    nowMs: baseTime + 4_000,
    storage,
  });
  assert.deepEqual(ready, [{ term: "ScopeDB", normalizedTerm: "scopedb" }]);

  // Multiple candidates reaching count >= 2 in one message are all returned
  recordVoiceDictationDictionaryCandidates({
    userId: "user-4",
    serverId: "srv-a",
    candidates: [
      { term: "ScopeDB", normalizedTerm: "scopedb" },
      { term: "Soniox", normalizedTerm: "soniox" },
    ],
    nowMs: baseTime,
    storage,
  });
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({
      userId: "user-4",
      serverId: "srv-a",
      candidates: [
        { term: "ScopeDB", normalizedTerm: "scopedb" },
        { term: "Soniox", normalizedTerm: "soniox" },
      ],
      nowMs: baseTime + 1_000,
      storage,
    }),
    [
      { term: "ScopeDB", normalizedTerm: "scopedb" },
      { term: "Soniox", normalizedTerm: "soniox" },
    ],
  );

  // Verify strict 5-field schema: zero sentences, wrong words, or channelId
  const rawJson = storage.getItem(buildVoiceDictationLearningBucketKey("user-1", "srv-a"));
  assert.ok(rawJson);
  const parsed = JSON.parse(rawJson) as Array<Record<string, unknown>>;
  assert.equal(parsed.length, 1);
  assert.deepEqual(
    Object.keys(parsed[0]!).sort(),
    ["count", "displayTerm", "firstSeenAt", "lastSeenAt", "normalizedTerm"],
  );
  assert.equal("channelId" in parsed[0]!, false);
  assert.equal("dictatedText" in parsed[0]!, false);
  assert.equal("sentText" in parsed[0]!, false);
});

test("90-day manual-delete cooldown is userId-scoped across all servers, survives 14-day TTL, expires after 90d, clears on manual re-add, and purges strictly (#wg-live:#53)", () => {
  const storage = createMemoryStorage();
  const t0 = 1_700_000_000_000;
  const scopeDb = [{ term: "ScopeDB", normalizedTerm: "scopedb" }];

  recordVoiceDictationDictionaryDeleteCooldown({
    userId: "u1",
    term: "ScopeDB",
    nowMs: t0,
    storage,
  });

  // Strict 2-field schema under user-level cooldown key
  const rawCooldown = storage.getItem(buildVoiceDictationDeleteCooldownKey("u1"));
  assert.ok(rawCooldown);
  const parsedCooldown = JSON.parse(rawCooldown) as Array<Record<string, unknown>>;
  assert.equal(parsedCooldown.length, 1);
  assert.deepEqual(Object.keys(parsedCooldown[0]!).sort(), ["expiresAt", "normalizedTerm"]);

  // Suppresses silent auto-learning across ALL servers for u1 (even after 30 days > 14-day candidate TTL)
  const day30 = t0 + 30 * 24 * 60 * 60 * 1_000;
  for (const serverId of ["srv-a", "srv-b"]) {
    assert.deepEqual(
      recordVoiceDictationDictionaryCandidates({ userId: "u1", serverId, candidates: scopeDb, nowMs: day30, storage }),
      [],
    );
    assert.deepEqual(
      recordVoiceDictationDictionaryCandidates({ userId: "u1", serverId, candidates: scopeDb, nowMs: day30 + 1_000, storage }),
      [],
    );
    assert.equal(
      readVoiceDictationDictionaryLearningBucket({ userId: "u1", serverId, nowMs: day30 + 1_000, storage }).length,
      0,
    );
  }

  // Does NOT affect another user u2 on the same device
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({ userId: "u2", serverId: "srv-a", candidates: scopeDb, nowMs: day30, storage }),
    [],
  );
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({ userId: "u2", serverId: "srv-a", candidates: scopeDb, nowMs: day30 + 1_000, storage }),
    scopeDb,
  );

  // Expires after 90 days -> u1 must reach count >= 2 again
  const after90 = t0 + VOICE_DICTATION_LEARNING_DELETE_COOLDOWN_MS + 1;
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({ userId: "u1", serverId: "srv-a", candidates: scopeDb, nowMs: after90, storage }),
    [],
  );
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({ userId: "u1", serverId: "srv-a", candidates: scopeDb, nowMs: after90 + 1_000, storage }),
    scopeDb,
  );

  // Manual re-add clears an active 90-day delete cooldown
  const tManual = after90 + 2_000;
  recordVoiceDictationDictionaryDeleteCooldown({ userId: "u1", term: "Soniox", nowMs: tManual, storage });
  assert.equal(readVoiceDictationDictionaryDeleteCooldowns({ userId: "u1", nowMs: tManual, storage }).length, 1);
  clearVoiceDictationDictionaryDeleteCooldown({ userId: "u1", term: "soniox", nowMs: tManual + 100, storage });
  assert.equal(readVoiceDictationDictionaryDeleteCooldowns({ userId: "u1", nowMs: tManual + 100, storage }).length, 0);

  // Leaf purge removes u1 delete cooldown while leaving u2 untouched
  recordVoiceDictationDictionaryDeleteCooldown({ userId: "u1", term: "Holt", nowMs: tManual, storage });
  recordVoiceDictationDictionaryDeleteCooldown({ userId: "u2", term: "Raft", nowMs: tManual, storage });
  purgeVoiceDictationDictionaryLearningStorage({ userId: "u1", storage });
  assert.equal(readVoiceDictationDictionaryDeleteCooldowns({ userId: "u1", nowMs: tManual, storage }).length, 0);
  assert.equal(readVoiceDictationDictionaryDeleteCooldowns({ userId: "u2", nowMs: tManual, storage }).length, 1);
});

test("leaf logout purge clears failedStorageFallback buckets and delete cooldowns (#17802)", () => {
  const failingStorage = createMemoryStorage({ throwOnSet: true });
  const t0 = 1_700_000_000_000;

  // Writes fall back to failedStorageFallback / failedDeleteCooldownFallback
  recordVoiceDictationDictionaryCandidates({
    userId: "u1",
    serverId: "s1",
    candidates: [{ term: "ScopeDB", normalizedTerm: "scopedb" }],
    nowMs: t0,
    storage: failingStorage,
  });
  recordVoiceDictationDictionaryDeleteCooldown({
    userId: "u1",
    term: "Playwright",
    nowMs: t0,
    storage: failingStorage,
  });
  recordVoiceDictationDictionaryCandidates({
    userId: "u2",
    serverId: "s1",
    candidates: [{ term: "Soniox", normalizedTerm: "soniox" }],
    nowMs: t0,
    storage: failingStorage,
  });

  assert.equal(
    readVoiceDictationDictionaryLearningBucket({ userId: "u1", serverId: "s1", nowMs: t0, storage: failingStorage }).length,
    1,
  );
  assert.equal(
    readVoiceDictationDictionaryDeleteCooldowns({ userId: "u1", nowMs: t0, storage: failingStorage }).length,
    1,
  );

  // Leaf logout purge WITHOUT passing failingStorage still clears u1's failedStorageFallback via WeakRef listener!
  purgeVoiceDictationDictionaryLearningStorage({ userId: "u1" });
  assert.equal(
    readVoiceDictationDictionaryLearningBucket({ userId: "u1", serverId: "s1", nowMs: t0, storage: failingStorage }).length,
    0,
  );
  assert.equal(
    readVoiceDictationDictionaryDeleteCooldowns({ userId: "u1", nowMs: t0, storage: failingStorage }).length,
    0,
  );
  // u2 remains intact until full purge
  assert.equal(
    readVoiceDictationDictionaryLearningBucket({ userId: "u2", serverId: "s1", nowMs: t0, storage: failingStorage }).length,
    1,
  );
  purgeVoiceDictationDictionaryLearningStorage();
  assert.equal(
    readVoiceDictationDictionaryLearningBucket({ userId: "u2", serverId: "s1", nowMs: t0, storage: failingStorage }).length,
    0,
  );
});

test("pruneExpiredVoiceDictationDictionaryLearning removes >14d expired buckets and >90d expired delete cooldowns (#17802)", () => {
  const storage = createMemoryStorage();
  const t0 = 1_700_000_000_000;
  const expiredBucketKey = buildVoiceDictationLearningBucketKey("u1", "srv-old");
  const freshBucketKey = buildVoiceDictationLearningBucketKey("u1", "srv-fresh");
  const otherUserBucketKey = buildVoiceDictationLearningBucketKey("u2", "srv-old");

  recordVoiceDictationDictionaryCandidates({
    userId: "u1",
    serverId: "srv-old",
    candidates: [{ term: "OldTerm", normalizedTerm: "oldterm" }],
    nowMs: t0,
    storage,
  });
  recordVoiceDictationDictionaryCandidates({
    userId: "u2",
    serverId: "srv-old",
    candidates: [{ term: "OtherOld", normalizedTerm: "otherold" }],
    nowMs: t0,
    storage,
  });
  recordVoiceDictationDictionaryDeleteCooldown({
    userId: "u1",
    term: "OldDeleted",
    nowMs: t0,
    storage,
  });

  const after14d = t0 + VOICE_DICTATION_LEARNING_TTL_MS + 1_000;
  recordVoiceDictationDictionaryCandidates({
    userId: "u1",
    serverId: "srv-fresh",
    candidates: [{ term: "FreshTerm", normalizedTerm: "freshterm" }],
    nowMs: after14d,
    storage,
  });

  // Prune for u1 at after14d: removes srv-old, keeps srv-fresh, keeps 90d cooldown, leaves u2 untouched
  pruneExpiredVoiceDictationDictionaryLearning({ userId: "u1", nowMs: after14d, storage });
  assert.equal(storage.getItem(expiredBucketKey), null);
  assert.ok(storage.getItem(freshBucketKey));
  assert.ok(storage.getItem(otherUserBucketKey));
  assert.ok(storage.getItem(buildVoiceDictationDeleteCooldownKey("u1")));

  // Prune for u1 after 90d removes expired delete cooldown too
  const after90d = t0 + VOICE_DICTATION_LEARNING_DELETE_COOLDOWN_MS + 1_000;
  pruneExpiredVoiceDictationDictionaryLearning({ userId: "u1", nowMs: after90d, storage });
  assert.equal(storage.getItem(buildVoiceDictationDeleteCooldownKey("u1")), null);
});

test("learning store enforces 100-entry LRU cap, 14-day TTL expiry, existing term exclusion, and targeted removal/purge", () => {
  const storage = createMemoryStorage();
  const t0 = 1_700_000_000_000;

  // Insert 105 distinct terms with increasing timestamps -> oldest 5 evicted
  for (let i = 0; i < VOICE_DICTATION_LEARNING_MAX_ENTRIES + 5; i += 1) {
    const term = `Term${String(i).padStart(3, "0")}`;
    recordVoiceDictationDictionaryCandidates({
      userId: "u1",
      serverId: "s1",
      candidates: [{ term, normalizedTerm: term.toLowerCase() }],
      nowMs: t0 + i * 100,
      storage,
    });
  }
  const bucket = readVoiceDictationDictionaryLearningBucket({
    userId: "u1",
    serverId: "s1",
    nowMs: t0 + 20_000,
    storage,
  });
  assert.equal(bucket.length, VOICE_DICTATION_LEARNING_MAX_ENTRIES);
  const terms = new Set(bucket.map((e) => e.normalizedTerm));
  assert.equal(terms.has("term000"), false);
  assert.equal(terms.has("term004"), false);
  assert.equal(terms.has("term005"), true);
  assert.equal(terms.has("term104"), true);

  // Removing a candidate deletes only that entry
  removeVoiceDictationDictionaryCandidate({
    userId: "u1",
    serverId: "s1",
    normalizedTerm: "term104",
    nowMs: t0 + 20_000,
    storage,
  });
  const afterRemove = readVoiceDictationDictionaryLearningBucket({
    userId: "u1",
    serverId: "s1",
    nowMs: t0 + 20_000,
    storage,
  });
  assert.equal(afterRemove.some((e) => e.normalizedTerm === "term104"), false);

  // Existing dictionary terms never surface
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({
      userId: "u1",
      serverId: "s1",
      candidates: [{ term: "Term103", normalizedTerm: "term103" }],
      existingNormalizedTerms: new Set(["term103"]),
      nowMs: t0 + 21_000,
      storage,
    }),
    [],
  );

  // 14-day TTL prunes all expired candidates
  const expired = readVoiceDictationDictionaryLearningBucket({
    userId: "u1",
    serverId: "s1",
    nowMs: t0 + 21_000 + VOICE_DICTATION_LEARNING_TTL_MS + 1,
    storage,
  });
  assert.equal(expired.length, 0);

  // Purge for user-1 deletes all server buckets of user-1 while leaving user-2 untouched
  recordVoiceDictationDictionaryCandidates({ userId: "u1", serverId: "s1", candidates: [{ term: "Soniox", normalizedTerm: "soniox" }], nowMs: t0, storage });
  recordVoiceDictationDictionaryCandidates({ userId: "u1", serverId: "s2", candidates: [{ term: "Playwright", normalizedTerm: "playwright" }], nowMs: t0, storage });
  recordVoiceDictationDictionaryCandidates({ userId: "u2", serverId: "s1", candidates: [{ term: "Vitest", normalizedTerm: "vitest" }], nowMs: t0, storage });

  purgeVoiceDictationDictionaryLearning({ userId: "u1", storage });
  assert.equal(readVoiceDictationDictionaryLearningBucket({ userId: "u1", serverId: "s1", nowMs: t0, storage }).length, 0);
  assert.equal(readVoiceDictationDictionaryLearningBucket({ userId: "u1", serverId: "s2", nowMs: t0, storage }).length, 0);
  assert.equal(readVoiceDictationDictionaryLearningBucket({ userId: "u2", serverId: "s1", nowMs: t0, storage }).length, 1);

  // Full purge removes every bucket
  purgeVoiceDictationDictionaryLearning({ storage });
  assert.equal(Object.keys(storage.dump()).length, 0);
});

test("first-time auto-learn notice seen state is persisted per userId", () => {
  const storage = createMemoryStorage();
  assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "u1", storage }), false);
  assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "u2", storage }), false);

  markVoiceDictationAutoLearnNoticeSeen({ userId: "u1", storage });
  assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "u1", storage }), true);
  assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "u2", storage }), false);
});

test("shared diff extractor integrates cleanly with local learning store without duplicating rules", () => {
  const storage = createMemoryStorage();
  const t0 = 1_700_000_000_000;

  const first = extractVoiceDictationDictionaryCandidates({
    dictatedText: "Let us test scope db tomorrow",
    sentText: "Let us test ScopeDB tomorrow",
  });
  assert.deepEqual(first, [{ term: "ScopeDB", normalizedTerm: "scopedb" }]);
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({ userId: "u1", serverId: "s1", candidates: first, nowMs: t0, storage }),
    [],
  );

  const second = extractVoiceDictationDictionaryCandidates({
    dictatedText: "Please deploy scope db now",
    sentText: "Please deploy ScopeDB now",
  });
  assert.deepEqual(
    recordVoiceDictationDictionaryCandidates({ userId: "u1", serverId: "s1", candidates: second, nowMs: t0 + 1_000, storage }),
    [{ term: "ScopeDB", normalizedTerm: "scopedb" }],
  );
});

test("API error parser and formatter cover every invalid_term reason, 409 auto_learn_disabled, 409 full, 404 disabled, and 429 in en & zh-CN", () => {
  for (const reason of VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS) {
    const parsed = parseVoiceDictationDictionaryApiError(
      makeAxiosError(400, { code: "invalid_term", details: { reason } }),
    );
    assert.deepEqual(parsed, { kind: "invalid_term", reason });
    const enMsg = formatVoiceDictationDictionaryApiError(parsed, enIntl);
    const zhMsg = formatVoiceDictationDictionaryApiError(parsed, zhIntl);
    assert.ok(enMsg.length > 0 && !enMsg.includes(reason), `en message must be human-readable for ${reason}`);
    assert.ok(zhMsg.length > 0 && !zhMsg.includes(reason), `zh message must be human-readable for ${reason}`);
  }

  // Verify specific reason check (unknown reason falls back to unknown)
  assert.deepEqual(
    parseVoiceDictationDictionaryApiError(
      makeAxiosError(400, { code: "invalid_term", details: { reason: "unknown_future_reason" as VoiceDictationDictionaryInvalidTermReason } }),
    ),
    { kind: "unknown" },
  );

  // 409 auto_learn_disabled MUST parse distinctly from 409 dictionary_limit_reached
  assert.deepEqual(
    parseVoiceDictationDictionaryApiError(
      makeAxiosError(409, { code: "auto_learn_disabled", error: "Automatic dictionary learning is turned off." }),
    ),
    { kind: "auto_learn_disabled" },
  );

  // 409 dictionary_limit_reached & dictionary_full
  for (const code of ["dictionary_limit_reached", "dictionary_full"]) {
    const parsed = parseVoiceDictationDictionaryApiError(
      makeAxiosError(409, { code, details: { maxEntries: 200 } }),
    );
    assert.deepEqual(parsed, { kind: "dictionary_full", maxEntries: 200 });
    assert.equal(
      formatVoiceDictationDictionaryApiError(parsed, enIntl),
      "Your dictionary is full (200 terms). Remove some to add more.",
    );
    assert.equal(
      formatVoiceDictationDictionaryApiError(parsed, zhIntl),
      "词典已满（200 个），删掉一些再添加。",
    );
  }

  assert.deepEqual(
    parseVoiceDictationDictionaryApiError(makeAxiosError(404, { code: "voice_dictation_dictionary_disabled" })),
    { kind: "disabled" },
  );
  assert.deepEqual(
    parseVoiceDictationDictionaryApiError(makeAxiosError(404, { code: "dictionary_entry_not_found" })),
    { kind: "not_found" },
  );
  assert.deepEqual(
    parseVoiceDictationDictionaryApiError(makeAxiosError(429, { code: "dictionary_rate_limited" })),
    { kind: "rate_limited" },
  );
});

test("dictionary store syncs CRUD, records 90d delete cooldown, prunes >14d buckets on load, and purges on server-sync OFF / 409 auto_learn_disabled / clearAll / user switch (#wg-live:#53)", async () => {
  const bucketKey = buildVoiceDictationLearningBucketKey("user-1", "srv-1");
  const expiredBucketKey = buildVoiceDictationLearningBucketKey("user-1", "srv-expired");
  const cooldownKey = buildVoiceDictationDeleteCooldownKey("user-1");

  const seedCandidateAndCooldown = () => {
    recordVoiceDictationDictionaryCandidates({
      userId: "user-1",
      serverId: "srv-1",
      candidates: [{ term: "ScopeDB", normalizedTerm: "scopedb" }],
    });
    recordVoiceDictationDictionaryDeleteCooldown({
      userId: "user-1",
      term: "DeletedTerm",
    });
    assert.ok(localStorage.getItem(bucketKey));
    assert.ok(localStorage.getItem(cooldownKey));
  };

  // Seed an >14d expired bucket before ensureLoaded -> ensureLoaded prunes it
  recordVoiceDictationDictionaryCandidates({
    userId: "user-1",
    serverId: "srv-expired",
    candidates: [{ term: "StaleWord", normalizedTerm: "staleword" }],
    nowMs: Date.now() - VOICE_DICTATION_LEARNING_TTL_MS - 5_000,
  });
  assert.ok(localStorage.getItem(expiredBucketKey));

  api.get = (async (url: string) => {
    assert.equal(url, "/voice/dictation/dictionary");
    return {
      data: {
        settings: { enabled: true, autoLearnEnabled: true },
        entries: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            term: "Raft",
            source: "manual",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        limits: { ...VOICE_DICTATION_DICTIONARY_LIMITS },
      },
    };
  }) as typeof api.get;

  await useVoiceDictationDictionaryStore.getState().ensureLoaded();
  assert.equal(useVoiceDictationDictionaryStore.getState().status, "ready");
  assert.equal(useVoiceDictationDictionaryStore.getState().entries.length, 1);
  assert.equal(localStorage.getItem(expiredBucketKey), null, "ensureLoaded must prune >14d expired localStorage buckets");

  // Manual delete records 90-day user-scoped delete cooldown & removes pending candidate
  api.delete = (async (url: string) => {
    assert.equal(url, "/voice/dictation/dictionary/11111111-1111-4111-8111-111111111111");
    return { data: "" };
  }) as typeof api.delete;
  const deleted = await useVoiceDictationDictionaryStore.getState().deleteEntry("11111111-1111-4111-8111-111111111111");
  assert.equal(deleted.ok, true);
  assert.equal(
    readVoiceDictationDictionaryDeleteCooldowns({ userId: "user-1" }).some((e) => e.normalizedTerm === "raft"),
    true,
    "manual delete must record 90-day local cooldown for deleted term",
  );

  // Manual re-add prepends newest first, clears candidate bucket AND clears 90-day delete cooldown
  seedCandidateAndCooldown();
  api.post = (async (url: string, body: unknown) => {
    assert.equal(url, "/voice/dictation/dictionary");
    const payload = body as { term: string; source: string };
    return {
      data: {
        created: true,
        entry: {
          id: "22222222-2222-4222-8222-222222222222",
          term: payload.term,
          source: payload.source,
          createdAt: "2026-12-01T01:00:00.000Z",
          updatedAt: "2026-12-01T01:00:00.000Z",
        },
      },
    };
  }) as typeof api.post;

  const added = await useVoiceDictationDictionaryStore.getState().addTerm("Raft", "manual");
  assert.equal(added.ok, true);
  assert.equal(
    readVoiceDictationDictionaryDeleteCooldowns({ userId: "user-1" }).some((e) => e.normalizedTerm === "raft"),
    false,
    "manual re-add clears previous delete cooldown",
  );

  // 409 auto_learn_disabled on learned POST flips local autoLearnEnabled to false and purges candidates + delete cooldowns
  seedCandidateAndCooldown();
  api.post = (async () => {
    throw makeAxiosError(409, { code: "auto_learn_disabled", error: "Automatic dictionary learning is turned off." });
  }) as typeof api.post;
  const learnedRejected = await useVoiceDictationDictionaryStore.getState().addTerm("ScopeDB", "learned");
  assert.equal(learnedRejected.ok, false);
  assert.deepEqual(learnedRejected.error, { kind: "auto_learn_disabled" });
  assert.equal(useVoiceDictationDictionaryStore.getState().settings.autoLearnEnabled, false);
  assert.equal(localStorage.getItem(bucketKey), null, "409 auto_learn_disabled must purge local candidate buckets");
  assert.equal(localStorage.getItem(cooldownKey), null, "409 auto_learn_disabled must purge 90-day delete cooldowns");

  // Server sync returning autoLearnEnabled: false (e.g. disabled on another device) purges local candidates + delete cooldowns
  seedCandidateAndCooldown();
  api.get = (async () => ({
    data: {
      settings: { enabled: true, autoLearnEnabled: false },
      entries: [],
      limits: { ...VOICE_DICTATION_DICTIONARY_LIMITS },
    },
  })) as typeof api.get;
  await useVoiceDictationDictionaryStore.getState().ensureLoaded({ force: true });
  assert.equal(useVoiceDictationDictionaryStore.getState().settings.autoLearnEnabled, false);
  assert.equal(localStorage.getItem(bucketKey), null, "server sync autoLearnEnabled=false must purge local candidates");
  assert.equal(localStorage.getItem(cooldownKey), null, "server sync autoLearnEnabled=false must purge 90-day delete cooldowns");

  // Turning autoLearnEnabled OFF locally purges local learning bucket + delete cooldowns
  seedCandidateAndCooldown();
  api.patch = (async (url: string, body: unknown) => {
    assert.equal(url, "/voice/dictation/dictionary/settings");
    assert.deepEqual(body, { autoLearnEnabled: false });
    return { data: { settings: { enabled: true, autoLearnEnabled: false } } };
  }) as typeof api.patch;
  const updated = await useVoiceDictationDictionaryStore.getState().updateSettings({ autoLearnEnabled: false });
  assert.equal(updated.ok, true);
  assert.equal(localStorage.getItem(bucketKey), null);
  assert.equal(localStorage.getItem(cooldownKey), null);

  // Clearing dictionary purges local learning bucket + delete cooldowns
  seedCandidateAndCooldown();
  api.delete = (async (url: string) => {
    assert.equal(url, "/voice/dictation/dictionary");
    return { data: { deletedCount: 2 } };
  }) as typeof api.delete;
  const cleared = await useVoiceDictationDictionaryStore.getState().clearAll();
  assert.equal(cleared.ok, true);
  assert.equal(useVoiceDictationDictionaryStore.getState().entries.length, 0);
  assert.equal(localStorage.getItem(bucketKey), null);
  assert.equal(localStorage.getItem(cooldownKey), null);

  // Switching auth user immediately clears store cache AND purges previous user's local learning bucket + delete cooldowns
  seedCandidateAndCooldown();
  useAuthStore.setState({ user: { id: "user-2", name: "bob" } as never });
  assert.equal(localStorage.getItem(bucketKey), null);
  assert.equal(localStorage.getItem(cooldownKey), null);
  assert.equal(useVoiceDictationDictionaryStore.getState().userId, "user-2");
  assert.equal(useVoiceDictationDictionaryStore.getState().status, "idle");
});

test("in-flight deleteEntry and addTerm resolving after logout/user switch do not write back to localStorage (#wg-live:#53)", async () => {
  const cooldownKey = buildVoiceDictationDeleteCooldownKey("user-1");

  // Seed user-1 with an entry so deleteEntry has a target
  api.get = (async () => ({
    data: {
      settings: { enabled: true, autoLearnEnabled: true },
      entries: [
        {
          id: "del-race-1",
          term: "ScopeDB",
          source: "learned",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      limits: { ...VOICE_DICTATION_DICTIONARY_LIMITS },
    },
  })) as typeof api.get;
  await useVoiceDictationDictionaryStore.getState().ensureLoaded();

  // Start DELETE, then log out before it resolves
  let resolveDelete!: () => void;
  api.delete = (() => new Promise((resolve) => {
    resolveDelete = () => resolve({ data: "" });
  })) as typeof api.delete;

  const deletePromise = useVoiceDictationDictionaryStore.getState().deleteEntry("del-race-1");
  useAuthStore.setState({ user: null });
  assert.equal(localStorage.getItem(cooldownKey), null);
  resolveDelete();
  await deletePromise;
  assert.equal(
    localStorage.getItem(cooldownKey),
    null,
    "in-flight DELETE resolving after logout must not write a delete cooldown back into localStorage",
  );

  // Start POST addTerm for user-1, then switch to user-2 before it resolves
  useAuthStore.setState({ user: { id: "user-1", name: "alice" } as never });
  resetVoiceDictationDictionaryStoreForTests();
  let resolveAdd!: () => void;
  api.post = (() => new Promise((resolve) => {
    resolveAdd = () => resolve({
      data: {
        created: true,
        entry: {
          id: "add-race-1",
          term: "Soniox",
          source: "manual",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      },
    });
  })) as typeof api.post;

  const addPromise = useVoiceDictationDictionaryStore.getState().addTerm("Soniox", "manual");
  useAuthStore.setState({ user: { id: "user-2", name: "bob" } as never });
  // Re-seed a user-1 cooldown manually only to prove post-switch addTerm does not touch user-1 storage
  recordVoiceDictationDictionaryDeleteCooldown({ userId: "user-1", term: "Soniox" });
  resolveAdd();
  await addPromise;
  assert.equal(
    readVoiceDictationDictionaryDeleteCooldowns({ userId: "user-1" }).some((e) => e.normalizedTerm === "soniox"),
    true,
    "stale addTerm resolving after user switch must skip post-await storage mutations",
  );
});

test("legacy learning bucket entries with unexpired dismissedUntil are dropped instead of silently learned (#wg-live:#53)", () => {
  const storage = createMemoryStorage();
  const nowMs = 1_700_000_000_000;
  const bucketKey = buildVoiceDictationLearningBucketKey("user-legacy", "srv-1");
  storage.setItem(bucketKey, JSON.stringify([
    {
      normalizedTerm: "scopedb",
      displayTerm: "ScopeDB",
      count: 2,
      firstSeenAt: nowMs - 60_000,
      lastSeenAt: nowMs - 30_000,
      dismissedUntil: nowMs + 86_400_000,
    },
    {
      normalizedTerm: "risingwave",
      displayTerm: "RisingWave",
      count: 1,
      firstSeenAt: nowMs - 60_000,
      lastSeenAt: nowMs - 30_000,
      dismissedUntil: nowMs - 1_000,
    },
  ]));

  const entries = readVoiceDictationDictionaryLearningBucket({
    userId: "user-legacy",
    serverId: "srv-1",
    nowMs,
    storage,
  });
  assert.deepEqual(entries.map((e) => e.normalizedTerm), ["risingwave"]);

  // A subsequent edit of ScopeDB starts fresh at count=1 and does NOT trigger silent add
  const ready = recordVoiceDictationDictionaryCandidates({
    userId: "user-legacy",
    serverId: "srv-1",
    candidates: [{ term: "ScopeDB", normalizedTerm: "scopedb" }],
    nowMs: nowMs + 1_000,
    storage,
  });
  assert.deepEqual(ready, []);
});
