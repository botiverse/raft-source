// A machine's scope attestation: the one implementation behind both entry
// points, `POST /internal/machine/scope-attestation` (routes/internal.ts) and
// the `machine:scope_attestation:request` frame on the machine WebSocket
// (agentOrchestrator.ts, shared machineScopeAttestation.ts). Each entry point
// resolves the machine and its server from its own authentication (the HTTP
// credential, the socket's connection) and answers what this returns.
//
// Machine-auth, pull-on-demand scope capability for daemon direct-to-worker calls.
// The server signs authorization metadata only; upload/data bytes must go to the
// requested third-party worker directly from the daemon.
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import {
  FEEDBACK_AGENT_EVENT_TAIL_MAX_UPLOAD_BYTES,
  FEEDBACK_AGENT_EVENT_TAIL_OBJECT_KEY_PREFIX,
  FEEDBACK_DIAGNOSTICS_BUNDLE_CONTENT_TYPE,
  FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES,
  FEEDBACK_DIAGNOSTICS_BUNDLE_OBJECT_KEY_PREFIX,
  FEEDBACK_MACHINE_EVIDENCE_MAX_UPLOAD_BYTES,
  FEEDBACK_TRACE_BUNDLE_TRANSCRIPT_METADATA_KEYS,
  FEEDBACK_TRACE_BUNDLE_TRANSCRIPT_RESULT_METADATA_KEYS,
  FEEDBACK_TRANSCRIPT_OUTCOME_MAX_UPLOAD_BYTES,
  isFeedbackAttachmentKind,
  isFeedbackTranscriptUploadableContentKind,
  readFeedbackTranscriptByteCount,
  readFeedbackTranscriptRequestId,
  type FeedbackTraceBundleTranscriptMetadataKey,
  type FeedbackTraceBundleTranscriptResultMetadataKey,
  MACHINE_SCOPE_ATTESTATION_REQUEST_ID_MAX_CHARS,
  type MachineId,
  type MachineScopeAttestationGrant,
  type MachineScopeAttestationResultMessage,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agents } from "../db/schema";
import { UUID_RE } from "../lib/messageId";
import { refusalBody, type RefusalInput, type RefusalStatus } from "../lib/refusal";
import { createScopeAttestation, ScopeAttestationOverBudgetError } from "../lib/scopeAttestation";
import { SCOPE_ATTESTATION_REQUEST_MAX_BYTES } from "../routes/scopeAttestationRequestLimits";
import { MACHINE_AUTH_REQUIRED_REFUSAL, MACHINE_SERVER_GONE_REFUSAL, serviceMessageRefusal } from "../routes/agentRouteRefusals";
import { addTraceEvent, safeAddTraceEvent, tracePhase } from "../tracing/semanticTrace";
import type { MachineConnectionPrincipalKind } from "./agentOrchestrator";
import * as machineService from "./machineService";
import * as serverService from "./serverService";

/**
 * What the route answers, as data, so each entry point writes it its own way:
 * `signed` the 200 body, `refused` a refusal (lib/refusal.ts), `failed` a 5xx
 * with its own body.
 */
export type MachineScopeAttestationReply =
  | { kind: "signed"; body: MachineScopeAttestationGrant }
  | { kind: "refused"; status: RefusalStatus; refusal: RefusalInput }
  | { kind: "failed"; status: 500 | 503; body: { error: string; code?: string } };

/**
 * Sign a scope attestation for `machineId` of `serverId`, both taken from the
 * caller's authentication, for `body` (the route's JSON body: `scope` and
 * optional `metadata`). Same validation, same claims, same answers for every
 * entry point.
 */
