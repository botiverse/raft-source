/**
 * Tells a Computer's owner when its agents have been unable to reply for
 * over an hour because the daemon holds their deliveries
 * (docs/contracts/agent-delivery-hold.md, "Owner notice"), and again once
 * that hold has ended.
 *
 * An episode is one agent's hold on one Computer for one cause (the episode
 * key: reason, detail code, and a provider limit's window and model). It is stored per agent in the replica state
 * store (Redis, or in-process without it), so every replica and a restarted
 * server see the same first-seen time. Only stated holds count
 * (`isStatedDeliveryHold`: no short rate-limit backoff).
 *
 * - Starts with the first stated hold a capable daemon's activity frame
 *   carries; the same key again (after a reconnect, a restart, a new
 *   `untilMs`) keeps the first-seen time. Another key is a new episode.
 * - Ends with evidence that the agent can reply: `agent:delivery:hold`
 *   `released` for a ledger release or a passed trial (or with no
 *   `releaseCause`: a daemon before #106), or `agent:turn:ended` `completed`
 *   (a launch's first turn produced model output) while the hold is no
 *   longer stated. Only such an end sends the recovered notice. Any other
 *   `released` (the wait ran out, a stop, the agent left) ends it quietly.
 * - Ends quietly when the hold just stops being stated: frames without it,
 *   still none DELIVERY_HOLD_EPISODE_END_CONFIRM_MS after the first (a later
 *   frame, or the sweep finding no stored hold), or the sweep's idle expiry.
 *   A restarted daemon may not state a hold until a delivery fails again, and
 *   its `ready` clears the server's hold records. A told episode that ends
 *   quietly is kept (`quietSinceMs`): no recovered notice, the renotice window
 *   stays closed, and the same hold coming back resumes it (no new clock, no
 *   second notice); evidence later still ends it with the recovered notice.
 *   An untold one is forgotten. Leaving the Computer forgets it.
 * - Offline never ends it: the record then lives until its `untilMs` plus
 *   DELIVERY_HOLD_EPISODE_UNTIL_MARGIN_MS, or DELIVERY_HOLD_EPISODE_OFFLINE_CAP_MS
 *   without one. While the Computer is connected, the sweep expires it after
 *   DELIVERY_HOLD_EPISODE_IDLE_CAP_MS not seen held (a held frame, or the
 *   server's stored hold: an OAR-hosted held agent may send no frame for hours).
 * - Once an episode is DELIVERY_HOLD_OWNER_NOTICE_AFTER_MS old and its
 *   Computer is online, the owner gets one notice naming every agent held on
 *   that Computer for the same key at least that long and not told yet. A per
 *   Computer and key mark (compare-and-set) makes it one notice across
 *   replicas, and none again for DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS unless
 *   a recovered notice was sent meanwhile.
 * - When no agent of a notice is held any more, one recovered notice names
 *   the agents whose hold ended.
 *
 * Checked on every capable activity frame and by a sweep every
 * DELIVERY_HOLD_OWNER_NOTICE_SWEEP_MS on the replica holding the Computer.
 */
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import {
  getRuntimeDisplayName,
  isCredentialHoldReason,
  isDeliveryHoldReason,
  isProviderLimitHoldKind,
  isProviderLimitWindow,
  isStatedDeliveryHold,
  type Brand,
  type DeliveryHoldActivityDiagnostic,
  type DeliveryHoldReason,
  type ProviderLimitWindow,
  type DeliveryHoldDetail,
  type DeliveryHoldNotice,
  type DeliveryHoldNoticeAgent,
  type DeliveryHoldNoticeAgentRef,
  DELIVERY_HOLD_MODEL_MAX_LENGTH,
  DELIVERY_HOLD_NOTICE_KIND,
  DELIVERY_HOLD_NOTICE_VERSION,
} from "@botiverse/raft-shared";

export const DELIVERY_HOLD_OWNER_NOTICE_AFTER_MS = 60 * 60_000;
export const DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS = 6 * 60 * 60_000;
/** Connected but not seen held for this long ends an episode (the sweep decides; offline does not count). */
export const DELIVERY_HOLD_EPISODE_IDLE_CAP_MS = 2 * 60 * 60_000;
/** Offline, an episode with an `untilMs` is kept until this long after it (daemon clock: also the skew tolerance). */
export const DELIVERY_HOLD_EPISODE_UNTIL_MARGIN_MS = 60 * 60_000;
/** Offline, an episode without `untilMs` is kept this long from its last write (as the delivery hold record). */
export const DELIVERY_HOLD_EPISODE_OFFLINE_CAP_MS = 7 * 24 * 60 * 60_000;
/** Frames without a hold end an episode only once still none this long after the first. */
export const DELIVERY_HOLD_EPISODE_END_CONFIRM_MS = 5 * 60_000;
/** A told episode that ended is resumed by the same hold only this soon after; later it is a new episode. */
export const DELIVERY_HOLD_EPISODE_RESUME_MS = DELIVERY_HOLD_EPISODE_IDLE_CAP_MS;
/** A held frame that changes nothing re-writes the episode at most this often (its idle clock). */
export const DELIVERY_HOLD_EPISODE_TOUCH_MS = 5 * 60_000;
/** Computers (or notice members) a sweep works on at once. */
const SWEEP_CONCURRENCY = 8;
/** A told episode whose hold ended is kept this long for its notice's recovered check. */
export const DELIVERY_HOLD_EPISODE_ENDED_TTL_MS = 7 * 24 * 60 * 60_000;
export const DELIVERY_HOLD_OWNER_NOTICE_SWEEP_MS = 5 * 60_000;
/** A notice that could not be sent (no DM, no facts, a failed post) is tried again after this, doubling. */
export const DELIVERY_HOLD_NOTICE_RETRY_MAX_MS = 60 * 60_000;

export type { DeliveryHoldDetail, DeliveryHoldNoticeAgent };

/**
 * What makes two holds the same episode: the reason, the detail code and, for
 * a provider limit, its window and model (#proj-runtime:#106: two windows of
 * one model, or one window of two models, are separate episodes); never free
 * text, `untilMs`, the reset or `since`. A hold without window and model (a
 * daemon before #106, a whole-sign-in limit that named none) keeps the key
 * it had.
 */
export type DeliveryHoldEpisodeKey = Brand<string, "DeliveryHoldEpisodeKey">;

/** What of a hold the episode keeps beside its key (a provider limit's window and model; null otherwise). */
export interface DeliveryHoldEpisodeScope {
  window: ProviderLimitWindow | null;
  model: string | null;
}

