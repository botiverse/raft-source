// The report-issue diagnostics bundle (#132, PR 3, daemon half): when a
// report asks for it, this runner has its Computer pack one diagnostics zip
// and uploads it as its own feedback attachment through the same signed
// direct-upload path as the runner log tail (feedbackMachineLogTail.ts).
//
// What the server controls is exactly `{scope, from, to}`: the scope picks the
// time window, nothing else. No file name, path, server id or desktop-log
// directory comes from the server: the Computer's hook is made with this
// runner's own server id, so only `servers/<this server>/` runner logs go in.
// A daemon without the hook (a raw daemon, an older Computer) does not
// advertise the capability, so the server never asks it and keeps the runner
// log tail path.
//
// The Computer refuses a busy machine (one bundle at a time, packing through
// upload) and a spent hourly budget; both come back as closed statuses the
// server can show. The zip is removed after the upload whatever happened.
//
// Timing: packing plus a 10 MiB upload often outlasts the server's 30 s wait
// for the transcript result, so the transcript result never waits for the
// bundle (core.ts). The bundle starts when the request arrives and its final
// outcome is sent in its own frame,
// `agent:diagnostic:feedback_diagnostics_bundle_result`, exactly once.
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import {
  FEEDBACK_DIAGNOSTICS_BUNDLE_ATTACHMENT_KIND,
  FEEDBACK_DIAGNOSTICS_BUNDLE_CONTENT_TYPE,
  FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_PER_HOUR,
  FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES,
  parseFeedbackDiagnosticsBundleRequest,
  type FeedbackDiagnosticsBundleOutcome,
  type Tracer,
} from "@botiverse/raft-shared";
import { uploadWithSignedCapability } from "./directUploadCapability";
import { logger } from "./logger";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The Computer's packer, bound to this runner's server (service.ts): it takes
 * a time window and nothing else.
 */
export type ComputerReportIssueDiagnosticsExporter = (window: { from: Date; to: Date }) => Promise<
  | { ok: true; path: string; zipBytes: number; truncated: boolean; cleanup: () => Promise<void> }
  | { ok: false; code: "diagnostics_rate_limited" | "diagnostics_busy"; retryAfterMs?: number }
>;

