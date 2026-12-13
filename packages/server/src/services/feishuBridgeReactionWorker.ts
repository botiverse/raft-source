// #botiverse-raft-IM-bridge:#81 ③: Raft reactions to Feishu.
//
// A Raft message's reaction (one emoji, anyone) shows in Feishu as the bot's own reaction with that sticker, as in
// Slack: the first Raft reaction adds it, the last one removed takes it back (messageReactionService queues the
// change; enqueueFeishuReactionAggregateTransition writes one command per current Feishu pair's message link).
// Emoji Feishu has no plain sticker for are not sent (externalReactionToFeishu).
//
// This worker sends the Feishu rows of external_reaction_commands, one per tick, under the same rules as Slack's
// (externalReactionWorkerService): only while the pair, install, link and server grant are current and
// `feishu_bridge_v0` is on; a newer change of the same reaction supersedes an older one.
//
// Feishu deletes a reaction by the id it gave it, so taking ours back first lists that sticker's reactions on the
// message and deletes the ones the app put there (operator_type `app`, operator_id the app's id). The same list
// tells whether an add whose answer was lost took effect. Nothing is stored about the reaction but the command.
// The list reads only reactions (scope im:message:readonly, which the bridge has), never the message.
//
// An older attempt of the same reaction that may still be in flight (claimed, then superseded by a newer change before
// it finished) holds the newer one back until it records its end or a lease passes, so a late add cannot land after
// the removal that followed it (peng #18193). Right before an add goes out, its attempt is recorded as
// "write started" (an outcome_unknown the attempt's end replaces). An add attempt that ended not knowing what Feishu
// did (231015 "still processing", a lost answer, or no recorded end) may land at any later time: a removal after it
// runs six completed checks over about 9 minutes, taking the bot's reaction back whenever it is there, and then ends
// `reaction_outcome_unconfirmed`. Each write to Feishu starts only while this
// lease still holds the command with WRITE_LEASE_MARGIN_MS left: a worker that stalled (a slow token, a long list)
// never writes for a command superseded or re-claimed meanwhile.
//
// A connection made before the reaction scope existed keeps working: Feishu's missing-scope refusal ends that
// command as `reaction_scope_missing` (nothing retried, nothing else affected).
import { currentDate, type Tracer } from "@botiverse/raft-shared";

import { sql } from "drizzle-orm";

import type { Database } from "../db/index";
import { externalReactionCommandAttempts, externalReactionCommands } from "../db/schema";
import { markFeishuInstallReauthRequired } from "./feishuBridgeControlPlane";
import type { FeishuMessageReaction, FeishuOpenApi, FeishuReactionResult } from "./feishuBridgeOpenApi";
import { feishuRateLimitRetryAfterMs } from "./feishuBridgeSendOutcome";
import type { FeishuTenantTokenCache } from "./feishuBridgeTenantToken";
import { evaluateFeatureFlag, FEISHU_BRIDGE_FEATURE_FLAG_KEY } from "./featureFlagService";
import {
  claimExternalReactionCommand,
  createExternalReactionLoop,
  externalReactionLeaseHeld,
  recordExternalReactionWriteStarted,
  finishExternalReactionCommand,
  pauseExternalReactionCommand,
  resolveExternalReactionAuthority,
  retryExternalReactionCommandLater,
  revokeExternalReactionCommand,
  type ExternalReactionAttemptResult,
  type ExternalReactionWorkerResult,
} from "./externalReactionWorkerService";

type Command = typeof externalReactionCommands.$inferSelect;

/**
 * Feishu's answers that the reaction id listed is not (or no longer) a reaction on this message. The bot may still
 * have that sticker under another id (taken back and added again meanwhile), so the removal lists again before it is
 * done (peng #18193).
 */
const FEISHU_REACTION_ID_GONE_CODES = new Set([
  231010, // the reaction id does not belong to this message
  231011, // the reaction id is not a reaction
]);
/**
 * A write to Feishu starts only with this much of the lease left: more than one request's timeout (10 s), so the
 * write has ended before a newer change of the reaction may go (it waits for this lease to pass).
 */
