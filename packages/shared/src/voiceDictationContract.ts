// Voice dictation HTTP contract: `POST /api/voice/dictation/permits`
// (#raft-feature-flag:#35).
// Registered in the OpenAPI registry (`openApiContract.ts`); `scripts/generate-openapi.ts`
// generates `openapi/openapi.json` and `src/generated/openapi.ts` from this single
// Zod source of truth.
//
// Do not add `import "zod-openapi"` here: this file is reachable from the
// package barrel (see `attachmentUploadContract.ts` for why).
//
// Extensibility rule (Tenny #raft-feature-flag:6337b7d2 msg=021a1280):
// Any field whose values may grow over time (`language`, `streamUrlSource`,
// `clientPolicy.quotaWarning`) MUST be declared as a format-constrained string,
// never as a closed enum, so generated TS and Kotlin models never break when
// the server introduces new routes, languages, or warning levels.
import { z } from "zod";
import { lazySchema } from "./lazySchema";
import { voiceDictationPermitRequestSchema } from "./voiceDictation";
import {
  countCodePoints,
  VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS,
  VOICE_DICTATION_DICTIONARY_LIMITS,
  VOICE_DICTATION_DICTIONARY_SOURCES,
  VOICE_DICTATION_DICTIONARY_TERM_WIRE_MAX_CHARS,
} from "./voiceDictationDictionary";

const STREAM_URL_SOURCE_PATTERN = /^[a-z0-9_]{1,32}$/;
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/i;
const OPEN_TOKEN_PATTERN = /^[a-z0-9_]{1,32}$/;

export const voiceDictationClientPolicySchema = lazySchema("voiceDictationClientPolicySchema", () => z.strictObject({
  connectTimeoutMs: z.int().positive().optional().meta({
    description: "Max connect-to-ready wait in integer ms for any single dial (primary or fallbackUrl). Default 10000, client clamp [2000, 30000].",
  }),
  fallbackAfterMs: z.int().positive().optional().meta({
    description: "When fallbackUrl is present, max wait in integer ms on primary url before switching once to fallbackUrl (clamped <= connectTimeoutMs). Default 4000, client clamp [1000, 15000].",
  }),
  stopDrainTimeoutMs: z.int().positive().optional().meta({
    description: "Max wait in integer ms after sending stop/finish for done/finished. Default 10500 (v2) / 6500 (v1), client clamp [2000, 30000].",
  }),
  stopPostRollMs: z.int().nonnegative().optional().meta({
    description: "Trailing mic capture window in integer ms after normal manual stop/release. Default 300, client clamp [0, 1000].",
  }),
  preReadyBufferMs: z.int().positive().optional().meta({
    description: "Logical pre-ready audio buffer window in integer ms. Clients clamp and enforce fallbackAfterMs + connectTimeoutMs <= preReadyBufferMs (or connectTimeoutMs <= preReadyBufferMs without fallbackUrl). Default 10000, client clamp [2000, 30000].",
  }),
  quotaWarning: z.string().regex(OPEN_TOKEN_PATTERN).optional().meta({
    description: "Server-computed low-quota hint: expected values are 'none' (including holt-live quota_degraded fail-open), 'low', or 'critical'. Open format-constrained string; clients treat unknown values as 'none'.",
  }),
  audioCodecs: z.array(z.string().regex(OPEN_TOKEN_PATTERN)).max(16).optional().meta({
    description: "Server-permitted streaming audio codecs for this permit (e.g. ['pcm16'] or ['opus', 'pcm16']), controlled by the dictation_opus_v0 feature flag. Open format-constrained string tokens; when omitted, empty, or lacking 'opus', clients stream PCM16.",
  }),
  httpFallback: z.boolean().optional().meta({
    description: "Whether weak-network HTTP whole-utterance fallback (POST /v1/dictate via mode: 'http' permits) is enabled for this Server/caller, controlled by the dictation_http_fallback_v0 feature flag. Defaults to false when omitted or non-boolean.",
  }),
  reusablePermit: z.boolean().optional().meta({
    description: "Whether dictation v3 reusable 1-hour WebSocket tokens (reusable: true on POST /api/voice/dictation/permits) are enabled for this Server/caller, controlled by the dictation_reusable_permit_v0 feature flag. Defaults to false when omitted or non-boolean (#wg-live:#62).",
  }),
}).meta({ id: "VoiceDictationClientPolicy" }));

