import {
  inferClaudeUsageWindowScopes,
  RAFT_CLIENT_CAPABILITIES_HEADER,
  RUNTIME_USAGE_ACCOUNT_FOLDERS_CLIENT_CAPABILITY,
  RUNTIME_USAGE_CREDITS_CLIENT_CAPABILITY,
  RUNTIME_USAGE_UNSUPPORTED_REASON_CLIENT_CAPABILITY,
  RUNTIME_USAGE_WINDOW_SCOPE_CLIENT_CAPABILITY,
  safeParseRuntimeAccountUsageSnapshot,
} from "@botiverse/raft-shared";
import type {
  RuntimeAccountUsageProvider,
  RuntimeAccountUsageSnapshot,
} from "@botiverse/raft-shared";
import api from "../api/client";

export const RUNTIME_ACCOUNT_USAGE_CLIENT_CACHE_MS = 60_000;

/**
 * What this build declares on the requests that answer with a usage
 * snapshot (read, refresh, limit reset): its parser reads a window's `scope`,
 * an account's `agentIds` (agents' own account folders) and its `credits`.
 * The server strips each for a request without it, so an older bundle's
 * strict parse never drops the snapshot.
 */
export const RUNTIME_USAGE_REQUEST_HEADERS: Readonly<Record<string, string>> = {
  [RAFT_CLIENT_CAPABILITIES_HEADER]: `${RUNTIME_USAGE_WINDOW_SCOPE_CLIENT_CAPABILITY},${RUNTIME_USAGE_ACCOUNT_FOLDERS_CLIENT_CAPABILITY},${RUNTIME_USAGE_CREDITS_CLIENT_CAPABILITY},${RUNTIME_USAGE_UNSUPPORTED_REASON_CLIENT_CAPABILITY}`,
};
export const RUNTIME_ACCOUNT_USAGE_CLIENT_REFRESH_COOLDOWN_MS = 120_000;

/**
 * `unsupported`: this Computer's daemon does not read the provider's usage
 * (Antigravity on a Computer before OAR 0.103): show no usage for it, as for
 * a runtime that reports none, never "needs attention".
 */
export type RuntimeAccountUsageReadResult =
  | { state: "missing" | "unsupported"; snapshot: null }
  | { state: "fresh" | "stale"; snapshot: RuntimeAccountUsageSnapshot };

export type RuntimeAccountUsageRefreshResult = {
  accepted: boolean;
  state: "requested" | "cooldown" | "computer_offline" | "fresh" | "timeout" | "unsupported";
  /**
   * Present when `state === "fresh"`: the snapshot the machine just detected,
   * in the same shape the read path returns. Manual refreshes await the
   * machine's reply through the server relay and carry the value inline.
   */
  snapshot?: RuntimeAccountUsageSnapshot | null;
};

/** A snapshot from an answer, checked and in the shape every usage view reads (`inferClaudeUsageWindowScopes`); null when malformed. */
export function usageSnapshotOf(value: unknown): RuntimeAccountUsageSnapshot | null {
  const parsed = safeParseRuntimeAccountUsageSnapshot(value);
  return parsed.success ? inferClaudeUsageWindowScopes(parsed.data) : null;
}

/**
 * A refresh carries the computer's reply inline. Keep it only in the shape
 * the read path guarantees: one malformed snapshot (an account whose
 * `windows` is not an array) would otherwise crash every usage view that
 * renders it, the whole Computers page included (#triage:#151).
 */
function withValidSnapshot(result: RuntimeAccountUsageRefreshResult): RuntimeAccountUsageRefreshResult {
  if (!result.snapshot) return result;
  return { ...result, snapshot: usageSnapshotOf(result.snapshot) };
}

/**
 * A read's answer in the shape every usage view relies on: an answer without
 * a snapshot holding its accounts (absent, an unknown state) is `missing`,
 * never a crash where a view reads `snapshot.accounts`. The server's read
 * serves only snapshots its cache validated on the way in; an older
 * Computer's Claude windows get their model scope (`inferClaudeUsageWindowScopes`).
 */
function readResultOf(value: unknown): RuntimeAccountUsageReadResult {
  const answer = value as { state?: unknown; snapshot?: { accounts?: unknown } | null } | null | undefined;
  if (answer?.state === "unsupported") return { state: "unsupported", snapshot: null };
  if ((answer?.state === "fresh" || answer?.state === "stale") && Array.isArray(answer.snapshot?.accounts)) {
    const read = answer as Extract<RuntimeAccountUsageReadResult, { snapshot: RuntimeAccountUsageSnapshot }>;
    return { ...read, snapshot: inferClaudeUsageWindowScopes(read.snapshot) };
  }
  return { state: "missing", snapshot: null };
}

// `serverId`: sent as X-Server-Id, the server the URL names, not whichever is current when the request leaves (#proj-frontend:#141).
type GetJson = (url: string, serverId: string) => Promise<RuntimeAccountUsageReadResult>;
type PostJson = (url: string, body: unknown, serverId: string) => Promise<RuntimeAccountUsageRefreshResult>;

function requestKey(serverId: string, machineId: string, provider: RuntimeAccountUsageProvider): string {
  return `${serverId}\0${machineId}\0${provider}`;
}

export interface RuntimeAccountUsageCacheChange {
  serverId: string;
  machineId: string;
  provider: RuntimeAccountUsageProvider;
  value: RuntimeAccountUsageReadResult;
}

