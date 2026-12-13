/**
 * The Feishu bridge's member sync and chat check (design "飞书 bridge MVP"
 * 4.4, 6.2; F4b; peng and Tenny, #botiverse-raft-IM-bridge:#72).
 *
 * Sync one pair: read the group (`GET chats/:id`), then its members
 * (`GET chats/:id/members`, open_id, at most 5 pages of 100), outside any
 * transaction; then, in one transaction holding the registration and install
 * FOR SHARE and the binding FOR UPDATE (disconnect's and unpair's order),
 * recheck the pair (the same binding, still active, both epochs as before the
 * requests, the launch switch on) and write:
 * - a group Feishu confirms external (`external: true`, or its refusal
 *   232033): the pair is paused `provider_conversation_external` (epoch + 1)
 *   with one notice, and no member is listed;
 * - its privacy: matching the pair's class, `privacy_fresh_until` is the read
 *   time + 10 minutes; not matching, it is cut to now (channel conversion
 *   then refuses) and the class is left;
 * - this tenant's members: their external actors (name; a person) and this
 *   pair's addressability rows, active for 30 minutes;
 * - only from a complete list (no next page within the limits, every page
 *   answered): the pair's members not in it are `removed`. A partial list only
 *   refreshes the members it shows. Departure is per group: another group's
 *   rows of the same person are untouched.
 *
 * At most once per pair and generation in 30 minutes across replicas: a Redis
 * claim taken before any request (feishuBridgeSyncClaims.ts); an empty or
 * truncated list, or a failure, uses up the window too, while a call that
 * finds another group read out gives its window back unused. The daily check
 * reads the group of every active pair whose last successful read in this
 * generation is over a day old (a Redis marker), so a pair without traffic is
 * checked too; a failing read is retried at most every 30 minutes.
 *
 * Budget per pair generation and hour, whatever the number of replicas
 * (peng #72 13670942): 2 syncs (1 group read + up to 5 member pages each)
 * and 2 failing group checks: at most 14 business GETs, plus tenant tokens
 * (cached per process). No business GET is ever repeated: a token Feishu
 * refuses is dropped for the next window. Each sync or check runs under one
 * overall deadline, pages included.
 *
 * F6b's preflight (checkPendingPair) reads a pair still waiting for its first
 * enable through the same group verdict and `chat-read` lock, asked by an
 * owner or admin only: the sync and daily check above keep choosing active
 * pairs. Such a pair is never paused here: a group found external keeps its
 * pending reason (peng, Tenny #74), so it can only become active through
 * enable, never through resume.
 *
 * A member list Feishu refuses for a missing scope (99991672: the app has none of
 * `im:chat:readonly`, `im:chat`, `im:chat.members:read`) is remembered per
 * connection (membersScopeMissing), so the connection's card can say so
 * (#botiverse-raft-IM-bridge:#82): until a list is read again, nobody in the
 * group can be named or @-ed from Raft.
 *
 * Nothing runs while `feishu_bridge_v0` is off for the pair's server. Log
 * lines carry a reason code, Feishu's numeric code and row ids only: no name,
 * open_id or chat_id.
 */
import { randomUUID } from "node:crypto";

import { and, eq, gt, inArray, notInArray, sql } from "drizzle-orm";