const WRITE_LEASE_MARGIN_MS = 20_000;
/**
 * A removal after an add that was never confirmed (Feishu answered 231015 "still processing", the answer was lost, or
 * its end was never recorded) cannot take a list as the end: that add may land later, and Feishu gives no deadline
 * (peng #18193). It runs six completed checks, after each of these waits (about 9 minutes in all), taking back the
 * bot's reaction whenever it is there; then it ends `reaction_outcome_unconfirmed` (not accepted).
 */
const UNCONFIRMED_ADD_RECHECK_MS = [10_000, 30_000, 60_000, 120_000, 300_000] as const;
/** One completed check of a removal with an unconfirmed earlier add (counted: only lists that answered count). */
const UNCONFIRMED_CHECK_REASON = "reaction_earlier_add_unconfirmed";
/** A removal that finished its checks with an earlier add still unconfirmed. */
const UNCONFIRMED_REASON = "reaction_outcome_unconfirmed";
/** A list that could not show where the bot's reaction is (counted toward INCOMPLETE_LIST_ATTEMPTS). */
const INCOMPLETE_REASON = "reaction_reconcile_incomplete";
/** How soon a removal that met a gone id lists again. */
const RELIST_AFTER_GONE_MS = 1_000;
/**
 * A list that stays incomplete (more of that sticker than one attempt reads, an entry it cannot read) cannot prove
 * where the bot's reaction is: after this many attempts the command ends instead of retrying forever.
 */
const INCOMPLETE_LIST_ATTEMPTS = 5;
/** "The same reaction request is still being processed": Feishu may yet apply it. */
const FEISHU_REACTION_IN_FLIGHT_CODE = 231015;

const feishuEnabled = async (executor: Database, serverId: string) =>
  (await evaluateFeatureFlag({ key: FEISHU_BRIDGE_FEATURE_FLAG_KEY, serverId }, executor)).enabled;

const result = (
  nextState: Command["state"],
  outcome: ExternalReactionAttemptResult["outcome"],
  reason: string,
  ioPhase: ExternalReactionAttemptResult["ioPhase"],
  extra: { retryAfterMs?: number; observedBotPresence?: boolean } = {},
): ExternalReactionAttemptResult => ({
  nextState,
  outcome,
  reason,
  ioPhase,
  retryAfterMs: extra.retryAfterMs ?? null,
  observedBotPresence: extra.observedBotPresence ?? null,
});

/**
 * A failed call, as the command's next state. A call Feishu certainly did not carry out (not sent, rate limited, a
 * refused token) goes to `notApplied`: `retry_wait`, or `outcome_unknown` while checking an add whose answer was lost
 * (the question stays open). A call sent without a readable answer is `outcome_unknown`: the next attempt lists first.
 */
function failure(
  answer: Exclude<FeishuReactionResult<unknown>, { ok: true }>,
  notApplied: "outcome_unknown" | "retry_wait",
): ExternalReactionAttemptResult {
  switch (answer.kind) {
    case "not_sent":
      return result(notApplied, "transient_failure", "reaction_request_not_sent", "before_send");
    case "outcome_unknown":
      return result("outcome_unknown", "outcome_unknown", "reaction_provider_outcome_unknown", "unknown");
    case "rate_limited":
      return result(notApplied, "rate_limited", "reaction_rate_limited", "before_send", {
        retryAfterMs: feishuRateLimitRetryAfterMs(answer.rateLimitReset),
      });
    case "token_invalid":
      return result(notApplied, "transient_failure", "reaction_token_refused", "before_send");
    case "scope_missing":
      return result("deterministic_failure", "deterministic_failure", "reaction_scope_missing", "after_send");
    case "refused":
      return answer.code === FEISHU_REACTION_IN_FLIGHT_CODE
        ? result("outcome_unknown", "outcome_unknown", "reaction_provider_outcome_unknown", "unknown")
        : result("deterministic_failure", "deterministic_failure", "reaction_provider_rejected", "after_send");
  }
}

/**
 * Whether an add of this reaction may still land: an attempt of an earlier add ended not knowing what Feishu did
 * (231015, a lost answer, or no recorded end after its "write started" row). Counted per attempt: a later attempt or a
 * later add that succeeded does not settle an earlier POST (peng). Only adds since the last removal that finished its
 * checks (accepted, or unconfirmed) count: that removal already answered for the ones before it.
 */
