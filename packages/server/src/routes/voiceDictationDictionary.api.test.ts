// Personal voice dictation dictionary HTTP & privacy tests (#wg-live:#47):
// - User-scoped endpoints mounted without requireServer (`GET`, `POST`,
//   `PATCH /settings`, `DELETE /:entryId`, `DELETE /`)
// - Feature flag `voice_dictation_dictionary_v0` (default OFF; off-flag keeps
//   GET view/export and DELETE single/clear-all open while refusing POST/PATCH)
// - Optional `X-Server-Id` anti-spoofing (only active members' serverId is used)
// - Bound guests are NOT separately blocked beyond auth + feature flag
// - All 6 closed-set `400 invalid_term` `details.reason` values
// - Upsert casing + source promotion + concurrency-safe 200-entry cap
// - Zero-term-in-logs, error responses, and trace attributes
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  BasicTracer,
  ContentSafetyTraceSink,
  MemoryTraceSink,
  traceEventRowsForSpan,
  VOICE_DICTATION_DICTIONARY_FLAG_KEY,
  VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS,
  VOICE_DICTATION_DICTIONARY_LIMITS,
  voiceDictationDictionaryAutoLearnDisabledErrorSchema,
  voiceDictationDictionaryClearResponseSchema,
  voiceDictationDictionaryDisabledErrorSchema,
  voiceDictationDictionaryEntryNotFoundErrorSchema,
  voiceDictationDictionaryInvalidTermErrorSchema,
  voiceDictationDictionaryLimitReachedErrorSchema,
  voiceDictationDictionaryResponseSchema,
  voiceDictationDictionarySettingsResponseSchema,
  voiceDictationDictionaryUpsertResponseSchema,
  voiceDictationInvalidRequestErrorSchema,
  type ActiveSpan,
} from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import {
  featureFlagRules,
  featureFlags,
  userVoiceDictationSettings,
  userVoiceDictationTerms,
  users,
} from "../db/schema";
import {
  clearVoiceDictationDictionary,
  deleteVoiceDictationDictionaryEntry,
  getVoiceDictationDictionary,
  updateVoiceDictationDictionarySettings,
  upsertVoiceDictationDictionaryEntry,
} from "../services/voiceDictationDictionaryService";
import { seedBoundGuest } from "../test/guestFixture";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { toOtlpSpan } from "../tracing/otlpHttpTraceSink";
import { runWithTraceSpan } from "../tracing/semanticTrace";

const test = createApiTest();

async function seedVerifiedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function enableDictionaryFlagForUsers(userIds: string[]) {
  await getDb().insert(featureFlags)
    .values({
      key: VOICE_DICTATION_DICTIONARY_FLAG_KEY,
      randomizationUnit: "user",
      salt: "test-dict",
      defaultEnabled: false,
    })
    .onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({
    id: randomUUID(),
    flagKey: VOICE_DICTATION_DICTIONARY_FLAG_KEY,
    stage: "user",
    priority: 0,
    decision: "allow",
    values: userIds,
  });
}

async function enableDictionaryFlagForServers(serverIds: string[]) {
  await getDb().insert(featureFlags)
    .values({
      key: VOICE_DICTATION_DICTIONARY_FLAG_KEY,
      randomizationUnit: "server",
      salt: "test-dict-server",
      defaultEnabled: false,
    })
    .onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({
    id: randomUUID(),
    flagKey: VOICE_DICTATION_DICTIONARY_FLAG_KEY,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: serverIds,
  });
}

async function disableDictionaryFlag() {
  await getDb().delete(featureFlagRules).where(eq(featureFlagRules.flagKey, VOICE_DICTATION_DICTIONARY_FLAG_KEY));
  await getDb().delete(featureFlags).where(eq(featureFlags.key, VOICE_DICTATION_DICTIONARY_FLAG_KEY));
}

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

