import type { components } from "@botiverse/raft-shared/src/generated/openapi";
import { clearClockTimeout, setClockTimeout } from "@botiverse/raft-shared";
import axios from "axios";
import type { AxiosProgressEvent, AxiosRequestConfig } from "axios";
import { reportUploadCapabilityFallback } from "./attachmentUploadFallbackTrace";
import type {
  UploadFallbackErrorIdentity,
  UploadFallbackReason,
} from "./attachmentUploadFallbackTrace";
import { prepareAttachmentFileForUpload } from "./attachmentImageResize";
import type { PreparedAttachmentFile } from "./attachmentImageResize";
import { reportDirectPutFailure } from "./directPutFailureTrace";
import type { DirectPutFailure } from "./directPutFailureTrace";

type Attachment = components["schemas"]["AttachmentUploadResponse"];
type Capabilities = components["schemas"]["WebAttachmentUploadCapabilities"];
type CreateRequest = components["schemas"]["CreateAttachmentUploadSessionRequest"];
type CreateResponse = components["schemas"]["CreateAttachmentUploadSessionResponse"];
type CompleteResponse = components["schemas"]["CompleteAttachmentUploadSessionResponse"];
type SessionView = components["schemas"]["AttachmentUploadSessionView"];
export type RecoveryView = components["schemas"]["AttachmentUploadRecoveryView"];

type ContractError =
  | components["schemas"]["AttachmentUploadForbiddenError"]
  | components["schemas"]["AttachmentUploadIdempotencyConflictError"]
  | components["schemas"]["AttachmentUploadRateLimitedError"]
  | components["schemas"]["AttachmentUploadTooLargeError"]
  | components["schemas"]["AttachmentUploadVerificationInProgressError"]
  | components["schemas"]["InvalidUploadRequestError"]
  | components["schemas"]["UploadObjectMismatchError"]
  | components["schemas"]["UploadObjectNotFoundError"]
  | components["schemas"]["UploadSessionExpiredError"]
  | components["schemas"]["AttachmentUploadSessionNotFoundError"];

type ApiResponse<T> = Readonly<{ data: T }>;
type ApiRequestConfig = Readonly<{ signal?: AbortSignal }>;

export interface AttachmentUploadApi {
  get<T = unknown>(url: string, config?: ApiRequestConfig): Promise<ApiResponse<T>>;
  post<T = unknown>(url: string, body?: unknown, config?: ApiRequestConfig): Promise<ApiResponse<T>>;
  delete<T = unknown>(url: string): Promise<ApiResponse<T>>;
}

export async function listActiveAttachmentUploads(
  api: AttachmentUploadApi,
  channelId: string,
  signal?: AbortSignal,
): Promise<RecoveryView[]> {
  const response = await api.get<{ uploads: RecoveryView[] }>(
    `/attachments/upload-sessions/${encodeURIComponent(channelId)}/active`,
    { signal },
  );
  return Array.isArray(response.data?.uploads) ? response.data.uploads : [];
}

export type DirectAttachmentUploadSession = Readonly<{ uploadId: string }>;
export type AttachmentUploadRoute = "legacy" | "direct";

export class AttachmentUploadClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable = false,
    public readonly retryAfterMs?: number,
    /** A quota refusal's `monthlyUpload` (FILE_UPLOAD_QUOTA_EXCEEDED), unparsed; see monthlyUploadQuota.ts. */
    public readonly monthlyUpload?: unknown,
  ) {
    super(message);
    this.name = "AttachmentUploadClientError";
  }
}

/**
 * Which step of an upload ran out of time. Closed set: it is the
 * `timeout_phase` of `slock.attachment.upload_finished`
 * (attachmentUploadOutcomeTrace.ts).
 */
export type AttachmentUploadPhase =
  | "channel"     // resolving a not-yet-created thread channel
  | "capability"  // GET /attachments/upload-capabilities
  | "create"      // POST /attachments/upload-sessions
  | "transfer"    // bytes not moving (direct PUT or legacy POST)
  | "response"    // legacy POST: every byte sent, no answer
  | "complete"    // POST /attachments/upload-sessions/:id/complete
  | "status";     // GET /attachments/upload-sessions/:id