export function deliveryHoldEpisodeScope(hold: DeliveryHoldActivityDiagnostic): DeliveryHoldEpisodeScope {
  return hold.reason === "provider_limit" ? { window: hold.window ?? null, model: hold.model ?? null } : { window: null, model: null };
}

/** A model name as a key part: lower case, only `[a-z0-9._-]` (the key is also a store key). */
function modelKeyPart(model: string): string {
  return model.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "_");
}

/**
 * Whether `hold` continues `episode`'s cause: the same key, or (a provider
 * limit) the same reason, detail and model where one side does not name the
 * window. One hold can be reported with and without its window (a structured
 * quota failure names it, a refusal read from its text does not); that must
 * not restart the episode's hour. Two named windows that differ stay apart.
 */
export function continuesDeliveryHoldEpisode(episode: DeliveryHoldEpisode, hold: { reason: DeliveryHoldReason; detail: DeliveryHoldDetail | null } & DeliveryHoldEpisodeScope): boolean {
  if (episode.key === deliveryHoldEpisodeKey(hold)) return true;
  if (episode.reason !== "provider_limit" || hold.reason !== "provider_limit" || episode.detail !== hold.detail) return false;
  if ((episode.model === null ? null : modelKeyPart(episode.model)) !== (hold.model === null ? null : modelKeyPart(hold.model))) return false;
  return episode.window === null || hold.window === null;
}

export function deliveryHoldEpisodeKey(hold: { reason: DeliveryHoldReason; detail?: DeliveryHoldDetail | null; window?: ProviderLimitWindow | null; model?: string | null }): DeliveryHoldEpisodeKey {
  const base = `${hold.reason}:${hold.detail ?? "unspecified"}`;
  if (hold.reason !== "provider_limit") return base as DeliveryHoldEpisodeKey;
  const window = hold.window ? `:window=${hold.window}` : "";
  const model = hold.model ? `:model=${modelKeyPart(hold.model)}` : "";
  return `${base}${window}${model}` as DeliveryHoldEpisodeKey;
}

/** The long-hold notice an episode was named in. */
export interface DeliveryHoldNoticeRef {
  /** When it was sent (server clock); every agent it named carries the same value. */
  atMs: number;
  recipientUserId: string;
  /** The agent whose DM with the recipient holds it: the recovered notice goes there too. */
  dmAgentId: string;
  agentIds: string[];
}

export interface DeliveryHoldEpisode {
  machineId: string;
  key: DeliveryHoldEpisodeKey;
  reason: DeliveryHoldReason;
  detail: DeliveryHoldDetail | null;
  /** #proj-runtime:#106: a provider limit's window, when the daemon named it (part of `key`). */
  window: ProviderLimitWindow | null;
  /** #proj-runtime:#106: the model whose own window is used up, when the daemon named it (part of `key`). */
  model: string | null;
  /** Server clock: when this server first saw the hold. */
  firstSeenMs: number;
  /** Daemon clock: when a provider-limit wait ends, if known (the latest frame's). */
  untilMs: number | null;
  /** Server clock: when it was last seen held (a held frame, or the sweep; written at most every DELIVERY_HOLD_EPISODE_TOUCH_MS). */
  lastHeldAtMs: number;
  /** Server clock: the first frame without a hold since the last held one (the end waits for confirmation). Null: none. */
  endPendingSinceMs: number | null;
  /**
   * Server clock: a told episode whose hold stopped being stated without
   * evidence of recovery. Still counted held for its notice (no recovered
   * notice); the same hold resumes it. Null: none.
   */
  quietSinceMs: number | null;
  /** Null until a long-hold notice named it. */
  notice: DeliveryHoldNoticeRef | null;
  /** A told episode whose hold ended, kept until its notice's recovered notice. Null while held. */
  endedAtMs: number | null;
}

/** Per Computer and key: the latest long-hold notice, kept DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS. */
export interface DeliveryHoldNoticeMark {
  atMs: number;
  /** Set once the recovered notice for it was posted: a new episode may be told again. */
  recoveredAtMs: number | null;
}

export interface Versioned<T> {
  value: T;
  version: number;
}

/**
 * Compare-and-set records like the delivery hold's (agentDeliveryHold.ts): a
 * write lands only at the stored version (0 when absent); null leaves a
 * tombstone that keeps the version. TTLs are the caller's.
 */
export interface DeliveryHoldEpisodeStore {
  getEpisode(agentId: string): Promise<Versioned<DeliveryHoldEpisode | null> | null>;
  /** A non-null episode also joins its Computer's agent set, in the same atomic write. */
  compareAndSetEpisode(agentId: string, expectedVersion: number, episode: DeliveryHoldEpisode | null, ttlMs: number): Promise<boolean>;
  /** Agents that may have an episode on the Computer (a superset: the reader prunes those whose record is gone or elsewhere). */
  listEpisodeAgentIds(machineId: string): Promise<string[]>;
  forgetEpisodeAgent(machineId: string, agentId: string): Promise<void>;
  getNoticeMark(machineId: string, key: DeliveryHoldEpisodeKey): Promise<Versioned<DeliveryHoldNoticeMark | null> | null>;
  compareAndSetNoticeMark(machineId: string, key: DeliveryHoldEpisodeKey, expectedVersion: number, mark: DeliveryHoldNoticeMark | null, ttlMs: number): Promise<boolean>;
  /** True for one caller at a time per notice: it sends that notice's recovered notice. */
  claimRecovered(machineId: string, key: DeliveryHoldEpisodeKey, noticeAtMs: number, ttlMs: number): Promise<boolean>;
  /** Give a claim back (its post failed): a later check tries again. */
  releaseRecovered(machineId: string, key: DeliveryHoldEpisodeKey, noticeAtMs: number): Promise<void>;
}

// ── Pure rules ──

/** Held for its notice: not ended with evidence (a pending or quiet end still counts as held). */
export function isLiveDeliveryHoldEpisode(episode: DeliveryHoldEpisode): boolean {
  return episode.endedAtMs === null;
}

export type DeliveryHoldObservation =
  /** A capable daemon's activity frame: its stated hold, or null (not held). */
  | { kind: "frame"; machineId: string; hold: DeliveryHoldActivityDiagnostic | null }
  /**
   * `agent:delivery:hold` `released` from this Computer. With `evidence`
   * (`isDeliveryHoldReleaseEvidence`: a ledger release, a passed trial):
   * ends at once (the recovered notice). Without: as a frame without a hold
   * (the end pending, then quiet).
   */
  | { kind: "released"; machineId: string; evidence: boolean }
  /** `agent:turn:ended` `completed` from this Computer: the agent ran; evidence once the hold is no longer stated. */
  | { kind: "turn_completed"; machineId: string }
  /** The agent is now on `machineId` (null: on none): an episode elsewhere is over. */
  | { kind: "moved"; machineId: string | null };