async function unconfirmedEarlierAdd(db: Database, command: Command): Promise<boolean> {
  const c = externalReactionCommands;
  const a = externalReactionCommandAttempts;
  const result = await db.execute(sql`
    SELECT 1 FROM ${c} earlier
    JOIN ${a} ON ${a.commandId} = earlier.id AND ${a.outcome} = 'outcome_unknown'
    WHERE earlier.message_link_id = ${command.messageLinkId}
      AND earlier.provider_reaction_key = ${command.providerReactionKey}
      AND earlier.desired_revision < ${command.desiredRevision}
      AND earlier.desired_present
      AND earlier.desired_revision > COALESCE((
        SELECT max(removal.desired_revision) FROM ${c} removal
        WHERE removal.message_link_id = ${command.messageLinkId}
          AND removal.provider_reaction_key = ${command.providerReactionKey}
          AND removal.desired_revision < ${command.desiredRevision}
          AND NOT removal.desired_present
          AND (removal.state = 'accepted' OR removal.last_error_class = ${UNCONFIRMED_REASON})
      ), 0)
    LIMIT 1
  `);
  return (result as unknown as { rows: unknown[] }).rows.length > 0;
}

/**
 * How many of this command's earlier attempts ended with this reason: completed checks for an unconfirmed add, or
 * lists that could not show the bot's reaction. Counted by what happened, not by attempts (peng).
 */
async function attemptsEndedWith(db: Database, command: Command, reason: string): Promise<number> {
  const a = externalReactionCommandAttempts;
  const result = await db.execute(sql`
    SELECT count(*)::int AS n FROM ${a}
    WHERE ${a.commandId} = ${command.id} AND ${a.safeReasonCode} = ${reason}
  `);
  return (result as unknown as { rows: Array<{ n: number }> }).rows[0]?.n ?? 0;
}

/**
 * A list that could not show where the bot's reaction is: tried again, until INCOMPLETE_LIST_ATTEMPTS such lists
 * (`earlier` of them before this one; other failures and complete lists in between do not count).
 */
function incomplete(earlier: number, retry: "outcome_unknown" | "retry_wait"): ExternalReactionAttemptResult {
  return earlier + 1 >= INCOMPLETE_LIST_ATTEMPTS
    ? result("deterministic_failure", "deterministic_failure", INCOMPLETE_REASON, "after_send")
    : result(retry, "transient_failure", INCOMPLETE_REASON, "unknown");
}

/**
 * A failed list: it wrote nothing, so it never records `outcome_unknown` (a 502 or a lost answer to a GET is not an
 * add that may land, peng). The command's state stays where it was (`notApplied`).
 */
function listFailure(
  answer: Exclude<FeishuReactionResult<unknown>, { ok: true }>,
  notApplied: "outcome_unknown" | "retry_wait",
): ExternalReactionAttemptResult {
  const failed = failure(answer, notApplied);
  return failed.outcome === "outcome_unknown"
    ? result(notApplied, "transient_failure", "reaction_list_failed", "unknown")
    : failed;
}