/**
 * #triage:#545: no request in the upload path had a timeout, so a request that
 * never answered (a mobile network switch, a backgrounded tab) left the
 * attachment "validating" or "uploading" with a spinner forever. Each step is
 * now bounded and ends in a retryable error.
 *
 * Control calls are small JSON requests; 30s is far beyond a healthy answer.
 */
export const ATTACHMENT_UPLOAD_CONTROL_TIMEOUT_MS = 30_000;
/**
 * Complete HEADs the object in storage, which the server bounds at its own 30s
 * S3 request timeout; the client waits past that so it hears the server's
 * answer rather than cutting it off.
 */
export const ATTACHMENT_UPLOAD_COMPLETE_TIMEOUT_MS = 45_000;
/** A byte transfer with no progress for this long is stalled (direct PUT and legacy POST). */
export const ATTACHMENT_TRANSFER_IDLE_TIMEOUT_MS = 60_000;
/**
 * How long to wait for the answer once the browser reports every byte sent
 * (direct PUT and legacy POST). Progress reaches 100% while the OS send buffer
 * may still be draining over a slow link, and the legacy server stores the
 * file and makes the thumbnail inside the request, so the transfer-idle window
 * cannot apply. But a response lost to a network switch or a backgrounded tab
 * used to leave the attachment at ~99% forever. 120s is well above the
 * server's own work and below the load balancer's 300s idle timeout.
 */
export const ATTACHMENT_UPLOAD_RESPONSE_TIMEOUT_MS = 120_000;

const UPLOAD_STALLED_MESSAGE = "The upload stopped making progress. Tap to retry.";

/**
 * A step of the upload ran out of time. Always retryable; `phase` says which
 * step. Named `TimeoutError` (the DOM's name for it) so the capability
 * fallback trace reads it as `capability_timeout`.
 */
export class AttachmentUploadTimeoutError extends AttachmentUploadClientError {
  constructor(
    public readonly phase: AttachmentUploadPhase,
    code = "UPLOAD_STALLED",
    message = UPLOAD_STALLED_MESSAGE,
  ) {
    super(code, message, true);
    this.name = "TimeoutError";
  }
}

export type ScheduleUploadDeadline = (onTimeout: () => void, timeoutMs: number) => () => void;

export const scheduleUploadDeadline: ScheduleUploadDeadline = (onTimeout, timeoutMs) => {
  const handle = setClockTimeout(onTimeout, timeoutMs);
  return () => clearClockTimeout(handle);
};

/**
 * Run one upload request under a deadline. When it expires the request is
 * aborted and this rejects with an `AttachmentUploadTimeoutError` at once,
 * whether or not the request honours the abort; a late answer is ignored.
 * `renew` restarts the window (progress on a transfer), optionally with a new
 * length; once the request has settled it does nothing. A caller abort is
 * passed through to the request and stays a cancellation.
 */
export function withAttachmentUploadDeadline<T>(options: Readonly<{
  phase: AttachmentUploadPhase;
  timeoutMs: number;
  signal?: AbortSignal;
  run: (context: Readonly<{ signal: AbortSignal; renew: (nextTimeoutMs?: number) => void }>) => Promise<T>;
  scheduleDeadline?: ScheduleUploadDeadline;
}>): Promise<T> {
  const { phase, timeoutMs, signal, run, scheduleDeadline = scheduleUploadDeadline } = options;
  if (signal?.aborted) return Promise.reject(signal.reason);
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abortFromCaller, { once: true });
  let settled = false;
  let cancelDeadline: () => void = () => undefined;
  return new Promise<T>((resolve, reject) => {
    const renew = (nextTimeoutMs = timeoutMs) => {
      if (settled || controller.signal.aborted) return;
      cancelDeadline();
      cancelDeadline = scheduleDeadline(() => {
        if (settled) return;
        settled = true;
        const timeout = new AttachmentUploadTimeoutError(phase);
        reject(timeout);
        controller.abort(timeout);
      }, nextTimeoutMs);
    };
    renew();
    let request: Promise<T>;
    try {
      request = run({ signal: controller.signal, renew });
    } catch (error) {
      request = Promise.reject(error);
    }
    request.then(
      (value) => {
        settled = true;
        resolve(value);
      },
      (error: unknown) => {
        settled = true;
        reject(error);
      },
    );
  }).finally(() => {
    cancelDeadline();
    signal?.removeEventListener("abort", abortFromCaller);
  });
}