export async function signMachineScopeAttestation(input: {
  machineId: MachineId;
  serverId: string;
  body: unknown;
  /** Trace attribute only: `machine` (the HTTP route, as before) or `machine_ws` (the frame). */
  surface?: "machine" | "machine_ws";
}): Promise<MachineScopeAttestationReply> {
  const { machineId, serverId, body } = input;
  const surface = input.surface ?? "machine";
  try {
    addTraceEvent("scope_attestation.request.started", {
      surface,
      metadata_present: typeof (body as { metadata?: unknown } | null | undefined)?.metadata === "object"
        && (body as { metadata?: unknown }).metadata !== null,
    });

    const { scope, metadata: requestMetadata } = await tracePhase(
      () => Promise.resolve(parseDaemonScopeAttestationRequest(body)),
      (_durationMs, result) => ({
        name: "scope_attestation.request.parsed",
        attrs: {
          surface,
          scope: result.scope,
          metadata_present: !!result.metadata,
        },
      }),
    );
    const machine = await tracePhase(
      () => machineService.getMachine(machineId),
      (_durationMs, result) => ({
        name: "scope_attestation.machine.loaded",
        attrs: {
          surface,
          outcome: result && result.serverId === serverId ? "found" : "missing",
        },
      }),
    );
    if (!machine || machine.serverId !== serverId) {
      return { kind: "refused", status: 401, refusal: MACHINE_AUTH_REQUIRED_REFUSAL };
    }

    const server = await tracePhase(
      () => serverService.getServer(serverId),
      (_durationMs, result) => ({
        name: "scope_attestation.server.loaded",
        attrs: {
          surface,
          outcome: result ? "found" : "missing",
        },
      }),
    );
    if (!server) {
      return { kind: "refused", status: 404, refusal: MACHINE_SERVER_GONE_REFUSAL };
    }

    const policy = DAEMON_CAPABILITY_POLICIES[scope];
    const audience = policy.audience;
    const resource = policy.deriveResource({ serverId: server.id, machineId: machine.id });
    const metadata = policy.deriveMetadata?.({ serverId: server.id, machineId: machine.id }, requestMetadata);
    // machine_evidence binds an agent; it must be an agent of THIS server
    // that runs on THIS (credential-derived) machine.
    if (
      (metadata?.feedbackAttachmentKind === "machine_evidence"
        || metadata?.feedbackAttachmentKind === "transcript_outcome"
        || metadata?.feedbackAttachmentKind === "agent_event_tail"
        || metadata?.feedbackAttachmentKind === "computer_diagnostics_bundle")
      && !(await isAgentBoundToMachine(String(metadata.agentId), { serverId: server.id, machineId: machine.id }))
    ) {
      addTraceEvent("response.ready", { status_code: 403, surface, scope, reason: "machine_evidence_agent_not_bound" });
      return {
        kind: "refused",
        status: 403,
        refusal: { code: "machine_evidence_agent_not_bound", error: "That agentId isn't an agent bound to this machine, so this machine can't attest evidence for it: name an agent that runs here." },
      };
    }

    const expiresAt = new Date(Date.now() + DAEMON_CAPABILITY_TTL_MS);
    const attestation = await tracePhase(
      () => Promise.resolve(createScopeAttestation({
        v: 1,
        typ: "scope-attestation",
        scope,
        sub: `machine:${machine.id}`,
        actorType: "machine",
        machineId: machine.id,
        serverId: server.id,
        serverSlug: server.slug,
        aud: audience,
        resource,
        ...(metadata ? { metadata } : {}),
        nonce: randomUUID(),
        jti: randomUUID(),
        exp: Math.floor(expiresAt.getTime() / 1000),
      })),
      () => ({
        name: "scope_attestation.signed",
        attrs: {
          surface,
          scope,
          audience,
          metadata_present: !!metadata,
          ttl_seconds: Math.floor(DAEMON_CAPABILITY_TTL_MS / 1000),
        },
      }),
    );

    addTraceEvent("response.ready", {
      status_code: 200,
      surface,
      scope,
    });
    return {
      kind: "signed",
      body: {
        attestation,
        scope,
        audience,
        resource,
        ...(metadata ? { metadata } : {}),
        expiresAt: expiresAt.toISOString(),
      },
    };
  } catch (err) {
    if (err instanceof ScopeAttestationOverBudgetError) {
      // Never sign what the worker would refuse; required claims alone should
      // not get here (all daemon-supplied strings are bounded above).
      console.error(`[scope-attestation] refusing to sign: ${err.message}`);
      safeAddTraceEvent("scope_attestation.over_budget", () => ({
        outcome: "error",
        surface,
        attestation_chars: err.attestationChars,
        max_chars: err.maxChars,
      }));
      return { kind: "failed", status: 500, body: { error: "Scope attestation exceeds the signing budget", code: "scope_attestation_over_budget" } };
    }
    const message = err instanceof Error ? err.message : "Failed to create scope attestation";
    if (message.includes("not configured")) {
      return { kind: "failed", status: 503, body: { error: message } };
    }
    if (
      message === "Request body must be a JSON object" ||
      message === "scope is required" ||
      message === "scope is invalid" ||
      message.startsWith("Unsupported scope:") ||
      message === "audience is derived from scope" ||
      message === "resource is derived from scope" ||
      message === "metadata must be a JSON object" ||
      message.startsWith("metadata.")
    ) {
      return {
        kind: "refused",
        status: 400,
        refusal: serviceMessageRefusal("scope_attestation_invalid", message, "This scope attestation request isn't valid: check its scope and metadata."),
      };
    }
    return { kind: "failed", status: 500, body: { error: "Failed to create scope attestation" } };
  }
}

