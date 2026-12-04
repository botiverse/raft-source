import { lstat, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  asFeedbackTranscriptLookupMethod,
  type AgentConfig,
  type FeedbackMachineState,
  type FeedbackTraceTail,
  type FeedbackTranscriptContentKind,
  type FeedbackTranscriptLookupMethod,
  type FeedbackTranscriptLookupReason,
  type FeedbackTranscriptSessionLookup,
  type FeedbackTranscriptUploadableContentKind,
  type ObservedFailureSummary,
  type Tracer,
} from "@botiverse/raft-shared";
import { getActiveTraceContext } from "@botiverse/raft-trace-client";
import {
  allowedTranscriptRootsForRuntime,
  ensureRuntimeHomeDir,
  resolveRuntimeHomeDir,
  resolveRuntimeSessionRefDetailed,
  runtimeTranscriptHomesForConfig,
} from "./drivers/index";
import { collectFeedbackMachineState, collectFeedbackTraceTail, redactedOrNull } from "./feedbackMachineEvidence";
import { collectFeedbackMachineLogTailAttachment } from "./feedbackMachineLogTail";
import {
  collectFeedbackTranscriptAttachment,
  defaultFeedbackTranscriptReportWindow,
  type FeedbackTranscriptCollectionResult,
  type FeedbackTranscriptReportWindowInput,
} from "./feedbackTranscriptCollector";
import { logger } from "./logger";
import { collectObservedFailureSummary } from "./observedFailureSummary";
import { isPathWithinAllowedRoots, readSessionTranscriptChain, TranscriptPathRejectedError } from "./sessionTranscriptReader";

const SESSION_TRANSCRIPT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * One feedback/diagnostic transcript lookup. `transcriptContent` is decided
 * HERE, where the bytes are produced: only native_* results ever carry
 * `transcript` bytes; a daemon placeholder never does.
 */
export interface SessionTranscriptLookup {
  runtime: string;
  sessionId: string;
  reachable: boolean;
  path: string | null;
  /** Legacy free text for older servers; `reasonCode` is the typed form. */
  fallbackReason?: string;
  transcript: string | null;
  sizeBytes: number;
  truncated: boolean;
  truncationDirection?: "head" | "tail" | "window";
  redacted: boolean;
  tier: string;
  transcriptContent: FeedbackTranscriptContentKind;
  reasonCode?: FeedbackTranscriptLookupReason;
  lookupMethod: FeedbackTranscriptLookupMethod | null;
  /** LOCAL diagnostic only (home folded to `~`, bounded); never in the feedback frame or outcome. */
  searchedPaths: string[];
  /** Only for no_config_in_memory: whether `<dataDir>/<agentId>` exists locally. */
  workspaceDirPresent?: boolean;
  /** Size of the source file at read time (when one was read); a compressed file's decompressed size. */
  sourceBytes?: number;
  /** Uncompressed bytes kept (after windowing/redaction); == sizeBytes. */
  transcriptBytes: number;
}

/**
 * Bounds of the searched paths kept in the LOCAL session-transcript lookup
 * diagnostic. Local only: neither the feedback result frame nor the uploaded
 * transcript_outcome carries them.
 */
const TRANSCRIPT_LOOKUP_SEARCHED_PATHS_MAX = 4;
const TRANSCRIPT_LOOKUP_SEARCHED_PATH_MAX_CHARS = 160;

function runtimeTier(runtime: string): string {
  const tier1 = new Set(["claude", "codex", "grok", "kimi-sdk", "kimi", "pi", "pi-sdk"]);
  if (tier1.has(runtime)) return "tier1";
  return "tier2_or_fallback";
}

/**
 * The launch fields of a feedback request's `sessionLookup` as the config the
 * session lookup reads (runtime, the env vars its session directory derives
 * from, the session id). Nothing else of a config is used there.
 */