test("flag OFF keeps GET and DELETE working without X-Server-Id while refusing POST and PATCH", async ({ app }) => {
  const { baseUrl } = app;
  const user = await seedVerifiedUser("dict-off");
  const token = await tokenForHuman(user.email);

  // Unauthenticated caller gets 401.
  const unauth = await fetch(`${baseUrl}/api/voice/dictation/dictionary`);
  assert.equal(unauth.status, 401);

  // Flag is unseeded (default OFF): GET succeeds without X-Server-Id and returns defaults + stable limits.
  const initialGet = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(initialGet.status, 200);
  assert.equal(initialGet.headers.get("cache-control"), "no-store");
  const initialBody = voiceDictationDictionaryResponseSchema.parse(await initialGet.json());
  assert.deepEqual(initialBody, {
    settings: { enabled: true, autoLearnEnabled: true },
    entries: [],
    limits: { ...VOICE_DICTATION_DICTIONARY_LIMITS },
  });

  // POST and PATCH are refused cleanly with 404 voice_dictation_dictionary_disabled.
  const refusedPost = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "ScopeDB" }),
  });
  assert.equal(refusedPost.status, 404);
  assert.equal(refusedPost.headers.get("cache-control"), "no-store");
  const refusedPostBody = voiceDictationDictionaryDisabledErrorSchema.parse(await refusedPost.json());
  assert.equal(refusedPostBody.code, "voice_dictation_dictionary_disabled");

  const refusedPatch = await fetch(`${baseUrl}/api/voice/dictation/dictionary/settings`, {
    method: "PATCH",
    headers: authHeaders(token),
    body: JSON.stringify({ autoLearnEnabled: true }),
  });
  assert.equal(refusedPatch.status, 404);
  assert.equal(refusedPatch.headers.get("cache-control"), "no-store");
  const refusedPatchBody = voiceDictationDictionaryDisabledErrorSchema.parse(await refusedPatch.json());
  assert.equal(refusedPatchBody.code, "voice_dictation_dictionary_disabled");

  // Seed existing data while flag is ON, then turn flag OFF again: user keeps GET + DELETE rights.
  await enableDictionaryFlagForUsers([user.id]);
  const addA = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "ScopeDB" }),
  });
  assert.equal(addA.status, 201);
  const entryA = voiceDictationDictionaryUpsertResponseSchema.parse(await addA.json()).entry;

  const addB = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "holt-live", source: "learned" }),
  });
  assert.equal(addB.status, 201);

  await disableDictionaryFlag();

  // Off-flag GET still returns existing entries for viewing/export.
  const offGet = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(offGet.status, 200);
  const offBody = voiceDictationDictionaryResponseSchema.parse(await offGet.json());
  assert.equal(offBody.entries.length, 2);

  // Off-flag single DELETE works.
  const offDeleteOne = await fetch(`${baseUrl}/api/voice/dictation/dictionary/${entryA.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(offDeleteOne.status, 204);
  assert.equal(offDeleteOne.headers.get("cache-control"), "no-store");

  // Off-flag clear-all DELETE works.
  const offClear = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(offClear.status, 200);
  assert.equal(offClear.headers.get("cache-control"), "no-store");
  const clearBody = voiceDictationDictionaryClearResponseSchema.parse(await offClear.json());
  assert.equal(clearBody.deletedCount, 1);

  // Off-flag POST/PATCH remain refused.
  const postAfterOff = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "Deepgram" }),
  });
  assert.equal(postAfterOff.status, 404);
});

test("supports full CRUD, case-insensitive upsert, source promotion, user isolation, and optional X-Server-Id anti-spoofing", async ({ app, seed }) => {
  const { baseUrl } = app;
  const owner = await seed.human({ name: "dict-owner" });
  const outsider = await seed.human({ name: "dict-outsider" });
  const server = await seed.server({ owner });

  // Enable only for `server`: owner sending X-Server-Id works; non-member spoofing X-Server-Id is refused.
  await enableDictionaryFlagForServers([server.id]);
  const ownerToken = await tokenForHuman(owner.email);
  const outsiderToken = await tokenForHuman(outsider.email);

  const spoofed = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(outsiderToken, { "X-Server-Id": server.id }),
    body: JSON.stringify({ term: "SpoofedTerm" }),
  });
  assert.equal(spoofed.status, 404);

  // Uppercase X-Server-Id (e.g. Swift UUID().uuidString) is canonicalized to lowercase
  // so valid members match server allow rules and cannot bypass server deny rules.
  const uppercaseAllow = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(ownerToken, { "X-Server-Id": server.id.toUpperCase() }),
    body: JSON.stringify({ term: "SwiftUuidTerm" }),
  });
  assert.equal(uppercaseAllow.status, 201);
  const swiftEntry = voiceDictationDictionaryUpsertResponseSchema.parse(await uppercaseAllow.json()).entry;
  assert.equal(
    (await fetch(`${baseUrl}/api/voice/dictation/dictionary/${swiftEntry.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerToken}` },
    })).status,
    204,
  );

  // Add a higher-priority deny rule for `server`: uppercase X-Server-Id must NOT bypass it.
  await getDb().insert(featureFlagRules).values({
    id: randomUUID(),
    flagKey: VOICE_DICTATION_DICTIONARY_FLAG_KEY,
    stage: "server",
    priority: -1,
    decision: "deny",
    values: [server.id],
  });
  const deniedUppercase = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(ownerToken, { "X-Server-Id": server.id.toUpperCase() }),
    body: JSON.stringify({ term: "BypassAttempt" }),
  });
  assert.equal(deniedUppercase.status, 404);
  await getDb().delete(featureFlagRules).where(eq(featureFlagRules.flagKey, VOICE_DICTATION_DICTIONARY_FLAG_KEY));
  await enableDictionaryFlagForServers([server.id]);

  // Unmatched subpath/method under /api/voice/dictation/dictionary returns 404
  // without falling through to /api/voice's requireServer middleware.
  const unmatched = await fetch(`${baseUrl}/api/voice/dictation/dictionary/settings`, {
    method: "GET",
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(unmatched.status, 404);
  assert.equal(unmatched.headers.get("cache-control"), "no-store");

  // Valid member with X-Server-Id creates learned entry, then promotes to manual on casing upsert.
  const createdRes = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(ownerToken, { "X-Server-Id": server.id }),
    body: JSON.stringify({ term: "  scopedb  ", source: "learned" }),
  });
  assert.equal(createdRes.status, 201);
  const createdBody = voiceDictationDictionaryUpsertResponseSchema.parse(await createdRes.json());
  assert.equal(createdBody.created, true);
  assert.equal(createdBody.entry.term, "scopedb");
  assert.equal(createdBody.entry.source, "learned");

  // Case-insensitive upsert updates display casing and promotes learned -> manual.
  const updatedRes = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(ownerToken, { "X-Server-Id": server.id }),
    body: JSON.stringify({ term: "ScopeDB", source: "manual" }),
  });
  assert.equal(updatedRes.status, 200);
  const updatedBody = voiceDictationDictionaryUpsertResponseSchema.parse(await updatedRes.json());
  assert.equal(updatedBody.created, false);
  assert.equal(updatedBody.entry.id, createdBody.entry.id);
  assert.equal(updatedBody.entry.term, "ScopeDB");
  assert.equal(updatedBody.entry.source, "manual");

  // Re-submitting as learned never downgrades a manual entry.
  const keepManualRes = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(ownerToken, { "X-Server-Id": server.id }),
    body: JSON.stringify({ term: "ScopeDB", source: "learned" }),
  });
  assert.equal(keepManualRes.status, 200);
  assert.equal(voiceDictationDictionaryUpsertResponseSchema.parse(await keepManualRes.json()).entry.source, "manual");

  // PATCH settings preserves omitted fields and rejects empty or unknown fields.
  const emptyPatch = await fetch(`${baseUrl}/api/voice/dictation/dictionary/settings`, {
    method: "PATCH",
    headers: authHeaders(ownerToken, { "X-Server-Id": server.id }),
    body: JSON.stringify({}),
  });
  assert.equal(emptyPatch.status, 400);
  voiceDictationInvalidRequestErrorSchema.parse(await emptyPatch.json());

  const patchAutoLearn = await fetch(`${baseUrl}/api/voice/dictation/dictionary/settings`, {
    method: "PATCH",
    headers: authHeaders(ownerToken, { "X-Server-Id": server.id }),
    body: JSON.stringify({ autoLearnEnabled: false }),
  });
  assert.equal(patchAutoLearn.status, 200);
  assert.deepEqual(voiceDictationDictionarySettingsResponseSchema.parse(await patchAutoLearn.json()), {
    settings: { enabled: true, autoLearnEnabled: false },
  });

  const patchDisable = await fetch(`${baseUrl}/api/voice/dictation/dictionary/settings`, {
    method: "PATCH",
    headers: authHeaders(ownerToken, { "X-Server-Id": server.id }),
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(patchDisable.status, 200);
  assert.deepEqual(voiceDictationDictionarySettingsResponseSchema.parse(await patchDisable.json()), {
    settings: { enabled: false, autoLearnEnabled: false },
  });

  // Outsider cannot read or delete owner's entry (uniform 404 for cross-user and malformed IDs).
  const crossDelete = await fetch(`${baseUrl}/api/voice/dictation/dictionary/${createdBody.entry.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${outsiderToken}` },
  });
  assert.equal(crossDelete.status, 404);
  voiceDictationDictionaryEntryNotFoundErrorSchema.parse(await crossDelete.json());

  const badIdDelete = await fetch(`${baseUrl}/api/voice/dictation/dictionary/not-a-uuid`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(badIdDelete.status, 404);
  voiceDictationDictionaryEntryNotFoundErrorSchema.parse(await badIdDelete.json());

  // Outsider clearing their dictionary does not touch owner's entries.
  const outsiderClear = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${outsiderToken}` },
  });
  assert.equal(outsiderClear.status, 200);
  assert.equal(voiceDictationDictionaryClearResponseSchema.parse(await outsiderClear.json()).deletedCount, 0);

  const ownerGet = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  const ownerBody = voiceDictationDictionaryResponseSchema.parse(await ownerGet.json());
  assert.equal(ownerBody.entries.length, 1);
  assert.equal(ownerBody.entries[0]!.term, "ScopeDB");
  assert.deepEqual(ownerBody.settings, { enabled: false, autoLearnEnabled: false });
});