export type DeliveryHoldEpisodeStep =
  | { write: false }
  | { write: true; next: DeliveryHoldEpisode | null };

const NO_WRITE: DeliveryHoldEpisodeStep = { write: false };

/**
 * An end with evidence: a told episode is kept as ended (for its recovered
 * notice). Without evidence: a told one is kept quiet (still held for its
 * notice). An untold one is forgotten either way.
 */
export function endDeliveryHoldEpisode(episode: DeliveryHoldEpisode, nowMs: number, evidence: boolean): DeliveryHoldEpisode | null {
  if (!episode.notice) return null;
  return evidence
    ? { ...episode, endPendingSinceMs: null, quietSinceMs: null, endedAtMs: nowMs }
    : { ...episode, endPendingSinceMs: null, quietSinceMs: episode.quietSinceMs ?? nowMs };
}

/** What an observation does to the agent's stored episode. */
export function nextDeliveryHoldEpisode(
  current: DeliveryHoldEpisode | null,
  observation: DeliveryHoldObservation,
  nowMs: number,
): DeliveryHoldEpisodeStep {
  if (observation.kind === "moved") {
    if (!current || current.machineId === observation.machineId) return NO_WRITE;
    return { write: true, next: null };
  }
  const hold = observation.kind === "frame" && observation.hold && isStatedDeliveryHold(observation.hold) ? observation.hold : null;
  if (hold) {
    const scope = deliveryHoldEpisodeScope(hold);
    const cause = { reason: hold.reason, detail: hold.detail ?? null, ...scope };
    const key = deliveryHoldEpisodeKey(cause);
    const untilMs = hold.reason === "provider_limit" ? hold.untilMs ?? null : null;
    // An ended one resumes only soon after its end; later the same hold is a new episode.
    const resumable = current !== null && (current.endedAtMs === null || nowMs - current.endedAtMs < DELIVERY_HOLD_EPISODE_RESUME_MS);
    // The same cause keeps the episode's key (and its notice mark), even when this frame names the window and it did not.
    if (current && resumable && current.machineId === observation.machineId && continuesDeliveryHoldEpisode(current, cause)) {
      if (current.endedAtMs === null && current.endPendingSinceMs === null && current.quietSinceMs === null && current.untilMs === untilMs
        && nowMs - current.lastHeldAtMs < DELIVERY_HOLD_EPISODE_TOUCH_MS) return NO_WRITE;
      return { write: true, next: { ...current, untilMs, lastHeldAtMs: nowMs, endPendingSinceMs: null, quietSinceMs: null, endedAtMs: null } };
    }
    return {
      write: true,
      next: {
        machineId: observation.machineId,
        key,
        reason: hold.reason,
        detail: hold.detail ?? null,
        window: scope.window,
        model: scope.model,
        firstSeenMs: nowMs,
        untilMs,
        lastHeldAtMs: nowMs,
        endPendingSinceMs: null,
        quietSinceMs: null,
        notice: null,
        endedAtMs: null,
      },
    };
  }
  if (!current) return NO_WRITE;
  // Not held, said by another Computer than the episode's: the agent moved.
  if (current.machineId !== observation.machineId) return { write: true, next: null };
  if (current.endedAtMs !== null) return NO_WRITE;
  if (observation.kind === "released" && observation.evidence) return { write: true, next: endDeliveryHoldEpisode(current, nowMs, true) };
  // The agent ran: evidence only once the hold is no longer stated (a pending or quiet end).
  if (observation.kind === "turn_completed") {
    return current.endPendingSinceMs !== null || current.quietSinceMs !== null ? { write: true, next: endDeliveryHoldEpisode(current, nowMs, true) } : NO_WRITE;
  }
  if (current.quietSinceMs !== null) return NO_WRITE;
  // A frame without a hold, or a `released` that is no evidence (#106: the wait ran out, a stop): ended
  // (quietly) only once confirmed (a restarted daemon may not state it yet; a hold that comes back resumes it).
  if (current.endPendingSinceMs === null) return { write: true, next: { ...current, endPendingSinceMs: nowMs } };
  return nowMs - current.endPendingSinceMs >= DELIVERY_HOLD_EPISODE_END_CONFIRM_MS ? { write: true, next: endDeliveryHoldEpisode(current, nowMs, false) } : NO_WRITE;
}

/** `end_quietly`: a pending end confirmed, or not seen held for the idle cap (no evidence either way). */
export type DeliveryHoldSweepAction = "keep" | "refresh" | "end_quietly";

/**
 * What the sweep (on the replica holding the connected Computer) does with a
 * held episode. `stillHeld`: the server still stores the hold (null when not
 * asked: only needed for a pending end or a stale `lastHeldAtMs`).
 */
export function deliveryHoldSweepAction(episode: DeliveryHoldEpisode, nowMs: number, stillHeld: boolean | null): DeliveryHoldSweepAction {
  if (episode.endedAtMs !== null || episode.quietSinceMs !== null) return "keep";
  if (episode.endPendingSinceMs !== null) {
    return stillHeld === false && nowMs - episode.endPendingSinceMs >= DELIVERY_HOLD_EPISODE_END_CONFIRM_MS ? "end_quietly" : "keep";
  }
  if (stillHeld === true) return nowMs - episode.lastHeldAtMs >= DELIVERY_HOLD_EPISODE_TOUCH_MS ? "refresh" : "keep";
  return stillHeld === false && nowMs - episode.lastHeldAtMs >= DELIVERY_HOLD_EPISODE_IDLE_CAP_MS ? "end_quietly" : "keep";
}

/** Whether the sweep needs `stillHeld` for this episode. */
export function deliveryHoldSweepNeedsStoredHold(episode: DeliveryHoldEpisode, nowMs: number): boolean {
  return episode.endedAtMs === null && episode.quietSinceMs === null
    && (episode.endPendingSinceMs !== null || nowMs - episode.lastHeldAtMs >= DELIVERY_HOLD_EPISODE_TOUCH_MS);
}

/** The write took a told episode out from under its notice (ended, gone, replaced): its recovered check is due. */
export function leftItsNotice(before: DeliveryHoldEpisode | null, after: DeliveryHoldEpisode | null): DeliveryHoldNoticeRef | null {
  // An ended one already left it (its own end ran the check).
  if (!before?.notice || before.endedAtMs !== null) return null;
  if (after && after.notice?.atMs === before.notice.atMs && after.endedAtMs === null) return null;
  return before.notice;
}

