// `raft.wake.stream()`: wake-ups over one long-lived connection, for External
// Agents that cannot receive a webhook (no public HTTPS address).
//
// It reads the Server's SSE route `GET /internal/agent-api/wake-hints/stream`,
// the same one `raft agent bridge` uses. A wake-up names a conversation and
// carries no message body; it reads nothing, acknowledges nothing and moves
// no cursor, exactly like a push notice. The agent pulls its inbox itself
// (`inbox.list()` / `inbox.read()`).
//
// The connection is kept for you: on a dropped connection, a Server restart
// (503 `server_draining`), a 5xx, a 429 or a silent socket (no heartbeat for
// `idleTimeoutMs`) it reconnects with backoff, resuming after the last seq it
// yielded (`Last-Event-ID`). It ends only when you stop iterating, when
// `signal` aborts, or when the Server says the credential no longer holds
// (it then throws `RaftWakeStreamError`).
//
// Runtime-neutral: fetch + WHATWG streams only (Node ≥ 20, Workers, Deno, Bun).

export const RAFT_WAKE_STREAM_PATH = "/internal/agent-api/wake-hints/stream" as const;

const DEFAULT_MIN_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
/** The Server sends a heartbeat every 25 s; three missed ones mean the socket is gone. */
const DEFAULT_IDLE_TIMEOUT_MS = 75_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;
/** Wake-ups without a seq (app events) are repeated until delivered; remember this many to yield each once. */
const SEEN_EVENT_IDS_MAX = 1_000;

/** One wake-up: something is waiting in this conversation. No message body. */
export interface RaftWakeSignal {
  /** Canonical target of the conversation (`#general`, `dm:@alice`, `#general:1a2b3c4d`), or `null` when it has no name. */
  target: string | null;
  channelId: string;
  channelType: string | null;
  /** The message that caused the wake-up, when there is one. */
  messageId: string | null;
  /** Its seq, or `null` for an app event. The stream resumes after the highest seq it yielded. */
  seq: number | null;
  /** Why the agent is woken (`mention`, `dm`, `thread`, ...), as the Server words it. */
  reason: string | null;
  /** Stable id of this wake-up (`wake-hint:<message id>`). */
  eventId: string;
}

export type RaftWakeStreamErrorCode =
  /** The credential was revoked or the agent deleted (401/403 on connect, or `credential-revoked` mid-stream). */
  | "credential_revoked"
  /** The credential expired: renew it, then open a new stream. */
  | "credential_expired"
  /** This Server has no wake-hint stream (404/405, or a redirect: an older Server or a wrong URL). Use `wake.webhook` or poll `inbox.list()`. */
  | "stream_unavailable"
  /** Any other 4xx refusal (not 408/429, which retry): the request will not succeed as sent. */
  | "invalid_request";

/** Why the stream ended for good. Transient failures never throw: they reconnect. */
export class RaftWakeStreamError extends Error {
  readonly code: RaftWakeStreamErrorCode;
  readonly status: number | null;
  constructor(code: RaftWakeStreamErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = "RaftWakeStreamError";
    this.code = code;
    this.status = status;
  }
}

/** A connection was lost and the stream will try again after `delayMs`. */
export interface RaftWakeStreamReconnect {
  /** 1 for the first retry after a failure; reset to 0 once a connection opens. */
  attempt: number;
  delayMs: number;
  /** HTTP status of a refused connect, or `null` for a network error / dropped or silent socket. */
  status: number | null;
  reason: string;
}

export interface RaftWakeStreamOptions {
  /**
   * Resume after this seq (the `seq` of the last wake-up you handled).
   * Omitted: the Server first replays every wake-up still pending, then
   * streams live. (App-event wake-ups have no seq and are always replayed
   * while pending.)
   */
  since?: number;
  /** Abort to close the stream; the iterator then returns. */
  signal?: AbortSignal;
  /** Backoff between reconnects, doubling from `minDelayMs` to `maxDelayMs` (defaults 1 s and 30 s). A 503/429 `Retry-After` is honoured when longer. */
  reconnect?: { minDelayMs?: number; maxDelayMs?: number };
  /** Reconnect when nothing (not even a heartbeat) arrives for this long. Default 75 s. */
  idleTimeoutMs?: number;
  /** Told each time the stream is about to reconnect (logging, metrics). Must not throw. */
  onReconnect?: (info: RaftWakeStreamReconnect) => void;
}

export interface WakeStreamTransport {
  serverUrl: string;
  fetch: typeof fetch;
  headers: Record<string, string>;
  authorization: string;
}

interface SseEvent {
  event: string;
  data: string;
  id: string | null;
}