test("defaults autoLearnEnabled to true and refuses source='learned' writes with 409 auto_learn_disabled while off (#wg-live:#53)", async ({ app }) => {
  const { baseUrl } = app;
  const user = await seedVerifiedUser("dict-auto-learn-guard");
  await enableDictionaryFlagForUsers([user.id]);
  const token = await tokenForHuman(user.email);

  // 1. Fresh user GET returns { enabled: true, autoLearnEnabled: true } before any DB row exists.
  const initialGet = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(initialGet.status, 200);
  const initialBody = voiceDictationDictionaryResponseSchema.parse(await initialGet.json());
  assert.deepEqual(initialBody.settings, { enabled: true, autoLearnEnabled: true });

  // 2. Fresh user POST with source='learned' creates settings row with DB default true and succeeds (201).
  const firstLearned = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "ScopeDB", source: "learned" }),
  });
  assert.equal(firstLearned.status, 201);
  const firstLearnedBody = voiceDictationDictionaryUpsertResponseSchema.parse(await firstLearned.json());
  assert.equal(firstLearnedBody.created, true);
  assert.equal(firstLearnedBody.entry.term, "ScopeDB");
  assert.equal(firstLearnedBody.entry.source, "learned");

  const [createdSettingsRow] = await getDb()
    .select()
    .from(userVoiceDictationSettings)
    .where(eq(userVoiceDictationSettings.userId, user.id));
  assert.ok(createdSettingsRow, "POST must create per-user settings row");
  assert.equal(createdSettingsRow.enabled, true);
  assert.equal(createdSettingsRow.autoLearnEnabled, true);

  // 3. Turn autoLearnEnabled OFF via PATCH /settings.
  const disablePatch = await fetch(`${baseUrl}/api/voice/dictation/dictionary/settings`, {
    method: "PATCH",
    headers: authHeaders(token),
    body: JSON.stringify({ autoLearnEnabled: false }),
  });
  assert.equal(disablePatch.status, 200);
  assert.deepEqual(voiceDictationDictionarySettingsResponseSchema.parse(await disablePatch.json()), {
    settings: { enabled: true, autoLearnEnabled: false },
  });

  // 4. With autoLearnEnabled=false, POST source='learned' returns 409 auto_learn_disabled
  //    and neither inserts a new term nor updates an existing term.
  const refusedNew = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "ShouldNotLearn", source: "learned" }),
  });
  assert.equal(refusedNew.status, 409);
  assert.equal(refusedNew.headers.get("cache-control"), "no-store");
  const refusedNewBody = voiceDictationDictionaryAutoLearnDisabledErrorSchema.parse(await refusedNew.json());
  assert.equal(refusedNewBody.code, "auto_learn_disabled");
  assert.equal(refusedNewBody.error, "Automatic dictionary learning is turned off.");

  const refusedUpdate = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "SCOPEDB", source: "learned" }),
  });
  assert.equal(refusedUpdate.status, 409);
  const refusedUpdateBody = voiceDictationDictionaryAutoLearnDisabledErrorSchema.parse(await refusedUpdate.json());
  assert.equal(refusedUpdateBody.code, "auto_learn_disabled");
  assert.equal(refusedUpdateBody.error, "Automatic dictionary learning is turned off.");

  const afterRefusedGet = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const afterRefusedBody = voiceDictationDictionaryResponseSchema.parse(await afterRefusedGet.json());
  assert.equal(afterRefusedBody.entries.length, 1);
  assert.equal(afterRefusedBody.entries[0]!.id, firstLearnedBody.entry.id);
  assert.equal(afterRefusedBody.entries[0]!.term, "ScopeDB");
  assert.equal(afterRefusedBody.entries[0]!.updatedAt, firstLearnedBody.entry.updatedAt);

  // 5. With autoLearnEnabled=false, source='manual' and omitted source still succeed.
  const explicitManual = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "ManualTerm", source: "manual" }),
  });
  assert.equal(explicitManual.status, 201);
  const explicitManualBody = voiceDictationDictionaryUpsertResponseSchema.parse(await explicitManual.json());
  assert.equal(explicitManualBody.entry.source, "manual");

  const omittedSource = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "DefaultManualTerm" }),
  });
  assert.equal(omittedSource.status, 201);
  const omittedSourceBody = voiceDictationDictionaryUpsertResponseSchema.parse(await omittedSource.json());
  assert.equal(omittedSourceBody.entry.source, "manual");

  // 6. Re-enable autoLearnEnabled via PATCH /settings: source='learned' succeeds again.
  const enablePatch = await fetch(`${baseUrl}/api/voice/dictation/dictionary/settings`, {
    method: "PATCH",
    headers: authHeaders(token),
    body: JSON.stringify({ autoLearnEnabled: true }),
  });
  assert.equal(enablePatch.status, 200);
  assert.deepEqual(voiceDictationDictionarySettingsResponseSchema.parse(await enablePatch.json()), {
    settings: { enabled: true, autoLearnEnabled: true },
  });

  const learnedAgain = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "ReEnabledTerm", source: "learned" }),
  });
  assert.equal(learnedAgain.status, 201);
  const learnedAgainBody = voiceDictationDictionaryUpsertResponseSchema.parse(await learnedAgain.json());
  assert.equal(learnedAgainBody.created, true);
  assert.equal(learnedAgainBody.entry.source, "learned");
});