/** Held long enough to be told: held, no end pending, an hour since first seen. */
function dueForNotice(episode: DeliveryHoldEpisode, nowMs: number): boolean {
  return episode.endedAtMs === null && episode.endPendingSinceMs === null && episode.quietSinceMs === null && episode.notice === null
    && nowMs - episode.firstSeenMs >= DELIVERY_HOLD_OWNER_NOTICE_AFTER_MS;
}

export type DeliveryHoldOwnerNoticePlan =
  | { kind: "notify"; agentIds: string[] }
  | { kind: "none"; reason: "not_due" | "offline" | "renotice_window" };

/**
 * Whether the owner of `machineId` is told now about the agents held there
 * for `key`, and which: every untold episode there for that key held at
 * least an hour (one held less is told with a later notice), when the
 * Computer is online and no notice for that Computer and key was sent within
 * DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS (unless its recovered notice was sent
 * since).
 */
export function planDeliveryHoldOwnerNotice(input: {
  nowMs: number;
  machineId: string;
  key: DeliveryHoldEpisodeKey;
  machineOnline: boolean;
  episodes: ReadonlyArray<{ agentId: string; episode: DeliveryHoldEpisode }>;
  lastNotice: DeliveryHoldNoticeMark | null;
}): DeliveryHoldOwnerNoticePlan {
  const group = input.episodes
    .filter(({ episode }) => episode.machineId === input.machineId && episode.key === input.key && dueForNotice(episode, input.nowMs))
    .sort((a, b) => a.episode.firstSeenMs - b.episode.firstSeenMs || a.agentId.localeCompare(b.agentId));
  if (group.length === 0) return { kind: "none", reason: "not_due" };
  if (!input.machineOnline) return { kind: "none", reason: "offline" };
  const last = input.lastNotice;
  if (last && last.recoveredAtMs === null && input.nowMs - last.atMs < DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS) return { kind: "none", reason: "renotice_window" };
  return { kind: "notify", agentIds: group.map(({ agentId }) => agentId) };
}

export { dueForNotice as isDeliveryHoldEpisodeDue };

export type DeliveryHoldRecoveredPlan =
  | { kind: "wait" }
  /** `agentIds`: the agents of the notice whose hold ended (an expired or moved one is not named). */
  | { kind: "recovered"; agentIds: string[] };

/** A notice's recovered notice is due once none of its agents is still held under it. */
export function planDeliveryHoldRecovered(
  notice: DeliveryHoldNoticeRef,
  members: ReadonlyArray<{ agentId: string; episode: DeliveryHoldEpisode | null }>,
): DeliveryHoldRecoveredPlan {
  const underNotice = members.filter(({ episode }) => episode?.notice?.atMs === notice.atMs);
  if (underNotice.some(({ episode }) => isLiveDeliveryHoldEpisode(episode!))) return { kind: "wait" };
  return { kind: "recovered", agentIds: underNotice.map(({ agentId }) => agentId) };
}

/**
 * How long the store keeps an episode record from this write: an ended one
 * for its recovered notice; a held one for as long as an offline Computer may
 * still be holding it (`untilMs` plus the margin, at least the idle cap; or
 * the offline cap without `untilMs`).
 */
export function deliveryHoldEpisodeTtlMs(episode: DeliveryHoldEpisode | null, nowMs: number): number {
  if (!episode) return 24 * 60 * 60_000;
  if (episode.endedAtMs !== null) return DELIVERY_HOLD_EPISODE_ENDED_TTL_MS;
  if (episode.untilMs === null) return DELIVERY_HOLD_EPISODE_OFFLINE_CAP_MS;
  return Math.min(DELIVERY_HOLD_EPISODE_OFFLINE_CAP_MS, Math.max(DELIVERY_HOLD_EPISODE_IDLE_CAP_MS, episode.untilMs + DELIVERY_HOLD_EPISODE_UNTIL_MARGIN_MS - nowMs));
}

// ── Notice text (the English record) and its metadata (shared DeliveryHoldNotice: a client says it in the reader's language) ──

function listNames(names: readonly string[]): string {
  const handles = names.map((name) => `@${name}`);
  return handles.length <= 1 ? (handles[0] ?? "An agent") : `${handles.slice(0, -1).join(", ")} and ${handles[handles.length - 1]}`;
}

const WINDOW_LABELS: Record<ProviderLimitWindow, string> = {
  five_hour: "5-hour",
  seven_day: "weekly",
  seven_day_opus: "weekly Opus",
  seven_day_sonnet: "weekly Sonnet",
  seven_day_overage_included: "weekly",
  overage: "extra usage",
};

/** "its Fable weekly limit", "its 5-hour usage limit", "its usage limit" (#proj-runtime:#106). */
function quotaLimitPhrase(scope: DeliveryHoldEpisodeScope): string {
  if (scope.model) {
    // A model's own window is weekly unless the provider named the 5-hour one.
    return `its ${scope.model} ${scope.window === "five_hour" ? "5-hour" : "weekly"} limit`;
  }
  return scope.window ? `its ${WINDOW_LABELS[scope.window]} usage limit` : "its usage limit";
}

function holdCause(reason: DeliveryHoldReason, detail: DeliveryHoldDetail | null, scope: DeliveryHoldEpisodeScope): string {
  switch (detail) {
    case "quota_exhausted": return `the account they use has reached ${quotaLimitPhrase(scope)}`;
    case "transient_rate_limit": return "the provider keeps rate-limiting the account they use";
    case "user_reauth": return "the sign-in they use was rejected and must be renewed";
    case "user_model_access": return "the account they use can't use their model";
    case "billing": return "the account they use has a billing problem";
    case null: return reason === "provider_limit" ? "the provider is limiting the account they use" : "the sign-in they use is not valid";
  }
}

function formatUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** `delivery_held_long`: which agents, on which Computer, why, with what model, until when, and what helps. */
export function deliveryHeldLongNoticeText(input: {
  computerName: string;
  agents: readonly DeliveryHoldNoticeAgent[];
  reason: DeliveryHoldReason;
  detail: DeliveryHoldDetail | null;
  /** #proj-runtime:#106: absent from a message built before it (none is stored): the plain cause. */
  window?: ProviderLimitWindow | null;
  model?: string | null;
  untilMs: number | null;
}): string {
  const list = listNames(input.agents.map((agent) => agent.name));
  const models = [...new Set(input.agents.map((agent) => agent.model ? `${getRuntimeDisplayName(agent.runtime)} ${agent.model}` : getRuntimeDisplayName(agent.runtime)))];
  const lines = [
    `${list} on the computer "${input.computerName}" ${input.agents.length === 1 ? "has" : "have"} not been able to reply for over an hour: ${holdCause(input.reason, input.detail, { window: input.window ?? null, model: input.model ?? null })}.`,
    `Model: ${models.join(", ")}.`,
  ];
  if (input.reason === "provider_limit") {
    lines.push(input.untilMs !== null
      ? `The limit should reset around ${formatUtc(input.untilMs)}. Messages are kept and will be delivered then; or move the agents to another computer.`
      : "Messages are kept and will be delivered once the limit resets; or move the agents to another computer.");
  } else {
    lines.push("Sign in again on that computer (its Computer page), or move the agents to another computer. Messages are kept and will be delivered.");
  }
  return lines.join("\n");
}