export const voiceDictationQuotaSchema = lazySchema("voiceDictationQuotaSchema", () => z.strictObject({
  used: z.int().nonnegative(),
  limit: z.int().nonnegative(),
  remaining: z.int().nonnegative(),
  resetsAt: z.iso.datetime(),
}).meta({ id: "VoiceDictationQuota" }));

export const voiceDictationV2QuotaSchema = lazySchema("voiceDictationV2QuotaSchema", () => z.strictObject({
  usedSeconds: z.int().nonnegative(),
  limitSeconds: z.int().nonnegative(),
  remainingSeconds: z.int().nonnegative(),
  resetsAt: z.iso.datetime(),
}).meta({ id: "VoiceDictationV2Quota" }));

export const voiceDictationContextGeneralItemSchema = lazySchema("voiceDictationContextGeneralItemSchema", () => z.strictObject({
  key: z.string(),
  value: z.string(),
}).meta({ id: "VoiceDictationContextGeneralItem" }));

export const voiceDictationContextSchema = lazySchema("voiceDictationContextSchema", () => z.strictObject({
  general: z.array(voiceDictationContextGeneralItemSchema).optional(),
  text: z.string().optional(),
  terms: z.array(z.string()).optional(),
  draft_before: z.string().optional(),
  draft_after: z.string().optional(),
  contact_hints: z.array(z.string()).optional(),
}).meta({ id: "VoiceDictationContext" }));

export const voiceDictationPermitV1ResponseSchema = lazySchema("voiceDictationPermitV1ResponseSchema", () => z.strictObject({
  permit: z.string().min(1).meta({
    description: "Single-use dictation permit token for holt-live. Never log or persist.",
    readOnly: true,
  }),
  url: z.url().meta({ description: "Primary holt-live WebSocket stream URL (wss:)." }),
  fallbackUrl: z.url().optional().meta({
    description: "Optional direct holt-live fallback WebSocket URL (wss:) dialed once before ready if primary url times out, errors, or closes.",
  }),
  ttlMs: z.int().positive(),
  expiresAt: z.iso.datetime(),
  quota: voiceDictationQuotaSchema,
  context: voiceDictationContextSchema.optional(),
  sessionId: z.string().min(1).max(128).optional(),
  traceId: z.string().regex(TRACE_ID_PATTERN).optional(),
  streamUrlSource: z.string().regex(STREAM_URL_SOURCE_PATTERN).optional().meta({
    description: "Server-issued stream route label (^[a-z0-9_]{1,32}$, e.g. direct, accel). Open format-constrained string; clients validate format only and record 'unknown' in traces if missing or malformed.",
  }),
  clientPolicy: voiceDictationClientPolicySchema.optional(),
}).meta({ id: "VoiceDictationPermitIssued" }));

export const voiceDictationPermitV2ResponseSchema = lazySchema("voiceDictationPermitV2ResponseSchema", () => z.strictObject({
  permit: z.string().min(1).meta({
    description: "v2 dictation permit token for holt-live (single-use ~60 s, or reusable 1 h when reusable: true). Never log, put in URL query strings for reusable tokens, or persist to disk/localStorage.",
    readOnly: true,
  }),
  url: z.url().meta({ description: "Primary holt-live endpoint URL: WebSocket stream URL (wss:) for mode 'ws', or HTTP fallback upload URL (https:) for mode 'http'." }),
  fallbackUrl: z.url().optional().meta({
    description: "Optional direct holt-live fallback URL (wss: for mode 'ws', https: for mode 'http') when primary url uses accel.",
  }),
  ttlMs: z.int().positive().optional().meta({
    description: "Token lifetime in ms (present on dictation v3 reusable tokens, e.g. 3600000).",
  }),
  expiresAt: z.iso.datetime(),
  maxDurationSeconds: z.int().positive(),
  quota: voiceDictationV2QuotaSchema,
  sessionId: z.string().min(1).max(128).optional(),
  traceId: z.string().regex(TRACE_ID_PATTERN).optional(),
  streamUrlSource: z.string().regex(STREAM_URL_SOURCE_PATTERN).optional().meta({
    description: "Server-issued stream route label (^[a-z0-9_]{1,32}$, e.g. direct, accel). Open format-constrained string; clients validate format only and record 'unknown' in traces if missing or malformed.",
  }),
  clientPolicy: voiceDictationClientPolicySchema.optional(),
  reusable: z.literal(true).optional().meta({
    description: "Present and true only when a dictation v3 reusable 1-hour WebSocket token was minted and confirmed by holt-live (#wg-live:#62).",
  }),
}).meta({ id: "VoiceDictationV2PermitIssued" }));

