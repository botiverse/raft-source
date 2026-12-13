import { randomBytes } from "node:crypto";

import {
  RUNTIME_AUTH_LOGIN_START_LIMIT,
  RUNTIME_AUTH_LOGIN_START_WINDOW_MS,
  RUNTIME_AUTH_LOGIN_TTL_MS,
  RUNTIME_AUTH_RUNTIMES,
  asRuntimeAuthLoginId,
  currentTimeMs,
  isRuntimeAuthRuntime,
  runtimeAuthLastAccountsRecordSchema,
  runtimeAuthStatusReportSchema,
  runtimeUpdatesSchema,
  type RuntimeAuthLastAccountsRecord,
  type RuntimeAuthLoginId,
  type RuntimeAuthRuntime,
  type RuntimeAuthStatusReport,
  type RuntimeUpdates,
} from "@botiverse/raft-shared";

import { z } from "zod";

import { getRedis, isRedisAvailable } from "../redis";

/**
 * task #17: the server side of web login / logout for a Computer's runtime
 * (docs/contracts/runtime-auth.md). A login is a short-lived record in Redis
 * (in-process without it): who started it, for which Computer and runtime.
 * It is never written to the database and expires with the login's TTL.
 * The latest auth status each Computer reported is kept the same way, and a
 * count of provider lists and connects per person and Computer (never what
 * they carried: a provider connect's API key is not kept anywhere).
 */

const SESSION_PREFIX = "slock:runtime-auth-login:v1";
const ACTIVE_PREFIX = "slock:runtime-auth-login-active:v1";
const STARTS_PREFIX = "slock:runtime-auth-login-starts:v1";
const STATUS_PREFIX = "slock:runtime-auth-status:v1";
/** Kept apart from the status, whose strict schema an older replica would refuse with the field in it. */
const UPGRADABLE_PREFIX = "slock:runtime-upgradable:v1";
/** Install on the web: kept apart from the status for the same reason. */
const INSTALLABLE_PREFIX = "slock:runtime-installable:v1";
/** Upgrade on the web: each upgradable runtime's update check, kept apart from the status for the same reason. */
const UPDATES_PREFIX = "slock:runtime-updates:v1";
/** Remembered last accounts on `logged_out`, kept apart from the status so older replicas' strict `logged_out` schema stays valid during rolling deploys. */
const LAST_ACCOUNTS_PREFIX = "slock:runtime-auth-last-accounts:v1";
/**
 * #proj-runtime:#155: each runtime's last definite auth status kind
 * (`logged_in` / `logged_out` / `unavailable`, ignoring `unknown` probe
 * failures/timeouts), kept apart from `STATUS_PREFIX` so rolling deploys stay
 * compatible with older replicas' strict status schema.
 */
const LAST_DEFINITE_STATUS_PREFIX = "slock:runtime-auth-last-definite:v1";
const PROVIDER_REQUESTS_PREFIX = "slock:runtime-auth-provider-requests:v1";
const CLAUDE_LIMIT_RESET_REQUESTS_PREFIX = "slock:claude-limit-reset-requests:v1";
/**
 * Claude limit-reset reads and redeems allowed per (person, Computer) in the
 * login window. Each one starts the person's own Claude Code on the Computer
 * for up to a minute or two; a few clicks and a retry or two fit well inside.
 */
export const CLAUDE_LIMIT_RESET_REQUEST_LIMIT = 10;
/** Provider list reads allowed per (person, Computer) in the login window: one per dialog open. */
export const RUNTIME_AUTH_PROVIDER_LIST_REQUEST_LIMIT = 30;
export const STATUS_TTL_SECONDS = 24 * 60 * 60;
/**
 * #proj-runtime:#126: throttle interval for refreshing the 24h TTL of
 * per-Computer runtime-auth / installable / upgradable / updates / last-accounts
 * keys while the Computer remains online (4x inside the 24h window).
 */