type AxiosLikeError = Readonly<{
  response?: Readonly<{
    status?: number;
    data?: Partial<ContractError>;
  }>;
}>;

function httpStatus(error: unknown): number | undefined {
  return (error as AxiosLikeError | null)?.response?.status;
}

/**
 * Did the caller cancel, rather than something failing?
 *
 * This is the one case the #187 fail-safe must NOT degrade: silently running a
 * legacy upload after the user hit cancel would upload a file they asked us not
 * to. Checked three ways because cancellation reaches us in different shapes —
 * the signal itself, a DOM `AbortError`, and axios's `ERR_CANCELED`.
 */
function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return true;
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "AbortError" || name === "CanceledError") return true;
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ERR_CANCELED";
}

/** The error's own identity — name and code only, never its message. */
function errorIdentity(error: unknown): UploadFallbackErrorIdentity {
  const name = (error as { name?: unknown } | null)?.name;
  const code = (error as { code?: unknown } | null)?.code;
  return {
    name: typeof name === "string" ? name : null,
    code: typeof code === "string" ? code : null,
  };
}

/**
 * Map a failed capability probe onto the telemetry reason set.
 *
 * The no-status branch is split rather than collapsed: a TIMEOUT and an
 * unreachable NETWORK are the two most different causes here, and lumping both
 * into one value would swallow exactly the distinction an on-call reader needs
 * (@tygg's tracing requirement). `capability_unreachable` now means only "no
 * status and no recognisable cause", and `error_name`/`error_code` carry the
 * rest.
 */
function capabilityFallbackReason(error: unknown): UploadFallbackReason {
  const status = httpStatus(error);
  if (status === undefined) {
    const { code, name } = errorIdentity(error);
    if (code === "ECONNABORTED" || code === "ETIMEDOUT" || name === "TimeoutError") return "capability_timeout";
    if (code === "ERR_NETWORK" || name === "TypeError") return "capability_network";
    return "capability_unreachable";
  }
  // refusal-ok: status only, for telemetry buckets.
  if (status === 404) return "capability_not_found";
  if (status >= 500) return "capability_server_error";
  return "capability_client_error";
}

function contractError(error: unknown, fallbackCode: string, fallbackMessage: string): AttachmentUploadClientError {
  if (error instanceof AttachmentUploadTimeoutError) return error;
  const data = (error as AxiosLikeError | null)?.response?.data;
  const code = typeof data?.code === "string" ? data.code : fallbackCode;
  const message = typeof data?.message === "string" ? data.message : fallbackMessage;
  const retryable = typeof data?.retryable === "boolean" ? data.retryable : true;
  const retryAfterCandidate = (data as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  const retryAfterMs = typeof retryAfterCandidate === "number"
    ? retryAfterCandidate
    : undefined;
  const monthlyUpload = (data as { monthlyUpload?: unknown } | undefined)?.monthlyUpload;
  return new AttachmentUploadClientError(code, message, retryable, retryAfterMs, monthlyUpload);
}

function sessionEndpoint(uploadId: string): string {
  return `/attachments/upload-sessions/${encodeURIComponent(uploadId)}`;
}

function mimeTypeForUpload(file: File): string {
  const normalized = file.type.split(";")[0]?.trim().toLowerCase();
  return normalized || "application/octet-stream";
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setClockTimeout(resolve, ms);
  });
}