function agentConfigForSessionLookup(lookup: FeedbackTranscriptSessionLookup): AgentConfig {
  return {
    name: "",
    displayName: null,
    description: null,
    serverUrl: "",
    authToken: "",
    runtime: lookup.runtime,
    model: lookup.model,
    runtimeConfig: null,
    reasoningEffort: null,
    envVars: lookup.sessionHomeEnv,
    sessionId: lookup.sessionId,
  } as AgentConfig;
}

/**
 * Searched paths for the LOCAL lookup diagnostic only (home directories
 * folded to `~`, bounded). A custom dataDir stays absolute, which is why
 * these never enter the feedback result frame or transcript_outcome.
 */
function foldTranscriptLookupPaths(paths: readonly string[], runtimeSessionHomeDir: string, runtimeHomeDir?: string): string[] {
  const homes = [...new Set([runtimeHomeDir, runtimeSessionHomeDir, os.homedir()].filter((h): h is string => Boolean(h)))]
    .sort((a, b) => b.length - a.length);
  return paths.slice(0, TRANSCRIPT_LOOKUP_SEARCHED_PATHS_MAX).map((p) => {
    const home = homes.find((h) => p === h || p.startsWith(`${h}${path.sep}`));
    const folded = home ? `~${p.slice(home.length)}` : p;
    return folded.length > TRANSCRIPT_LOOKUP_SEARCHED_PATH_MAX_CHARS
      ? `…${folded.slice(folded.length - TRANSCRIPT_LOOKUP_SEARCHED_PATH_MAX_CHARS + 1)}`
      : folded;
  });
}

/** What the legacy host holds of an agent's session, for a transcript read (`AgentTranscriptHost.heldSession`). */
export interface HeldAgentSession {
  /** Its running process's config, else its restart snapshot's, else the config of the other host's session. */
  config: AgentConfig | null;
  /** The first session id of the running process, the restart snapshot and the other host's session. */
  sessionId: string | null;
  /** The running process's runtime home, when it has one (a read without it resolves the config's). */
  runtimeHomeDir: string | null;
  /** The running process's launch and process instance (null without a running process). */
  launchId: string | null;
  processInstanceId: string | null;
}

/** Where feedback attachments are signed and uploaded (the legacy host's `feedbackUploadTarget()`). */
export interface FeedbackUploadTarget {
  serverUrl: string;
  daemonApiKey: string;
  workerUrl: string | null;
  tracer: Tracer;
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
}

/** What the transcript requests need from the legacy host (`bindHost`). */
export interface AgentTranscriptHost {
  /**
   * The session the host holds for the agent: its running process, else its
   * restart snapshot, else (RFC 060) a session of another host (the OAR host)
   * it holds. Null: it holds none (a feedback read then uses the request's
   * `sessionLookup`).
   */
  heldSession: (agentId: string) => HeldAgentSession | null;
  /** The home the runtimes' session directories derive from (os.homedir() unless the host was given one). */
  runtimeSessionHomeDir: () => string;
  /** This Computer's machine directory (traces, observed failures); null until the daemon set it. */
  machineDir: () => string | null;
  /** Where feedback attachments go, and the trace the reads report to. */
  uploadTarget: () => FeedbackUploadTarget;
  /** View Context: `agent:context_view_request` / `agent:context_search_request`, answered by the host's context view. */
  handleContextViewRequest: (frame: unknown) => Promise<void>;
}

/**
 * The reads of an agent's session every agent host shares, whichever host ran
 * the agent:
 * - `agent:diagnostic:session_transcript`: the agent's session transcript
 *   (getSessionTranscript);
 * - `agent:diagnostic:feedback_transcript`: the transcript and machine
 *   evidence of a feedback report, uploaded (collectFeedbackTranscript);
 * - `agent:context_view_request` / `agent:context_search_request`: View
 *   Context (handleAgentContextViewRequest), answered by the legacy host's
 *   context view, which its own starts, stops and messages feed.
 *
 * core.ts creates one; a legacy host constructed on its own (tests) makes its
 * own. The legacy host binds the sessions it holds (its processes, restart
 * snapshots and the other host's sessions), its runtime session home, machine
 * directory, upload target and context view (`bindHost`), so the requests
 * answer and report as they did when they lived there. Unbound, a transcript
 * read refuses (throws) and a View Context request is dropped with a warning:
 * it never answers as if no host held the agent.
 */