export const voiceDictationPermitResponseSchema = lazySchema("voiceDictationPermitResponseSchema", () => z.union([
  voiceDictationPermitV2ResponseSchema,
  voiceDictationPermitV1ResponseSchema,
]).meta({ id: "VoiceDictationPermitResponse" }));

export const voiceDictationInvalidRequestErrorSchema = lazySchema("voiceDictationInvalidRequestErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("invalid_request"),
  errorCode: z.literal("invalid_request").optional(),
}).meta({ id: "VoiceDictationInvalidRequestError" }));

export const voiceDictationDisabledErrorSchema = lazySchema("voiceDictationDisabledErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("voice_dictation_disabled"),
  errorCode: z.literal("voice_dictation_disabled").optional(),
}).meta({ id: "VoiceDictationDisabledError" }));

export const voiceDictationHttpFallbackDisabledErrorSchema = lazySchema("voiceDictationHttpFallbackDisabledErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("voice_dictation_http_fallback_disabled"),
  errorCode: z.literal("voice_dictation_http_fallback_disabled").optional(),
}).meta({ id: "VoiceDictationHttpFallbackDisabledError" }));

export const voiceDictationReusableDisabledErrorSchema = lazySchema("voiceDictationReusableDisabledErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("voice_dictation_reusable_disabled"),
  errorCode: z.literal("voice_dictation_reusable_disabled").optional(),
}).meta({ id: "VoiceDictationReusableDisabledError" }));

export const voiceDictationNotFoundErrorSchema = lazySchema("voiceDictationNotFoundErrorSchema", () => z.union([
  voiceDictationDisabledErrorSchema,
  voiceDictationHttpFallbackDisabledErrorSchema,
  voiceDictationReusableDisabledErrorSchema,
]).meta({ id: "VoiceDictationNotFoundError" }));

export const voiceDictationRateLimitedErrorSchema = lazySchema("voiceDictationRateLimitedErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("dictation_rate_limited"),
  errorCode: z.literal("dictation_rate_limited").optional(),
  retryAfterSeconds: z.int().positive(),
}).meta({ id: "VoiceDictationRateLimitedError" }));

export const voiceDictationQuotaExceededDetailsV1Schema = lazySchema("voiceDictationQuotaExceededDetailsV1Schema", () => z.strictObject({
  used: z.int().nonnegative(),
  limit: z.int().nonnegative(),
  resetsAt: z.iso.datetime(),
}).meta({ id: "VoiceDictationQuotaExceededDetailsV1" }));

export const voiceDictationQuotaExceededDetailsV2Schema = lazySchema("voiceDictationQuotaExceededDetailsV2Schema", () => z.strictObject({
  usedSeconds: z.int().nonnegative(),
  limitSeconds: z.int().nonnegative(),
  resetsAt: z.iso.datetime(),
}).meta({ id: "VoiceDictationQuotaExceededDetailsV2" }));

export const voiceDictationQuotaExceededV2ErrorSchema = lazySchema("voiceDictationQuotaExceededV2ErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("dictation_quota_exceeded"),
  errorCode: z.literal("dictation_quota_exceeded").optional(),
  retryAfterSeconds: z.int().positive(),
  details: voiceDictationQuotaExceededDetailsV2Schema,
}).meta({ id: "VoiceDictationQuotaExceededV2Error" }));

export const voiceDictationQuotaExceededV1ErrorSchema = lazySchema("voiceDictationQuotaExceededV1ErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("dictation_quota_exceeded"),
  errorCode: z.literal("dictation_quota_exceeded").optional(),
  retryAfterSeconds: z.int().positive(),
  details: voiceDictationQuotaExceededDetailsV1Schema,
}).meta({ id: "VoiceDictationQuotaExceededV1Error" }));

export const voiceDictationTooManyRequestsErrorSchema = lazySchema("voiceDictationTooManyRequestsErrorSchema", () => z.union([
  voiceDictationRateLimitedErrorSchema,
  voiceDictationQuotaExceededV2ErrorSchema,
  voiceDictationQuotaExceededV1ErrorSchema,
]).meta({ id: "VoiceDictationTooManyRequestsError" }));