import type { Database, DatabaseTransaction } from "../db/index";
import {
  externalActorProjections,
  externalAddressabilityProjections,
  externalAppInstalls,
  externalAppRegistrations,
  externalChannelBindings,
  messages,
} from "../db/schema";
import { feishuUnverifiedPairs } from "../metrics";
import { evaluateFeatureFlag, FEISHU_BRIDGE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { commitFeishuLifecycleNotice, FEISHU_BINDING_PENDING_REASON, feishuPairStateNoticeFlags } from "./feishuBridgeControlPlane";
import { FEISHU_CHAT_EXTERNAL_NOTICE } from "./feishuBridgeInboundWorker";
import {
  FEISHU_CHAT_EXTERNAL_CODE,
  FEISHU_SCOPE_MISSING_CODES,
  type FeishuApiResult,
  type FeishuChatDetail,
  type FeishuChatMemberList,
  type FeishuOpenApi,
} from "./feishuBridgeOpenApi";
import { feishuPairGenerationKey, type FeishuSyncClaims } from "./feishuBridgeSyncClaims";
import type { FeishuTenantTokenCache } from "./feishuBridgeTenantToken";

export const FEISHU_MEMBER_SYNC_WINDOW_SECONDS = 30 * 60;
export const FEISHU_CHAT_CHECK_SECONDS = 24 * 60 * 60;
/** A failing daily check is retried no sooner than this, across replicas (peng #72 13670942). */
export const FEISHU_CHAT_CHECK_RETRY_SECONDS = 30 * 60;
/** One sync's or check's requests together (pages included) end by this (maintenance; the hand-off passes its own). */
export const FEISHU_MEMBER_SYNC_DEADLINE_MS = 30_000;
/** The per-pair lock around one group read and its write: longer than any read's deadline. */
const CHAT_READ_LOCK_SECONDS = 45;
/**
 * Addressability rows a sync writes are active this long (design 6.2): the 30-minute window plus a margin. The next
 * sync can only start once the window it took (before its requests) has passed, at the next maintenance pass (every
 * minute) and after its own requests (up to 30 s): rows that lived exactly one window left the group with nobody to
 * @ for up to a minute and a half every half hour (#botiverse-raft-IM-bridge:#82).
 */
const ADDRESSABILITY_TTL_MS = FEISHU_MEMBER_SYNC_WINDOW_SECONDS * 1000 + 5 * 60_000;
/** A verified privacy class stands this long after the read (as Slack's). */
const PRIVACY_FRESH_MS = 10 * 60_000;
const DISPLAY_NAME_MAX_CHARS = 256;
/** The name of a member Feishu lists without one (design 6.2). */
const FEISHU_UNKNOWN_MEMBER_NAME = "飞书用户";
/** Members written per statement (one member page). */
const WRITE_BATCH = 100;
/**
 * How long a member list refused for a missing scope is remembered: a few sync windows, so the note stands between
 * two refused syncs and goes away on its own once no pair asks any more.
 */
const MEMBERS_SCOPE_MISSING_SECONDS = 4 * FEISHU_MEMBER_SYNC_WINDOW_SECONDS;

/** The marker of a connection whose member list Feishu last refused for a missing scope (one app: every pair's). */
function membersScopeMissingKey(connection: { registrationId: string; installId: string; connectionEpoch: number }): string {
  return `feishu-bridge:members-scope-missing:${connection.registrationId}:${connection.installId}:${connection.connectionEpoch}`;
}

/** ` code=<n>` of a failed Feishu answer, for a log line (a number only, never the message). */
function codeSuffix(result: FeishuApiResult<unknown> | null): string {
  return result && !result.ok && result.code !== null ? ` code=${result.code}` : "";
}

type Notice = typeof messages.$inferSelect;

export type FeishuMemberSyncOutcome =
  | "synced"
  | "synced_partial"
  | "paused_external"
  | "held"
  | "claims_unavailable"
  | "not_active"
  | "launch_disabled"
  | "token_unavailable"
  | "chat_unverified"
  | "members_unavailable"
  | "pair_changed";

export interface FeishuMemberSyncDependencies {
  db: Database;
  api: FeishuOpenApi;
  tokens: FeishuTenantTokenCache;
  claims: FeishuSyncClaims;
  now?(): Date;
  log?(line: string): void;
  onNotices?(notices: readonly Notice[]): Promise<void> | void;
}

interface PairRead {
  bindingId: string;
  registrationId: string;
  installId: string;
  serverId: string;
  chatId: string;
  channelId: string;
  tenantKey: string;
  bindingEpoch: number;
  connectionEpoch: number;
  privacyClass: "public" | "private";
}

/**
 * A pending pair's preflight (F6b): `passed` (checked, nothing written), `enabled` (checked and the
 * caller's write committed under the pair's row lock), or why it stays pending.
 */
export type FeishuPendingPairCheck =
  | { kind: "passed"; chat: FeishuChatDetail }
  | { kind: "enabled" }
  | { kind: "external" }
  | { kind: "bot_not_in_chat" }
  /** Not known: the group or membership read failed, timed out, was rate limited, or said nothing clear. */
  | { kind: "unverified" }
  /** Another read of this pair is running (the `chat-read` lock). */
  | { kind: "busy" }
  /** Not the pending pair asked about any more (unpaired, enabled, an epoch moved, disconnected). */
  | { kind: "pair_changed" }
  | { kind: "launch_disabled" }
  | { kind: "token_unavailable" };

/**
 * The caller's part of a pair's first enable, in the pair's transaction once every check passed.
 * `before` runs first, before the pair's rows are locked (to lock what the caller's other writes lock
 * first: the person's membership row, as changeBinding does); `write` runs with the binding row locked
 * FOR UPDATE. Either answering false refuses: nothing is written (the pair reads as changed).
 */
export interface FeishuPendingPairWrite {
  before(tx: DatabaseTransaction, pair: { channelId: string }): Promise<boolean>;
  write(tx: DatabaseTransaction, binding: typeof externalChannelBindings.$inferSelect, chat: FeishuChatDetail): Promise<boolean>;
}

/** Feishu's own word on the group: external, internal (with its privacy), or not verified. */
type ChatVerdict =
  | { kind: "external" }
  | { kind: "internal"; chat: FeishuChatDetail }
  | { kind: "unverified"; reason: string };

function chatVerdict(result: FeishuApiResult<FeishuChatDetail>): ChatVerdict {
  if (!result.ok) {
    return result.kind === "refused" && result.code === FEISHU_CHAT_EXTERNAL_CODE
      ? { kind: "external" }
      : { kind: "unverified", reason: `chat_${result.kind}` };
  }
  if (!result.value.externalKnown) return { kind: "unverified", reason: "chat_external_unstated" };
  return result.value.external ? { kind: "external" } : { kind: "internal", chat: result.value };
}

/** The switch went off between the pair's first check and a later request: nothing more is sent. */
class LaunchSwitchedOff extends Error {}

async function switchedOffAsOutcome<T>(run: () => Promise<T>): Promise<T | "launch_disabled"> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof LaunchSwitchedOff) return "launch_disabled";
    throw error;
  }
}