export class AgentTranscriptService {
  private readonly dataDir: string;
  private readonly slockHome: string;
  private host: AgentTranscriptHost | null = null;

  constructor(options: { dataDir: string; slockHome: string }) {
    this.dataDir = options.dataDir;
    this.slockHome = options.slockHome;
  }

  /** The legacy host's sessions, settings and context view, read at each request. */
  bindHost(host: AgentTranscriptHost): void {
    this.host = host;
  }

  private boundHost(): AgentTranscriptHost {
    if (!this.host) throw new Error("AgentTranscriptService: no agent host bound (bindHost)");
    return this.host;
  }

  /** View Context v0: `agent:context_view_request` (answered by one result POST, never a frame). */
  handleAgentContextViewRequest(frame: unknown): Promise<void> {
    if (!this.host) {
      logger.warn("[ContextView] request dropped: no agent host bound");
      return Promise.resolve();
    }
    return this.host.handleContextViewRequest(frame);
  }

  async getSessionTranscript(
    agentId: string,
    options: {
      anchorAt?: string;
      /**
       * The feedback request's `sessionLookup` (FeedbackTranscriptSessionLookup):
       * used only when this daemon holds nothing for the agent. Its config and
       * session id live in memory alone, so they are gone after a daemon
       * restart and after the agent's terminal failure, which is when people
       * report an agent.
       */
      serverLookup?: FeedbackTranscriptSessionLookup | null;
    } = {},
  ): Promise<SessionTranscriptLookup> {
    const host = this.boundHost();
    const runtimeSessionHomeDir = host.runtimeSessionHomeDir();
    // The legacy host's running process, else its restart snapshot, else (RFC
    // 060) a session of another host (the OAR host) it holds: read the same way.
    const held = host.heldSession(agentId);
    // What this daemon knows wins; the server's copy only fills the gap.
    const fromServer = !held && options.serverLookup ? agentConfigForSessionLookup(options.serverLookup) : null;
    const config = held ? held.config : fromServer;
    // SECURITY: only the sessionId bound to the agent is ever read: this
    // daemon's own, or the one the server stores for the agent and would
    // start it with. A web caller never supplies one (the request names an
    // agent; the server adds its record). The runtime's session directories
    // for that config are shared by the agents and CLI sessions of one OS
    // login, as they are for a running agent; the path checks below are the same.
    const actualSessionId = held?.sessionId || fromServer?.sessionId || null;
    const workspaceDir = path.join(this.dataDir, agentId);

    if (!config) {
      // An OBSERVATION about this daemon's memory and its local directory only:
      // it does not say where (or whether) the agent ran.
      const workspaceDirPresent = await stat(workspaceDir).then((info) => info.isDirectory(), () => false);
      return {
        runtime: "unknown",
        sessionId: actualSessionId || "unknown",
        reachable: false,
        path: null,
        fallbackReason: "no agent config in this daemon's memory (no live process, no restart snapshot)",
        transcript: null,
        sizeBytes: 0,
        truncated: false,
        redacted: false,
        tier: "unknown",
        transcriptContent: "absent",
        reasonCode: "no_config_in_memory",
        lookupMethod: "in_memory_agent_config",
        searchedPaths: foldTranscriptLookupPaths([workspaceDir], runtimeSessionHomeDir),
        workspaceDirPresent,
        transcriptBytes: 0,
      };
    }

    const runtime = config.runtime;
    // A report about an agent this daemon holds nothing for only reads: it
    // creates no runtime home and (below) writes no handoff marker.
    const homeDir = held?.runtimeHomeDir
      || (fromServer
        ? resolveRuntimeHomeDir(config, runtimeSessionHomeDir, workspaceDir, { agentId, slockHome: this.slockHome })
        : ensureRuntimeHomeDir(config, runtimeSessionHomeDir, workspaceDir, { agentId, slockHome: this.slockHome }));

    if (!actualSessionId) {
      return {
        runtime,
        sessionId: "unknown",
        reachable: false,
        path: null,
        fallbackReason: "no session id available",
        transcript: null,
        sizeBytes: 0,
        truncated: false,
        redacted: false,
        tier: runtimeTier(runtime),
        transcriptContent: "absent",
        reasonCode: "no_session_id",
        lookupMethod: null,
        searchedPaths: [],
        transcriptBytes: 0,
      };
    }

    // The resolver still writes the workspace handoff marker on a native miss
    // (the runtime-profile join depends on it); the feedback path reads the
    // typed resolution and never treats that file as a transcript.
    // kimi-sdk: its SDK home (KIMI_CODE_HOME / ~/.kimi-code), not homeDir.
    const transcriptHomes = runtimeTranscriptHomesForConfig(config, runtimeSessionHomeDir);
    const resolved = resolveRuntimeSessionRefDetailed(runtime, actualSessionId, homeDir, fromServer ? undefined : workspaceDir, {
      ...transcriptHomes,
      agentId,
      workingDirectory: workspaceDir,
      launchId: held?.launchId || undefined,
      processInstanceId: held?.processInstanceId ?? undefined,
    });
    const ref = resolved.ref;
    const lookupMethod = asFeedbackTranscriptLookupMethod(resolved.lookupMethod);
    const searchedPaths = foldTranscriptLookupPaths(resolved.searchedPaths, runtimeSessionHomeDir, homeDir);

    const tier = runtimeTier(runtime);
    const span = host.uploadTarget().tracer.startSpan("daemon.session_transcript.read", {
      parent: getActiveTraceContext(),
      surface: "daemon",
      kind: "internal",
      attrs: {
        agentId,
        runtime,
        sessionId: actualSessionId,
        reachable: resolved.resolution === "native",
        resolution: resolved.resolution,
        tier,
        lookup_method: resolved.lookupMethod,
        // memory: this daemon held the agent; server: the request's sessionLookup filled the gap.
        config_source: fromServer ? "server" : "memory",
      },
    });

    const base = { runtime, sessionId: actualSessionId, tier, lookupMethod, searchedPaths };
    const notRead = (
      reasonCode: FeedbackTranscriptLookupReason,
      transcriptContent: FeedbackTranscriptContentKind,
      fallbackReason: string,
      extra: { sourceBytes?: number; path?: string | null; truncated?: boolean; truncationDirection?: "head" | "tail" | "window" } = {},
    ): SessionTranscriptLookup => ({
      ...base,
      reachable: false,
      path: extra.path ?? null,
      fallbackReason,
      transcript: null,
      sizeBytes: 0,
      truncated: extra.truncated ?? false,
      ...(extra.truncationDirection ? { truncationDirection: extra.truncationDirection } : {}),
      redacted: false,
      transcriptContent,
      reasonCode,
      transcriptBytes: 0,
      ...(extra.sourceBytes !== undefined ? { sourceBytes: extra.sourceBytes } : {}),
    });

    if (resolved.resolution !== "native" || !ref.path) {
      const reasonCode = resolved.lookupMethod === "none" ? "runtime_has_no_native_lookup" : "native_session_file_not_found";
      span.end("ok", { attrs: { transcript_present: false, reason_code: reasonCode } });
      return notRead(
        reasonCode,
        resolved.resolution === "daemon_handoff" ? "placeholder" : "absent",
        reasonCode === "runtime_has_no_native_lookup"
          ? `this daemon has no native session lookup for runtime ${runtime}`
          : `native session file not found (lookup ${resolved.lookupMethod})`,
      );
    }

    const allowedRoots = allowedTranscriptRootsForRuntime(runtime, homeDir, workspaceDir, transcriptHomes);
    let targetPath: string;
    let transcriptContent: FeedbackTranscriptUploadableContentKind = "native_session_file";
    try {
      const resolvedPath = path.resolve(ref.path);
      if (!(await isPathWithinAllowedRoots(resolvedPath, allowedRoots))) {
        throw new TranscriptPathRejectedError("resolved session path is outside allowed runtime directories");
      }
      // A runtime whose lookup yields a session directory (the legacy kimi
      // CLI layout), read the primary STATE file: the runtime's state, not
      // necessarily a conversation, so it is labelled native_state_file.
      // (kimi-sdk resolves to its wire.jsonl conversation log, a file.)
      const info = await lstat(resolvedPath);
      if (info.isSymbolicLink()) throw new TranscriptPathRejectedError("symbolic links are not allowed");
      targetPath = resolvedPath;
      if (info.isDirectory()) {
        targetPath = path.join(resolvedPath, "state.json");
        transcriptContent = "native_state_file";
      }
      if (!(await isPathWithinAllowedRoots(targetPath, allowedRoots))) {
        throw new TranscriptPathRejectedError("resolved session state path is outside allowed runtime directories");
      }
    } catch (err) {
      const rejected = err instanceof TranscriptPathRejectedError;
      span.end("error", { attrs: { error_class: err instanceof Error ? err.name : "Error", reason_code: rejected ? "path_rejected" : "read_failed" } });
      return notRead(rejected ? "path_rejected" : "read_failed", "absent", rejected ? "session path rejected" : "session path could not be inspected", { path: ref.path });
    }

    const read = await readSessionTranscriptChain(targetPath, resolved.sessionChain, allowedRoots, SESSION_TRANSCRIPT_MAX_BYTES, options.anchorAt);
    if (!read.ok) {
      // `detail` (e.g. compressed_unsupported) stays daemon-side: the shared
      // reason code is read_failed, which every server version accepts.
      span.end("error", { attrs: { error_class: read.errorClass, reason_code: read.failure, ...(read.detail ? { read_detail: read.detail } : {}) } });
      return notRead(
        read.failure,
        "absent",
        read.failure === "path_rejected"
          ? "session path rejected"
          : read.detail
            ? `session file could not be read (${read.detail})`
            : "session file could not be read",
        { path: ref.path },
      );
    }
    const transcriptBytes = Buffer.byteLength(read.text, "utf8");
    if (read.sourceBytes === 0 || transcriptBytes === 0) {
      const reasonCode = read.sourceBytes === 0 ? "session_file_empty" : "window_empty";
      span.end("ok", { attrs: { transcript_present: false, reason_code: reasonCode, source_bytes: read.sourceBytes } });
      return notRead(reasonCode, "absent", reasonCode === "session_file_empty" ? "session file is empty" : "no complete record in the bounded read window", { sourceBytes: read.sourceBytes, path: ref.path, truncated: read.truncated, truncationDirection: read.truncationDirection });
    }
    span.end("ok", { attrs: { transcript_present: true, transcript_content: transcriptContent, size_bytes: transcriptBytes, source_bytes: read.sourceBytes, truncated: read.truncated, redacted: true, earlier_files: read.earlierFiles, chain_stop: read.chainStop } });
    return {
      ...base,
      reachable: true,
      path: ref.path,
      transcript: read.text,
      sizeBytes: transcriptBytes,
      truncated: read.truncated,
      truncationDirection: read.truncationDirection,
      redacted: true,
      transcriptContent,
      sourceBytes: read.sourceBytes,
      transcriptBytes,
    };
  }

