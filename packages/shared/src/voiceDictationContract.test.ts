import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { buildOpenApiDocument, openApiContractModules } from "./openApiContract";
import {
  voiceDictationContract,
  voiceDictationDictionaryAutoLearnDisabledErrorSchema,
  voiceDictationDictionaryBadRequestErrorSchema,
  voiceDictationDictionaryClearResponseSchema,
  voiceDictationDictionaryConflictErrorSchema,
  voiceDictationDictionaryDisabledErrorSchema,
  voiceDictationDictionaryEntryNotFoundErrorSchema,
  voiceDictationDictionaryInvalidTermErrorSchema,
  voiceDictationDictionaryLimitReachedErrorSchema,
  voiceDictationDictionaryRateLimitedErrorSchema,
  voiceDictationDictionaryResponseSchema,
  voiceDictationDictionarySettingsPatchRequestSchema,
  voiceDictationDictionarySettingsResponseSchema,
  voiceDictationDictionaryUpsertRequestSchema,
  voiceDictationDictionaryUpsertResponseSchema,
  voiceDictationDisabledErrorSchema,
  voiceDictationHttpFallbackDisabledErrorSchema,
  voiceDictationInvalidRequestErrorSchema,
  voiceDictationNotFoundErrorSchema,
  voiceDictationPermitResponseSchema,
  voiceDictationPermitV1ResponseSchema,
  voiceDictationPermitV2ResponseSchema,
  voiceDictationReusableDisabledErrorSchema,
  voiceDictationTooManyRequestsErrorSchema,
  voiceDictationUnavailableErrorSchema,
} from "./voiceDictationContract";
import {
  decideVoiceDictationFallbackSwitch,
  isVoiceDictationHttpFallbackAllowed,
  isVoiceDictationReusablePermitAllowed,
  parseVoiceDictationClientPolicy,
  resolveVoiceDictationClientPolicy,
  type ResolvedVoiceDictationClientPolicy,
} from "./voiceDictationPolicy";

type PolicyVector = {
  id: string;
  why: string;
  hasFallbackUrl: boolean;
  input: unknown;
  expected: ResolvedVoiceDictationClientPolicy;
};

type FallbackSwitchVector = {
  id: string;
  hasFallbackUrl: boolean;
  reachedReady: boolean;
  alreadySwitched: boolean;
  trigger: string;
  expectedAction: "switch_to_fallback" | "fail_connection_lost";
  expectedUsedFallback: boolean;
};

const vectorsPath = fileURLToPath(
  new URL("./testVectors/voiceDictationClientPolicy.vectors.json", import.meta.url),
);
const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
  policyCases: PolicyVector[];
  fallbackSwitchCases: FallbackSwitchVector[];
};

function assertNoInlineObjectOrEnum(node: unknown, path: string, isRoot: boolean): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      assertNoInlineObjectOrEnum(node[i], `${path}[${i}]`, false);
    }
    return;
  }
  const obj = node as Record<string, unknown>;
  if (!isRoot) {
    assert.notEqual(obj.type, "object", `inline object found at ${path}; extract a named $ref component`);
    assert.equal("enum" in obj, false, `inline enum found at ${path}; use a pattern string or named component`);
  }
  for (const [key, value] of Object.entries(obj)) {
    if (key === "properties" && value && typeof value === "object") {
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        assertNoInlineObjectOrEnum(propSchema, `${path}.properties.${propName}`, false);
      }
      continue;
    }
    assertNoInlineObjectOrEnum(value, `${path}.${key}`, false);
  }
}

function assertNoMultiBranchUnion(node: unknown, path: string): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) assertNoMultiBranchUnion(node[i], `${path}[${i}]`);
    return;
  }
  const obj = node as Record<string, unknown>;
  assert.equal("oneOf" in obj, false, `oneOf found at ${path}`);
  assert.equal("anyOf" in obj, false, `anyOf found at ${path}`);
  for (const [key, value] of Object.entries(obj)) {
    assertNoMultiBranchUnion(value, `${path}.${key}`);
  }
}