export const voiceDictationUnavailableErrorSchema = lazySchema("voiceDictationUnavailableErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("voice_dictation_unavailable"),
}).meta({ id: "VoiceDictationUnavailableError" }));

// ---------------------------------------------------------------------------
// User personal voice dictation dictionary (#wg-live:#47)
// ---------------------------------------------------------------------------

export const voiceDictationDictionarySettingsSchema = lazySchema("voiceDictationDictionarySettingsSchema", () => z.strictObject({
  enabled: z.boolean().meta({
    description: "Whether the user's personal dictionary entries are injected into voice dictation permits. Defaults to true.",
  }),
  autoLearnEnabled: z.boolean().meta({
    description: "Whether silent local post-send edit auto-learning is enabled. Defaults to true.",
  }),
}).meta({ id: "VoiceDictationDictionarySettings" }));

export const voiceDictationDictionaryEntrySchema = lazySchema("voiceDictationDictionaryEntrySchema", () => z.strictObject({
  id: z.uuid(),
  term: z.string().min(1).max(VOICE_DICTATION_DICTIONARY_LIMITS.maxTermCodePoints * 2).refine(
    (value) => countCodePoints(value) <= VOICE_DICTATION_DICTIONARY_LIMITS.maxTermCodePoints,
    { message: "Dictionary term exceeds 60 Unicode code points." },
  ).meta({
    override: { maxLength: VOICE_DICTATION_DICTIONARY_LIMITS.maxTermCodePoints },
    description: "User-preferred casing for the dictionary term (<= 60 Unicode code points).",
  }),
  source: z.string().regex(OPEN_TOKEN_PATTERN).meta({
    description: "Origin of the dictionary entry (expected 'manual' or 'learned'). Open format-constrained string so clients tolerate future sources.",
  }),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).meta({ id: "VoiceDictationDictionaryEntry" }));

export const voiceDictationDictionaryLimitsSchema = lazySchema("voiceDictationDictionaryLimitsSchema", () => z.strictObject({
  maxEntries: z.int().positive().meta({
    description: "Maximum stored dictionary entries per user account (200).",
  }),
  maxTermCodePoints: z.int().positive().meta({
    description: "Maximum Unicode code points per stored term (60).",
  }),
  hotwordMaxCodePoints: z.int().positive().meta({
    description: "Maximum Unicode code points for a term to also be injected into permit.hot (20).",
  }),
  maxInjectedHot: z.int().positive().meta({
    description: "Maximum personal dictionary entries injected into permit.hot per permit (40).",
  }),
  maxInjectedTerms: z.int().positive().meta({
    description: "Maximum personal dictionary entries injected into context.terms per permit (80).",
  }),
}).meta({ id: "VoiceDictationDictionaryLimits" }));

export const voiceDictationDictionaryResponseSchema = lazySchema("voiceDictationDictionaryResponseSchema", () => z.strictObject({
  settings: voiceDictationDictionarySettingsSchema,
  entries: z.array(voiceDictationDictionaryEntrySchema),
  limits: voiceDictationDictionaryLimitsSchema,
}).meta({ id: "VoiceDictationDictionaryResponse" }));

export const voiceDictationDictionarySourceSchema = lazySchema("voiceDictationDictionarySourceSchema", () => z.enum(VOICE_DICTATION_DICTIONARY_SOURCES).meta({
  id: "VoiceDictationDictionarySource",
  description: "Origin of a newly added or auto-learned personal dictionary term: 'manual' (default) or 'learned'.",
}));

export const voiceDictationDictionaryUpsertRequestSchema = lazySchema("voiceDictationDictionaryUpsertRequestSchema", () => z.strictObject({
  term: z.string().max(VOICE_DICTATION_DICTIONARY_TERM_WIRE_MAX_CHARS).meta({
    description: "Term to add or update (case-insensitive upsert by normalized_term; semantic validation returns 400 invalid_term with details.reason).",
  }),
  source: voiceDictationDictionarySourceSchema.optional(),
}).meta({ id: "VoiceDictationDictionaryUpsertRequest" }));

export const voiceDictationDictionaryUpsertResponseSchema = lazySchema("voiceDictationDictionaryUpsertResponseSchema", () => z.strictObject({
  entry: voiceDictationDictionaryEntrySchema,
  created: z.boolean().meta({
    description: "True when a new entry was inserted (HTTP 201); false when an existing entry's casing was updated (HTTP 200).",
  }),
}).meta({ id: "VoiceDictationDictionaryUpsertResponse" }));

export const voiceDictationDictionaryEntryPathParamsSchema = lazySchema("voiceDictationDictionaryEntryPathParamsSchema", () => z.strictObject({
  entryId: z.uuid(),
}));

export const voiceDictationDictionaryClearResponseSchema = lazySchema("voiceDictationDictionaryClearResponseSchema", () => z.strictObject({
  deletedCount: z.int().nonnegative(),
}).meta({ id: "VoiceDictationDictionaryClearResponse" }));

export const voiceDictationDictionarySettingsPatchRequestSchema = lazySchema("voiceDictationDictionarySettingsPatchRequestSchema", () => z.strictObject({
  enabled: z.boolean().optional(),
  autoLearnEnabled: z.boolean().optional(),
}).refine((data) => data.enabled !== undefined || data.autoLearnEnabled !== undefined, {
  message: "At least one setting field (enabled or autoLearnEnabled) must be provided.",
}).meta({ id: "VoiceDictationDictionarySettingsPatchRequest" }));

export const voiceDictationDictionarySettingsResponseSchema = lazySchema("voiceDictationDictionarySettingsResponseSchema", () => z.strictObject({
  settings: voiceDictationDictionarySettingsSchema,
}).meta({ id: "VoiceDictationDictionarySettingsResponse" }));

export const voiceDictationDictionaryInvalidTermReasonSchema = lazySchema("voiceDictationDictionaryInvalidTermReasonSchema", () => z.enum(VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS).meta({
  id: "VoiceDictationDictionaryInvalidTermReason",
  description: "Closed-set validation failure reason for 400 invalid_term: empty, too_long, control_chars, forbidden_chars, too_many_words, or not_useful.",
}));

export const voiceDictationDictionaryInvalidTermDetailsSchema = lazySchema("voiceDictationDictionaryInvalidTermDetailsSchema", () => z.strictObject({
  reason: voiceDictationDictionaryInvalidTermReasonSchema,
}).meta({ id: "VoiceDictationDictionaryInvalidTermDetails" }));

export const voiceDictationDictionaryInvalidTermErrorSchema = lazySchema("voiceDictationDictionaryInvalidTermErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("invalid_term"),
  errorCode: z.literal("invalid_term").optional(),
  details: voiceDictationDictionaryInvalidTermDetailsSchema,
}).meta({ id: "VoiceDictationDictionaryInvalidTermError" }));