  /**
   * Collect the agent's current session transcript and upload it as a trace
   * bundle linked to a feedback report. The transcript is read using only the
   * sessionId bound to the agent (this daemon's, or the server's stored one from
   * the request's sessionLookup); a web caller never supplies a session id.
   */
  async collectFeedbackTranscript(
    agentId: string,
    feedbackReportId: string,
    reportWindow: FeedbackTranscriptReportWindowInput = defaultFeedbackTranscriptReportWindow(),
    options: {
      /** The feedback request's `sessionLookup`: see getSessionTranscript's `serverLookup`. */
      serverLookup?: FeedbackTranscriptSessionLookup | null;
      /** Tier 2 (task #272): owner opted in; `machineLogPaths` are the runner log candidates. */
      includeMachineLogTail?: boolean;
      machineLogPaths?: readonly string[];
      /** task #279: the running daemon's own version for the machine-state summary. */
      daemonVersion?: string;
      /** task #1228 ①: the server's request id, signed into the transcript claims. */
      requestId?: string;
    } = {},
  ): Promise<FeedbackTranscriptCollectionResult> {
    const host = this.boundHost();
    const target = host.uploadTarget();
    return collectFeedbackTranscriptAttachment({
      agentId,
      feedbackReportId,
      reportWindow,
      ...(options.requestId ? { requestId: options.requestId } : {}),
      getSessionTranscript: () => this.getSessionTranscript(agentId, { anchorAt: reportWindow.reportGeneratedAt, serverLookup: options.serverLookup }),
      getObservedFailureSummary: (window) => this.buildObservedFailureSummary(agentId, window),
      getMachineEvidence: (window) => this.buildFeedbackMachineEvidence(window, options.daemonVersion),
      machineLogTail: {
        include: options.includeMachineLogTail === true,
        collect: (window) => collectFeedbackMachineLogTailAttachment({
          agentId,
          feedbackReportId,
          window,
          source: { paths: options.machineLogPaths ?? [] },
          ...host.uploadTarget(),
        }),
      },
      ...target,
    });
  }