/** The server or worker does not know the bundle kind (older deployment). */
class DiagnosticsBundleUnsupportedError extends Error {
  override name = "DiagnosticsBundleUnsupportedError";
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface FeedbackDiagnosticsBundleInput {
  /** The request's `diagnosticsBundle`, untrusted: parsed strictly here. */
  request: unknown;
  agentId: string;
  feedbackReportId: string;
  requestId: string;
  /** Absent: this daemon never advertised the capability. */
  exporter: ComputerReportIssueDiagnosticsExporter | null;
  privacyMode: boolean;
  serverUrl: string;
  daemonApiKey: string;
  workerUrl: string | null;
  tracer: Tracer;
  fetchImpl: FetchLike;
  /** Tests only. */
  maxBytes?: number;
}

/** Pack, upload, clean up. Never rejects: every failure becomes an outcome. */
export async function collectFeedbackDiagnosticsBundle(input: FeedbackDiagnosticsBundleInput): Promise<FeedbackDiagnosticsBundleOutcome> {
  const tag = `report=${input.feedbackReportId} agent=${input.agentId} request=${input.requestId}`;
  let window: { from: string; to: string };
  try {
    // Exactly {scope, from, to}; any other field (a path, a server id) is refused.
    const parsed = parseFeedbackDiagnosticsBundleRequest(input.request);
    window = { from: parsed.from, to: parsed.to };
  } catch (err) {
    logger.warn(`[FeedbackDiagnosticsBundle] request rejected for ${tag}: ${messageOf(err)}`);
    return { status: "rejected", error: messageOf(err) };
  }
  if (input.privacyMode) return { status: "rejected", error: "RAFT_PRIVACY_MODE is on: nothing is collected or uploaded" };
  if (!input.exporter) return { status: "unsupported", error: "this daemon was not started by a Computer that can pack diagnostics" };
  if (!input.workerUrl) return { status: "failed", error: "daemon worker URL is not configured" };

  let packed: Awaited<ReturnType<ComputerReportIssueDiagnosticsExporter>>;
  try {
    packed = await input.exporter({ from: new Date(window.from), to: new Date(window.to) });
  } catch (err) {
    logger.warn(`[FeedbackDiagnosticsBundle] packing failed for ${tag}: ${messageOf(err)}`);
    return { status: "failed", error: `packing failed: ${messageOf(err)}` };
  }
  if (!packed.ok) {
    if (packed.code === "diagnostics_busy") return { status: "busy", error: "another diagnostics bundle is being packed or uploaded on this machine" };
    const minutes = packed.retryAfterMs !== undefined ? Math.max(1, Math.ceil(packed.retryAfterMs / 60_000)) : null;
    return { status: "rate_limited", error: `at most ${FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_PER_HOUR} bundles per machine per hour${minutes ? `; try again in ${minutes} min` : ""}` };
  }

  const maxBytes = input.maxBytes ?? FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES;
  const span = input.tracer.startSpan("daemon.feedback_diagnostics_bundle.upload", {
    surface: "daemon",
    kind: "producer",
    attrs: { agentId: input.agentId, feedbackReportId: input.feedbackReportId, zip_bytes: packed.zipBytes, truncated: packed.truncated },
  });
  try {
    const info = await lstat(packed.path);
    if (!info.isFile()) throw new Error("the packed bundle is not a regular file");
    if (info.size > maxBytes) {
      span.end("error", { attrs: { error_class: "TooLarge" } });
      return { status: "failed", bytes: info.size, truncated: packed.truncated, error: `bundle is ${info.size} bytes, over the ${maxBytes}-byte limit` };
    }
    const zip = await readFile(packed.path);
    if (zip.byteLength > maxBytes) {
      span.end("error", { attrs: { error_class: "TooLarge" } });
      return { status: "failed", bytes: zip.byteLength, truncated: packed.truncated, error: `bundle is ${zip.byteLength} bytes, over the ${maxBytes}-byte limit` };
    }
    const bundleSha256 = createHash("sha256").update(zip).digest("hex");
    const bundleId = randomUUID();
    const uploaded = await uploadWithSignedCapability({
      serverUrl: input.serverUrl,
      apiKey: input.daemonApiKey,
      workerUrl: input.workerUrl,
      scope: "daemon-trace-bundle:create",
      createPath: "/api/trace-bundles",
      createBody: { bundleSha256, bundleSizeBytes: zip.byteLength },
      attestationMetadata: {
        bundleId,
        bundleSha256,
        bundleSizeBytes: zip.byteLength,
        bundleContentType: FEEDBACK_DIAGNOSTICS_BUNDLE_CONTENT_TYPE,
        feedbackReportId: input.feedbackReportId,
        agentId: input.agentId,
        feedbackTranscriptRequestId: input.requestId,
        feedbackAttachmentKind: FEEDBACK_DIAGNOSTICS_BUNDLE_ATTACHMENT_KIND,
        feedbackReportWindowStartAt: window.from,
        feedbackReportGeneratedAt: window.to,
      },
      // An older server drops an unknown kind and signs anyway; an older
      // worker would file the zip as an untyped trace bundle. Neither may
      // receive it.
      verifyCapability: (capability) => {
        if (capability.metadata?.feedbackAttachmentKind !== FEEDBACK_DIAGNOSTICS_BUNDLE_ATTACHMENT_KIND) {
          throw new DiagnosticsBundleUnsupportedError("server did not sign the diagnostics bundle kind (older server); not uploaded");
        }
      },
      verifySession: (_capability, session) => {
        if (session.feedbackAttachmentKind !== FEEDBACK_DIAGNOSTICS_BUNDLE_ATTACHMENT_KIND) {
          throw new DiagnosticsBundleUnsupportedError("trace upload worker did not acknowledge the diagnostics bundle kind (older worker); not uploaded");
        }
      },
      uploadBody: new Blob([new Uint8Array(zip)], { type: FEEDBACK_DIAGNOSTICS_BUNDLE_CONTENT_TYPE }),
      fetchImpl: input.fetchImpl,
    });
    const traceBundleId = typeof uploaded.session.id === "string" ? uploaded.session.id : bundleId;
    logger.info(`[FeedbackDiagnosticsBundle] uploaded for ${tag} traceBundleId=${traceBundleId} bytes=${zip.byteLength} truncated=${packed.truncated}`);
    span.end("ok", { attrs: { traceBundleId } });
    return { status: "uploaded", traceBundleId, bytes: zip.byteLength, truncated: packed.truncated };
  } catch (err) {
    const unsupported = err instanceof DiagnosticsBundleUnsupportedError;
    logger.warn(`[FeedbackDiagnosticsBundle] ${unsupported ? "unsupported" : "upload failed"} for ${tag}: ${messageOf(err)}`);
    span.end("error", { attrs: { error_class: err instanceof Error ? err.name : "Error", error_message: messageOf(err) } });
    return { status: unsupported ? "unsupported" : "failed", truncated: packed.truncated, error: messageOf(err) };
  } finally {
    await packed.cleanup().catch(() => undefined);
  }
}