/**
 * The answer to a request the connection's ingress flood guard dropped
 * (agentOrchestrator DAEMON_INGRESS_TYPE_MAX_EVENTS): ask over HTTP now rather
 * than wait out the socket timeout. Nothing is read or signed for it; at most
 * one small frame per dropped request, back on the socket it came in on.
 * Null for a request id the daemon could not match (not answered, as below).
 */
export function machineScopeAttestationRateLimitedResult(frame: { requestId?: unknown }): MachineScopeAttestationResultMessage | null {
  const { requestId } = frame;
  if (typeof requestId !== "string" || !requestId || requestId.length > MACHINE_SCOPE_ATTESTATION_REQUEST_ID_MAX_CHARS) return null;
  return { type: "machine:scope_attestation:result", requestId, outcome: "use_http", reason: "rate_limited" };
}

/**
 * The answer to one `machine:scope_attestation:request` frame, or null when
 * it names no usable `requestId` (nothing to answer it with). `machineId` and
 * `serverId` are the connection's, set when the socket authenticated; the
 * frame names neither. Runs signMachineScopeAttestation, with the HTTP
 * route's body limit, for a Computer (`sk_computer_*`) connection only: a
 * legacy key's HTTP standing (registrant still a member, key not migrated) is
 * checked on every request, the socket's only at connect, so a legacy
 * connection is told to use HTTP. Only reached after the connection's ready
 * was accepted: the frame is not on the pre-ready list (readyAdmission.ts),
 * so a version-refused machine never gets here either.
 *
 * Where the answer can differ from HTTP's: HTTP authenticates the key on each
 * request (requireMachineAuth), the frame relies on the socket's
 * authentication at connect. A revoked Computer key, one replaced in place
 * (adoption, handover: `computer_key_rotated`) or an unlinked machine closes
 * the socket (dropMachineConnectionEverywhere, disconnectMachineForUnlink);
 * until that close lands, the frame still signs.
 * A deleted server is found here, not in auth: 404 `server_not_found` where
 * HTTP's auth answers 401 `server_deleted` (both a 4xx the daemon does not
 * retry).
 */
export async function machineScopeAttestationFrameResult(input: {
  machineId: MachineId;
  serverId: string;
  principalKind: MachineConnectionPrincipalKind;
  frame: { requestId?: unknown; request?: unknown };
}): Promise<MachineScopeAttestationResultMessage | null> {
  const { requestId, request } = input.frame;
  if (typeof requestId !== "string" || !requestId || requestId.length > MACHINE_SCOPE_ATTESTATION_REQUEST_ID_MAX_CHARS) return null;
  const base = { type: "machine:scope_attestation:result", requestId } as const;
  if (input.principalKind !== "computer") {
    addTraceEvent("scope_attestation.ws.use_http", { surface: "machine_ws", reason: "principal_unsupported" });
    return { ...base, outcome: "use_http", reason: "principal_unsupported" };
  }
  // The HTTP route's body limit (scopeAttestationRequestLimits.ts), on the
  // same JSON: a frame cannot carry more than the route would parse.
  if (Buffer.byteLength(JSON.stringify(request ?? null), "utf8") > SCOPE_ATTESTATION_REQUEST_MAX_BYTES) {
    return {
      ...base,
      outcome: "error",
      status: 413,
      error: `Scope attestation request body exceeds ${SCOPE_ATTESTATION_REQUEST_MAX_BYTES} bytes`,
      code: "scope_attestation_body_too_large",
    };
  }
  const reply = await signMachineScopeAttestation({ machineId: input.machineId, serverId: input.serverId, body: request, surface: "machine_ws" });
  if (reply.kind === "signed") return { ...base, outcome: "signed", grant: reply.body };
  if (reply.kind === "refused") {
    const body = refusalBody(reply.refusal);
    return { ...base, outcome: "error", status: reply.status, error: body.error, code: body.code };
  }
  return { ...base, outcome: "error", status: reply.status, error: reply.body.error, ...(reply.body.code ? { code: reply.body.code } : {}) };
}