export const STATUS_TTL_KEEPALIVE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const LOGIN_TTL_SECONDS = Math.ceil(RUNTIME_AUTH_LOGIN_TTL_MS / 1000);
const STARTS_WINDOW_SECONDS = Math.ceil(RUNTIME_AUTH_LOGIN_START_WINDOW_MS / 1000);

export interface RuntimeAuthLoginSession {
  loginId: RuntimeAuthLoginId;
  serverId: string;
  machineId: string;
  runtime: RuntimeAuthRuntime;
  requesterUserId: string;
  startedAtMs: number;
  /** The Computer connection the login runs on; its disconnect ends only these. */
  connectionEpochId: string | null;
}

const sessionRecordSchema = z.strictObject({
  loginId: z.string(),
  serverId: z.string(),
  machineId: z.string(),
  runtime: z.enum(RUNTIME_AUTH_RUNTIMES),
  requesterUserId: z.string(),
  startedAtMs: z.number(),
  connectionEpochId: z.string().nullable(),
});

export interface RuntimeAuthStoreBackend {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<void>;
  /** Deletes the key only while it still holds this value (one atomic step). */
  delIfEquals(key: string, value: string): Promise<void>;
  /** Increments the counter, starting its TTL on the first increment; returns the new count. */
  incrementWindow(key: string, ttlSeconds: number): Promise<number>;
  /** Extends the TTL on existing keys without creating or resurrecting missing keys. */
  expireMany?(keys: readonly string[], ttlSeconds: number): Promise<void>;
}

type LocalEntry = { value: string; expiresAtMs: number };
const localEntries = new Map<string, LocalEntry>();

function localGet(key: string): string | null {
  const entry = localEntries.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= currentTimeMs()) {
    localEntries.delete(key);
    return null;
  }
  return entry.value;
}

const localBackend: RuntimeAuthStoreBackend = {
  async get(key) {
    return localGet(key);
  },
  async set(key, value, ttlSeconds) {
    localEntries.set(key, { value, expiresAtMs: currentTimeMs() + ttlSeconds * 1_000 });
  },
  async setIfAbsent(key, value, ttlSeconds) {
    if (localGet(key) !== null) return false;
    localEntries.set(key, { value, expiresAtMs: currentTimeMs() + ttlSeconds * 1_000 });
    return true;
  },
  async del(key) {
    localEntries.delete(key);
  },
  async delIfEquals(key, value) {
    if (localGet(key) === value) localEntries.delete(key);
  },
  async incrementWindow(key, ttlSeconds) {
    const current = localGet(key);
    const next = (current === null ? 0 : Number(current)) + 1;
    const expiresAtMs = current === null ? currentTimeMs() + ttlSeconds * 1_000 : localEntries.get(key)!.expiresAtMs;
    localEntries.set(key, { value: String(next), expiresAtMs });
    return next;
  },
  async expireMany(keys, ttlSeconds) {
    const expiresAtMs = currentTimeMs() + ttlSeconds * 1_000;
    for (const key of keys) {
      if (localGet(key) === null) continue;
      const entry = localEntries.get(key);
      if (entry) entry.expiresAtMs = expiresAtMs;
    }
  },
};

const INCREMENT_WINDOW_LUA = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
return count
`;

const DEL_IF_EQUALS_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
return 0
`;

const redisBackend: RuntimeAuthStoreBackend = {
  async get(key) {
    return getRedis().get(key);
  },
  async set(key, value, ttlSeconds) {
    await getRedis().set(key, value, "EX", ttlSeconds);
  },
  async setIfAbsent(key, value, ttlSeconds) {
    return (await getRedis().set(key, value, "EX", ttlSeconds, "NX")) === "OK";
  },
  async del(key) {
    await getRedis().del(key);
  },
  async delIfEquals(key, value) {
    await getRedis().eval(DEL_IF_EQUALS_LUA, 1, key, value);
  },
  async incrementWindow(key, ttlSeconds) {
    return Number(await getRedis().eval(INCREMENT_WINDOW_LUA, 1, key, String(ttlSeconds)));
  },
  async expireMany(keys, ttlSeconds) {
    if (keys.length === 0) return;
    const pipeline = getRedis().pipeline();
    for (const key of keys) pipeline.expire(key, ttlSeconds);
    const results = await pipeline.exec();
    if (!results) throw new Error("redis pipeline exec returned null");
    for (const [err] of results) {
      if (err) throw err;
    }
  },
};