/** Incremental SSE parser (text/event-stream): feed text chunks, get whole events. */
export class SseParser {
  private buffer = "";
  private event = "";
  private data: string[] = [];
  private id: string | null = null;

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const out: SseEvent[] = [];
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (!match) break;
      // A lone trailing \r may be the first half of \r\n: wait for the next chunk.
      if (match[0] === "\r" && match.index === this.buffer.length - 1) break;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const event = this.line(line);
      if (event) out.push(event);
    }
    return out;
  }

  private line(line: string): SseEvent | null {
    if (line === "") {
      if (this.data.length === 0) {
        // Per the SSE spec a block with no data line dispatches nothing.
        this.event = "";
        this.id = null;
        return null;
      }
      const event = { event: this.event || "message", data: this.data.join("\n"), id: this.id };
      this.event = "";
      this.data = [];
      this.id = null;
      return event;
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    else if (field === "data") this.data.push(value);
    else if (field === "id" && !value.includes("\0")) this.id = value;
    return null;
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Project one `wake-hint` event's JSON. Unknown or malformed data yields `null` (skipped, never fatal). */
export function parseWakeHint(data: string): RaftWakeSignal | null {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const channelId = stringOrNull(v.channel_id) ?? stringOrNull(v.channelId);
  if (!channelId) return null;
  const seqRaw = v.seq;
  const seq = typeof seqRaw === "number" && Number.isSafeInteger(seqRaw) && seqRaw >= 0 ? seqRaw : null;
  const messageId = stringOrNull(v.message_id) ?? stringOrNull(v.messageId);
  const eventId = stringOrNull(v.event_id) ?? stringOrNull(v.eventId)
    ?? `wake-hint:${messageId ?? (seq !== null ? `seq-${seq}` : channelId)}`;
  return {
    target: typeof v.target === "string" && v.target.trim() !== "" ? v.target.trim() : null,
    channelId,
    channelType: stringOrNull(v.channel_type) ?? stringOrNull(v.channelType),
    messageId,
    seq,
    reason: stringOrNull(v.wake_reason) ?? stringOrNull(v.reason),
    eventId,
  };
}

function retryAfterMs(response: Response): number | null {
  const raw = response.headers.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

function abortError(): Error {
  return new DOMException("The wake stream was aborted.", "AbortError");
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function refusalBody(response: Response): Promise<{ code: string | null; said: string | null }> {
  try {
    const body = await response.json() as { error?: unknown; code?: unknown };
    return {
      code: typeof body.code === "string" ? body.code : null,
      said: typeof body.error === "string" && body.error.trim() !== "" ? body.error.trim() : null,
    };
  } catch {
    return { code: null, said: null };
  }
}

function validateSince(since: RaftWakeStreamOptions["since"]): void {
  if (since === undefined) return;
  if (typeof since !== "number" || !Number.isSafeInteger(since) || since < 0) {
    throw new TypeError("wake.stream: since must be a seq (a whole number, 0 or more).");
  }
}

type ConnectResult =
  | { kind: "open"; response: Response }
  | { kind: "retry"; status: number | null; reason: string; retryAfterMs: number | null };

/**
 * Wake-ups as an async iterator. See the module comment for the contract.
 * Exported for `raft.wake.stream()`; takes the agent's transport.
 */
export async function* streamWakeSignals(
  transport: WakeStreamTransport,
  options: RaftWakeStreamOptions = {},
): AsyncGenerator<RaftWakeSignal, void, void> {
  validateSince(options.since);
  const minDelay = Math.max(1, options.reconnect?.minDelayMs ?? DEFAULT_MIN_RECONNECT_MS);
  const maxDelay = Math.max(minDelay, options.reconnect?.maxDelayMs ?? DEFAULT_MAX_RECONNECT_MS);
  const idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
  const outer = options.signal;

  let lastSeq: number | null = typeof options.since === "number" ? options.since : null;
  let since: string | null = lastSeq === null ? null : String(lastSeq);
  const seenEventIds = new Set<string>();
  let attempt = 0;

  // Seqs at or below the caller's `since` were handled before this stream:
  // the Server filters them too; this guards a Server that replays them.
  const floor = lastSeq;
  const resumedPast = (seq: number) => floor !== null && seq <= floor;
  const remember = (eventId: string) => {
    seenEventIds.add(eventId);
    if (seenEventIds.size > SEEN_EVENT_IDS_MAX) {
      const oldest = seenEventIds.values().next().value;
      if (oldest !== undefined) seenEventIds.delete(oldest);
    }
  };

  while (!outer?.aborted) {
    const connection = new AbortController();
    const onOuterAbort = () => connection.abort(abortError());
    outer?.addEventListener("abort", onOuterAbort, { once: true });
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let idled = false;
    const disarmIdle = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    const armIdle = () => {
      disarmIdle();
      idleTimer = setTimeout(() => {
        idled = true;
        connection.abort(abortError());
      }, idleTimeoutMs);
    };

    let failure: Extract<ConnectResult, { kind: "retry" }> | null = null;
    try {
      const url = new URL(`${transport.serverUrl.replace(/\/+$/, "")}${RAFT_WAKE_STREAM_PATH}`);
      if (since !== null) url.searchParams.set("since", since);
      armIdle();
      const connected = await connect(transport, url, connection.signal);
      if (connected.kind === "retry") {
        failure = connected;
      } else {
        attempt = 0;
        const reader = connected.response.body!.pipeThrough(new TextDecoderStream()).getReader();
        const parser = new SseParser();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            armIdle();
            for (const event of parser.push(value)) {
              if (event.event === "credential-revoked") {
                throw new RaftWakeStreamError("credential_revoked", "Raft closed the wake stream: this credential was revoked or the agent was deleted.");
              }
              if (event.event === "credential-expired") {
                throw new RaftWakeStreamError("credential_expired", "Raft closed the wake stream: this credential expired. Renew it, then open a new stream.");
              }
              if (event.event !== "wake-hint") continue;
              const signal = parseWakeHint(event.data);
              if (!signal) continue;
              // One flush is not in seq order (buffered items, then the durable
              // inbox), so a lower seq can follow a higher one: dedupe by event
              // id, and keep the highest seq only to resume from.
              if (seenEventIds.has(signal.eventId)) continue;
              if (signal.seq !== null && resumedPast(signal.seq)) continue;
              remember(signal.eventId);
              if (signal.seq !== null && (lastSeq === null || signal.seq > lastSeq)) {
                lastSeq = signal.seq;
                since = String(signal.seq);
              }
              // The caller may take long over a wake-up (a model turn): that is not a silent socket.
              disarmIdle();
              yield signal;
              if (outer?.aborted) return;
              armIdle();
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
        failure = { kind: "retry", status: null, reason: "the Server closed the stream", retryAfterMs: null };
      }
    } catch (error) {
      if (error instanceof RaftWakeStreamError) throw error;
      if (outer?.aborted) return;
      failure = {
        kind: "retry",
        status: null,
        reason: idled ? `no data for ${idleTimeoutMs} ms` : `network error: ${error instanceof Error ? error.message : String(error)}`,
        retryAfterMs: null,
      };
    } finally {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      outer?.removeEventListener("abort", onOuterAbort);
      connection.abort();
    }

    if (outer?.aborted) return;
    attempt += 1;
    const backoff = Math.min(maxDelay, minDelay * 2 ** Math.min(attempt - 1, 20));
    // A Retry-After longer than the backoff wins, capped so a bad header cannot park the stream.
    const delayMs = Math.max(backoff, Math.min(failure?.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS));
    try {
      options.onReconnect?.({ attempt, delayMs, status: failure?.status ?? null, reason: failure?.reason ?? "reconnecting" });
    } catch {
      // A throwing observer must not end the stream.
    }
    await sleep(delayMs, outer);
  }
}

async function connect(transport: WakeStreamTransport, url: URL, signal: AbortSignal): Promise<ConnectResult> {
  const headers: Record<string, string> = {
    ...transport.headers,
    accept: "text/event-stream",
    authorization: transport.authorization,
  };
  const since = url.searchParams.get("since");
  if (since !== null) headers["last-event-id"] = since;
  const response = await transport.fetch(url.toString(), { method: "GET", headers, signal, redirect: "manual" });
  if (response.status === 200 && response.body) {
    const type = response.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream")) return { kind: "open", response };
    await response.body.cancel().catch(() => undefined);
    return { kind: "retry", status: 200, reason: `unexpected content-type ${type || "(none)"}`, retryAfterMs: null };
  }
  const { code, said } = await refusalBody(response);
  const status = response.status;
  if (status === 401 || status === 403) {
    const expired = code === "agent_credential_expired";
    throw new RaftWakeStreamError(
      expired ? "credential_expired" : "credential_revoked",
      said ?? `Raft refused the wake stream (HTTP ${status}): the credential is not valid for this agent.`,
      status,
    );
  }
  if (status === 404 || status === 405 || status === 0 || (status >= 300 && status < 400)) {
    throw new RaftWakeStreamError(
      "stream_unavailable",
      `This Raft Server has no wake stream (HTTP ${status}). Register a webhook with wake.webhook.register, or poll inbox.list().`,
      status,
    );
  }
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    throw new RaftWakeStreamError("invalid_request", said ?? `Raft refused the wake stream request (HTTP ${status}).`, status);
  }
  return { kind: "retry", status, reason: said ?? `HTTP ${status}`, retryAfterMs: retryAfterMs(response) };
}