const DAEMON_CAPABILITY_TTL_MS = 2 * 60 * 1000;
const DAEMON_CAPABILITY_SCOPE_RE = /^[a-z][a-z0-9.-]*:[a-z][a-z0-9.-]*$/;
const TRACE_BUNDLE_MAX_BYTES = 50 * 1024 * 1024;
type DaemonCapabilityPolicy = {
  audience: string;
  deriveResource: (ctx: { serverId: string; machineId: string }) => string;
  deriveMetadata?: (ctx: { serverId: string; machineId: string }, metadata: Record<string, unknown>) => Record<string, unknown>;
};

const DAEMON_CAPABILITY_POLICIES: Record<string, DaemonCapabilityPolicy> = {
  "feedback-report:create": {
    audience: "feedback-worker",
    deriveResource: ({ serverId, machineId }) => `servers/${serverId}/machines/${machineId}/feedback-reports`,
  },
  "daemon-trace-bundle:create": {
    audience: "trace-ingest-worker",
    deriveResource: ({ serverId, machineId }) => `servers/${serverId}/machines/${machineId}/trace-bundles`,
    deriveMetadata: deriveDaemonTraceBundleMetadata,
  },
};

type CreateDaemonScopeAttestationRequest = {
  scope: string;
  metadata: Record<string, unknown>;
};

function parseDaemonScopeAttestationRequest(raw: unknown): CreateDaemonScopeAttestationRequest {
  if (!raw || typeof raw !== "object") {
    throw new Error("Request body must be a JSON object");
  }

  const body = raw as Record<string, unknown>;
  const scope = typeof body.scope === "string" ? body.scope.trim() : "";

  if (!scope) throw new Error("scope is required");
  if (!DAEMON_CAPABILITY_SCOPE_RE.test(scope)) throw new Error("scope is invalid");
  if (!DAEMON_CAPABILITY_POLICIES[scope]) throw new Error(`Unsupported scope: ${scope}`);
  if (body.audience !== undefined) throw new Error("audience is derived from scope");
  if (body.resource !== undefined) throw new Error("resource is derived from scope");
  if (body.metadata !== undefined && (!body.metadata || typeof body.metadata !== "object" || Array.isArray(body.metadata))) {
    throw new Error("metadata must be a JSON object");
  }

  return { scope, metadata: (body.metadata as Record<string, unknown> | undefined) ?? {} };
}

/**
 * Closed-set of `deployment.environment` values a trace producer (daemon /
 * Computer / future others) may self-declare. The server's job is to verify
 * the claim is consistent with this server's own deployment, NOT to overwrite
 * it: `deployment.environment` is a property of the producer, not the upload
 * gateway. See contract reasoning in #proj-o11y:99c372c9 (`190440fd`).
 */
const ALLOWED_PRODUCER_DEPLOYMENT_ENVIRONMENTS = new Set([
  "production",
  "staging",
  "dev",
  "test",
  "slockdev",
]);

function resolveServerDeploymentEnvironment(): string {
  return process.env.DEPLOYMENT_ENV || process.env.NODE_ENV || "unknown";
}

/**
 * Decide which `deployment.environment` value to stamp on an uploaded trace
 * bundle's resource attrs, given an optional producer-supplied claim and the
 * server's own deployment context.
 *
 * Policy (per `#proj-o11y:99c372c9` first-principles design):
 *   - producer omits claim → fall back to server's own deployment (backward compat)
 *   - producer claims `dev` → accept iff server is NOT production. This is the
 *     raftdev dogfood path: a staging or local server is allowed to receive
 *     traces from a dev-laptop daemon and surface them in ScopeDB under the
 *     `dev` filter.
 *   - producer claim equals server's own deployment → accept (trivial consistency)
 *   - any other claim → reject. Prevents a daemon from forging
 *     `production`/`staging` against a server it has no business labelling.
 */