/** The binding states a mode reads: active pairs (sync, checks), or pairs waiting for their first enable (F6b). */
function bindingStateIs(mode: "active" | "pending") {
  return mode === "active"
    ? [eq(externalChannelBindings.state, "active")]
    : [eq(externalChannelBindings.state, "paused"), eq(externalChannelBindings.stateReason, FEISHU_BINDING_PENDING_REASON)];
}

function storedName(name: string | null): string | null {
  const trimmed = (name ?? "").trim();
  return trimmed ? Array.from(trimmed).slice(0, DISPLAY_NAME_MAX_CHARS).join("") : null;
}

export function createFeishuMemberSync(dependencies: FeishuMemberSyncDependencies) {
  const { db, api, tokens, claims } = dependencies;
  const now = () => dependencies.now?.() ?? new Date();
  const log = (reason: string, pair: { registrationId: string; bindingId: string }) => dependencies.log?.(
    `[feishu-bridge] member_sync ${reason} registration=${pair.registrationId} binding=${pair.bindingId}`,
  );

  /**
   * The pair as it is now (no lock): an active Feishu binding of an active registration and install;
   * `pending`: one waiting for its first enable instead (F6b preflight only).
   */
  const readPair = async (bindingId: string, mode: "active" | "pending" = "active"): Promise<PairRead | null> => {
    const [row] = await db.select({
      bindingId: externalChannelBindings.id,
      registrationId: externalChannelBindings.registrationId,
      installId: externalChannelBindings.installId,
      serverId: externalChannelBindings.serverId,
      chatId: externalChannelBindings.providerConversationId,
      channelId: externalChannelBindings.channelId,
      tenantKey: externalAppInstalls.providerAuthorityId,
      bindingEpoch: externalChannelBindings.bindingEpoch,
      connectionEpoch: externalChannelBindings.connectionEpoch,
      privacyClass: externalChannelBindings.privacyClass,
    }).from(externalChannelBindings)
      .innerJoin(externalAppInstalls, eq(externalAppInstalls.id, externalChannelBindings.installId))
      .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
      .where(and(
        eq(externalChannelBindings.id, bindingId),
        ...bindingStateIs(mode),
        eq(externalChannelBindings.providerConversationKind, "feishu_group"),
        eq(externalAppRegistrations.provider, "feishu"),
        eq(externalAppRegistrations.state, "active"),
        eq(externalAppInstalls.state, "active"),
        eq(externalAppInstalls.connectionEpoch, externalChannelBindings.connectionEpoch),
      )).limit(1);
    return row ?? null;
  };

  const launchEnabled = async (serverId: string) =>
    (await evaluateFeatureFlag({ key: FEISHU_BRIDGE_FEATURE_FLAG_KEY, serverId }, db)).enabled;

  /**
   * One business GET with a token. Never repeated (the budget): a refused token is dropped for the next
   * window. The switch is asked again right before the request (a token can come back late, after it was
   * turned off; peng #72): off, nothing is sent (LaunchSwitchedOff).
   */
  const withToken = async <T>(pair: PairRead, call: (token: string) => Promise<FeishuApiResult<T>>): Promise<FeishuApiResult<T> | null> => {
    const token = await tokens.acquire(pair.registrationId);
    if (token.kind !== "token") return null;
    if (!(await launchEnabled(pair.serverId))) throw new LaunchSwitchedOff();
    const result = await call(token.token);
    if (!result.ok && result.kind === "token_invalid") tokens.invalidate(pair.registrationId);
    return result;
  };

  /**
   * The pair's rows, locked in disconnect's and unpair's order, if still the pair the requests were made
   * for: the same binding, active, both epochs unchanged, registration and install active, switch on.
   */
  const lockSamePair = async (tx: DatabaseTransaction, pair: PairRead, mode: "active" | "pending" = "active") => {
    const [registration] = await tx.select({ id: externalAppRegistrations.id }).from(externalAppRegistrations).where(and(
      eq(externalAppRegistrations.id, pair.registrationId),
      eq(externalAppRegistrations.provider, "feishu"),
      eq(externalAppRegistrations.state, "active"),
    )).for("share").limit(1);
    if (!registration) return null;
    const [install] = await tx.select({ id: externalAppInstalls.id }).from(externalAppInstalls).where(and(
      eq(externalAppInstalls.id, pair.installId),
      eq(externalAppInstalls.state, "active"),
      eq(externalAppInstalls.connectionEpoch, pair.connectionEpoch),
    )).for("share").limit(1);
    if (!install) return null;
    const [binding] = await tx.select().from(externalChannelBindings).where(and(
      eq(externalChannelBindings.id, pair.bindingId),
      ...bindingStateIs(mode),
      eq(externalChannelBindings.bindingEpoch, pair.bindingEpoch),
      eq(externalChannelBindings.connectionEpoch, pair.connectionEpoch),
      eq(externalChannelBindings.providerConversationId, pair.chatId),
    )).for("update").limit(1);
    if (!binding) return null;
    if (!(await evaluateFeatureFlag({ key: FEISHU_BRIDGE_FEATURE_FLAG_KEY, serverId: pair.serverId }, tx)).enabled) return null;
    return binding;
  };

  /** A group Feishu confirms external: the pair paused once, with its notice (design 4.4). */
  /**
   * `deadline`: the read the pause rests on. Checked again under the binding's row lock: a read whose deadline
   * passed while its transaction waited pauses nothing (a newer read may have spoken since; peng #72).
   */
  const pauseExternal = async (pair: PairRead, deadline: AbortSignal): Promise<"paused_external" | "pair_changed" | "chat_read_stale"> => {
    const flags = await feishuPairStateNoticeFlags(pair.serverId);
    const at = now();
    const notice = await db.transaction(async (tx) => {
      const binding = await lockSamePair(tx, pair);
      if (!binding) return "pair_changed" as const;
      // The pair is the same but the read is too old to act on (peng #17813): its own reason, not `pair_changed`.
      if (deadline.aborted) return "chat_read_stale" as const;
      const nextEpoch = binding.bindingEpoch + 1;
      await tx.update(externalChannelBindings).set({
        state: "paused",
        stateReason: "provider_conversation_external",
        bindingEpoch: nextEpoch,
        updatedAt: at,
      }).where(eq(externalChannelBindings.id, binding.id));
      return commitFeishuLifecycleNotice(tx, {
        channelId: binding.channelId,
        text: FEISHU_CHAT_EXTERNAL_NOTICE,
        ...flags,
        randomId: `feishu-pairing:${binding.id}:${nextEpoch}`,
      });
    });
    if (notice === "pair_changed" || notice === "chat_read_stale") {
      log(notice, pair);
      return notice;
    }
    log("paused_external", pair);
    if (dependencies.onNotices) {
      try {
        await dependencies.onNotices([notice]);
      } catch {
        log("notice_broadcast_failed", pair);
      }
    }
    return "paused_external";
  };

  /** The verified privacy (in the pair's transaction): matching, fresh for 10 minutes; not matching, stale now. */
  const recordPrivacy = async (tx: DatabaseTransaction, pair: PairRead, chat: FeishuChatDetail, readAt: Date) => {
    await tx.update(externalChannelBindings).set({
      privacyFreshUntil: chat.chatType === pair.privacyClass ? new Date(readAt.getTime() + PRIVACY_FRESH_MS) : now(),
    }).where(eq(externalChannelBindings.id, pair.bindingId));
  };

  const markChecked = async (pair: PairRead) => {
    await claims.mark(feishuPairGenerationKey("chat-checked", pair), FEISHU_CHAT_CHECK_SECONDS);
  };

  /**
   * Read the group and record what Feishu said, before and whatever happens to any member request (peng #72
   * c43fc757): external pauses the pair; internal records the privacy verdict in its own transaction. The caller
   * holds the pair's `chat-read` lock (`inWindowWithChatRead`), so an earlier read never writes over a later one;
   * a read whose deadline has passed writes nothing.
   */
  const readGroup = async (pair: PairRead, deadline: AbortSignal): Promise<ChatVerdict | { kind: "paused" | "pair_changed" | "token_unavailable" }> => {
    const readAt = now();
    const chatResult = await withToken(pair, (token) => api.getChat(token, pair.chatId, deadline));
    if (!chatResult) {
      log("token_unavailable", pair);
      return { kind: "token_unavailable" };
    }
    const verdict = chatVerdict(chatResult);
    if (verdict.kind === "external") {
      const paused = await pauseExternal(pair, deadline);
      return paused === "chat_read_stale" ? { kind: "unverified", reason: paused } : { kind: paused === "paused_external" ? "paused" : "pair_changed" };
    }
    if (verdict.kind === "unverified") {
      log(`${verdict.reason}${codeSuffix(chatResult)}`, pair);
      return verdict;
    }
    if (deadline.aborted) return { kind: "unverified", reason: "chat_deadline" };
    if (!(await launchEnabled(pair.serverId))) throw new LaunchSwitchedOff();
    const written = await db.transaction(async (tx) => {
      if (!(await lockSamePair(tx, pair))) return "pair_changed" as const;
      // Rechecked under the binding's row lock (peng #72 d87a908d): a read whose deadline passed while this
      // transaction waited is stale. It writes no privacy and no checked-mark; a newer read may have spoken.
      if (deadline.aborted) return "stale" as const;
      await recordPrivacy(tx, pair, verdict.chat, readAt);
      return "written" as const;
    });
    if (written === "stale") {
      log("chat_read_stale", pair);
      return { kind: "unverified", reason: "chat_read_stale" };
    }
    if (written !== "written") return { kind: "pair_changed" };
    await markChecked(pair);
    return verdict;
  };

  /**
   * Take the caller's window (`windowKey`: the 30-minute member window, or the daily check's retry window), then
   * the pair's `chat-read` lock, then run the group read. The lock makes one group read at a time per pair
   * generation across replicas (held from before the read to after its write, longer than the read's deadline).
   * A window already taken is the usual case and costs one Redis request; a read already out gives the window
   * back, so the next call can still sync (Tenny #72 de52675d, #73). Once Feishu is asked, the window is spent,
   * whatever comes back. Both keys are given back only by their holder's token: a holder stalled past the
   * lock's expiry cannot delete another replica's.
   */
  const inWindowWithChatRead = async <T>(pair: PairRead, windowKey: string, windowSeconds: number, run: () => Promise<T>): Promise<T | "held" | "claims_unavailable"> => {
    const window = await claims.lock(windowKey, windowSeconds);
    if (window.kind !== "locked") {
      if (window.kind === "unavailable") log("claims_unavailable", pair);
      return window.kind === "held" ? "held" : "claims_unavailable";
    }
    const readKey = feishuPairGenerationKey("chat-read", pair);
    const read = await claims.lock(readKey, CHAT_READ_LOCK_SECONDS);
    if (read.kind !== "locked") {
      await claims.unlock(windowKey, window.token);
      if (read.kind === "unavailable") log("claims_unavailable", pair);
      return read.kind === "held" ? "held" : "claims_unavailable";
    }
    try {
      return await run();
    } finally {
      await claims.unlock(readKey, read.token);
    }
  };

  /**
   * F6b preflight of one pair waiting for its first enable, asked by an owner or admin: Feishu's group
   * verdict (as readGroup, under the same `chat-read` lock), then whether the bot is in the group
   * (`members/is_in_chat`: a group's details can be readable from outside it). Every request is outside
   * a transaction; `write`, when given, runs in one transaction that locks the pair again in disconnect's
   * order, rechecks it (still pending, both epochs, registration and install active, switch on) and that
   * the deadline has not passed, so a stale check writes nothing (Tenny #74). External keeps the pair
   * pending: nothing is written.
   */
  const checkPendingPairOnce = async (
    input: { bindingId: string; expectedBindingEpoch: number; serverId: string },
    deadline: AbortSignal,
    write?: FeishuPendingPairWrite,
  ): Promise<FeishuPendingPairCheck> => {
    const pair = await readPair(input.bindingId, "pending");
    if (!pair || pair.serverId !== input.serverId || pair.bindingEpoch !== input.expectedBindingEpoch) return { kind: "pair_changed" };
    if (!(await launchEnabled(pair.serverId))) return { kind: "launch_disabled" };
    const lockKey = feishuPairGenerationKey("chat-read", pair);
    const lock = await claims.lock(lockKey, CHAT_READ_LOCK_SECONDS);
    if (lock.kind === "held") return { kind: "busy" };
    if (lock.kind !== "locked") return { kind: "unverified" };
    try {
      const chatResult = await withToken(pair, (token) => api.getChat(token, pair.chatId, deadline));
      if (!chatResult) return { kind: "token_unavailable" };
      const verdict = chatVerdict(chatResult);
      if (verdict.kind === "external") {
        log("preflight_external", pair);
        return { kind: "external" };
      }
      if (verdict.kind === "unverified") {
        log(`preflight_${verdict.reason}`, pair);
        return { kind: "unverified" };
      }
      const member = await withToken(pair, (token) => api.isBotInChat(token, pair.chatId, deadline));
      if (!member) return { kind: "token_unavailable" };
      if (!member.ok) {
        log(`preflight_membership_${member.kind}`, pair);
        return { kind: "unverified" };
      }
      if (!member.value) return { kind: "bot_not_in_chat" };
      if (deadline.aborted) return { kind: "unverified" };
      if (!write) return { kind: "passed", chat: verdict.chat };
      const written = await db.transaction(async (tx) => {
        if (!(await write.before(tx, { channelId: pair.channelId }))) return "pair_changed" as const;
        const binding = await lockSamePair(tx, pair, "pending");
        if (!binding) return "pair_changed" as const;
        // Rechecked under the binding's row lock: a check that went stale while it waited writes nothing.
        if (deadline.aborted) return "stale" as const;
        return (await write.write(tx, binding, verdict.chat)) ? "written" as const : "pair_changed" as const;
      });
      if (written === "stale") {
        log("preflight_stale", pair);
        return { kind: "unverified" };
      }
      return written === "written" ? { kind: "enabled" } : { kind: "pair_changed" };
    } finally {
      await claims.unlock(lockKey, lock.token);
    }
  };

  /** Sync one pair (see the header). `held`: another replica (or an earlier attempt) has this window. */
  const syncPair = (bindingId: string, options: { deadlineMs?: number; signal?: AbortSignal } = {}): Promise<FeishuMemberSyncOutcome> =>
    switchedOffAsOutcome(() => syncPairOnce(bindingId, options));
  const syncPairOnce = async (bindingId: string, options: { deadlineMs?: number; signal?: AbortSignal } = {}): Promise<FeishuMemberSyncOutcome> => {
    const timeout = AbortSignal.timeout(options.deadlineMs ?? FEISHU_MEMBER_SYNC_DEADLINE_MS);
    const deadline = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const pair = await readPair(bindingId);
    if (!pair) return "not_active";
    if (!(await launchEnabled(pair.serverId))) return "launch_disabled";
    const group = await inWindowWithChatRead(pair, feishuPairGenerationKey("member-sync", pair), FEISHU_MEMBER_SYNC_WINDOW_SECONDS,
      () => readGroup(pair, deadline));
    if (typeof group === "string") return group;
    switch (group.kind) {
      case "paused":
        return "paused_external";
      case "pair_changed":
        log("pair_changed", pair);
        return "pair_changed";
      case "token_unavailable":
        return "token_unavailable";
      case "unverified":
        return "chat_unverified";
      case "external":
        return "paused_external";
    }
    const listed = await withToken(pair, (token) => api.listChatMembers(token, pair.chatId, deadline, () => launchEnabled(pair.serverId)));
    if (listed && !listed.ok && listed.kind === "refused" && listed.code === FEISHU_CHAT_EXTERNAL_CODE) {
      // The member list said the group is external (232033, any page): that answer, not a partial list.
      const paused = await pauseExternal(pair, deadline);
      return paused === "chat_read_stale" ? "chat_unverified" : paused;
    }
    if (!listed || !listed.ok) {
      // Why, by kind and Feishu's code (#82: a refused list left the group with nobody to @, silently).
      log(`members_unavailable kind=${listed ? listed.kind : "token_unavailable"}${codeSuffix(listed)}`, pair);
      if (listed?.kind === "refused" && listed.code !== null && FEISHU_SCOPE_MISSING_CODES.has(listed.code)) {
        await claims.mark(membersScopeMissingKey(pair), MEMBERS_SCOPE_MISSING_SECONDS);
      }
      return "members_unavailable";
    }
    const written = await writeMembers(pair, listed.value);
    if (!written) {
      log("pair_changed", pair);
      return "pair_changed";
    }
    await claims.clear(membersScopeMissingKey(pair));
    if (!listed.value.complete) log("synced_partial", pair);
    return listed.value.complete ? "synced" : "synced_partial";
  };

  /** The sync's member transaction: the pair rechecked, members, absentees (only from a complete list). */
  const writeMembers = async (pair: PairRead, list: FeishuChatMemberList): Promise<boolean> => {
    const at = now();
    return db.transaction(async (tx) => {
      const binding = await lockSamePair(tx, pair);
      if (!binding) return false;
      // In one stable order (open_id): two groups sharing members lock their shared actor rows the same way
      // round, never in a cycle (peng #72 3ab6bce8).
      // Deduplicated (an open_id listed twice is written once, its first listing) and sorted before batching, so
      // the batches together lock in one order too.
      const byOpenId = new Map<string, (typeof list.members)[number]>();
      for (const member of list.members) {
        if (member.tenantKey === pair.tenantKey && !byOpenId.has(member.openId)) byOpenId.set(member.openId, member);
      }
      const members = [...byOpenId.values()].sort((a, b) => Buffer.compare(Buffer.from(a.openId), Buffer.from(b.openId)));
      // In batches (Tenny #72 a2b03e9f): a 500-member list is a few dozen statements under the binding's lock,
      // not one round of statements per member.
      const seen = new Set<string>();
      for (let start = 0; start < members.length; start += WRITE_BATCH) {
        const batch = members.slice(start, start + WRITE_BATCH);
        const projectionIds = await upsertMembers(tx, pair, batch.map((member) => ({ openId: member.openId, name: storedName(member.name) })), at);
        for (const id of projectionIds) seen.add(id);
        await observeMany(tx, pair, projectionIds, "active", at);
      }
      if (list.complete) {
        // Only this pair's own rows of this registration's members (peng #73): a historical row that names this
        // binding but another registration, install or tenant, or another registration's member, stays as it is.
        const absent = await tx.select({ projectionId: externalAddressabilityProjections.projectionId })
          .from(externalAddressabilityProjections)
          .innerJoin(externalActorProjections, eq(externalActorProjections.id, externalAddressabilityProjections.projectionId))
          .where(and(
            ownedBy(externalAddressabilityProjections, pair),
            ownedBy(externalActorProjections, pair),
            eq(externalAddressabilityProjections.bindingId, pair.bindingId),
            eq(externalAddressabilityProjections.bindingEpoch, pair.bindingEpoch),
            eq(externalAddressabilityProjections.connectionEpoch, pair.connectionEpoch),
            eq(externalAddressabilityProjections.conversationId, pair.chatId),
            eq(externalAddressabilityProjections.state, "active"),
            seen.size > 0 ? notInArray(externalAddressabilityProjections.projectionId, [...seen]) : undefined,
          ));
        const absentIds = [...new Set(absent.map((row) => row.projectionId))];
        for (let start = 0; start < absentIds.length; start += WRITE_BATCH) {
          await observeMany(tx, pair, absentIds.slice(start, start + WRITE_BATCH), "removed", at);
        }
      }
      return true;
    });
  };

  /** The daily check of one pair: the group read, external paused, privacy recorded. */
  const checkPairOnce = async (bindingId: string, options: { signal?: AbortSignal } = {}): Promise<FeishuMemberSyncOutcome | "checked"> => {
    // The deadline runs from the start, the token fetch included (as syncPair's).
    const timeout = AbortSignal.timeout(FEISHU_MEMBER_SYNC_DEADLINE_MS);
    const deadline = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const pair = await readPair(bindingId);
    if (!pair) return "not_active";
    if (!(await launchEnabled(pair.serverId))) return "launch_disabled";
    const marked = await claims.isMarked(feishuPairGenerationKey("chat-checked", pair));
    if (marked === null) return "claims_unavailable";
    if (marked) return "held";
    const group = await inWindowWithChatRead(pair, feishuPairGenerationKey("chat-check", pair), FEISHU_CHAT_CHECK_RETRY_SECONDS,
      () => readGroup(pair, deadline));
    if (typeof group === "string") return group;
    switch (group.kind) {
      case "internal":
        return "checked";
      case "paused":
      case "external":
        return "paused_external";
      case "unverified":
        return "chat_unverified";
      default:
        return group.kind;
    }
  };

  return {
    syncPair,
    /**
     * Whether this connection's latest member list was refused for a missing scope (`im:chat:readonly`): read by
     * the connection's outbound notes. Null when it cannot be told (the claim store is unavailable).
     */
    membersScopeMissing: (connection: { registrationId: string; installId: string; connectionEpoch: number }) =>
      claims.isMarked(membersScopeMissingKey(connection)),
    /** F6b: one pending pair's preflight, and its first enable when `write` is given (see checkPendingPairOnce). */
    async checkPendingPair(
      input: { bindingId: string; expectedBindingEpoch: number; serverId: string },
      options: { signal?: AbortSignal; deadlineMs?: number; write?: FeishuPendingPairWrite } = {},
    ): Promise<FeishuPendingPairCheck> {
      const timeout = AbortSignal.timeout(options.deadlineMs ?? FEISHU_MEMBER_SYNC_DEADLINE_MS);
      const deadline = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
      const outcome = await switchedOffAsOutcome(() => checkPendingPairOnce(input, deadline, options.write));
      return outcome === "launch_disabled" ? { kind: "launch_disabled" } : outcome;
    },
    checkPair: (bindingId: string, options: { signal?: AbortSignal } = {}) => switchedOffAsOutcome(() => checkPairOnce(bindingId, options)),
    /**
     * One page of active Feishu pairs of active registrations and installs, by id after `afterId`: a pass
     * walks every page, so no pair is left out however many there are (Tenny #72 a2b03e9f).
     */
    async activePairs(limit: number, afterId: string | null = null): Promise<string[]> {
      const rows = await db.select({ id: externalChannelBindings.id }).from(externalChannelBindings)
        .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
        .innerJoin(externalAppInstalls, eq(externalAppInstalls.id, externalChannelBindings.installId))
        .where(and(
          eq(externalChannelBindings.state, "active"),
          eq(externalChannelBindings.providerConversationKind, "feishu_group"),
          eq(externalAppRegistrations.provider, "feishu"),
          eq(externalAppRegistrations.state, "active"),
          eq(externalAppInstalls.state, "active"),
          afterId ? gt(externalChannelBindings.id, afterId) : undefined,
        )).orderBy(externalChannelBindings.id).limit(limit);
      return rows.map((row) => row.id);
    },
    /**
     * How many of these active pairs have no successful group read in this generation for a day. A pair
     * whose server has `feishu_bridge_v0` off is not counted: nothing checks it on purpose (Tenny #72).
     */
    async countUnverified(bindingIds: readonly string[]): Promise<number> {
      let unverified = 0;
      for (const bindingId of bindingIds) {
        const pair = await readPair(bindingId);
        if (!pair || !(await launchEnabled(pair.serverId))) continue;
        if ((await claims.isMarked(feishuPairGenerationKey("chat-checked", pair))) !== true) unverified += 1;
      }
      return unverified;
    },
    /** The metric's value for the whole pass. */
    reportUnverified(count: number) {
      feishuUnverifiedPairs.set({ provider: "feishu" }, count);
    },
  };
}

