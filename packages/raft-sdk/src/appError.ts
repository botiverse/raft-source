/** Loopback hostnames where plain HTTP is allowed for local development. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type RaftAppErrorCode =
  /** 403: this token cannot be used for that Server. Raft never says why or names a Server. */
  | "server_access_denied"
  /** 401: the access token is missing, invalid or expired, or the login lost its Server. Log in again. */
  | "unauthorized"
  /** 400: Raft found the request malformed. */
  | "invalid_request"
  /**
   * 429: too many requests with this token. Wait `retryAfterSeconds` (from
   * Retry-After, at least 1), then make the same call again; the refused one
   * changed nothing. The SDK never retries on its own.
   */
  | "rate_limited"
  /** Any other HTTP answer that is not a success. */
  | "http_error"
  /** A success whose body is not the documented shape. */
  | "invalid_response"
  /** fetch itself failed; `cause` holds its error. */
  | "network_error"
  /** `forServer` was given something that is not a Server id. No request was made. */
  | "invalid_server_id"
  /** Options passed to `createRaftAppClient` or `createRaftHostAutoSignIn` are unusable. No request was made. */
  | "invalid_options";

/**
 * Every failure of `@botiverse/raft-sdk/app`. For a refusal, `message` is
 * Raft's own sentence when it sent one (one line: the body's `error`, or an
 * OAuth body's `error_description`), then the status and the SDK's step;
 * otherwise the SDK's own text. Branch on `code`, never on `message`. It never
 * carries the access token, the rest of a response body, or the id of the
 * Server asked about.
 */
export class RaftAppError extends Error {
  readonly name = "RaftAppError";

  constructor(
    readonly code: RaftAppErrorCode,
    message: string,
    /** The HTTP status of a refusal (the HTTP codes above); null for the others. */
    readonly status: number | null = null,
    options?: { cause?: unknown; retryAfterSeconds?: number },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.retryAfterSeconds !== undefined) (this as { retryAfterSeconds?: number }).retryAfterSeconds = options.retryAfterSeconds;
  }

  /** `rate_limited` only: whole seconds to wait before the same call (at least 1). */
  declare readonly retryAfterSeconds?: number;
}