async function completeUpload(
  api: AttachmentUploadApi,
  uploadId: string,
  sleep: (ms: number) => Promise<void>,
  signal?: AbortSignal,
  /**
   * Where to add the first complete request to controlMs. Retries (and the
   * back-off sleeps before them) are not counted, matching the mobile apps.
   * Recovery leaves this out, so its polling stays in the remainder.
   */
  timings?: UploadPhaseTimings,
): Promise<Attachment> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await timeControlCall(attempt === 0 ? timings : undefined, () => withAttachmentUploadDeadline({
        phase: "complete",
        timeoutMs: ATTACHMENT_UPLOAD_COMPLETE_TIMEOUT_MS,
        signal,
        run: ({ signal: requestSignal }) => api.post<CompleteResponse>(
          `${sessionEndpoint(uploadId)}/complete`,
          undefined,
          { signal: requestSignal },
        ),
      }));
      return response.data.attachment;
    } catch (error) {
      const failure = contractError(error, "UPLOAD_COMPLETE_FAILED", "The upload could not be completed.");
      const contractRetryable = failure.code === "UPLOAD_OBJECT_NOT_FOUND"
        || failure.code === "UPLOAD_VERIFICATION_IN_PROGRESS";
      if (!contractRetryable || attempt === 2) throw failure;
      await sleep(failure.retryAfterMs ?? 250 * (attempt + 1));
    }
  }
  throw new AttachmentUploadClientError(
    "UPLOAD_COMPLETE_FAILED",
    "The upload could not be completed.",
  );
}

function completedAttachment(session: SessionView): Attachment | null {
  return session.state === "completed" ? session.attachment : null;
}

function assertSessionCanResume(session: SessionView): void {
  if (session.state === "expired") {
    throw new AttachmentUploadClientError("UPLOAD_SESSION_EXPIRED", "Upload session expired.");
  }
  if (session.state === "canceled") {
    throw new AttachmentUploadClientError("UPLOAD_SESSION_CANCELED", "Upload session was canceled.");
  }
  if (session.state === "failed") {
    throw new AttachmentUploadClientError("UPLOAD_OBJECT_MISMATCH", "Uploaded object failed verification.");
  }
}