const routingBackend: RuntimeAuthStoreBackend = {
  get: (key) => (isRedisAvailable() ? redisBackend : localBackend).get(key),
  set: (key, value, ttl) => (isRedisAvailable() ? redisBackend : localBackend).set(key, value, ttl),
  setIfAbsent: (key, value, ttl) => (isRedisAvailable() ? redisBackend : localBackend).setIfAbsent(key, value, ttl),
  del: (key) => (isRedisAvailable() ? redisBackend : localBackend).del(key),
  delIfEquals: (key, value) => (isRedisAvailable() ? redisBackend : localBackend).delIfEquals(key, value),
  incrementWindow: (key, ttl) => (isRedisAvailable() ? redisBackend : localBackend).incrementWindow(key, ttl),
  expireMany: (keys, ttl) => (isRedisAvailable() ? redisBackend : localBackend).expireMany!(keys, ttl),
};

export type RuntimeAuthStartOutcome =
  | { kind: "started"; session: RuntimeAuthLoginSession }
  | { kind: "rate_limited" }
  | { kind: "login_in_progress" };

export function mintRuntimeAuthLoginId(): RuntimeAuthLoginId {
  return asRuntimeAuthLoginId(`rtl_${randomBytes(24).toString("base64url")}`)!;
}

export class RuntimeAuthService {
  private readonly lastKeepaliveMs = new Map<string, number>();

  constructor(
    private readonly backend: RuntimeAuthStoreBackend = routingBackend,
    private readonly now: () => number = currentTimeMs,
  ) {}

  async recordStatus(machineId: string, report: RuntimeAuthStatusReport): Promise<void> {
    await this.backend.set(`${STATUS_PREFIX}:${machineId}`, JSON.stringify(report), STATUS_TTL_SECONDS);
    this.lastKeepaliveMs.set(machineId, this.now());
  }

  /**
   * #proj-runtime:#126: extend the 24h TTL on all per-Computer status/capability
   * keys while the Computer stays online, throttled to once every
   * `STATUS_TTL_KEEPALIVE_INTERVAL_MS` (6h). Offline Computers stop ticking and
   * still expire naturally after 24h.
   */
  async touchOnlineMachineStatus(machineId: string): Promise<boolean> {
    if (!this.backend.expireMany) return false;
    const now = this.now();
    const last = this.lastKeepaliveMs.get(machineId);
    if (last !== undefined && now - last < STATUS_TTL_KEEPALIVE_INTERVAL_MS) return false;
    await this.backend.expireMany(machineStatusKeys(machineId), STATUS_TTL_SECONDS);
    this.lastKeepaliveMs.set(machineId, now);
    return true;
  }

  /** Drop throttle state when a Computer disconnects so offline machines hold no map entries. */
  forgetMachineKeepalive(machineId: string): void {
    this.lastKeepaliveMs.delete(machineId);
  }

  clearKeepaliveStateForTests(): void {
    this.lastKeepaliveMs.clear();
  }

  /** Upgrade on the web: the runtimes whose own updater this Computer runs, from its last report that said. */
  async recordUpgradable(machineId: string, runtimes: readonly RuntimeAuthRuntime[]): Promise<void> {
    await this.backend.set(`${UPGRADABLE_PREFIX}:${machineId}`, JSON.stringify(runtimes), STATUS_TTL_SECONDS);
  }