function selectDaemonTraceBundleDeploymentEnvironment(
  claimedEnvironment: string | undefined,
  serverEnvironment: string,
): string {
  if (claimedEnvironment === undefined) return serverEnvironment;
  if (!ALLOWED_PRODUCER_DEPLOYMENT_ENVIRONMENTS.has(claimedEnvironment)) {
    throw new Error(`metadata.deploymentEnvironment "${claimedEnvironment}" is not in the allowed producer set`);
  }
  if (claimedEnvironment === serverEnvironment) return claimedEnvironment;
  if (claimedEnvironment === "dev" && serverEnvironment !== "production") return "dev";
  throw new Error(`metadata.deploymentEnvironment "${claimedEnvironment}" is inconsistent with server deployment "${serverEnvironment}"`);
}

function deriveDaemonTraceBundleMetadata(
  ctx: { serverId: string; machineId: string },
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const bundleId = readAttestationString(metadata.bundleId, "metadata.bundleId", 128);
  const bundleSha256 = readAttestationSha256(metadata.bundleSha256, "metadata.bundleSha256");
  const bundleSizeBytes = readAttestationInteger(metadata.bundleSizeBytes, "metadata.bundleSizeBytes", TRACE_BUNDLE_MAX_BYTES);
  const uploadId = randomUUID();
  // Every daemon-supplied string that is signed is bounded to what the worker
  // accepts, so the server never mints a claim the worker would refuse.
  const bundleContentType = readOptionalBoundedAttestationString(metadata.bundleContentType, "metadata.bundleContentType", 128)
    ?? "application/x-ndjson";
  const bundleContentEncoding = readOptionalBoundedAttestationString(metadata.bundleContentEncoding, "metadata.bundleContentEncoding", 64)
    ?? "gzip";
  const claimedDeploymentEnvironment = typeof metadata.deploymentEnvironment === "string"
    && metadata.deploymentEnvironment.length > 0
    ? metadata.deploymentEnvironment
    : undefined;
  const deploymentEnvironment = selectDaemonTraceBundleDeploymentEnvironment(
    claimedDeploymentEnvironment,
    resolveServerDeploymentEnvironment(),
  );
  const result: Record<string, unknown> = {
    uploadId,
    objectKey: `trace-bundles/${ctx.serverId}/${ctx.machineId}/${uploadId}.jsonl.gz`,
    bundleId,
    bundleSha256,
    bundleSizeBytes,
    maxBytes: TRACE_BUNDLE_MAX_BYTES,
    bundleContentType,
    bundleContentEncoding,
    deploymentEnvironment,
  };
  // Both ids become object-store path segments on the worker, so only a
  // canonical UUID is ever signed.
  const feedbackReportId = readOptionalAttestationUuid(metadata.feedbackReportId, "metadata.feedbackReportId");
  if (feedbackReportId) result.feedbackReportId = feedbackReportId;
  const agentId = readOptionalAttestationUuid(metadata.agentId, "metadata.agentId");
  if (agentId) result.agentId = agentId;
  const feedbackReportGeneratedAt = readOptionalAttestationTimestamp(
    metadata.feedbackReportGeneratedAt,
    "metadata.feedbackReportGeneratedAt",
  );
  if (feedbackReportGeneratedAt) result.feedbackReportGeneratedAt = feedbackReportGeneratedAt;
  const feedbackReportWindowStartAt = readOptionalAttestationTimestamp(
    metadata.feedbackReportWindowStartAt,
    "metadata.feedbackReportWindowStartAt",
  );
  if (feedbackReportWindowStartAt) result.feedbackReportWindowStartAt = feedbackReportWindowStartAt;
  const feedbackTranscriptFirstEventAt = readOptionalAttestationTimestamp(
    metadata.feedbackTranscriptFirstEventAt,
    "metadata.feedbackTranscriptFirstEventAt",
  );
  if (feedbackTranscriptFirstEventAt) result.feedbackTranscriptFirstEventAt = feedbackTranscriptFirstEventAt;
  const feedbackTranscriptLastEventAt = readOptionalAttestationTimestamp(
    metadata.feedbackTranscriptLastEventAt,
    "metadata.feedbackTranscriptLastEventAt",
  );
  if (feedbackTranscriptLastEventAt) result.feedbackTranscriptLastEventAt = feedbackTranscriptLastEventAt;
  const transcriptHandlers = {
    feedbackReportTimeSource(value: unknown): void {
      if (value === "web_report_bundle" || value === "server_request_received") {
        result.feedbackReportTimeSource = value;
      }
    },
    feedbackTranscriptFirstEventAt(): void {
      if (feedbackTranscriptFirstEventAt) result.feedbackTranscriptFirstEventAt = feedbackTranscriptFirstEventAt;
    },
    feedbackTranscriptLastEventAt(): void {
      if (feedbackTranscriptLastEventAt) result.feedbackTranscriptLastEventAt = feedbackTranscriptLastEventAt;
    },
    feedbackTranscriptTruncated(value: unknown): void {
      if (value === "true" || value === "false") {
        result.feedbackTranscriptTruncated = value;
      }
    },
    feedbackTranscriptTruncationDirection(value: unknown): void {
      if (value === "head" || value === "tail" || value === "window") {
        result.feedbackTranscriptTruncationDirection = value;
      }
    },
    feedbackTranscriptWindowCoverage(value: unknown): void {
      if (
        value === "covered"
        || value === "outside_report_window"
        || value === "timestamps_unavailable"
        || value === "report_time_invalid"
      ) {
        result.feedbackTranscriptWindowCoverage = value;
      }
    },
  } satisfies Record<FeedbackTraceBundleTranscriptMetadataKey, (value: unknown) => void>;
  for (const key of Object.keys(FEEDBACK_TRACE_BUNDLE_TRANSCRIPT_METADATA_KEYS) as FeedbackTraceBundleTranscriptMetadataKey[]) {
    transcriptHandlers[key](metadata[key]);
  }
  // task #1228 ①: what the transcript bytes are (closed enum; there is no
  // "placeholder" value because placeholders are never uploaded), the two
  // byte counts, and the request id that links the transcript to its
  // transcript_outcome. Malformed values are dropped, never coerced.
  const resultHandlers = {
    feedbackTranscriptContent(value: unknown): void {
      if (isFeedbackTranscriptUploadableContentKind(value)) result.feedbackTranscriptContent = value;
    },
    feedbackTranscriptSourceBytes(value: unknown): void {
      const n = readFeedbackTranscriptByteCount(value);
      if (n !== null) result.feedbackTranscriptSourceBytes = n;
    },
    feedbackTranscriptBytes(value: unknown): void {
      const n = readFeedbackTranscriptByteCount(value);
      if (n !== null) result.feedbackTranscriptBytes = n;
    },
    feedbackTranscriptRequestId(value: unknown): void {
      const id = readFeedbackTranscriptRequestId(value);
      if (id) result.feedbackTranscriptRequestId = id;
    },
  } satisfies Record<FeedbackTraceBundleTranscriptResultMetadataKey, (value: unknown) => void>;
  for (const key of Object.keys(FEEDBACK_TRACE_BUNDLE_TRANSCRIPT_RESULT_METADATA_KEYS) as FeedbackTraceBundleTranscriptResultMetadataKey[]) {
    resultHandlers[key](metadata[key]);
  }
  if (
    typeof metadata.feedbackTranscriptWindowToleranceMs === "number"
    && Number.isSafeInteger(metadata.feedbackTranscriptWindowToleranceMs)
    && metadata.feedbackTranscriptWindowToleranceMs >= 0
    && metadata.feedbackTranscriptWindowToleranceMs <= 60 * 60 * 1000
  ) {
    result.feedbackTranscriptWindowToleranceMs = metadata.feedbackTranscriptWindowToleranceMs;
  }
  // Feedback diagnostics (tier-1 observed-failure summary, task #279 trace
  // tail + machine state) are NEVER signed: they travel as their own
  // machine_evidence object, and unknown keys here are never copied into the
  // signed metadata.
  // Tier 2 (task #272): the machine log tail is a distinct attachment KIND on
  // the same bundle path. The kind is a closed enum so a reader can tell a
  // transcript from a log tail without sniffing content; the tail's counters
  // are bounded and dropped-with-warn when malformed rather than failing the
  // upload.
  if (metadata.feedbackAttachmentKind !== undefined) {
    if (isFeedbackAttachmentKind(metadata.feedbackAttachmentKind)) {
      result.feedbackAttachmentKind = metadata.feedbackAttachmentKind;
    } else {
      console.warn(`[trace-bundle] dropping unknown feedbackAttachmentKind from machine ${ctx.machineId}`);
    }
  }
  // machine_evidence: one gzipped JSON object, bound to a report and an agent,
  // filed outside trace-bundles/ so nothing that scans trace bundles reads it
  // as traces. Its content type, encoding, key and size bound are the
  // server's, not the daemon's. The agent binding to THIS machine is checked
  // in the route (it needs the database).
  if (result.feedbackAttachmentKind === "machine_evidence") {
    if (!result.feedbackReportId) throw new Error("metadata.feedbackReportId is required for machine_evidence");
    if (!result.agentId) throw new Error("metadata.agentId is required for machine_evidence");
    if (bundleSizeBytes > FEEDBACK_MACHINE_EVIDENCE_MAX_UPLOAD_BYTES) {
      throw new Error("metadata.bundleSizeBytes exceeds the machine_evidence limit");
    }
    result.objectKey = `feedback-machine-evidence/${ctx.serverId}/${ctx.machineId}/${uploadId}.json.gz`;
    result.maxBytes = FEEDBACK_MACHINE_EVIDENCE_MAX_UPLOAD_BYTES;
    result.bundleContentType = "application/json";
    result.bundleContentEncoding = "gzip";
  }
  // transcript_outcome (task #1228 ①): one small gzipped JSON object bound to
  // a report, an agent and a request; filed outside trace-bundles/ (readers
  // that accept only trace-bundles/<serverId>/ keys skip it). It carries no
  // transcript label. The agent binding to THIS machine is checked in the route.
  if (result.feedbackAttachmentKind === "transcript_outcome") {
    if (!result.feedbackReportId) throw new Error("metadata.feedbackReportId is required for transcript_outcome");
    if (!result.agentId) throw new Error("metadata.agentId is required for transcript_outcome");
    if (!result.feedbackTranscriptRequestId) throw new Error("metadata.feedbackTranscriptRequestId is required for transcript_outcome");
    if (bundleSizeBytes > FEEDBACK_TRANSCRIPT_OUTCOME_MAX_UPLOAD_BYTES) {
      throw new Error("metadata.bundleSizeBytes exceeds the transcript_outcome limit");
    }
    for (const key of ["feedbackTranscriptContent", "feedbackTranscriptSourceBytes", "feedbackTranscriptBytes"] as const) delete result[key];
    result.objectKey = `feedback-transcript-outcomes/${ctx.serverId}/${ctx.machineId}/${uploadId}.json.gz`;
    result.maxBytes = FEEDBACK_TRANSCRIPT_OUTCOME_MAX_UPLOAD_BYTES;
    result.bundleContentType = "application/json";
    result.bundleContentEncoding = "gzip";
  }
  // agent_event_tail (task #1230): one bounded gzipped JSON object bound to a
  // report, an agent and a request; filed outside trace-bundles/ and never
  // ingested as traces. Only bounded ids are signed (the events, counts and
  // scan facts travel in the PUT body only). The agent binding to THIS machine
  // is checked in the route.
  if (result.feedbackAttachmentKind === "agent_event_tail") {
    if (!result.feedbackReportId) throw new Error("metadata.feedbackReportId is required for agent_event_tail");
    if (!result.agentId) throw new Error("metadata.agentId is required for agent_event_tail");
    if (!result.feedbackTranscriptRequestId) throw new Error("metadata.feedbackTranscriptRequestId is required for agent_event_tail");
    if (bundleSizeBytes > FEEDBACK_AGENT_EVENT_TAIL_MAX_UPLOAD_BYTES) {
      throw new Error("metadata.bundleSizeBytes exceeds the agent_event_tail limit");
    }
    for (const key of ["feedbackTranscriptContent", "feedbackTranscriptSourceBytes", "feedbackTranscriptBytes"] as const) delete result[key];
    result.objectKey = `${FEEDBACK_AGENT_EVENT_TAIL_OBJECT_KEY_PREFIX}${ctx.serverId}/${ctx.machineId}/${uploadId}.json.gz`;
    result.maxBytes = FEEDBACK_AGENT_EVENT_TAIL_MAX_UPLOAD_BYTES;
    result.bundleContentType = "application/json";
    result.bundleContentEncoding = "gzip";
  }
  // computer_diagnostics_bundle (#132): the Computer diagnostics zip, bound to
  // a report, an agent and a request; filed outside trace-bundles/ and never
  // ingested. Stored as uploaded: application/zip, no content encoding, at
  // most FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES. The agent binding to
  // THIS machine is checked in the route.
  if (result.feedbackAttachmentKind === "computer_diagnostics_bundle") {
    if (!result.feedbackReportId) throw new Error("metadata.feedbackReportId is required for computer_diagnostics_bundle");
    if (!result.agentId) throw new Error("metadata.agentId is required for computer_diagnostics_bundle");
    if (!result.feedbackTranscriptRequestId) throw new Error("metadata.feedbackTranscriptRequestId is required for computer_diagnostics_bundle");
    if (bundleSizeBytes > FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES) {
      throw new Error("metadata.bundleSizeBytes exceeds the computer_diagnostics_bundle limit");
    }
    for (const key of ["feedbackTranscriptContent", "feedbackTranscriptSourceBytes", "feedbackTranscriptBytes"] as const) delete result[key];
    result.objectKey = `${FEEDBACK_DIAGNOSTICS_BUNDLE_OBJECT_KEY_PREFIX}${ctx.serverId}/${ctx.machineId}/${uploadId}.zip`;
    result.maxBytes = FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES;
    result.bundleContentType = FEEDBACK_DIAGNOSTICS_BUNDLE_CONTENT_TYPE;
    delete result.bundleContentEncoding;
  }
  if (result.feedbackAttachmentKind === "machine_log_tail") {
    for (const key of [
      "feedbackMachineLogTailLineCount",
      "feedbackMachineLogTailSourceLineCount",
      "feedbackMachineLogTailLinesOutsideWindow",
      "feedbackMachineLogTailUndatedLines",
    ] as const) {
      const value = metadata[key];
      if (value === undefined) continue;
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 10_000_000) {
        result[key] = value;
      } else {
        console.warn(`[trace-bundle] dropping malformed ${key} from machine ${ctx.machineId}`);
      }
    }
    for (const key of ["feedbackMachineLogTailTruncated", "feedbackMachineLogTailIncludesOtherAgents"] as const) {
      const value = metadata[key];
      if (value === undefined) continue;
      if (value === "true" || value === "false") {
        result[key] = value;
      } else {
        console.warn(`[trace-bundle] dropping malformed ${key} from machine ${ctx.machineId}`);
      }
    }
  }
  return result;
}