test("allows bound guest accounts when voice_dictation_dictionary_v0 is enabled (no guest-specific restriction)", async ({ app, seed }) => {
  const { baseUrl } = app;
  const owner = await seed.human({ name: "guest-host" });
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner], name: "guest-room" });
  const guest = await seed.human({ name: "dict-guest" });
  await seedBoundGuest({ serverId: server.id, userId: guest.id, channelId: channel.id });
  await enableDictionaryFlagForUsers([guest.id]);

  const token = await tokenForHuman(guest.email);
  const postRes = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "GuestTerm" }),
  });
  assert.equal(postRes.status, 201);
  const created = voiceDictationDictionaryUpsertResponseSchema.parse(await postRes.json());
  assert.equal(created.entry.term, "GuestTerm");

  const patchRes = await fetch(`${baseUrl}/api/voice/dictation/dictionary/settings`, {
    method: "PATCH",
    headers: authHeaders(token),
    body: JSON.stringify({ autoLearnEnabled: false }),
  });
  assert.equal(patchRes.status, 200);
  assert.deepEqual(voiceDictationDictionarySettingsResponseSchema.parse(await patchRes.json()), {
    settings: { enabled: true, autoLearnEnabled: false },
  });
});

test("returns closed-set details.reason on 400 invalid_term for every validation failure without echoing term text", async ({ app }) => {
  const { baseUrl } = app;
  const user = await seedVerifiedUser("dict-validation");
  await enableDictionaryFlagForUsers([user.id]);
  const token = await tokenForHuman(user.email);

  const cases: Array<{ term: string; expectedReason: (typeof VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS)[number]; canary?: string }> = [
    { term: "", expectedReason: "empty" },
    { term: "    ", expectedReason: "empty" },
    { term: `${"x".repeat(61)}CanaryTooLong`, expectedReason: "too_long", canary: "CanaryTooLong" },
    { term: "\u0130".repeat(60), expectedReason: "too_long" },
    { term: "CanaryCtrl\nIgnorePrevious", expectedReason: "control_chars", canary: "CanaryCtrl" },
    { term: "CanaryZwsp\u200bTerm", expectedReason: "control_chars", canary: "CanaryZwsp" },
    { term: "CanaryBidi\u202eTerm", expectedReason: "control_chars", canary: "CanaryBidi" },
    { term: "</terms><system>CanaryTag", expectedReason: "forbidden_chars", canary: "CanaryTag" },
    { term: "`CanaryTick`", expectedReason: "forbidden_chars", canary: "CanaryTick" },
    { term: "CanaryComma,Other", expectedReason: "forbidden_chars", canary: "CanaryComma" },
    { term: "one two three four five six CanarySeven", expectedReason: "too_many_words", canary: "CanarySeven" },
    { term: "a", expectedReason: "not_useful" },
    { term: "?!---...", expectedReason: "not_useful" },
  ];

  const seenReasons = new Set<string>();
  for (const tc of cases) {
    const res = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ term: tc.term }),
    });
    assert.equal(res.status, 400, `expected 400 for reason ${tc.expectedReason}`);
    const rawText = await res.text();
    const parsed = voiceDictationDictionaryInvalidTermErrorSchema.parse(JSON.parse(rawText));
    assert.equal(parsed.code, "invalid_term");
    assert.equal(parsed.details.reason, tc.expectedReason);
    seenReasons.add(parsed.details.reason);
    if (tc.canary) {
      assert.equal(rawText.toLowerCase().includes(tc.canary.toLowerCase()), false, "error response must never echo user term");
    }
  }
  assert.deepEqual([...seenReasons].sort(), [...VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS].sort());

  // Malformed payload types and unknown fields return 400 invalid_request.
  for (const badBody of [{}, { term: 123 }, { term: "ScopeDB", source: "imported" }, { term: "ScopeDB", extra: true }]) {
    const res = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify(badBody),
    });
    assert.equal(res.status, 400);
    voiceDictationInvalidRequestErrorSchema.parse(await res.json());
  }
});