test("voiceDictation permit endpoint is registered in OpenAPI with open string fields and Kotlin-safe component schemas", () => {
  assert.equal(openApiContractModules.voiceDictation.operations, voiceDictationContract);
  const { issuePermit } = voiceDictationContract;
  assert.deepEqual(Object.keys(issuePermit.responses).map(Number), [201, 400, 404, 429, 503]);

  const doc = buildOpenApiDocument();
  const operation = doc.paths?.["/api/voice/dictation/permits"]?.post;
  assert.equal(operation?.operationId, "issueVoiceDictationPermit");

  const schemas = (doc.components?.schemas ?? {}) as Record<string, Record<string, unknown>>;
  const requestProps = (schemas.VoiceDictationPermitRequest?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const v2Props = (schemas.VoiceDictationV2PermitIssued?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const v1Props = (schemas.VoiceDictationPermitIssued?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const policyProps = (schemas.VoiceDictationClientPolicy?.properties ?? {}) as Record<string, Record<string, unknown>>;

  // Tenny (#raft-feature-flag:6337b7d2 msg=021a1280): extensible fields must stay open strings, never closed enums.
  assert.equal(requestProps.language?.type, "string");
  assert.equal("enum" in (requestProps.language ?? {}), false, "request language must not be a closed enum");

  assert.equal(v2Props.streamUrlSource?.type, "string");
  assert.equal("enum" in (v2Props.streamUrlSource ?? {}), false, "v2 streamUrlSource must not be a closed enum");
  assert.equal(v1Props.streamUrlSource?.type, "string");
  assert.equal("enum" in (v1Props.streamUrlSource ?? {}), false, "v1 streamUrlSource must not be a closed enum");

  assert.equal(policyProps.quotaWarning?.type, "string");
  assert.equal("enum" in (policyProps.quotaWarning ?? {}), false, "clientPolicy.quotaWarning must not be a closed enum");
  assert.equal(policyProps.audioCodecs?.type, "array");
  const audioCodecItems = policyProps.audioCodecs?.items as Record<string, unknown> | undefined;
  assert.equal(audioCodecItems?.type, "string");
  assert.equal("enum" in (audioCodecItems ?? {}), false, "clientPolicy.audioCodecs items must not be a closed enum");
  assert.equal(policyProps.httpFallback?.type, "boolean");
  assert.equal(requestProps.mode?.$ref, "#/components/schemas/VoiceDictationPermitMode");
  assert.ok("fallbackAfterMs" in policyProps, "clientPolicy must use fallbackAfterMs");
  assert.equal("fallbackConnectTimeoutMs" in policyProps, false);

  // Lagoon (#raft-feature-flag:6337b7d2 msg=9dd24dc7): all standalone v2 & error DTOs have zero oneOf/anyOf,
  // and no VoiceDictation* component schema contains inline objects or inline enums.
  const standaloneDtos = [
    "VoiceDictationPermitMode",
    "VoiceDictationPermitRequest",
    "VoiceDictationV2PermitIssued",
    "VoiceDictationV2Quota",
    "VoiceDictationClientPolicy",
    "VoiceDictationPermitIssued",
    "VoiceDictationQuota",
    "VoiceDictationContext",
    "VoiceDictationContextGeneralItem",
    "VoiceDictationInvalidRequestError",
    "VoiceDictationDisabledError",
    "VoiceDictationHttpFallbackDisabledError",
    "VoiceDictationRateLimitedError",
    "VoiceDictationQuotaExceededV2Error",
    "VoiceDictationQuotaExceededDetailsV2",
    "VoiceDictationQuotaExceededV1Error",
    "VoiceDictationQuotaExceededDetailsV1",
    "VoiceDictationUnavailableError",
    "VoiceDictationDictionarySettings",
    "VoiceDictationDictionaryEntry",
    "VoiceDictationDictionaryLimits",
    "VoiceDictationDictionaryResponse",
    "VoiceDictationDictionarySource",
    "VoiceDictationDictionaryUpsertRequest",
    "VoiceDictationDictionaryUpsertResponse",
    "VoiceDictationDictionaryClearResponse",
    "VoiceDictationDictionarySettingsPatchRequest",
    "VoiceDictationDictionarySettingsResponse",
    "VoiceDictationDictionaryInvalidTermReason",
    "VoiceDictationDictionaryInvalidTermDetails",
    "VoiceDictationDictionaryInvalidTermError",
    "VoiceDictationDictionaryDisabledError",
    "VoiceDictationDictionaryEntryNotFoundError",
    "VoiceDictationDictionaryLimitReachedDetails",
    "VoiceDictationDictionaryLimitReachedError",
    "VoiceDictationDictionaryAutoLearnDisabledError",
    "VoiceDictationDictionaryRateLimitedError",
  ];
  for (const name of standaloneDtos) {
    assert.ok(schemas[name], `missing OpenAPI component schema ${name}`);
    assertNoMultiBranchUnion(schemas[name], name);
    assertNoInlineObjectOrEnum(schemas[name], name, true);
  }
  for (const wrapper of [
    "VoiceDictationPermitResponse",
    "VoiceDictationNotFoundError",
    "VoiceDictationTooManyRequestsError",
    "VoiceDictationDictionaryBadRequestError",
    "VoiceDictationDictionaryConflictError",
  ]) {
    assert.ok(schemas[wrapper], `missing OpenAPI union wrapper schema ${wrapper}`);
    assertNoInlineObjectOrEnum(schemas[wrapper], wrapper, true);
  }

  // Personal dictionary endpoints & Kotlin/Swift extensibility checks (#wg-live:#47).
  assert.equal(doc.paths?.["/api/voice/dictation/dictionary"]?.get?.operationId, "getVoiceDictationDictionary");
  assert.equal(doc.paths?.["/api/voice/dictation/dictionary"]?.post?.operationId, "upsertVoiceDictationDictionaryEntry");
  assert.equal(doc.paths?.["/api/voice/dictation/dictionary"]?.delete?.operationId, "clearVoiceDictationDictionary");
  assert.equal(doc.paths?.["/api/voice/dictation/dictionary/{entryId}"]?.delete?.operationId, "deleteVoiceDictationDictionaryEntry");
  assert.equal(doc.paths?.["/api/voice/dictation/dictionary/settings"]?.patch?.operationId, "updateVoiceDictationDictionarySettings");

  const entryProps = (schemas.VoiceDictationDictionaryEntry?.properties ?? {}) as Record<string, Record<string, unknown>>;
  assert.equal(entryProps.source?.type, "string");
  assert.equal("enum" in (entryProps.source ?? {}), false, "entry.source must stay an open pattern string");

  const settingsProps = (schemas.VoiceDictationDictionarySettings?.properties ?? {}) as Record<string, Record<string, unknown>>;
  assert.match(String(settingsProps.autoLearnEnabled?.description ?? ""), /Defaults to true/i);

  const invalidTermDetailsProps = (schemas.VoiceDictationDictionaryInvalidTermDetails?.properties ?? {}) as Record<string, Record<string, unknown>>;
  assert.equal(invalidTermDetailsProps.reason?.$ref, "#/components/schemas/VoiceDictationDictionaryInvalidTermReason");
});

test("voice dictation personal dictionary contract schemas validate canonical payloads and reject invalid ones", () => {
  const sampleEntry = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    term: "ScopeDB",
    source: "manual",
    createdAt: "2026-12-01T16:00:00.000Z",
    updatedAt: "2026-12-01T16:00:00.000Z",
  };
  assert.equal(
    voiceDictationDictionaryResponseSchema.safeParse({
      settings: { enabled: true, autoLearnEnabled: false },
      entries: [sampleEntry, { ...sampleEntry, term: "\u{20000}".repeat(40) }],
      limits: {
        maxEntries: 200,
        maxTermCodePoints: 60,
        hotwordMaxCodePoints: 20,
        maxInjectedHot: 40,
        maxInjectedTerms: 80,
      },
    }).success,
    true,
  );
  assert.equal(voiceDictationDictionaryUpsertRequestSchema.safeParse({ term: "ScopeDB" }).success, true);
  assert.equal(voiceDictationDictionaryUpsertRequestSchema.safeParse({ term: "ScopeDB", source: "learned" }).success, true);
  assert.equal(voiceDictationDictionaryUpsertRequestSchema.safeParse({ term: "ScopeDB", extra: true }).success, false);
  assert.equal(voiceDictationDictionaryUpsertResponseSchema.safeParse({ entry: sampleEntry, created: true }).success, true);
  assert.equal(voiceDictationDictionaryClearResponseSchema.safeParse({ deletedCount: 0 }).success, true);
  assert.equal(voiceDictationDictionarySettingsPatchRequestSchema.safeParse({ enabled: false }).success, true);
  assert.equal(voiceDictationDictionarySettingsPatchRequestSchema.safeParse({}).success, false);
  assert.equal(
    voiceDictationDictionarySettingsResponseSchema.safeParse({ settings: { enabled: false, autoLearnEnabled: true } }).success,
    true,
  );
  assert.equal(
    voiceDictationDictionaryInvalidTermErrorSchema.safeParse({
      error: "Dictionary terms can be at most 60 characters.",
      code: "invalid_term",
      errorCode: "invalid_term",
      details: { reason: "too_long" },
    }).success,
    true,
  );
  assert.equal(
    voiceDictationDictionaryBadRequestErrorSchema.safeParse({
      error: "Dictionary terms cannot contain control characters.",
      code: "invalid_term",
      details: { reason: "control_chars" },
    }).success,
    true,
  );
  assert.equal(
    voiceDictationDictionaryDisabledErrorSchema.safeParse({
      error: "Personal voice dictation dictionary is not enabled.",
      code: "voice_dictation_dictionary_disabled",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationDictionaryEntryNotFoundErrorSchema.safeParse({
      error: "Dictionary entry not found.",
      code: "dictionary_entry_not_found",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationDictionaryLimitReachedErrorSchema.safeParse({
      error: "Personal dictionary limit reached.",
      code: "dictionary_limit_reached",
      details: { maxEntries: 200 },
    }).success,
    true,
  );
  assert.equal(
    voiceDictationDictionaryAutoLearnDisabledErrorSchema.safeParse({
      error: "Automatic dictionary learning is turned off.",
      code: "auto_learn_disabled",
      errorCode: "auto_learn_disabled",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationDictionaryConflictErrorSchema.safeParse({
      error: "Automatic dictionary learning is turned off.",
      code: "auto_learn_disabled",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationDictionaryConflictErrorSchema.safeParse({
      error: "Personal dictionary limit reached.",
      code: "dictionary_limit_reached",
      details: { maxEntries: 200 },
    }).success,
    true,
  );
  assert.equal(
    voiceDictationDictionaryRateLimitedErrorSchema.safeParse({
      error: "Too many dictionary changes. Try again shortly.",
      code: "dictionary_rate_limited",
    }).success,
    true,
  );
});

test("voice dictation permit 201 and error response schemas accept canonical v1/v2 payloads and reject malformed ones", () => {
  const v2Sample = {
    permit: "hv2_token_123",
    url: "wss://live-accel.holt.botiverse.build/v1/stream",
    fallbackUrl: "wss://live.holt.botiverse.build/v1/stream",
    expiresAt: "2026-11-30T07:00:00.000Z",
    maxDurationSeconds: 600,
    quota: {
      usedSeconds: 120,
      limitSeconds: 7200,
      remainingSeconds: 7080,
      resetsAt: "2026-12-01T00:00:00.000Z",
    },
    sessionId: "jti_v2_1",
    traceId: "0123456789abcdef0123456789abcdef",
    streamUrlSource: "tokyo_cn2_01",
    clientPolicy: {
      connectTimeoutMs: 10000,
      fallbackAfterMs: 4000,
      stopDrainTimeoutMs: 10500,
      stopPostRollMs: 300,
      preReadyBufferMs: 15000,
      quotaWarning: "none",
      audioCodecs: ["opus", "pcm16"],
      httpFallback: true,
      reusablePermit: true,
    },
    reusable: true,
    ttlMs: 3600000,
  };
  const v1Sample = {
    permit: "hv1_token_123",
    url: "wss://live.holt.botiverse.build/v1/stream",
    ttlMs: 60000,
    expiresAt: "2026-11-30T07:00:00.000Z",
    quota: {
      used: 1,
      limit: 240,
      remaining: 239,
      resetsAt: "2026-12-01T00:00:00.000Z",
    },
    context: {
      general: [{ key: "channel", value: "#engineering" }],
      terms: ["Raft", "Alice"],
      draft_before: "Draft prefix",
      draft_after: " suffix",
      contact_hints: ["Alice"],
    },
    sessionId: "jti_v1_1",
    traceId: "0123456789abcdef0123456789abcdef",
    streamUrlSource: "direct",
    clientPolicy: {
      connectTimeoutMs: 10000,
      stopDrainTimeoutMs: 6500,
      stopPostRollMs: 300,
      preReadyBufferMs: 10000,
      quotaWarning: "low",
    },
  };

  assert.equal(voiceDictationPermitV2ResponseSchema.safeParse(v2Sample).success, true);
  assert.equal(voiceDictationPermitV1ResponseSchema.safeParse(v1Sample).success, true);
  assert.equal(voiceDictationPermitResponseSchema.safeParse(v2Sample).success, true);
  assert.equal(voiceDictationPermitResponseSchema.safeParse(v1Sample).success, true);

  // Older server responses omitting clientPolicy remain valid.
  const { clientPolicy: _omit, ...v2WithoutPolicy } = v2Sample;
  assert.equal(voiceDictationPermitV2ResponseSchema.safeParse(v2WithoutPolicy).success, true);

  // Rejects bad streamUrlSource format or float policy values.
  assert.equal(voiceDictationPermitV2ResponseSchema.safeParse({ ...v2Sample, streamUrlSource: "BAD-ROUTE" }).success, false);
  assert.equal(
    voiceDictationPermitV2ResponseSchema.safeParse({
      ...v2Sample,
      clientPolicy: { ...v2Sample.clientPolicy, fallbackAfterMs: 4000.5 },
    }).success,
    false,
  );

  // Refusal & error envelopes.
  assert.equal(
    voiceDictationInvalidRequestErrorSchema.safeParse({
      error: "Invalid language, channelId, or unexpected dictation field.",
      code: "invalid_request",
      errorCode: "invalid_request",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationDisabledErrorSchema.safeParse({
      error: "Voice dictation is not enabled on this Server.",
      code: "voice_dictation_disabled",
      errorCode: "voice_dictation_disabled",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationHttpFallbackDisabledErrorSchema.safeParse({
      error: "Voice dictation HTTP fallback is not enabled on this Server.",
      code: "voice_dictation_http_fallback_disabled",
      errorCode: "voice_dictation_http_fallback_disabled",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationNotFoundErrorSchema.safeParse({
      error: "Voice dictation is not enabled on this Server.",
      code: "voice_dictation_disabled",
      errorCode: "voice_dictation_disabled",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationNotFoundErrorSchema.safeParse({
      error: "Voice dictation HTTP fallback is not enabled on this Server.",
      code: "voice_dictation_http_fallback_disabled",
      errorCode: "voice_dictation_http_fallback_disabled",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationReusableDisabledErrorSchema.safeParse({
      error: "Reusable voice dictation permits are not enabled on this Server.",
      code: "voice_dictation_reusable_disabled",
      errorCode: "voice_dictation_reusable_disabled",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationNotFoundErrorSchema.safeParse({
      error: "Reusable voice dictation permits are not enabled on this Server.",
      code: "voice_dictation_reusable_disabled",
      errorCode: "voice_dictation_reusable_disabled",
    }).success,
    true,
  );
  assert.equal(
    voiceDictationTooManyRequestsErrorSchema.safeParse({
      error: "Too many dictation requests. Try again shortly.",
      code: "dictation_rate_limited",
      errorCode: "dictation_rate_limited",
      retryAfterSeconds: 60,
    }).success,
    true,
  );
  assert.equal(
    voiceDictationTooManyRequestsErrorSchema.safeParse({
      error: "Daily voice dictation limit reached.",
      code: "dictation_quota_exceeded",
      errorCode: "dictation_quota_exceeded",
      retryAfterSeconds: 3600,
      details: {
        usedSeconds: 7200,
        limitSeconds: 7200,
        resetsAt: "2026-12-01T00:00:00.000Z",
      },
    }).success,
    true,
  );
  assert.equal(
    voiceDictationUnavailableErrorSchema.safeParse({
      error: "Voice dictation isn't available right now.",
      code: "voice_dictation_unavailable",
    }).success,
    true,
  );
});

test("replays every cross-platform clientPolicy clamping and fallback-switching vector", () => {
  assert.ok(vectors.policyCases.length >= 6);
  for (const vector of vectors.policyCases) {
    const actual = resolveVoiceDictationClientPolicy(vector.input, {
      hasFallbackUrl: vector.hasFallbackUrl,
    });
    assert.deepEqual(actual, vector.expected, `policy vector ${vector.id}: ${vector.why}`);
    if (vector.hasFallbackUrl) {
      assert.ok(
        actual.fallbackAfterMs <= actual.connectTimeoutMs,
        `policy vector ${vector.id} violated fallbackAfterMs <= connectTimeoutMs`,
      );
      assert.ok(
        actual.fallbackAfterMs + actual.connectTimeoutMs <= actual.preReadyBufferMs,
        `policy vector ${vector.id} violated fallbackAfterMs + connectTimeoutMs <= preReadyBufferMs`,
      );
    } else {
      assert.ok(
        actual.connectTimeoutMs <= actual.preReadyBufferMs,
        `policy vector ${vector.id} violated connectTimeoutMs <= preReadyBufferMs`,
      );
    }
  }

  // parseVoiceDictationClientPolicy preserves omitted vs explicitly-present unknown quotaWarning and boolean httpFallback.
  assert.equal(parseVoiceDictationClientPolicy(undefined), undefined);
  assert.equal(parseVoiceDictationClientPolicy({ connectTimeoutMs: "nope", fallbackAfterMs: Number.NaN }), undefined);
  assert.equal(parseVoiceDictationClientPolicy({ httpFallback: "true" }), undefined);
  assert.equal(parseVoiceDictationClientPolicy({ httpFallback: 1 }), undefined);
  assert.equal(parseVoiceDictationClientPolicy({ httpFallback: null }), undefined);
  assert.deepEqual(parseVoiceDictationClientPolicy({ httpFallback: true }), { httpFallback: true });
  assert.deepEqual(parseVoiceDictationClientPolicy({ httpFallback: false }), { httpFallback: false });
  assert.deepEqual(parseVoiceDictationClientPolicy({ quotaWarning: "unknown_future" }), { quotaWarning: "none" });
  assert.deepEqual(parseVoiceDictationClientPolicy({ connectTimeoutMs: 8000 }), { connectTimeoutMs: 8000 });
  assert.equal(isVoiceDictationHttpFallbackAllowed(resolveVoiceDictationClientPolicy({ httpFallback: true })), true);
  assert.equal(isVoiceDictationHttpFallbackAllowed(resolveVoiceDictationClientPolicy({ httpFallback: false })), false);
  assert.equal(isVoiceDictationHttpFallbackAllowed(resolveVoiceDictationClientPolicy({ httpFallback: "true" })), false);
  assert.equal(isVoiceDictationHttpFallbackAllowed(resolveVoiceDictationClientPolicy(undefined)), false);
  assert.equal(parseVoiceDictationClientPolicy({ reusablePermit: "true" }), undefined);
  assert.equal(parseVoiceDictationClientPolicy({ reusablePermit: 1 }), undefined);
  assert.equal(parseVoiceDictationClientPolicy({ reusablePermit: null }), undefined);
  assert.deepEqual(parseVoiceDictationClientPolicy({ reusablePermit: true }), { reusablePermit: true });
  assert.deepEqual(parseVoiceDictationClientPolicy({ reusablePermit: false }), { reusablePermit: false });
  assert.equal(isVoiceDictationReusablePermitAllowed(resolveVoiceDictationClientPolicy({ reusablePermit: true })), true);
  assert.equal(isVoiceDictationReusablePermitAllowed(resolveVoiceDictationClientPolicy({ reusablePermit: false })), false);
  assert.equal(isVoiceDictationReusablePermitAllowed(resolveVoiceDictationClientPolicy({ reusablePermit: "true" })), false);
  assert.equal(isVoiceDictationReusablePermitAllowed(resolveVoiceDictationClientPolicy(undefined)), false);

  assert.ok(vectors.fallbackSwitchCases.length >= 7);
  for (const vector of vectors.fallbackSwitchCases) {
    const decision = decideVoiceDictationFallbackSwitch(vector);
    assert.equal(decision.action, vector.expectedAction, `switch vector ${vector.id}`);
    assert.equal(decision.usedFallback, vector.expectedUsedFallback, `switch vector ${vector.id} usedFallback`);
  }
});