export const voiceDictationDictionaryBadRequestErrorSchema = lazySchema("voiceDictationDictionaryBadRequestErrorSchema", () => z.union([
  voiceDictationDictionaryInvalidTermErrorSchema,
  voiceDictationInvalidRequestErrorSchema,
]).meta({ id: "VoiceDictationDictionaryBadRequestError" }));

export const voiceDictationDictionaryDisabledErrorSchema = lazySchema("voiceDictationDictionaryDisabledErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("voice_dictation_dictionary_disabled"),
  errorCode: z.literal("voice_dictation_dictionary_disabled").optional(),
}).meta({ id: "VoiceDictationDictionaryDisabledError" }));

export const voiceDictationDictionaryEntryNotFoundErrorSchema = lazySchema("voiceDictationDictionaryEntryNotFoundErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("dictionary_entry_not_found"),
  errorCode: z.literal("dictionary_entry_not_found").optional(),
}).meta({ id: "VoiceDictationDictionaryEntryNotFoundError" }));

export const voiceDictationDictionaryLimitReachedDetailsSchema = lazySchema("voiceDictationDictionaryLimitReachedDetailsSchema", () => z.strictObject({
  maxEntries: z.int().positive(),
}).meta({ id: "VoiceDictationDictionaryLimitReachedDetails" }));

export const voiceDictationDictionaryLimitReachedErrorSchema = lazySchema("voiceDictationDictionaryLimitReachedErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("dictionary_limit_reached"),
  errorCode: z.literal("dictionary_limit_reached").optional(),
  details: voiceDictationDictionaryLimitReachedDetailsSchema,
}).meta({ id: "VoiceDictationDictionaryLimitReachedError" }));

