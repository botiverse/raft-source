// Thin Raft product permit adapter for `@holtjs/live/dictation` (#wg-live:#50):
// translates SDK `DictationPermitRequestParams` (`version: 1 | 2`, `mode: "ws" | "http"`)
// into Raft's strict `POST /api/voice/dictation/permits` payload (including
// `X-Server-Id`, optional conversation `channelId`, and caller draft/contact
// hints) and validates replies at the trust boundary via `@holtjs/live/dictation`.
// Loaded strictly inside the lazy `voiceDictationEngine` chunk (0 KB cold boot).
import {
  normalizeDictationLanguage,
  parseDictationHttpPermit,
  parseDictationReusablePermit,
  parseDictationV1Permit,
  parseDictationV2Permit,
} from "@holtjs/live/dictation";
import type {
  DictationError,
  DictationPermit,
  DictationPermitRequestParams,
  DictationPermitRequester,
} from "@holtjs/live/dictation";
import {
  normalizeVoiceDictationContactHints,
  normalizeVoiceDictationDraftAfter,
  normalizeVoiceDictationDraftBefore,
} from "@botiverse/raft-shared";
import type { VoiceDictationPermitRequest } from "@botiverse/raft-shared";
import api from "../../api/client";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RaftDictationPermitContext {
  serverId: string;
  channelId?: string;
  draftBefore?: string;
  draftAfter?: string;
  contactHints?: readonly string[];
}

export interface RaftDictationPermitPost {
  (
    serverId: string,
    payload: VoiceDictationPermitRequest,
    signal: AbortSignal,
  ): Promise<unknown>;
}

/** Allow `ws://localhost` / `http://localhost` ONLY when the page itself runs on local HTTP dev. */
export function allowInsecureLocalhostDictationEndpoint(): boolean {
  try {
    const loc = globalThis.location;
    return loc?.protocol === "http:" && (loc.hostname === "localhost" || loc.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

/**
 * Build Raft's strict `POST /api/voice/dictation/permits` request body:
 * - Omits `v` when `version === 1` for rolled-back server compatibility.
 * - Sends `mode: "http"` ONLY when `version === 2 && mode === "http"` (omits `mode` for WS).
 * - Sends strictly `{ v: 2, reusable: true }` when `version === 2 && reusable === true`
 *   (omits `channelId`, `language`, `draftBefore`, `draftAfter`, `contactHints`, and `mode`;
 *   per-utterance language/context travel on each v3 stream's `{ deck: "start" }` frame).
 * - Never includes `supersedesSessionId` (sent directly to holt-live via HTTP header).
 * - Omits caller draft/contact hints on renewals or `stripCallerContext` fallback retries.
 */
export function buildRaftDictationPermitBody(
  params: Pick<DictationPermitRequestParams, "version" | "mode" | "reusable" | "renewal" | "stripCallerContext" | "language">,
  context: Pick<RaftDictationPermitContext, "channelId" | "draftBefore" | "draftAfter" | "contactHints">,
): VoiceDictationPermitRequest {
  if (params.version === 2 && params.reusable === true && params.mode !== "http") {
    return { v: 2, reusable: true };
  }
  const payload: VoiceDictationPermitRequest = {};
  const normalizedLang = normalizeDictationLanguage(params.language);
  if (normalizedLang) {
    payload.language = normalizedLang;
  }
  const trimmedChannelId = context.channelId?.trim();
  if (trimmedChannelId && UUID_RE.test(trimmedChannelId)) {
    payload.channelId = trimmedChannelId;
  }
  if (params.version === 2) {
    payload.v = 2;
    if (params.mode === "http") {
      payload.mode = "http";
    }
  }
  if (!params.renewal && !params.stripCallerContext) {
    const draftBefore = normalizeVoiceDictationDraftBefore(context.draftBefore);
    if (draftBefore) payload.draftBefore = draftBefore;
    const draftAfter = normalizeVoiceDictationDraftAfter(context.draftAfter);
    if (draftAfter) payload.draftAfter = draftAfter;
    const contactHints = normalizeVoiceDictationContactHints(context.contactHints);
    if (contactHints) payload.contactHints = contactHints;
  }
  return payload;
}

export function hasRaftDictationCallerContext(
  context: Pick<RaftDictationPermitContext, "draftBefore" | "draftAfter" | "contactHints">,
): boolean {
  return Boolean(
    normalizeVoiceDictationDraftBefore(context.draftBefore)
    || normalizeVoiceDictationDraftAfter(context.draftAfter)
    || normalizeVoiceDictationContactHints(context.contactHints),
  );
}

async function defaultPostRaftDictationPermit(
  serverId: string,
  payload: VoiceDictationPermitRequest,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await api.post<unknown>("/voice/dictation/permits", payload, {
    headers: { "X-Server-Id": serverId },
    signal,
  });
  return response.data;
}

/**
 * Create a `@holtjs/live/dictation` `DictationPermitRequester` backed by Raft's
 * `POST /api/voice/dictation/permits` endpoint for both `mode: "ws"` and `mode: "http"`.
 */
export function createRaftDictationPermitRequester(
  context: RaftDictationPermitContext,
  options: {
    postPermit?: RaftDictationPermitPost;
    allowInsecureLocalhost?: boolean;
  } = {},
): DictationPermitRequester {
  const postPermit = options.postPermit ?? defaultPostRaftDictationPermit;
  const allowInsecureLocalhost = options.allowInsecureLocalhost ?? allowInsecureLocalhostDictationEndpoint();

  return async (params: DictationPermitRequestParams): Promise<DictationPermit> => {
    const payload = buildRaftDictationPermitBody(params, context);
    const data = await postPermit(context.serverId, payload, params.signal);
    const parsed = params.version === 2
      ? (params.mode === "http"
          ? parseDictationHttpPermit(data, { allowInsecureLocalhost })
          : params.reusable === true
            ? parseDictationReusablePermit(data, { allowInsecureLocalhost })
            : parseDictationV2Permit(data, { allowInsecureLocalhost }))
      : parseDictationV1Permit(data, { allowInsecureLocalhost });
    if (!parsed) {
      const invalidError: DictationError = { code: "failed" };
      throw invalidError;
    }
    return parsed;
  };
}
