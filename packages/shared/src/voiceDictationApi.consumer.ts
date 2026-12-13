import type { components, operations } from "./generated/openapi";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
  (<Value>() => Value extends Right ? 1 : 2)
    ? true
    : false;
type Assert<Condition extends true> = Condition;

type IssuePermit = operations["issueVoiceDictationPermit"];
type PermitRequest = IssuePermit["requestBody"]["content"]["application/json"];
type PermitMode = components["schemas"]["VoiceDictationPermitMode"];
type PermitCreated = IssuePermit["responses"][201]["content"]["application/json"];
type PermitV2 = components["schemas"]["VoiceDictationV2PermitIssued"];
type PermitV1 = components["schemas"]["VoiceDictationPermitIssued"];
type ClientPolicy = components["schemas"]["VoiceDictationClientPolicy"];
type NotFoundError = IssuePermit["responses"][404]["content"]["application/json"];
type DisabledError = components["schemas"]["VoiceDictationDisabledError"];
type HttpFallbackDisabledError = components["schemas"]["VoiceDictationHttpFallbackDisabledError"];
type ReusableDisabledError = components["schemas"]["VoiceDictationReusableDisabledError"];
type UnavailableError = IssuePermit["responses"][503]["content"]["application/json"];

type GetDictionary = operations["getVoiceDictationDictionary"];
type UpsertDictionaryEntry = operations["upsertVoiceDictationDictionaryEntry"];
type DeleteDictionaryEntry = operations["deleteVoiceDictationDictionaryEntry"];
type ClearDictionary = operations["clearVoiceDictationDictionary"];
type UpdateDictionarySettings = operations["updateVoiceDictationDictionarySettings"];
type DictionaryResponse = GetDictionary["responses"][200]["content"]["application/json"];
type DictionaryEntry = components["schemas"]["VoiceDictationDictionaryEntry"];
type DictionaryLimits = components["schemas"]["VoiceDictationDictionaryLimits"];
type DictionarySettings = components["schemas"]["VoiceDictationDictionarySettings"];
type DictionaryInvalidTermReason = components["schemas"]["VoiceDictationDictionaryInvalidTermReason"];
type DictionaryInvalidTermError = components["schemas"]["VoiceDictationDictionaryInvalidTermError"];
type DictionaryBadRequestError = UpsertDictionaryEntry["responses"][400]["content"]["application/json"];
type DictionaryLimitReachedError = components["schemas"]["VoiceDictationDictionaryLimitReachedError"];
type DictionaryAutoLearnDisabledError = components["schemas"]["VoiceDictationDictionaryAutoLearnDisabledError"];
type DictionaryConflictError = UpsertDictionaryEntry["responses"][409]["content"]["application/json"];
type DictionaryUpsertCreated = UpsertDictionaryEntry["responses"][201]["content"]["application/json"];
type DictionaryClearOk = ClearDictionary["responses"][200]["content"]["application/json"];
type DictionarySettingsOk = UpdateDictionarySettings["responses"][200]["content"]["application/json"];
type DictionaryDeletePath = DeleteDictionaryEntry["parameters"]["path"];

export type VoiceDictationConsumerAssertions = [
  // Open-world extensible string fields must NEVER generate closed unions/enums.
  Assert<Equal<PermitRequest["language"], string | undefined>>,
  Assert<Equal<PermitRequest["mode"], PermitMode | undefined>>,
  Assert<Equal<PermitRequest["reusable"], boolean | undefined>>,
  Assert<Equal<PermitMode, "ws" | "http">>,
  Assert<Equal<PermitV2["streamUrlSource"], string | undefined>>,
  Assert<Equal<PermitV1["streamUrlSource"], string | undefined>>,
  Assert<Equal<PermitV2["reusable"], true | undefined>>,
  Assert<Equal<PermitV2["ttlMs"], number | undefined>>,
  Assert<Equal<ClientPolicy["quotaWarning"], string | undefined>>,
  Assert<Equal<ClientPolicy["audioCodecs"], string[] | undefined>>,
  Assert<Equal<ClientPolicy["httpFallback"], boolean | undefined>>,
  Assert<Equal<ClientPolicy["reusablePermit"], boolean | undefined>>,

  // Shared clientPolicy integer timing fields (all optional, exact names).
  Assert<Equal<ClientPolicy["connectTimeoutMs"], number | undefined>>,
  Assert<Equal<ClientPolicy["fallbackAfterMs"], number | undefined>>,
  Assert<Equal<ClientPolicy["stopDrainTimeoutMs"], number | undefined>>,
  Assert<Equal<ClientPolicy["stopPostRollMs"], number | undefined>>,
  Assert<Equal<ClientPolicy["preReadyBufferMs"], number | undefined>>,
  Assert<Equal<
    keyof ClientPolicy,
    "connectTimeoutMs" | "fallbackAfterMs" | "stopDrainTimeoutMs" | "stopPostRollMs" | "preReadyBufferMs" | "quotaWarning" | "audioCodecs" | "httpFallback" | "reusablePermit"
  >>,

  // Permit 201 union includes both v2 and v1 responses with optional clientPolicy & fallbackUrl.
  Assert<Equal<PermitCreated, PermitV2 | PermitV1>>,
  Assert<Equal<PermitV2["clientPolicy"], ClientPolicy | undefined>>,
  Assert<Equal<PermitV1["clientPolicy"], ClientPolicy | undefined>>,
  Assert<Equal<PermitV2["fallbackUrl"], string | undefined>>,
  Assert<Equal<PermitV1["fallbackUrl"], string | undefined>>,

  // Error envelopes.
  Assert<Equal<NotFoundError, DisabledError | HttpFallbackDisabledError | ReusableDisabledError>>,
  Assert<Equal<DisabledError["code"], "voice_dictation_disabled">>,
  Assert<Equal<HttpFallbackDisabledError["code"], "voice_dictation_http_fallback_disabled">>,
  Assert<Equal<ReusableDisabledError["code"], "voice_dictation_reusable_disabled">>,
  Assert<Equal<UnavailableError["code"], "voice_dictation_unavailable">>,

  // Personal dictionary contract (#wg-live:#47).
  Assert<Equal<DictionaryEntry["source"], string>>,
  Assert<Equal<DictionaryResponse["settings"], DictionarySettings>>,
  Assert<Equal<DictionaryResponse["limits"], DictionaryLimits>>,
  Assert<Equal<
    keyof DictionaryLimits,
    "maxEntries" | "maxTermCodePoints" | "hotwordMaxCodePoints" | "maxInjectedHot" | "maxInjectedTerms"
  >>,
  Assert<Equal<
    DictionaryInvalidTermReason,
    "empty" | "too_long" | "control_chars" | "forbidden_chars" | "too_many_words" | "not_useful"
  >>,
  Assert<Equal<DictionaryInvalidTermError["details"]["reason"], DictionaryInvalidTermReason>>,
  Assert<Equal<DictionaryBadRequestError, DictionaryInvalidTermError | components["schemas"]["VoiceDictationInvalidRequestError"]>>,
  Assert<Equal<DictionaryAutoLearnDisabledError["code"], "auto_learn_disabled">>,
  Assert<Equal<DictionaryConflictError, DictionaryLimitReachedError | DictionaryAutoLearnDisabledError>>,
  Assert<Equal<DictionaryUpsertCreated["created"], boolean>>,
  Assert<Equal<DictionaryClearOk["deletedCount"], number>>,
  Assert<Equal<DictionarySettingsOk["settings"], DictionarySettings>>,
  Assert<Equal<DictionaryDeletePath["entryId"], string>>,
];