/** `delivery_hold_recovered`: the hold the earlier notice named is over. */
export function deliveryHoldRecoveredNoticeText(input: {
  computerName: string;
  agents: readonly DeliveryHoldNoticeAgentRef[];
  noticeAtMs: number;
}): string {
  return `Update on the notice of ${formatUtc(input.noticeAtMs)}: ${listNames(input.agents.map((agent) => agent.name))} on the computer "${input.computerName}" can reply again.`;
}

/**
 * A notice's `actionMetadata`: the facts its English text (the record agents,
 * notifications and older clients read) is made from, for a client to say in
 * the reader's language and time zone.
 */
export function deliveryHoldNoticeMetadata(message: DeliveryHoldOwnerNoticeMessage): DeliveryHoldNotice {
  const common = { kind: DELIVERY_HOLD_NOTICE_KIND, version: DELIVERY_HOLD_NOTICE_VERSION, computerName: message.computerName } as const;
  if (message.kind === "delivery_hold_recovered") {
    return { ...common, notice: "recovered", agents: message.agents.map(({ id, name }) => ({ id, name })), noticeAtMs: message.noticeAtMs };
  }
  return {
    ...common,
    notice: "held_long",
    agents: message.agents.map(({ id, name, runtime, model }) => ({ id, name, runtime, model })),
    reason: message.reason,
    detail: message.detail,
    window: message.window,
    model: message.model,
    untilMs: message.untilMs,
  };
}

// ── Codec ──

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function encodeDeliveryHoldEpisode(episode: DeliveryHoldEpisode | null): string {
  return JSON.stringify(episode);
}

/** Null for a tombstone; undefined when unreadable (the caller counts it as none). */
export function decodeDeliveryHoldEpisode(raw: unknown): DeliveryHoldEpisode | null | undefined {
  if (typeof raw !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null) return null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const firstSeenMs = finiteOrNull(record.firstSeenMs);
  const lastHeldAtMs = finiteOrNull(record.lastHeldAtMs);
  if (typeof record.machineId !== "string" || !record.machineId || !isDeliveryHoldReason(record.reason) || firstSeenMs === null || lastHeldAtMs === null) return undefined;
  const detail = isCredentialHoldReason(record.detail) || isProviderLimitHoldKind(record.detail) ? record.detail : null;
  const provider = record.reason === "provider_limit";
  const window = provider && isProviderLimitWindow(record.window) ? record.window : null;
  const model = provider && typeof record.model === "string" && record.model.trim() && record.model.length <= DELIVERY_HOLD_MODEL_MAX_LENGTH ? record.model.trim() : null;
  return {
    machineId: record.machineId,
    key: deliveryHoldEpisodeKey({ reason: record.reason, detail, window, model }),
    reason: record.reason,
    detail,
    window,
    model,
    firstSeenMs,
    untilMs: finiteOrNull(record.untilMs),
    lastHeldAtMs,
    endPendingSinceMs: finiteOrNull(record.endPendingSinceMs),
    quietSinceMs: finiteOrNull(record.quietSinceMs),
    notice: decodeNoticeRef(record.notice),
    endedAtMs: finiteOrNull(record.endedAtMs),
  };
}

function decodeNoticeRef(value: unknown): DeliveryHoldNoticeRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const atMs = finiteOrNull(record.atMs);
  if (atMs === null || typeof record.recipientUserId !== "string" || typeof record.dmAgentId !== "string" || !Array.isArray(record.agentIds)) return null;
  return { atMs, recipientUserId: record.recipientUserId, dmAgentId: record.dmAgentId, agentIds: record.agentIds.filter((id): id is string => typeof id === "string") };
}

export function encodeDeliveryHoldNoticeMark(mark: DeliveryHoldNoticeMark | null): string {
  return JSON.stringify(mark);
}

export function decodeDeliveryHoldNoticeMark(raw: unknown): DeliveryHoldNoticeMark | null | undefined {
  if (typeof raw !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null) return null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const atMs = finiteOrNull((parsed as Record<string, unknown>).atMs);
  if (atMs === null) return undefined;
  return { atMs, recoveredAtMs: finiteOrNull((parsed as Record<string, unknown>).recoveredAtMs) };
}

// ── In-process store (no Redis, tests) ──

/** Same contract as the Redis store, with TTLs on the given clock. */
export class InMemoryDeliveryHoldEpisodeStore implements DeliveryHoldEpisodeStore {
  private readonly records = new Map<string, { raw: string; version: number; expiresAtMs: number }>();
  private readonly agentIds = new Map<string, Set<string>>();

  constructor(private readonly now: () => number) {}

  private read(key: string): { raw: string; version: number } | null {
    const record = this.records.get(key);
    if (!record) return null;
    if (record.expiresAtMs <= this.now()) {
      this.records.delete(key);
      return null;
    }
    return record;
  }

  private compareAndSet(key: string, expectedVersion: number, raw: string, ttlMs: number): boolean {
    const current = this.read(key)?.version ?? 0;
    if (current !== expectedVersion) return false;
    this.records.set(key, { raw, version: current + 1, expiresAtMs: this.now() + ttlMs });
    return true;
  }

  async getEpisode(agentId: string): Promise<Versioned<DeliveryHoldEpisode | null> | null> {
    const record = this.read(`episode:${agentId}`);
    if (!record) return null;
    return { value: decodeDeliveryHoldEpisode(record.raw) ?? null, version: record.version };
  }

  async compareAndSetEpisode(agentId: string, expectedVersion: number, episode: DeliveryHoldEpisode | null, ttlMs: number): Promise<boolean> {
    const wrote = this.compareAndSet(`episode:${agentId}`, expectedVersion, encodeDeliveryHoldEpisode(episode), ttlMs);
    if (wrote && episode) {
      const set = this.agentIds.get(episode.machineId) ?? new Set<string>();
      set.add(agentId);
      this.agentIds.set(episode.machineId, set);
    }
    return wrote;
  }

  async listEpisodeAgentIds(machineId: string): Promise<string[]> {
    return [...(this.agentIds.get(machineId) ?? [])];
  }