function readOptionalBoundedAttestationString(value: unknown, name: string, maxLength: number): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (value.length > maxLength) throw new Error(`${name} is too long`);
  return value;
}

function readOptionalAttestationUuid(value: unknown, name: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !UUID_RE.test(value)) throw new Error(`${name} is invalid`);
  return value;
}

async function isAgentBoundToMachine(agentId: string, ctx: { serverId: string; machineId: string }): Promise<boolean> {
  if (!UUID_RE.test(agentId)) return false;
  const [row] = await getDb()
    .select({ id: agents.id })
    .from(agents)
    .where(and(
      eq(agents.id, agentId),
      eq(agents.serverId, ctx.serverId),
      eq(agents.machineId, ctx.machineId),
      isNull(agents.deletedAt),
    ))
    .limit(1);
  return !!row;
}

function readOptionalAttestationTimestamp(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 64 || !/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    throw new Error(`${name} is invalid`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`${name} is invalid`);
  return new Date(parsed).toISOString();
}

function readAttestationString(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} is required`);
  if (value.length > maxLength) throw new Error(`${name} is too long`);
  return value;
}

function readAttestationSha256(value: unknown, name: string): string {
  const result = readAttestationString(value, name, 64).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(result)) throw new Error(`${name} is invalid`);
  return result;
}

function readAttestationInteger(value: unknown, name: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new Error(`${name} is invalid`);
  if (value > max) throw new Error(`${name} exceeds maxBytes`);
  return value;
}