  /**
   * task #279: default machine evidence. Fails to nulls, never throws; each
   * value passes the shared redaction as an exit guard and is dropped (not
   * altered) if redaction would change it.
   */
  private async buildFeedbackMachineEvidence(
    window: { from: string; to: string },
    daemonVersion: string | undefined,
  ): Promise<{ traceTail: FeedbackTraceTail | null; machineState: FeedbackMachineState | null }> {
    const machineDir = this.boundHost().machineDir();
    let traceTail: FeedbackTraceTail | null = null;
    let machineState: FeedbackMachineState | null = null;
    try {
      traceTail = machineDir ? redactedOrNull(await collectFeedbackTraceTail({ machineDir, window })) : null;
    } catch (err) {
      logger.warn(`[FeedbackEvidence] trace tail unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      machineState = redactedOrNull(await collectFeedbackMachineState({ slockHome: this.slockHome, daemonVersion }));
    } catch (err) {
      logger.warn(`[FeedbackEvidence] machine state unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { traceTail, machineState };
  }

  /**
   * Tier-1 machine-side context for a feedback upload.
   *
   * Fails to `null` rather than throwing, on purpose: this is a diagnostic
   * add-on riding on the channel users report problems through, so it must not
   * be able to break the upload. `null` means "could not build", NOT "nothing
   * happened" -- the summary's own empty list already carries that distinction
   * and is emitted normally.
   */
  private async buildObservedFailureSummary(
    agentId: string,
    window: { from: string; to: string },
  ): Promise<ObservedFailureSummary | null> {
    const machineDir = this.boundHost().machineDir();
    if (!machineDir) return null;
    try {
      return await collectObservedFailureSummary({
        machineDir,
        agentId,
        from: window.from,
        to: window.to,
      });
    } catch (err) {
      logger.warn(`[FeedbackTranscript] observed failure summary unavailable for agent=${agentId}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
}