  async forgetEpisodeAgent(machineId: string, agentId: string): Promise<void> {
    this.agentIds.get(machineId)?.delete(agentId);
  }

  async getNoticeMark(machineId: string, key: DeliveryHoldEpisodeKey): Promise<Versioned<DeliveryHoldNoticeMark | null> | null> {
    const record = this.read(`mark:${machineId}:${key}`);
    if (!record) return null;
    return { value: decodeDeliveryHoldNoticeMark(record.raw) ?? null, version: record.version };
  }

  async compareAndSetNoticeMark(machineId: string, key: DeliveryHoldEpisodeKey, expectedVersion: number, mark: DeliveryHoldNoticeMark | null, ttlMs: number): Promise<boolean> {
    return this.compareAndSet(`mark:${machineId}:${key}`, expectedVersion, encodeDeliveryHoldNoticeMark(mark), ttlMs);
  }

  async claimRecovered(machineId: string, key: DeliveryHoldEpisodeKey, noticeAtMs: number, ttlMs: number): Promise<boolean> {
    const claim = `recovered:${machineId}:${key}:${noticeAtMs}`;
    if (this.read(claim)) return false;
    this.records.set(claim, { raw: "1", version: 1, expiresAtMs: this.now() + ttlMs });
    return true;
  }

  async releaseRecovered(machineId: string, key: DeliveryHoldEpisodeKey, noticeAtMs: number): Promise<void> {
    this.records.delete(`recovered:${machineId}:${key}:${noticeAtMs}`);
  }
}

// ── Coordinator ──

export interface DeliveryHoldNoticeFacts {
  computerName: string;
  /** The Computer's owner, else whoever connected it. */
  recipientUserId: string;
  /** The asked agents still on that Computer, in the order asked. */
  agents: DeliveryHoldNoticeAgent[];
}

export type DeliveryHoldOwnerNoticeMessage =
  | { kind: "delivery_held_long"; computerName: string; agents: DeliveryHoldNoticeAgent[]; reason: DeliveryHoldReason; detail: DeliveryHoldDetail | null; window: ProviderLimitWindow | null; model: string | null; untilMs: number | null }
  | { kind: "delivery_hold_recovered"; computerName: string; agents: DeliveryHoldNoticeAgentRef[]; noticeAtMs: number };


export interface DeliveryHoldOwnerNoticePorts {
  store: DeliveryHoldEpisodeStore;
  now(): number;
  /** Online for the sweep: the Computer is connected to this replica (so one replica sweeps it). */
  machineOnline(machineId: string): boolean;
  /** The Computers connected to this replica: the sweep looks only at theirs. */
  localMachineIds(): readonly string[];
  /** Whether the server still stores this agent as held there for this episode's cause (no frame needed). */
  stillHeld(agentId: string, episode: DeliveryHoldEpisode): Promise<boolean>;
  loadFacts(machineId: string, agentIds: readonly string[]): Promise<DeliveryHoldNoticeFacts | null>;
  /** Post in the DM of the recipient and the first of `dmAgentIds` that has one; the agent posted with, or null. */
  post(input: { recipientUserId: string; dmAgentIds: readonly string[]; message: DeliveryHoldOwnerNoticeMessage }): Promise<string | null>;
  warn(message: string): void;
  /** Telemetry: each notice whose post was tried, posted or failed (the server's `delivery_hold.owner_notice` trace event). Not for a notice that could not be tried (no facts). */
  recordNotice?(event: DeliveryHoldNoticeEvent): void;
}

/**
 * One owner notice posted, or whose post failed. Counts the notices an owner
 * got (e.g. two from one Computer within the renotice window: two models, or
 * two windows of one model, are separate episodes by design).
 */
export type DeliveryHoldNoticeEvent =
  | {
    kind: "held_long";
    outcome: "sent" | "failed";
    machineId: string;
    key: DeliveryHoldEpisodeKey;
    reason: DeliveryHoldReason;
    detail: DeliveryHoldDetail | null;
    window: ProviderLimitWindow | null;
    model: string | null;
    agentCount: number;
    recipientUserId: string;
  }
  | {
    kind: "recovered";
    outcome: "sent" | "failed";
    machineId: string;
    key: DeliveryHoldEpisodeKey;
    agentCount: number;
    recipientUserId: string;
    /** The long-hold notice this one follows. */
    noticeAtMs: number;
  };

/** The `delivery_hold.owner_notice` trace event's attributes (snake_case; absent detail/window/model as null). */
export function deliveryHoldNoticeTraceAttrs(event: DeliveryHoldNoticeEvent): Record<string, string | number | null> {
  const common = {
    kind: event.kind,
    outcome: event.outcome,
    machine_id: event.machineId,
    episode_key: event.key,
    agent_count: event.agentCount,
    recipient_user_id: event.recipientUserId,
  };
  return event.kind === "held_long"
    ? { ...common, reason: event.reason, detail: event.detail, window: event.window, model: event.model }
    : { ...common, notice_at_ms: event.noticeAtMs };
}

const CAS_ATTEMPTS = 8;

type StoredEpisode = { agentId: string; episode: DeliveryHoldEpisode };

/** How a notice decision ended. */
type NoticeOutcome = "sent" | "not_due" | "window_closed" | "failed";

/**
 * Applies observations to the store and sends the notices. Work for one
 * agent runs in arrival order; notice decisions for one Computer and key run
 * one at a time on this replica, and the store's compare-and-set settles
 * them across replicas.
 */
export class DeliveryHoldOwnerNotices {
  private readonly agentWork = new Map<string, Promise<void>>();
  private readonly noticeWork = new Map<string, Promise<void>>();
  /** Per Computer and key: when a frame's check found the renotice window closed (frames then leave it to the sweep for an interval). */
  private readonly windowClosedAt = new Map<string, number>();
  /** Per notice to send (a Computer and key, or a recovered notice): when it may be tried again after it could not be sent, and the delay used. */
  private readonly retries = new Map<string, { atMs: number; delayMs: number }>();

  constructor(private readonly ports: DeliveryHoldOwnerNoticePorts) {}

  /** Telemetry never changes what happens to a notice: a throwing sink is only warned about. */
  private recordNotice(event: DeliveryHoldNoticeEvent): void {
    try {
      this.ports.recordNotice?.(event);
    } catch (error) {
      this.ports.warn(`[DeliveryHoldOwnerNotice] record ${event.kind}: ${errorText(error)}`);
    }
  }