export class RuntimeAccountUsageClient {
  private readonly cache = new Map<string, { value: RuntimeAccountUsageReadResult; expiresAt: number }>();
  private readonly reads = new Map<string, Promise<RuntimeAccountUsageReadResult>>();
  private readonly refreshes = new Map<string, Promise<RuntimeAccountUsageRefreshResult>>();
  private readonly refreshStartedAt = new Map<string, number>();
  private readonly listeners = new Set<(change: RuntimeAccountUsageCacheChange) => void>();

  constructor(
    private readonly getJson: GetJson,
    private readonly postJson: PostJson,
    private readonly now: () => number = Date.now,
  ) {}

  /** Synchronously returns a non-expired cached read, or null when absent/stale. */
  peek(serverId: string, machineId: string, provider: RuntimeAccountUsageProvider): RuntimeAccountUsageReadResult | null {
    const cached = this.cache.get(requestKey(serverId, machineId, provider));
    return cached && cached.expiresAt > this.now() ? cached.value : null;
  }

  read(serverId: string, machineId: string, provider: RuntimeAccountUsageProvider): Promise<RuntimeAccountUsageReadResult> {
    const key = requestKey(serverId, machineId, provider);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) return Promise.resolve(cached.value);
    const pending = this.reads.get(key);
    if (pending) return pending;
    const url = `/servers/${serverId}/machines/${machineId}/runtime-account-usage/${provider}`;
    const request = this.getJson(url, serverId).then((answer) => {
      const value = readResultOf(answer);
      this.store(serverId, machineId, provider, value);
      return value;
    }).finally(() => {
      if (this.reads.get(key) === request) this.reads.delete(key);
    });
    this.reads.set(key, request);
    return request;
  }

  refresh(
    serverId: string,
    machineId: string,
    provider: RuntimeAccountUsageProvider,
    reason: "manual" | "stale_or_missing",
  ): Promise<RuntimeAccountUsageRefreshResult> {
    const key = requestKey(serverId, machineId, provider);
    const pending = this.refreshes.get(key);
    if (pending) return pending;
    const lastStartedAt = this.refreshStartedAt.get(key);
    if (lastStartedAt !== undefined && this.now() - lastStartedAt < RUNTIME_ACCOUNT_USAGE_CLIENT_REFRESH_COOLDOWN_MS) {
      return Promise.resolve({ accepted: false, state: "cooldown" });
    }
    const startedAt = this.now();
    this.refreshStartedAt.set(key, startedAt);
    // A refresh that brought back no reading (timed out, Computer offline,
    // not sent, failed) gives its window back, as the server gives back its
    // cooldown lock: Retry right after it asks again (#587 site 6).
    const giveWindowBack = () => {
      if (this.refreshStartedAt.get(key) === startedAt) this.refreshStartedAt.delete(key);
    };
    const url = `/servers/${serverId}/machines/${machineId}/runtime-account-usage/${provider}/refresh`;
    const request = this.postJson(url, { reason }, serverId).then((reply) => {
      const result = withValidSnapshot(reply);
      // A manual refresh can wait for the machine's reply (server relay): a
      // `fresh` result carries the snapshot itself. Write it in the read-path
      // shape so the chip can render it in place and later reads reuse it.
      if (result.state === "fresh" && result.snapshot) {
        this.store(serverId, machineId, provider, { state: "fresh", snapshot: result.snapshot });
      }
      if (result.state === "timeout" || result.state === "computer_offline" || result.state === "unsupported") giveWindowBack();
      return result;
    }, (error: unknown) => {
      giveWindowBack();
      throw error;
    }).finally(() => {
      if (this.refreshes.get(key) === request) this.refreshes.delete(key);
    });
    this.refreshes.set(key, request);
    return request;
  }

  /**
   * Calls `listener` whenever a read result lands in the cache (a read from
   * the server, or a manual refresh's snapshot), so a view drawn from cached
   * reads (the rack's usage meters) follows what a usage card just fetched.
   */
  subscribe(listener: (change: RuntimeAccountUsageCacheChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private store(serverId: string, machineId: string, provider: RuntimeAccountUsageProvider, value: RuntimeAccountUsageReadResult): void {
    const key = requestKey(serverId, machineId, provider);
    this.cache.set(key, { value, expiresAt: this.now() + RUNTIME_ACCOUNT_USAGE_CLIENT_CACHE_MS });
    const change: RuntimeAccountUsageCacheChange = { serverId, machineId, provider, value };
    for (const listener of this.listeners) listener(change);
  }

  /** Puts a snapshot the Computer just read (after a limit reset) into the read cache, as a manual refresh does. */
  storeSnapshot(serverId: string, machineId: string, provider: RuntimeAccountUsageProvider, snapshot: RuntimeAccountUsageSnapshot): void {
    this.store(serverId, machineId, provider, { state: "fresh", snapshot });
  }

  invalidate(serverId: string, machineId: string, provider: RuntimeAccountUsageProvider): void {
    this.cache.delete(requestKey(serverId, machineId, provider));
  }

  clear(): void {
    this.cache.clear();
    this.reads.clear();
    this.refreshes.clear();
    this.refreshStartedAt.clear();
  }
}

export const runtimeAccountUsageClient = new RuntimeAccountUsageClient(
  async (url, serverId) => (await api.get<RuntimeAccountUsageReadResult>(url, { headers: { ...RUNTIME_USAGE_REQUEST_HEADERS, "X-Server-Id": serverId } })).data,
  async (url, body, serverId) => (await api.post<RuntimeAccountUsageRefreshResult>(url, body, { headers: { ...RUNTIME_USAGE_REQUEST_HEADERS, "X-Server-Id": serverId } })).data,
);