  /** The runtimes `recordUpgradable` kept (unknown ones dropped); none when the Computer never said. */
  async getUpgradable(machineId: string): Promise<RuntimeAuthRuntime[]> {
    return this.readRuntimeList(`${UPGRADABLE_PREFIX}:${machineId}`);
  }

  /** Install on the web: the runtimes not on this Computer whose own installer it runs, from its last report that said. */
  async recordInstallable(machineId: string, runtimes: readonly RuntimeAuthRuntime[]): Promise<void> {
    await this.backend.set(`${INSTALLABLE_PREFIX}:${machineId}`, JSON.stringify(runtimes), STATUS_TTL_SECONDS);
  }

  /** The runtimes `recordInstallable` kept (unknown ones dropped); none when the Computer never said. */
  async getInstallable(machineId: string): Promise<RuntimeAuthRuntime[]> {
    return this.readRuntimeList(`${INSTALLABLE_PREFIX}:${machineId}`);
  }

  /** Upgrade on the web: each upgradable runtime's update check, from this Computer's last report that said. */
  async recordUpdates(machineId: string, updates: RuntimeUpdates): Promise<void> {
    await this.backend.set(`${UPDATES_PREFIX}:${machineId}`, JSON.stringify(updates), STATUS_TTL_SECONDS);
  }