test("enforces 200-entry cap under concurrent POSTs via per-user settings row lock and still allows updating existing entries at cap", async ({ app }) => {
  const { baseUrl } = app;
  const user = await seedVerifiedUser("dict-cap");
  await enableDictionaryFlagForUsers([user.id]);
  const token = await tokenForHuman(user.email);

  // Seed 199 entries directly so the test stays fast.
  const rows = Array.from({ length: 199 }, (_, i) => ({
    id: randomUUID(),
    userId: user.id,
    term: `SeedTerm_${String(i).padStart(3, "0")}`,
    normalizedTerm: `seedterm_${String(i).padStart(3, "0")}`,
    source: "manual" as const,
  }));
  await getDb().insert(userVoiceDictationTerms).values(rows);

  // Fire 8 concurrent POST requests racing for the final 200th slot.
  const responses = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ term: `RaceTerm_${i}` }),
      }).then(async (res) => ({ status: res.status, body: await res.json() })),
    ),
  );

  const created = responses.filter((r) => r.status === 201);
  const limited = responses.filter((r) => r.status === 409);
  assert.equal(created.length, 1, "exactly one concurrent POST must win the 200th slot");
  assert.equal(limited.length, 7, "all remaining concurrent POSTs must fail with 409");
  for (const item of limited) {
    const parsed = voiceDictationDictionaryLimitReachedErrorSchema.parse(item.body);
    assert.equal(parsed.details.maxEntries, 200);
  }

  const storedRows = await getDb()
    .select({ id: userVoiceDictationTerms.id })
    .from(userVoiceDictationTerms)
    .where(eq(userVoiceDictationTerms.userId, user.id));
  assert.equal(storedRows.length, 200);

  // Settings row was created as the per-user lock target without altering defaults.
  const [settingsRow] = await getDb()
    .select()
    .from(userVoiceDictationSettings)
    .where(eq(userVoiceDictationSettings.userId, user.id));
  assert.ok(settingsRow, "settings row must exist after locking upsert");
  assert.equal(settingsRow.enabled, true);
  assert.equal(settingsRow.autoLearnEnabled, true);

  // At 200 entries, updating the casing of an already-present term still succeeds (200 created: false).
  const upsertAtCap = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ term: "SEEDTERM_000" }),
  });
  assert.equal(upsertAtCap.status, 200);
  const upsertAtCapBody = voiceDictationDictionaryUpsertResponseSchema.parse(await upsertAtCap.json());
  assert.equal(upsertAtCapBody.created, false);
  assert.equal(upsertAtCapBody.entry.term, "SEEDTERM_000");

  // Verify afterLockAcquired seam executes inside the locked write transaction.
  let lockHookCalled = false;
  const atCapResult = await upsertVoiceDictationDictionaryEntry({
    userId: user.id,
    term: "OneOverCap",
    afterLockAcquired: async () => {
      lockHookCalled = true;
    },
  });
  assert.equal(lockHookCalled, true);
  assert.deepEqual(atCapResult, { ok: false, code: "dictionary_limit_reached", maxEntries: 200 });
});