/** One command against Feishu: add, or find ours and take it back, or check an add whose answer was lost. */
async function attempt(input: {
  api: FeishuOpenApi;
  token: string;
  appId: string;
  command: Command;
  reconcile: boolean;
  /** Whether this lease still holds the command, checked right before each write to Feishu. */
  mayWrite(): Promise<boolean>;
  /** For a removal: whether an earlier add was never confirmed (unconfirmedEarlierAdd). */
  earlierAddUnconfirmed(): Promise<boolean>;
  /** For a removal: how many completed checks for an unconfirmed add it has made before this one. */
  completedChecks(): Promise<number>;
  /** How many lists of this command could not show the bot's reaction before this one. */
  incompleteLists(): Promise<number>;
  /** Records that a write to Feishu is about to go out (recordExternalReactionWriteStarted). */
  writeStarted(): Promise<void>;
}): Promise<{ result: ExternalReactionAttemptResult; tokenRefused: boolean }> {
  const { api, token, command } = input;
  // Superseded, re-claimed, or too little lease left: nothing is written. If the lease is still ours it waits for
  // a plain retry; otherwise only the attempt's end is recorded.
  const leaseLost = () => ({
    result: result("retry_wait", "transient_failure", "reaction_lease_lost", "before_send"),
    tokenRefused: false,
  });
  const target = { messageId: command.providerMessageId, emojiType: command.providerReactionKey };
  const done = (value: ExternalReactionAttemptResult) => ({ result: value, tokenRefused: false });
  const failed = (answer: Exclude<FeishuReactionResult<unknown>, { ok: true }>, notApplied: "outcome_unknown" | "retry_wait") => ({
    result: failure(answer, notApplied),
    tokenRefused: answer.kind === "token_invalid",
  });
  if (command.desiredPresent && !input.reconcile) {
    if (!(await input.mayWrite())) return leaseLost();
    // From here the add may reach Feishu whatever this worker manages to record afterwards (peng).
    await input.writeStarted();
    // Recording it may have waited (a lock, a slow database): the lease is checked again right before the POST. If it
    // is gone, nothing is sent, and this attempt's end replaces the record.
    if (!(await input.mayWrite())) return leaseLost();
    const added = await api.addMessageReaction(token, target);
    if (added.ok) return done(result("accepted", "accepted", "reaction_provider_accepted", "after_send"));
    return failed(added, "retry_wait");
  }
  // A list that fails sent nothing: the question stays where it was (an unknown add stays unknown).
  const listed = await api.listMessageReactions(token, target);
  if (!listed.ok) {
    return { result: listFailure(listed, input.reconcile ? "outcome_unknown" : "retry_wait"), tokenRefused: listed.kind === "token_invalid" };
  }
  const ours = listed.value.reactions.filter((reaction: FeishuMessageReaction) => reaction.operatorType === "app"
    && reaction.operatorId === input.appId);
  if (command.desiredPresent) {
    if (ours.length > 0) {
      return done(result("accepted", "reconciled_present", "reaction_state_reconciled", "after_send", { observedBotPresence: true }));
    }
    // Not found on a partial list proves nothing; on a complete one, the add did not happen: add it next time.
    return done(listed.value.complete
      ? result("retry_wait", "reconciled_absent", "reaction_state_reconciled_mismatch", "after_send", { observedBotPresence: false })
      : incomplete(await input.incompleteLists(), "outcome_unknown"));
  }
  const unconfirmed = await input.earlierAddUnconfirmed();
  if (ours.length === 0 && !listed.value.complete) return done(incomplete(await input.incompleteLists(), input.reconcile ? "outcome_unknown" : "retry_wait"));
  let idGone = false;
  for (const reaction of ours) {
    if (!(await input.mayWrite())) return leaseLost();
    const removed = await api.deleteMessageReaction(token, { messageId: command.providerMessageId, reactionId: reaction.reactionId });
    if (removed.ok) continue;
    if (removed.kind === "refused" && removed.code !== null && FEISHU_REACTION_ID_GONE_CODES.has(removed.code)) {
      idGone = true;
      continue;
    }
    // Some of ours may be gone already: the next attempt lists again.
    return failed(removed, "retry_wait");
  }
  // A listed id that was already gone proves nothing about the bot's sticker now: list again shortly (a complete list
  // without ours then ends it).
  if (idGone) return done(result("retry_wait", "transient_failure", "reaction_id_changed", "after_send", { retryAfterMs: RELIST_AFTER_GONE_MS }));
  if (unconfirmed) {
    if (!listed.value.complete) return done(incomplete(await input.incompleteLists(), "retry_wait"));
    // One more completed check (what was there is taken back); six in all, then the removal ends unconfirmed.
    const wait = UNCONFIRMED_ADD_RECHECK_MS[await input.completedChecks()];
    return done(wait !== undefined
      ? result("retry_wait", "reconciled_absent", UNCONFIRMED_CHECK_REASON, "after_send", { retryAfterMs: wait, observedBotPresence: ours.length > 0 })
      : result("deterministic_failure", "reconciled_absent", UNCONFIRMED_REASON, "after_send", { observedBotPresence: ours.length > 0 }));
  }
  if (ours.length === 0) {
    return done(result("accepted", input.reconcile ? "reconciled_absent" : "already_satisfied", "reaction_already_satisfied", "after_send", {
      observedBotPresence: false,
    }));
  }
  return done(result("accepted", "accepted", "reaction_provider_accepted", "after_send"));
}