async function recoverExistingSession(
  api: AttachmentUploadApi,
  uploadId: string,
  sleep: (ms: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<Attachment | null> {
  let session: SessionView;
  try {
    session = (await withAttachmentUploadDeadline({
      phase: "status",
      timeoutMs: ATTACHMENT_UPLOAD_CONTROL_TIMEOUT_MS,
      signal,
      run: ({ signal: requestSignal }) => api.get<SessionView>(sessionEndpoint(uploadId), { signal: requestSignal }),
    })).data;
  } catch (error) {
    throw contractError(error, "UPLOAD_SESSION_STATUS_FAILED", "The upload session could not be checked.");
  }
  const attachment = completedAttachment(session);
  if (attachment) return attachment;
  assertSessionCanResume(session);
  try {
    return await completeUpload(api, uploadId, sleep, signal);
  } catch (error) {
    if (error instanceof AttachmentUploadClientError && error.code === "UPLOAD_OBJECT_NOT_FOUND") {
      return null;
    }
    throw error;
  }
}

/**
 * What the PUT did. A failed PUT carries what the trace needs; the caller
 * reports it once it knows what recovery found (directPutFailureTrace.ts).
 */
type PutResult =
  | Readonly<{ outcome: "uploaded" | "already_exists" }>
  | Readonly<{ outcome: "object_may_exist" | "rejected"; failure: DirectPutFailure }>;
type UploadRequestResponse = Readonly<{ status: number }>;
type UploadRequest = (config: AxiosRequestConfig<File>) => Promise<UploadRequestResponse>;

const defaultUploadRequest: UploadRequest = async (config) => {
  const response = await axios.request(config);
  return { status: response.status };
}

/**
 * Always send the original File so Chromium does not turn the body into a
 * request stream, which requires HTTP/2 while R2's S3 endpoint negotiates
 * HTTP/1.1. XHR provides byte-level upload progress for that plain File body.
 * Browser XHR may follow redirects; that is an explicit product trade-off for
 * this transport, not a no-follow guarantee.
 *
 * A lost response is not replayed blindly; the caller checks the existing
 * upload session before asking the user to retry.
 */
async function putFile(
  file: File,
  upload: CreateResponse["upload"],
  signal: AbortSignal | undefined,
  requestImpl: UploadRequest,
  onProgress?: (progress: number) => void,
  timings?: UploadPhaseTimings,
): Promise<PutResult> {
  let reportedProgress = 0;
  let bytesSent: number | null = null;
  let renewDeadline: (nextTimeoutMs?: number) => void = () => undefined;
  let transferComplete = false;
  const reportProgress = (event: AxiosProgressEvent) => {
    if (event.loaded > (bytesSent ?? -1)) {
      bytesSent = event.loaded;
      if (!transferComplete) {
        const total = event.total ?? file.size;
        if (event.loaded >= total || event.progress === 1) {
          // Every byte handed to the browser, not necessarily on the wire: the
          // idle window gives way to the response deadline, as legacy does.
          transferComplete = true;
          clock.bodySent();
          renewDeadline(ATTACHMENT_UPLOAD_RESPONSE_TIMEOUT_MS);
        } else {
          renewDeadline();
        }
      }
    }
    if (!onProgress || file.size <= 0 || event.loaded <= 0) return;
    const progress = Math.max(1, Math.min(99, Math.round((event.loaded / file.size) * 100)));
    if (progress <= reportedProgress) return;
    reportedProgress = progress;
    onProgress(progress);
  };
  const startedAt = Date.now();
  const clock = uploadTransferClock(timings);
  const failure = (status: number | null, error?: unknown): DirectPutFailure => {
    const identity = error === undefined ? { name: null, code: null } : errorIdentity(error);
    return {
      reason: error instanceof AttachmentUploadTimeoutError
        ? "idle_timeout"
        : status === null ? "network_error" : "http_status",
      httpStatus: status,
      errorName: identity.name,
      errorCode: identity.code,
      sizeBytes: file.size,
      elapsedMs: Date.now() - startedAt,
      bytesSent,
    };
  };
  let response: UploadRequestResponse;
  try {
    // A 60s no-progress window while bytes move, then the 120s response
    // deadline once the browser reports the last byte (the send buffer may
    // still be draining). Expiry is treated as a lost response, which recovery
    // below resolves against the session.
    response = await withAttachmentUploadDeadline({
      phase: "transfer",
      timeoutMs: ATTACHMENT_TRANSFER_IDLE_TIMEOUT_MS,
      signal,
      run: ({ signal: requestSignal, renew }) => {
        renewDeadline = renew;
        return requestImpl({
          method: "PUT",
          url: upload.url,
          headers: {
            "Content-Type": upload.headers["Content-Type"],
            "If-None-Match": upload.headers["If-None-Match"],
          },
          data: file,
          adapter: "xhr",
          withCredentials: false,
          onUploadProgress: reportProgress,
          signal: requestSignal,
          validateStatus: () => true,
        });
      },
    });
    clock.answered();
  } catch (error) {
    // A deadline rejects with its own error, never the request's abort.
    if (isAbort(error, signal)) throw error;
    return { outcome: "object_may_exist", failure: failure(httpStatus(error) ?? null, error) };
  }
  if (response.status >= 200 && response.status < 300) return { outcome: "uploaded" };
  if (response.status === 412) return { outcome: "already_exists" };
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    return { outcome: "object_may_exist", failure: failure(response.status) };
  }
  return { outcome: "rejected", failure: failure(response.status) };
}

async function createSession(
  api: AttachmentUploadApi,
  request: CreateRequest,
  signal?: AbortSignal,
  timings?: UploadPhaseTimings,
): Promise<CreateResponse> {
  try {
    return (await timeControlCall(timings, () => withAttachmentUploadDeadline({
      phase: "create",
      timeoutMs: ATTACHMENT_UPLOAD_CONTROL_TIMEOUT_MS,
      signal,
      run: ({ signal: requestSignal }) => api.post<CreateResponse>(
        "/attachments/upload-sessions",
        request,
        { signal: requestSignal },
      ),
    }))).data;
  } catch (error) {
    throw contractError(error, "UPLOAD_SESSION_CREATE_FAILED", "The upload session could not be created.");
  }
}

export async function cancelAttachmentUploadSession(
  api: AttachmentUploadApi,
  uploadId: string,
): Promise<void> {
  await api.delete(sessionEndpoint(uploadId));
}

/**
 * Where one upload's time went (slock.attachment.upload_finished), filled in
 * as it runs. A phase the upload never reached stays absent.
 */
export type UploadPhaseTimings = {
  /** Preparing the file before any byte is sent (resizing a large photo). */
  prepareMs?: number;
  /**
   * From sending the request until the browser reports the last body byte
   * handed over (the OS send buffer may still be draining, so a slow link can
   * also show up in responseWaitMs, most for small files).
   */
  requestBodyMs?: number;
  /** From that last body byte until the response arrived. */
  responseWaitMs?: number;
  /**
   * Summed time of the first attempt of each control call: the capability
   * probe (both routes), and on direct the session create and the first
   * complete request. Retries (complete after UPLOAD_VERIFICATION_IN_PROGRESS
   * / UPLOAD_OBJECT_NOT_FOUND, and their back-off), recovery of an existing
   * session (status check and its completes) and body resends are left out,
   * so they show in the remainder. Counted when a call fails too. A token
   * refresh and resend inside a control call (the api client's 401
   * interceptor) happens within that call, so it is counted here.
   */
  controlMs?: number;
};

/** Runs one control call, adding its time to controlMs whether it answers or throws. */
async function timeControlCall<T>(timings: UploadPhaseTimings | undefined, run: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  try {
    return await run();
  } finally {
    if (timings) timings.controlMs = (timings.controlMs ?? 0) + (Date.now() - startedAt);
  }
}

/**
 * Times one send of the body (direct PUT or legacy POST); a resend (the legacy
 * POST after a token refresh) starts a new clock, which clears the last one.
 */
export function uploadTransferClock(timings: UploadPhaseTimings | undefined, now: () => number = Date.now) {
  if (timings) {
    delete timings.requestBodyMs;
    delete timings.responseWaitMs;
  }
  const sentAt = now();
  let bodySentAt: number | null = null;
  return {
    bodySent(): void {
      if (bodySentAt !== null) return;
      bodySentAt = now();
      if (timings) timings.requestBodyMs = bodySentAt - sentAt;
    },
    answered(): void {
      if (timings && bodySentAt !== null) timings.responseWaitMs = now() - bodySentAt;
    },
  };
}

export async function uploadAttachmentFile(options: Readonly<{
  api: AttachmentUploadApi;
  file: File;
  channelId: string;
  clientRequestId: string;
  previousSession?: DirectAttachmentUploadSession;
  /** The multipart POST of `file` — the prepared (possibly resized) file, not necessarily options.file. */
  legacyUpload: (file: File) => Promise<string>;
  signal?: AbortSignal;
  /**
   * Turns the picked file into the one to upload (large JPEG/WebP photos are
   * resized, attachmentImageResize.ts). Runs before the size checks and the
   * legacy/direct threshold, so a resized photo takes the smaller path.
   */
  prepareFile?: (file: File, signal?: AbortSignal) => Promise<PreparedAttachmentFile>;
  /** The prepared file, before any byte is sent; its `file` is what is uploaded. */
  onPreparedFile?: (prepared: PreparedAttachmentFile) => void;
  onSession?: (session: DirectAttachmentUploadSession) => void;
  onProgress?: (progress: number) => void;
  /** Which transport this upload took, once decided (slock.attachment.upload_finished). */
  onRoute?: (route: AttachmentUploadRoute) => void;
  /** Filled in with where the time went (prepare, control calls, direct PUT body, response). */
  timings?: UploadPhaseTimings;
  requestImpl?: UploadRequest;
  sleep?: (ms: number) => Promise<void>;
}>): Promise<string> {
  const {
    api,
    channelId,
    clientRequestId,
    previousSession,
    signal,
    prepareFile = (file, prepareSignal) => prepareAttachmentFileForUpload(file, { signal: prepareSignal }),
    onPreparedFile,
    onSession,
    onProgress,
    onRoute,
    timings,
    requestImpl = defaultUploadRequest,
    sleep = defaultSleep,
  } = options;

  // Never blocks the upload: prepareFile resolves to the original on any failure.
  let prepared: PreparedAttachmentFile;
  const prepareStartedAt = Date.now();
  try {
    prepared = await prepareFile(options.file, signal);
  } catch {
    prepared = { file: options.file, outcome: "error", originalBytes: options.file.size };
  }
  if (timings) timings.prepareMs = Date.now() - prepareStartedAt;
  if (signal?.aborted) throw signal.reason ?? new DOMException("The upload was aborted.", "AbortError");
  const file = prepared.file;
  onPreparedFile?.(prepared);
  const legacyUpload = () => options.legacyUpload(file);

  let capability: Capabilities;
  try {
    capability = (await timeControlCall(timings, () => withAttachmentUploadDeadline({
      phase: "capability",
      timeoutMs: ATTACHMENT_UPLOAD_CONTROL_TIMEOUT_MS,
      signal,
      run: ({ signal: requestSignal }) => api.get<Capabilities>(
        "/attachments/upload-capabilities",
        { signal: requestSignal },
      ),
    }))).data;
  } catch (error) {
    // Task #187 — fail SAFE, not closed. This used to fall back only on 404 and
    // throw on everything else, so a 500 / timeout / network blip killed the
    // upload even though the legacy path was working. That is exactly the
    // 2026-08-02 outage: the capability route 500'd and users could not upload
    // at all, while the fallback that would have saved them sat behind an
    // `=== 404` check.
    //
    // The rule is now "take the direct path only when the server explicitly
    // says it is enabled". Anything else degrades. An unanswered probe tells us
    // nothing about direct upload, and "we don't know" must resolve to the
    // path that always works.
    //
    // The ONE exception is an abort: the user cancelled, so starting a whole
    // legacy upload instead would be the opposite of what they asked for.
    if (isAbort(error, signal)) throw error;
    reportUploadCapabilityFallback(capabilityFallbackReason(error), httpStatus(error) ?? null, errorIdentity(error));
    onRoute?.("legacy");
    return legacyUpload();
  }
  if (file.size <= 0) {
    throw new AttachmentUploadClientError("UPLOAD_INVALID_REQUEST", "The attachment is empty.");
  }
  if (file.size > capability.maxBytes) {
    throw new AttachmentUploadClientError("UPLOAD_TOO_LARGE", "The attachment exceeds the plan limit.");
  }
  const direct = capability.directUploadEnabled
    && capability.directUploadThresholdBytes !== null
    && file.size >= capability.directUploadThresholdBytes;
  if (!direct) {
    // Healthy fallbacks are reported too, so the anomaly counts above have a
    // denominator. Without this, "direct upload is disabled everywhere" and
    // "direct upload is broken everywhere" produce the same silence.
    reportUploadCapabilityFallback(
      capability.directUploadEnabled ? "below_threshold" : "not_enabled",
      null,
    );
    onRoute?.("legacy");
    return legacyUpload();
  }
  onRoute?.("direct");

  if (previousSession) {
    const recovered = await recoverExistingSession(api, previousSession.uploadId, sleep, signal);
    if (recovered) return recovered.id;
  }

  const session = await createSession(api, {
    channelId,
    filename: file.name,
    mimeType: mimeTypeForUpload(file),
    sizeBytes: file.size,
    clientRequestId,
  }, signal, timings);
  onSession?.({ uploadId: session.uploadId });

  let put: PutResult;
  try {
    put = await putFile(file, session.upload, signal, requestImpl, onProgress, timings);
  } catch (error) {
    if (signal?.aborted) throw error;
    await cancelAttachmentUploadSession(api, session.uploadId).catch(() => undefined);
    throw error;
  }
  if (put.outcome === "rejected") {
    if (!signal?.aborted) reportDirectPutFailure(put.failure, "not_attempted");
    if (!signal?.aborted) {
      await cancelAttachmentUploadSession(api, session.uploadId).catch(() => undefined);
    }
    throw new AttachmentUploadClientError(
      "UPLOAD_OBJECT_PUT_FAILED",
      `Direct object upload failed with HTTP ${put.failure.httpStatus}.`,
    );
  }
  if (put.outcome === "object_may_exist") {
    let recovered: Attachment | null;
    try {
      recovered = await recoverExistingSession(api, session.uploadId, sleep, signal);
    } catch (error) {
      if (!signal?.aborted) reportDirectPutFailure(put.failure, "failed");
      throw error;
    }
    reportDirectPutFailure(put.failure, recovered ? "found" : "not_found");
    if (recovered) return recovered.id;
    const message = "The upload response was lost. Retry to safely resume this upload.";
    if (put.failure.reason === "idle_timeout") {
      throw new AttachmentUploadTimeoutError("transfer", "UPLOAD_OBJECT_PUT_UNCERTAIN", message);
    }
    throw new AttachmentUploadClientError("UPLOAD_OBJECT_PUT_UNCERTAIN", message, true);
  }
  const attachment = await completeUpload(api, session.uploadId, sleep, signal, timings);
  return attachment.id;
}