export const voiceDictationDictionaryAutoLearnDisabledErrorSchema = lazySchema("voiceDictationDictionaryAutoLearnDisabledErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("auto_learn_disabled"),
  errorCode: z.literal("auto_learn_disabled").optional(),
}).meta({ id: "VoiceDictationDictionaryAutoLearnDisabledError" }));

export const voiceDictationDictionaryConflictErrorSchema = lazySchema("voiceDictationDictionaryConflictErrorSchema", () => z.union([
  voiceDictationDictionaryLimitReachedErrorSchema,
  voiceDictationDictionaryAutoLearnDisabledErrorSchema,
]).meta({ id: "VoiceDictationDictionaryConflictError" }));

export const voiceDictationDictionaryRateLimitedErrorSchema = lazySchema("voiceDictationDictionaryRateLimitedErrorSchema", () => z.strictObject({
  error: z.string(),
  code: z.literal("dictionary_rate_limited"),
  errorCode: z.literal("dictionary_rate_limited").optional(),
}).meta({ id: "VoiceDictationDictionaryRateLimitedError" }));

export type VoiceDictationDictionarySettings = z.infer<typeof voiceDictationDictionarySettingsSchema>;
export type VoiceDictationDictionaryEntry = z.infer<typeof voiceDictationDictionaryEntrySchema>;
export type VoiceDictationDictionaryResponse = z.infer<typeof voiceDictationDictionaryResponseSchema>;
export type VoiceDictationDictionaryUpsertRequest = z.infer<typeof voiceDictationDictionaryUpsertRequestSchema>;
export type VoiceDictationDictionaryUpsertResponse = z.infer<typeof voiceDictationDictionaryUpsertResponseSchema>;
export type VoiceDictationDictionaryClearResponse = z.infer<typeof voiceDictationDictionaryClearResponseSchema>;
export type VoiceDictationDictionarySettingsPatchRequest = z.infer<typeof voiceDictationDictionarySettingsPatchRequestSchema>;
export type VoiceDictationDictionarySettingsResponse = z.infer<typeof voiceDictationDictionarySettingsResponseSchema>;

type OperationDefinition = Readonly<{
  method: "get" | "post" | "patch" | "delete";
  path: string;
  operationId: string;
  summary: string;
  security?: "bearerAndServer" | "bearerOnly";
  requestParams?: z.ZodObject;
  requestBody?: z.ZodType;
  responses: Readonly<Record<number, Readonly<{ description: string; schema?: z.ZodType }>>>;
}>;

const defineOperation = <const Operation extends OperationDefinition>(operation: Operation) => operation;