export async function processFeishuReactionCommandOnce(input: {
  db: Database;
  api: FeishuOpenApi;
  tokens: FeishuTenantTokenCache;
  leaseOwner: string;
  now?: () => Date;
  log?: (line: string) => void;
}): Promise<ExternalReactionWorkerResult> {
  const now = input.now ?? currentDate;
  const claimAt = now();
  const claim = await claimExternalReactionCommand({
    db: input.db, provider: "feishu", leaseOwner: input.leaseOwner, claimAt, waitForSupersededAttempts: true,
  });
  if (!claim) return { kind: "empty" };
  if ("superseded" in claim) return { kind: "blocked", commandId: claim.superseded, reason: "superseded" };
  if ("waiting" in claim) return { kind: "blocked", commandId: claim.waiting, reason: "prior_attempt_in_flight" };
  const command = claim.command;

  const authority = await resolveExternalReactionAuthority(input.db, command, feishuEnabled);
  if (authority?.kind === "paused") {
    await pauseExternalReactionCommand(input.db, claim, claimAt);
    return { kind: "blocked", commandId: command.id, reason: "bridge_disabled" };
  }
  if (!authority) {
    await revokeExternalReactionCommand(input.db, command, claimAt);
    return { kind: "blocked", commandId: command.id, reason: "reaction_authority_revoked" };
  }

  const token = await input.tokens.acquire(command.appRegistrationId);
  if (token.kind !== "token") {
    if (token.kind === "credentials_invalid") {
      // A refused App Secret marks the install, as the sender does (design 3.3); its pairs then stop.
      await markFeishuInstallReauthRequired(input.db, {
        registrationId: command.appRegistrationId,
        installId: authority.install.id,
        connectionEpoch: command.connectionEpoch,
        appSecretRowId: token.appSecretRowId,
        appSecretRevision: token.appSecretRevision,
        reasonCode: token.reasonCode,
        now: claimAt,
      });
    }
    input.log?.(`[feishu-bridge] reaction token_${token.kind} registration=${command.appRegistrationId}`);
    // An earlier lost answer stays open: the next attempt lists before it adds (peng).
    await retryExternalReactionCommandLater(input.db, command, claimAt, "reaction_credential_unavailable",
      claim.originState === "outcome_unknown" ? "outcome_unknown" : "retry_wait");
    return { kind: "blocked", commandId: command.id, reason: "reaction_credential_unavailable" };
  }

  const { result: outcome, tokenRefused } = await attempt({
    api: input.api,
    token: token.token,
    appId: authority.install.providerAppId,
    command,
    reconcile: claim.originState === "outcome_unknown",
    mayWrite: () => externalReactionLeaseHeld(input.db, command, now(), WRITE_LEASE_MARGIN_MS),
    earlierAddUnconfirmed: () => unconfirmedEarlierAdd(input.db, command),
    completedChecks: () => attemptsEndedWith(input.db, command, UNCONFIRMED_CHECK_REASON),
    incompleteLists: () => attemptsEndedWith(input.db, command, INCOMPLETE_REASON),
    writeStarted: () => recordExternalReactionWriteStarted(input.db, command, now()),
  });
  if (tokenRefused) input.tokens.invalidate(command.appRegistrationId);
  await finishExternalReactionCommand(input.db, {
    command,
    leaseOwner: input.leaseOwner,
    claimAt,
    completedAt: now(),
    result: outcome,
  });
  return { kind: "attempted", commandId: command.id, state: outcome.nextState, outcome: outcome.outcome };
}

export function createFeishuReactionWorkerRuntime(input: {
  db: Database;
  api: FeishuOpenApi;
  tokens: FeishuTenantTokenCache;
  leaseOwner: string;
  intervalMs?: number;
  now?: () => Date;
  log?: (line: string) => void;
  onError?(error: unknown): void;
  tracer?: Tracer;
}) {
  return createExternalReactionLoop({
    spanName: "server.feishu_bridge.reaction.tick",
    runOnce: () => processFeishuReactionCommandOnce(input),
    ...(input.intervalMs ? { intervalMs: input.intervalMs } : {}),
    ...(input.onError ? { onError: input.onError } : {}),
    ...(input.tracer ? { tracer: input.tracer } : {}),
  });
}