/**
 * Members of this tenant's group (deduplicated, in open_id byte order): their external actors (people, names
 * refreshed), in one statement that inserts the new ones and locks and updates the existing ones in that order
 * (`INSERT … SELECT … ORDER BY … ON CONFLICT DO UPDATE`: a conflicting row is locked even when nothing about it
 * changes; peng #73), so a batch never holds a later member while waiting for an earlier one. Then their ids.
 * Returns the projection ids in the members' order.
 */
async function upsertMembers(tx: DatabaseTransaction, pair: PairRead, members: readonly { openId: string; name: string | null }[], at: Date): Promise<string[]> {
  if (members.length === 0) return [];
  const values = sql.join(members.map((member) => sql`(${randomUUID()}::uuid, ${member.openId}::text, ${member.name}::text)`), sql`, `);
  // The member's listed name (null: Feishu gave none, the stored name stays).
  const listedName = sql`(SELECT v.name FROM v WHERE v.open_id = EXCLUDED.external_actor_id)`;
  const stamp = sql`${at.toISOString()}::timestamptz`;
  // The roster is the authority on who is a person (a mention only renames): a listed member is human.
  await tx.execute(sql`
    WITH v(id, open_id, name) AS (VALUES ${values})
    INSERT INTO external_actor_projections AS a (
      id, provider, app_registration_id, install_id, workspace_id, external_actor_id, identity_kind,
      display_name, handles, actor_kind, projection_revision, observed_at, created_at, updated_at
    )
    SELECT v.id, 'feishu', ${pair.registrationId}::text, ${pair.installId}::text, ${pair.tenantKey}::text, v.open_id,
      'provider_actor', COALESCE(v.name, ${FEISHU_UNKNOWN_MEMBER_NAME}::text), '[]'::jsonb, 'human', 1, ${stamp}, ${stamp}, ${stamp}
    FROM v ORDER BY v.open_id COLLATE "C"
    ON CONFLICT (provider, app_registration_id, install_id, workspace_id, external_actor_id) DO UPDATE SET
      display_name = COALESCE(${listedName}, a.display_name),
      actor_kind = 'human',
      projection_revision = a.projection_revision + 1,
      observed_at = ${stamp},
      updated_at = ${stamp}
    WHERE (${listedName} IS NOT NULL AND ${listedName} IS DISTINCT FROM a.display_name) OR a.actor_kind = 'unknown'
  `);
  const actors = await tx.select({ id: externalActorProjections.id, externalActorId: externalActorProjections.externalActorId })
    .from(externalActorProjections).where(and(
      eq(externalActorProjections.provider, "feishu"),
      eq(externalActorProjections.appRegistrationId, pair.registrationId),
      eq(externalActorProjections.installId, pair.installId),
      eq(externalActorProjections.workspaceId, pair.tenantKey),
      inArray(externalActorProjections.externalActorId, members.map((member) => member.openId)),
    ));
  const byOpenId = new Map(actors.map((actor) => [actor.externalActorId, actor.id]));
  return members.map((member) => {
    const id = byOpenId.get(member.openId);
    if (!id) throw new Error("Feishu member actor was not written");
    return id;
  });
}