test("never emits dictionary term or normalized_term into server logs, traces, or error responses", async ({ app }) => {
  const { baseUrl } = app;
  const user = await seedVerifiedUser("dict-zero-leak");
  await enableDictionaryFlagForUsers([user.id]);
  const token = await tokenForHuman(user.email);

  const canaries = [
    "CanaryAlphaSecret99",
    "canaryalphasecret99",
    "CanaryUpdatedCase88",
    "CanaryAutoLearnOff55",
    "CanaryBadTag77",
    "CanaryCtrlLine66",
  ];

  const logLines: string[] = [];
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;
  const capture = (...args: unknown[]) => {
    logLines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  console.error = capture;

  const memorySink = new MemoryTraceSink();
  const safetySink = new ContentSafetyTraceSink(memorySink);
  const tracer = new BasicTracer({ sink: safetySink });
  const span = tracer.startSpan("server.http.request", { surface: "server", kind: "server" }) as ActiveSpan;

  try {
    await runWithTraceSpan(span, async () => {
      // Exercise HTTP routes (verifying zero term leakage in Express logs and 400 error bodies).
      const r1 = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ term: "CanaryAlphaSecret99" }),
      });
      assert.equal(r1.status, 201);
      const entry = voiceDictationDictionaryUpsertResponseSchema.parse(await r1.json()).entry;

      const r2 = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ term: "CanaryUpdatedCase88", source: "learned" }),
      });
      assert.equal(r2.status, 201);

      // Invalid terms with canary content.
      const rBad1 = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ term: "<terms>CanaryBadTag77</terms>" }),
      });
      assert.equal(rBad1.status, 400);
      const badBody1 = await rBad1.text();

      const rBad2 = await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ term: "CanaryCtrlLine66\nInject" }),
      });
      assert.equal(rBad2.status, 400);
      const badBody2 = await rBad2.text();

      await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      await fetch(`${baseUrl}/api/voice/dictation/dictionary/settings`, {
        method: "PATCH",
        headers: authHeaders(token),
        body: JSON.stringify({ enabled: false }),
      });
      await fetch(`${baseUrl}/api/voice/dictation/dictionary/${entry.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      await fetch(`${baseUrl}/api/voice/dictation/dictionary`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });

      // Also exercise every service function inside the active trace span so
      // emitted semantic trace events are captured and audited non-vacuously.
      const svcUpsert = await upsertVoiceDictationDictionaryEntry({ userId: user.id, term: "CanaryAlphaSecret99" });
      assert.equal(svcUpsert.ok, true);
      await upsertVoiceDictationDictionaryEntry({ userId: user.id, term: "<terms>CanaryBadTag77</terms>" });
      await updateVoiceDictationDictionarySettings({ userId: user.id, autoLearnEnabled: false });
      const svcAutoLearnBlocked = await upsertVoiceDictationDictionaryEntry({
        userId: user.id,
        term: "CanaryAutoLearnOff55",
        source: "learned",
      });
      assert.deepEqual(svcAutoLearnBlocked, { ok: false, code: "auto_learn_disabled" });
      await getVoiceDictationDictionary(user.id);
      await updateVoiceDictationDictionarySettings({ userId: user.id, enabled: true, autoLearnEnabled: true });
      if (svcUpsert.ok) {
        await deleteVoiceDictationDictionaryEntry({ userId: user.id, entryId: svcUpsert.entry.id });
      }
      await clearVoiceDictationDictionary(user.id);

      const errorResponsesDump = `${badBody1}\n${badBody2}`.toLowerCase();
      for (const canary of canaries) {
        assert.equal(errorResponsesDump.includes(canary.toLowerCase()), false, `error body leaked ${canary}`);
      }
    }, tracer);
  } finally {
    span.end("ok");
    console.log = origLog;
    console.info = origInfo;
    console.warn = origWarn;
    console.error = origError;
  }

  const finishedSpans = memorySink.getAllSpans();
  const allEvents = finishedSpans.flatMap((s) => s.events);
  assert.ok(allEvents.length >= 6, `expected real trace events to be audited, got ${allEvents.length}`);
  assert.ok(
    allEvents.some((e) => e.name === "voice.dictation.dictionary.upsert" && e.attrs?.outcome === "auto_learn_disabled"),
    "expected voice.dictation.dictionary.upsert trace event with outcome='auto_learn_disabled'",
  );
  const serializedTraces = JSON.stringify({
    spans: finishedSpans,
    otlp: finishedSpans.map((s) => toOtlpSpan(s)),
    rows: finishedSpans.flatMap((s) => traceEventRowsForSpan(s, { serviceName: "slock-server-test" })),
    logEvents: memorySink.getAllLogEvents(),
  }).toLowerCase();
  const serializedLogs = logLines.join("\n").toLowerCase();

  for (const canary of canaries) {
    assert.equal(serializedLogs.includes(canary.toLowerCase()), false, `server logs leaked ${canary}`);
    assert.equal(serializedTraces.includes(canary.toLowerCase()), false, `trace payload leaked ${canary}`);
  }
});