export const voiceDictationContract = {
  issuePermit: defineOperation({
    method: "post",
    path: "/api/voice/dictation/permits",
    operationId: "issueVoiceDictationPermit",
    summary: "Issue a streaming voice dictation permit (v1 legacy, v2 single-use, v2 HTTP fallback, or v3 reusable 1-hour WS token)",
    requestBody: voiceDictationPermitRequestSchema,
    responses: {
      201: {
        description: "Issued dictation permit, stream route URL(s), quota snapshot, and optional clientPolicy",
        schema: voiceDictationPermitResponseSchema,
      },
      400: {
        description: "Malformed request payload (invalid types, non-UUID channelId, unsupported v or mode, mode 'http' without v: 2, reusable without v: 2 / with mode 'http' / with per-utterance context, or unexpected fields)",
        schema: voiceDictationInvalidRequestErrorSchema,
      },
      404: {
        description: "Voice dictation is disabled for this server / caller is a guest, HTTP fallback (mode: 'http') is disabled, or reusable permits (reusable: true) are disabled",
        schema: voiceDictationNotFoundErrorSchema,
      },
      429: {
        description: "Short-window burst limit or daily dictation quota exceeded",
        schema: voiceDictationTooManyRequestsErrorSchema,
      },
      503: {
        description: "Voice dictation backend is unconfigured, upstream holt-live is unavailable, or upstream lacks requested v2/http/reusable support",
        schema: voiceDictationUnavailableErrorSchema,
      },
    },
  }),
  getDictionary: defineOperation({
    method: "get",
    path: "/api/voice/dictation/dictionary",
    operationId: "getVoiceDictationDictionary",
    summary: "Get the authenticated user's personal voice dictation dictionary, settings, and limits",
    security: "bearerOnly",
    responses: {
      200: {
        description: "Current personal dictionary settings, entries (newest-updated first), and stable limits (available even when voice_dictation_dictionary_v0 is off)",
        schema: voiceDictationDictionaryResponseSchema,
      },
      429: {
        description: "Per-user dictionary read rate limit exceeded",
        schema: voiceDictationDictionaryRateLimitedErrorSchema,
      },
    },
  }),
  upsertDictionaryEntry: defineOperation({
    method: "post",
    path: "/api/voice/dictation/dictionary",
    operationId: "upsertVoiceDictationDictionaryEntry",
    summary: "Add a personal voice dictation dictionary term or update the casing of an existing term",
    security: "bearerOnly",
    requestBody: voiceDictationDictionaryUpsertRequestSchema,
    responses: {
      200: {
        description: "Existing entry matched case-insensitively and updated",
        schema: voiceDictationDictionaryUpsertResponseSchema,
      },
      201: {
        description: "New personal dictionary entry created",
        schema: voiceDictationDictionaryUpsertResponseSchema,
      },
      400: {
        description: "Invalid term (code: invalid_term with closed-set details.reason) or malformed request payload",
        schema: voiceDictationDictionaryBadRequestErrorSchema,
      },
      404: {
        description: "Personal voice dictation dictionary is disabled (voice_dictation_dictionary_v0 is off)",
        schema: voiceDictationDictionaryDisabledErrorSchema,
      },
      409: {
        description: "User has reached the 200-entry personal dictionary limit (code: dictionary_limit_reached) or submitted source 'learned' while automatic learning is turned off (code: auto_learn_disabled)",
        schema: voiceDictationDictionaryConflictErrorSchema,
      },
      429: {
        description: "Per-user dictionary write rate limit exceeded",
        schema: voiceDictationDictionaryRateLimitedErrorSchema,
      },
    },
  }),
  deleteDictionaryEntry: defineOperation({
    method: "delete",
    path: "/api/voice/dictation/dictionary/{entryId}",
    operationId: "deleteVoiceDictationDictionaryEntry",
    summary: "Delete a single entry from the authenticated user's personal voice dictation dictionary",
    security: "bearerOnly",
    requestParams: voiceDictationDictionaryEntryPathParamsSchema,
    responses: {
      204: {
        description: "Entry deleted (available even when voice_dictation_dictionary_v0 is off)",
      },
      404: {
        description: "Entry does not exist or does not belong to the authenticated user",
        schema: voiceDictationDictionaryEntryNotFoundErrorSchema,
      },
      429: {
        description: "Per-user dictionary write rate limit exceeded",
        schema: voiceDictationDictionaryRateLimitedErrorSchema,
      },
    },
  }),
  clearDictionary: defineOperation({
    method: "delete",
    path: "/api/voice/dictation/dictionary",
    operationId: "clearVoiceDictationDictionary",
    summary: "Delete all entries from the authenticated user's personal voice dictation dictionary",
    security: "bearerOnly",
    responses: {
      200: {
        description: "All entries deleted for the authenticated user (available even when voice_dictation_dictionary_v0 is off)",
        schema: voiceDictationDictionaryClearResponseSchema,
      },
      429: {
        description: "Per-user dictionary write rate limit exceeded",
        schema: voiceDictationDictionaryRateLimitedErrorSchema,
      },
    },
  }),
  updateDictionarySettings: defineOperation({
    method: "patch",
    path: "/api/voice/dictation/dictionary/settings",
    operationId: "updateVoiceDictationDictionarySettings",
    summary: "Update the authenticated user's personal voice dictation dictionary settings",
    security: "bearerOnly",
    requestBody: voiceDictationDictionarySettingsPatchRequestSchema,
    responses: {
      200: {
        description: "Updated personal dictionary settings",
        schema: voiceDictationDictionarySettingsResponseSchema,
      },
      400: {
        description: "Malformed payload, empty patch object, or unexpected fields",
        schema: voiceDictationInvalidRequestErrorSchema,
      },
      404: {
        description: "Personal voice dictation dictionary is disabled (voice_dictation_dictionary_v0 is off)",
        schema: voiceDictationDictionaryDisabledErrorSchema,
      },
      429: {
        description: "Per-user dictionary write rate limit exceeded",
        schema: voiceDictationDictionaryRateLimitedErrorSchema,
      },
    },
  }),
} as const;