/** A row of this provider, registration, install and tenant (`workspace_id` is the tenant key). */
function ownedBy(table: typeof externalAddressabilityProjections | typeof externalActorProjections, pair: PairRead) {
  return and(
    eq(table.provider, "feishu"),
    eq(table.appRegistrationId, pair.registrationId),
    eq(table.installId, pair.installId),
    eq(table.workspaceId, pair.tenantKey),
  );
}

/**
 * This pair's one addressability row of each member (this registration's), set to `state` (revisions move only
 * when the state or the connection does): lock the rows, mark this registration's extra ones stale, insert the
 * missing, update the rest. A row of another registration, install or tenant under these coordinates is never
 * rewritten (peng #73); a new revision still goes above it.
 */
async function observeMany(tx: DatabaseTransaction, pair: PairRead, projectionIds: readonly string[], state: "active" | "removed", at: Date) {
  if (projectionIds.length === 0) return;
  const rows = await tx.select({
    id: externalAddressabilityProjections.id,
    projectionId: externalAddressabilityProjections.projectionId,
    contextRevision: externalAddressabilityProjections.contextRevision,
    own: sql<boolean>`${ownedBy(externalAddressabilityProjections, pair)}`,
  }).from(externalAddressabilityProjections).where(and(
    inArray(externalAddressabilityProjections.projectionId, [...projectionIds]),
    eq(externalAddressabilityProjections.bindingId, pair.bindingId),
    eq(externalAddressabilityProjections.bindingEpoch, pair.bindingEpoch),
    eq(externalAddressabilityProjections.conversationId, pair.chatId),
  )).orderBy(
    externalAddressabilityProjections.projectionId,
    sql`${externalAddressabilityProjections.contextRevision} DESC`,
    externalAddressabilityProjections.id,
  ).for("update");
  const latest = new Map<string, string>();
  const highest = new Map<string, number>();
  const extra: string[] = [];
  for (const row of rows) {
    highest.set(row.projectionId, Math.max(highest.get(row.projectionId) ?? 0, row.contextRevision));
    if (!row.own) continue;
    if (latest.has(row.projectionId)) extra.push(row.id);
    else latest.set(row.projectionId, row.id);
  }
  const common = {
    provider: "feishu",
    appRegistrationId: pair.registrationId,
    installId: pair.installId,
    workspaceId: pair.tenantKey,
    connectionEpoch: pair.connectionEpoch,
    bindingId: pair.bindingId,
    bindingEpoch: pair.bindingEpoch,
    conversationId: pair.chatId,
    state,
    observedAt: at,
    expiresAt: new Date(at.getTime() + ADDRESSABILITY_TTL_MS),
    updatedAt: at,
  } as const;
  if (extra.length > 0) {
    await tx.update(externalAddressabilityProjections).set({ state: "stale", updatedAt: at })
      .where(inArray(externalAddressabilityProjections.id, extra));
  }
  const missing = projectionIds.filter((id) => !latest.has(id));
  if (missing.length > 0) {
    await tx.insert(externalAddressabilityProjections).values(missing.map((projectionId) => ({
      projectionId, ...common, memberRevision: 1, contextRevision: (highest.get(projectionId) ?? 0) + 1,
    })));
  }
  if (latest.size > 0) {
    // Every SET expression reads the row as it was: a revision moves when its state or connection does.
    const moved = sql`(CASE WHEN ${externalAddressabilityProjections.state} <> ${state}
      OR ${externalAddressabilityProjections.connectionEpoch} <> ${pair.connectionEpoch} THEN 1 ELSE 0 END)`;
    // A moved row's context revision goes above every row under its coordinates (this pair's own rows are the
    // highest unless a foreign row sits above them).
    const above = sql`(SELECT max(o.context_revision) FROM external_addressability_projections o
      WHERE o.projection_id = external_addressability_projections.projection_id
        AND o.binding_id = ${pair.bindingId} AND o.binding_epoch = ${pair.bindingEpoch} AND o.conversation_id = ${pair.chatId})`;
    await tx.update(externalAddressabilityProjections).set({
      ...common,
      memberRevision: sql`${externalAddressabilityProjections.memberRevision} + ${moved}`,
      contextRevision: sql`CASE WHEN ${moved} = 1 THEN ${above} + 1 ELSE ${externalAddressabilityProjections.contextRevision} END`,
    }).where(inArray(externalAddressabilityProjections.id, [...latest.values()]));
  }
}

export type FeishuMemberSync = ReturnType<typeof createFeishuMemberSync>;
