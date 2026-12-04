import { noopTracer, type Tracer } from "@botiverse/raft-shared";
import type { FeedbackUploadTarget } from "./agentTranscriptService";
import { daemonFetch } from "./daemonFetch";
import { startFeedbackAgentEventTail, type FeedbackAgentEventTailOutcome } from "./feedbackAgentEventTail";
import type { FeedbackTranscriptCollectionResult } from "./feedbackTranscriptCollector";
import { uploadFeedbackTranscriptOutcome, type FeedbackTranscriptOutcomeUploadStatus } from "./feedbackTranscriptOutcomeUpload";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Where a feedback report's attachments are signed and uploaded, for every
 * agent host:
 * - `configured`: whether this daemon can upload them at all (a worker URL);
 * - `target`: the upload target of an attachment collected elsewhere (the
 *   diagnostics bundle, the transcript service's feedback transcript);
 * - `uploadTranscriptOutcome`: the transcript_outcome object (task #1228 ①);
 * - `uploadAgentEventTail`: the agent_event_tail object (task #1230).
 *
 * Today every upload is signed with the daemon API key. When the legacy host
 * goes, the transcript upload gets its own signer here instead of the daemon
 * key in `target()`.
 *
 * core.ts creates one and sets its tracer and machine directory; a legacy
 * host constructed on its own (tests) makes its own, and its `setTracer` /
 * `setMachineDir` reach the one it holds. The server URL, key, worker URL and
 * fetch are fixed at construction.
 */
export class FeedbackUploadService {
  private readonly serverUrl: string;
  private readonly daemonApiKey: string;
  private readonly workerUrl: string | null;
  private readonly fetchImpl: FetchLike;
  private tracer: Tracer;
  private machineDir: string | null = null;

  constructor(opts: { serverUrl: string; daemonApiKey: string; workerUrl?: string | null; fetchImpl?: FetchLike; tracer?: Tracer }) {
    this.serverUrl = opts.serverUrl;
    this.daemonApiKey = opts.daemonApiKey;
    this.workerUrl = opts.workerUrl?.trim() || null;
    this.fetchImpl = opts.fetchImpl ?? (daemonFetch as FetchLike);
    this.tracer = opts.tracer ?? noopTracer;
  }

  /** The tracer the uploads report to (read at each upload). */
  setTracer(tracer: Tracer): void {
    this.tracer = tracer;
  }

  /** This Computer's machine directory (the agent event tail reads it); null until the daemon set it. */
  setMachineDir(machineDir: string | null): void {
    this.machineDir = machineDir;
  }

  /** Whether this daemon can upload feedback attachments at all (worker URL configured). */
  get configured(): boolean {
    return Boolean(this.workerUrl);
  }

  /** #132: where a feedback attachment collected elsewhere (the diagnostics bundle) is signed and uploaded. */
  target(): FeedbackUploadTarget {
    return { serverUrl: this.serverUrl, daemonApiKey: this.daemonApiKey, workerUrl: this.workerUrl, tracer: this.tracer, fetchImpl: this.fetchImpl };
  }

  /**
   * task #1228 ①: upload the transcript_outcome object for one request. Call
   * only AFTER the result frame was sent. Never rejects; never retries.
   */
  uploadTranscriptOutcome(
    agentId: string,
    feedbackReportId: string,
    requestId: string,
    result: FeedbackTranscriptCollectionResult,
    daemonVersion: string | null,
  ): Promise<FeedbackTranscriptOutcomeUploadStatus | "not_attempted"> {
    if (!this.workerUrl) return Promise.resolve("not_attempted");
    return uploadFeedbackTranscriptOutcome({
      result,
      agentId,
      feedbackReportId,
      requestId,
      daemonVersion,
      serverUrl: this.serverUrl,
      daemonApiKey: this.daemonApiKey,
      workerUrl: this.workerUrl,
      tracer: this.tracer,
      fetchImpl: this.fetchImpl,
    });
  }

  /**
   * task #1230: collect and upload the agent_event_tail object for one
   * request. Call only AFTER the result frame was sent. Never rejects; its own
   * budget aborts the scan and every upload hop; never retried.
   */
  uploadAgentEventTail(
    agentId: string,
    feedbackReportId: string,
    requestId: string,
    reportGeneratedAt: string,
  ): Promise<FeedbackAgentEventTailOutcome | "not_attempted"> {
    if (!this.workerUrl) return Promise.resolve("not_attempted");
    return startFeedbackAgentEventTail({
      agentId,
      feedbackReportId,
      requestId,
      reportGeneratedAt,
      machineDir: this.machineDir,
      serverUrl: this.serverUrl,
      daemonApiKey: this.daemonApiKey,
      workerUrl: this.workerUrl,
      tracer: this.tracer,
      fetchImpl: this.fetchImpl,
    });
  }
}