  /** The checks `recordUpdates` kept (unknown runtimes dropped); none when the Computer never said or they no longer read. */
  async getUpdates(machineId: string): Promise<RuntimeUpdates> {
    const raw = await this.backend.get(`${UPDATES_PREFIX}:${machineId}`);
    if (!raw) return {};
    try {
      const parsed = runtimeUpdatesSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  }

  /** Remembered last accounts per runtime, keyed to the report's `collectedAt`. Deletes the key when empty. */
  async recordLastAccounts(machineId: string, record: RuntimeAuthLastAccountsRecord): Promise<void> {
    const key = `${LAST_ACCOUNTS_PREFIX}:${machineId}`;
    if (Object.keys(record.runtimes).length === 0) {
      await this.backend.del(key);
      return;
    }
    await this.backend.set(key, JSON.stringify(record), STATUS_TTL_SECONDS);
  }

  /** The remembered last accounts `recordLastAccounts` kept; null when absent or unreadable. */
  async getLastAccounts(machineId: string): Promise<RuntimeAuthLastAccountsRecord | null> {
    const raw = await this.backend.get(`${LAST_ACCOUNTS_PREFIX}:${machineId}`);
    if (!raw) return null;
    try {
      const parsed = runtimeAuthLastAccountsRecordSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private async readRuntimeList(key: string): Promise<RuntimeAuthRuntime[]> {
    const raw = await this.backend.get(key);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(isRuntimeAuthRuntime) : [];
    } catch {
      return [];
    }
  }

  async getStatus(machineId: string): Promise<RuntimeAuthStatusReport | null> {
    const raw = await this.backend.get(`${STATUS_PREFIX}:${machineId}`);
    if (!raw) return null;
    try {
      const parsed = runtimeAuthStatusReportSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /**
   * #proj-runtime:#155: update each runtime's last definite status kind
   * (`logged_in` / `logged_out` / `unavailable`) and return the runtimes whose
   * last definite status was `logged_out` and is now `logged_in`. `unknown`
   * probes are ignored so they neither count as `logged_out` on their own nor
   * erase an earlier `logged_out`.
   */
  async recordDefiniteStatusAndDetectSignInRecovery(
    machineId: string,
    report: RuntimeAuthStatusReport,
  ): Promise<RuntimeAuthRuntime[]> {
    const key = `${LAST_DEFINITE_STATUS_PREFIX}:${machineId}`;
    const current = await this.readDefiniteStatusKinds(key);
    const recovered: RuntimeAuthRuntime[] = [];
    let changed = false;
    for (const [runtime, status] of Object.entries(report.runtimes)) {
      if (!isRuntimeAuthRuntime(runtime) || !status) continue;
      if (status.kind === "unknown") continue;
      const previous = current[runtime];
      if (previous === "logged_out" && status.kind === "logged_in") {
        recovered.push(runtime);
      }
      if (previous !== status.kind) {
        current[runtime] = status.kind;
        changed = true;
      }
    }
    if (changed) {
      await this.backend.set(key, JSON.stringify(current), STATUS_TTL_SECONDS);
    }
    return recovered;
  }

  private async readDefiniteStatusKinds(key: string): Promise<Partial<Record<RuntimeAuthRuntime, "logged_in" | "logged_out" | "unavailable">>> {
    const raw = await this.backend.get(key);
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Partial<Record<RuntimeAuthRuntime, "logged_in" | "logged_out" | "unavailable">> = {};
      for (const [runtime, kind] of Object.entries(parsed as Record<string, unknown>)) {
        if (!isRuntimeAuthRuntime(runtime)) continue;
        if (kind === "logged_in" || kind === "logged_out" || kind === "unavailable") {
          out[runtime] = kind;
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  /**
   * Reserves a login: within the start rate limit for this person and
   * Computer, and only when no other login for this runtime is running there.
   */
  async startLogin(input: { serverId: string; machineId: string; runtime: RuntimeAuthRuntime; userId: string; connectionEpochId?: string | null }): Promise<RuntimeAuthStartOutcome> {
    const starts = await this.backend.incrementWindow(`${STARTS_PREFIX}:${input.userId}:${input.machineId}`, STARTS_WINDOW_SECONDS);
    if (starts > RUNTIME_AUTH_LOGIN_START_LIMIT) return { kind: "rate_limited" };
    const loginId = mintRuntimeAuthLoginId();
    const reserved = await this.backend.setIfAbsent(activeKey(input.machineId, input.runtime), loginId, LOGIN_TTL_SECONDS);
    if (!reserved) return { kind: "login_in_progress" };
    const session: RuntimeAuthLoginSession = {
      loginId,
      serverId: input.serverId,
      machineId: input.machineId,
      runtime: input.runtime,
      requesterUserId: input.userId,
      startedAtMs: this.now(),
      connectionEpochId: input.connectionEpochId ?? null,
    };
    try {
      await this.backend.set(`${SESSION_PREFIX}:${loginId}`, JSON.stringify(session), LOGIN_TTL_SECONDS);
    } catch (error) {
      // Without its record the login can never be ended: free the runtime now, not after the TTL.
      await this.backend.delIfEquals(activeKey(input.machineId, input.runtime), loginId).catch(() => undefined);
      throw error;
    }
    return { kind: "started", session };
  }

  /**
   * Counts one provider list or connect by this person on this Computer (each
   * starts the runtime's own process there); false once over its limit in
   * the login window. Connects have the login start limit; lists, read each
   * time the dialog opens, a higher one, counted apart. A sign-out (`logout`,
   * Tenny's 1.28.0 review: since it can answer at once and leave the wait
   * running, nothing else bounds it) has the login start limit too, and so
   * has an upgrade (`upgrade`: it runs the runtime's own updater there) and
   * an install (`install`: its own installer). An install's plan, read each
   * time Install is pressed and running nothing, has the list limit, counted apart,
   * and so has a migration preflight (`migration_preflight`, #proj-raft-computer:#135:
   * one read-only status query on the target Computer per migration start).
   */
  async allowProviderRequest(kind: "list" | "connect" | "logout" | "upgrade" | "install" | "install_plan" | "migration_preflight", userId: string, machineId: string): Promise<boolean> {
    const count = await this.backend.incrementWindow(`${PROVIDER_REQUESTS_PREFIX}:${kind}:${userId}:${machineId}`, STARTS_WINDOW_SECONDS);
    return count <= (kind === "list" || kind === "install_plan" || kind === "migration_preflight" ? RUNTIME_AUTH_PROVIDER_LIST_REQUEST_LIMIT : RUNTIME_AUTH_LOGIN_START_LIMIT);
  }

  /** Counts one Claude limit-reset read or redeem; false once the person is over the limit on this Computer. */
  /**
   * Per person and Computer. Claude's reads and redeems each start Claude Code;
   * a Codex redeem (`codex_redeem`) is bounded the same way, now that a request
   * can answer at once and leave the wait running (machineOperations.ts).
   */
  async allowClaudeLimitResetRequest(kind: "read" | "redeem" | "codex_redeem", userId: string, machineId: string): Promise<boolean> {
    const count = await this.backend.incrementWindow(`${CLAUDE_LIMIT_RESET_REQUESTS_PREFIX}:${kind}:${userId}:${machineId}`, STARTS_WINDOW_SECONDS);
    return count <= CLAUDE_LIMIT_RESET_REQUEST_LIMIT;
  }

  async getSession(loginId: RuntimeAuthLoginId): Promise<RuntimeAuthLoginSession | null> {
    const raw = await this.backend.get(`${SESSION_PREFIX}:${loginId}`);
    if (!raw) return null;
    try {
      const parsed = sessionRecordSchema.safeParse(JSON.parse(raw));
      return parsed.success && parsed.data.loginId === loginId ? { ...parsed.data, loginId } : null;
    } catch {
      return null;
    }
  }

  /**
   * The login, only for the person who started it and for the Computer and
   * runtime named in the request. Anything else is null, so callers answer
   * 404 and never reveal that someone else's login exists.
   */
  async getSessionForRequester(input: { loginId: string; machineId: string; runtime: string; userId: string }): Promise<RuntimeAuthLoginSession | null> {
    const loginId = asRuntimeAuthLoginId(input.loginId);
    if (!loginId) return null;
    const session = await this.getSession(loginId);
    if (!session) return null;
    if (session.requesterUserId !== input.userId || session.machineId !== input.machineId || session.runtime !== input.runtime) return null;
    return session;
  }

  /** The login running for this runtime on this Computer, if any. */
  async getActiveSession(machineId: string, runtime: RuntimeAuthRuntime): Promise<RuntimeAuthLoginSession | null> {
    const raw = await this.backend.get(activeKey(machineId, runtime));
    const loginId = raw ? asRuntimeAuthLoginId(raw) : null;
    return loginId ? this.getSession(loginId) : null;
  }

  /** Ends a login: drops its record and releases the runtime for the next one. */
  async endLogin(session: RuntimeAuthLoginSession): Promise<void> {
    await this.backend.del(`${SESSION_PREFIX}:${session.loginId}`);
    // Atomic: a newer login that took the lock meanwhile keeps it.
    await this.backend.delIfEquals(activeKey(session.machineId, session.runtime), session.loginId);
  }
}

function activeKey(machineId: string, runtime: RuntimeAuthRuntime): string {
  return `${ACTIVE_PREFIX}:${machineId}:${runtime}`;
}

function machineStatusKeys(machineId: string): readonly string[] {
  return [
    `${STATUS_PREFIX}:${machineId}`,
    `${UPGRADABLE_PREFIX}:${machineId}`,
    `${INSTALLABLE_PREFIX}:${machineId}`,
    `${UPDATES_PREFIX}:${machineId}`,
    `${LAST_ACCOUNTS_PREFIX}:${machineId}`,
    `${LAST_DEFINITE_STATUS_PREFIX}:${machineId}`,
  ];
}

export const runtimeAuthService = new RuntimeAuthService();

export function __clearRuntimeAuthLocalStoreForTests(): void {
  localEntries.clear();
  runtimeAuthService.clearKeepaliveStateForTests();
}

/** Every key and value in the in-process store, for tests that prove what it never holds. */
export function __runtimeAuthLocalStoreEntriesForTests(): string[] {
  return [...localEntries].map(([key, entry]) => `${key}=${entry.value}`);
}