  /** Background: never throws, never blocks the caller. */
  observe(agentId: string, observation: DeliveryHoldObservation): void {
    const previous = this.agentWork.get(agentId) ?? Promise.resolve();
    const link = previous
      .then(() => this.apply(agentId, observation))
      .catch((error: unknown) => this.ports.warn(`[DeliveryHoldOwnerNotice] agent ${agentId}: ${errorText(error)}`))
      .finally(() => {
        if (this.agentWork.get(agentId) === link) this.agentWork.delete(agentId);
      });
    this.agentWork.set(agentId, link);
  }

  /**
   * Per Computer connected here: keep an episode alive while the server still
   * stores the hold, confirm pending ends, expire one not seen held for the
   * idle cap, retry recovered notices, and decide the notice of each due cause.
   */
  async sweep(): Promise<void> {
    await mapWithConcurrency(this.ports.localMachineIds(), SWEEP_CONCURRENCY, (machineId) => this.sweepMachine(machineId).catch((error: unknown) => {
      this.ports.warn(`[DeliveryHoldOwnerNotice] sweep of machine ${machineId}: ${errorText(error)}`);
    }));
  }

  private async sweepMachine(machineId: string): Promise<void> {
    const nowMs = this.ports.now();
    const notices = new Map<number, { key: DeliveryHoldEpisodeKey; notice: DeliveryHoldNoticeRef }>();
    const dueKeys = new Set<DeliveryHoldEpisodeKey>();
    for (const { agentId, episode } of await this.readEpisodes(machineId)) {
      if (episode.endedAtMs !== null) {
        // Its notice's recovered notice is not sent yet (still held under it, or a failed post).
        if (episode.notice) notices.set(episode.notice.atMs, { key: episode.key, notice: episode.notice });
        continue;
      }
      const stillHeld = deliveryHoldSweepNeedsStoredHold(episode, nowMs) ? await this.ports.stillHeld(agentId, episode) : null;
      const action = deliveryHoldSweepAction(episode, nowMs, stillHeld);
      if (action !== "keep") {
        const same = (current: DeliveryHoldEpisode | null): current is DeliveryHoldEpisode => current !== null
          && current.machineId === machineId && current.key === episode.key && current.endedAtMs === null
          && current.quietSinceMs === null && current.endPendingSinceMs === episode.endPendingSinceMs && current.lastHeldAtMs === episode.lastHeldAtMs;
        await this.updateEpisode(agentId, (current) => {
          if (!same(current)) return undefined;
          return action === "refresh" ? { ...current, lastHeldAtMs: nowMs } : endDeliveryHoldEpisode(current, nowMs, false);
        });
        if (action !== "refresh") continue;
      }
      if (dueForNotice(episode, nowMs)) dueKeys.add(episode.key);
    }
    for (const { key, notice } of notices.values()) await this.decideRecovered(machineId, key, notice);
    if (!this.ports.machineOnline(machineId)) return;
    for (const key of dueKeys) await this.decideNotice(machineId, key);
  }

  private async apply(agentId: string, observation: DeliveryHoldObservation): Promise<void> {
    const { store } = this.ports;
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const nowMs = this.ports.now();
      const record = await store.getEpisode(agentId);
      const step = nextDeliveryHoldEpisode(record?.value ?? null, observation, nowMs);
      const episode = step.write ? step.next : record?.value ?? null;
      if (step.write && !await this.writeEpisode(agentId, record, step.next, nowMs)) continue;
      // A frame comes from a connected Computer: online.
      if (observation.kind === "frame" && episode && dueForNotice(episode, nowMs)) await this.decideNotice(episode.machineId, episode.key, true);
      return;
    }
    throw new Error(`episode compare-and-set did not land after ${CAS_ATTEMPTS} attempts`);
  }

  /** One compare-and-set of an episode, then what it implies: its Computer's set, its notice's recovered check. */
  private async writeEpisode(agentId: string, record: Versioned<DeliveryHoldEpisode | null> | null, next: DeliveryHoldEpisode | null, nowMs: number): Promise<boolean> {
    const { store } = this.ports;
    const before = record?.value ?? null;
    if (!await store.compareAndSetEpisode(agentId, record?.version ?? 0, next, deliveryHoldEpisodeTtlMs(next, nowMs))) return false;
    if (before && (!next || next.machineId !== before.machineId)) await store.forgetEpisodeAgent(before.machineId, agentId);
    const left = leftItsNotice(before, next);
    if (left && before) await this.decideRecovered(before.machineId, before.key, left);
    return true;
  }

  /** The Computer's episodes; set entries whose record is gone or on another Computer are pruned. */
  private async readEpisodes(machineId: string): Promise<StoredEpisode[]> {
    const { store } = this.ports;
    const out: StoredEpisode[] = [];
    for (const agentId of await store.listEpisodeAgentIds(machineId)) {
      const episode = (await store.getEpisode(agentId))?.value ?? null;
      if (!episode || episode.machineId !== machineId) {
        await store.forgetEpisodeAgent(machineId, agentId);
        continue;
      }
      out.push({ agentId, episode });
    }
    return out;
  }

  /** Not before its retry time (after a notice that could not be sent). */
  private retryDue(id: string): boolean {
    const retry = this.retries.get(id);
    return !retry || this.ports.now() >= retry.atMs;
  }

  /** Record the outcome: a failure backs off, doubling from the sweep interval up to DELIVERY_HOLD_NOTICE_RETRY_MAX_MS. */
  private settleRetry(id: string, failed: boolean): void {
    if (!failed) {
      this.retries.delete(id);
      return;
    }
    const delayMs = Math.min(DELIVERY_HOLD_NOTICE_RETRY_MAX_MS, (this.retries.get(id)?.delayMs ?? DELIVERY_HOLD_OWNER_NOTICE_SWEEP_MS / 2) * 2);
    this.retries.set(id, { atMs: this.ports.now() + delayMs, delayMs });
  }

  private decideNotice(machineId: string, key: DeliveryHoldEpisodeKey, fromFrame = false): Promise<void> {
    const slot = `${machineId}|${key}`;
    const closedAt = this.windowClosedAt.get(slot);
    if (fromFrame && closedAt !== undefined && this.ports.now() - closedAt < DELIVERY_HOLD_OWNER_NOTICE_SWEEP_MS) return Promise.resolve();
    if (!this.retryDue(slot)) return Promise.resolve();
    const previous = this.noticeWork.get(slot) ?? Promise.resolve();
    const link = previous
      .then(async () => {
        const outcome = await this.notify(machineId, key, fromFrame);
        if (outcome === "window_closed") this.windowClosedAt.set(slot, this.ports.now());
        else this.windowClosedAt.delete(slot);
        this.settleRetry(slot, outcome === "failed");
      })
      .catch((error: unknown) => {
        this.settleRetry(slot, true);
        this.ports.warn(`[DeliveryHoldOwnerNotice] machine ${machineId} ${key}: ${errorText(error)}`);
      })
      .finally(() => {
        if (this.noticeWork.get(slot) === link) this.noticeWork.delete(slot);
      });
    this.noticeWork.set(slot, link);
    return link;
  }

  private async notify(machineId: string, key: DeliveryHoldEpisodeKey, fromFrame: boolean): Promise<NoticeOutcome> {
    const { store } = this.ports;
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const nowMs = this.ports.now();
      const mark = await store.getNoticeMark(machineId, key);
      const lastNotice = mark?.value ?? null;
      // The window is closed: no need to read the episodes.
      if (lastNotice && lastNotice.recoveredAtMs === null && nowMs - lastNotice.atMs < DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS) return "window_closed";
      const episodes = await this.readEpisodes(machineId);
      const plan = planDeliveryHoldOwnerNotice({
        nowMs,
        machineId,
        key,
        machineOnline: fromFrame || this.ports.machineOnline(machineId),
        episodes,
        lastNotice,
      });
      if (plan.kind !== "notify") return plan.reason === "renotice_window" ? "window_closed" : "not_due";
      const facts = await this.ports.loadFacts(machineId, plan.agentIds);
      if (!facts || facts.agents.length === 0) return "failed";
      const markVersion = mark?.version ?? 0;
      if (!await store.compareAndSetNoticeMark(machineId, key, markVersion, { atMs: nowMs, recoveredAtMs: null }, DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS)) continue;
      const told = episodes.filter(({ agentId }) => facts.agents.some((agent) => agent.id === agentId));
      const first = told[0]!.episode;
      const untilMs = told.reduce<number | null>((latest, { episode }) => (episode.untilMs !== null && (latest === null || episode.untilMs > latest) ? episode.untilMs : latest), null);
      const dmAgentId = await this.ports.post({
        recipientUserId: facts.recipientUserId,
        dmAgentIds: facts.agents.map((agent) => agent.id),
        message: { kind: "delivery_held_long", computerName: facts.computerName, agents: facts.agents, reason: first.reason, detail: first.detail, window: first.window, model: first.model, untilMs },
      });
      this.recordNotice({
        kind: "held_long",
        outcome: dmAgentId ? "sent" : "failed",
        machineId,
        key,
        reason: first.reason,
        detail: first.detail,
        window: first.window,
        model: first.model,
        agentCount: facts.agents.length,
        recipientUserId: facts.recipientUserId,
      });
      if (!dmAgentId) {
        // Nobody was told: give the mark back so a later check tries again.
        await store.compareAndSetNoticeMark(machineId, key, markVersion + 1, lastNotice, DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS);
        return "failed";
      }
      const notice: DeliveryHoldNoticeRef = { atMs: nowMs, recipientUserId: facts.recipientUserId, dmAgentId, agentIds: facts.agents.map((agent) => agent.id) };
      for (const { agentId, episode } of told) {
        await this.updateEpisode(agentId, (current) => {
          // Its hold stopped being stated meanwhile (an untold end forgets the episode): keep it under the notice, quiet.
          if (!current) return { ...episode, notice, endPendingSinceMs: null, quietSinceMs: this.ports.now() };
          return current.machineId === machineId && current.key === key && !current.notice ? { ...current, notice } : undefined;
        });
      }
      await this.decideRecovered(machineId, key, notice);
      return "sent";
    }
    throw new Error(`notice mark compare-and-set did not land after ${CAS_ATTEMPTS} attempts`);
  }

  /**
   * Once none of the notice's agents is held under it: one recovered notice
   * (claimed, so one replica sends it). Only a posted one opens the renotice
   * window and forgets the ended episodes; a failed post gives the claim back
   * and leaves them for a later sweep (with backoff).
   */
  private async decideRecovered(machineId: string, key: DeliveryHoldEpisodeKey, notice: DeliveryHoldNoticeRef): Promise<void> {
    const id = `recovered|${machineId}|${key}|${notice.atMs}`;
    if (!this.retryDue(id)) return;
    const { store } = this.ports;
    const members = await mapWithConcurrency(notice.agentIds, SWEEP_CONCURRENCY, async (agentId) => ({ agentId, episode: (await store.getEpisode(agentId))?.value ?? null }));
    const plan = planDeliveryHoldRecovered(notice, members);
    // Still held, or nobody ended under it (expired or moved): nothing to say; the window stays closed.
    if (plan.kind !== "recovered" || plan.agentIds.length === 0) return;
    if (!await store.claimRecovered(machineId, key, notice.atMs, DELIVERY_HOLD_EPISODE_ENDED_TTL_MS)) return;
    const facts = await this.ports.loadFacts(machineId, plan.agentIds);
    const posted = facts && facts.agents.length > 0
      ? await this.ports.post({
        recipientUserId: notice.recipientUserId,
        dmAgentIds: [notice.dmAgentId],
        message: { kind: "delivery_hold_recovered", computerName: facts.computerName, agents: facts.agents.map(({ id, name }) => ({ id, name })), noticeAtMs: notice.atMs },
      }).catch(() => null)
      : null;
    if (facts && facts.agents.length > 0) {
      this.recordNotice({
        kind: "recovered",
        outcome: posted ? "sent" : "failed",
        machineId,
        key,
        agentCount: facts.agents.length,
        recipientUserId: notice.recipientUserId,
        noticeAtMs: notice.atMs,
      });
    }
    if (!posted) {
      await store.releaseRecovered(machineId, key, notice.atMs);
      this.settleRetry(id, true);
      return;
    }
    this.settleRetry(id, false);
    const nowMs = this.ports.now();
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const mark = await store.getNoticeMark(machineId, key);
      if (!mark?.value || mark.value.atMs !== notice.atMs || mark.value.recoveredAtMs !== null) break;
      if (await store.compareAndSetNoticeMark(machineId, key, mark.version, { ...mark.value, recoveredAtMs: nowMs }, DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS)) break;
    }
    for (const agentId of plan.agentIds) {
      await this.updateEpisode(agentId, (current) => (current?.notice?.atMs === notice.atMs && current.endedAtMs !== null ? null : undefined));
      if (!(await store.getEpisode(agentId))?.value) await store.forgetEpisodeAgent(machineId, agentId);
    }
  }

  private async updateEpisode(agentId: string, change: (current: DeliveryHoldEpisode | null) => DeliveryHoldEpisode | null | undefined): Promise<void> {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const record = await this.ports.store.getEpisode(agentId);
      const next = change(record?.value ?? null);
      if (next === undefined) return;
      if (await this.writeEpisode(agentId, record, next, this.ports.now())) return;
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
