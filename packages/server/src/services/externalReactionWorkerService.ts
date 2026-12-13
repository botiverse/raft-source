import { externalMessageReceiptScope } from "./externalMessageReceiptScope";
import { resolveExternalConversationTarget } from "./externalConversationTargetService";
import { and, asc, desc, eq, gt, inArray, lt, lte, or, sql } from "drizzle-orm";
import {
  clearClockInterval,
  currentDate,
  setClockInterval,
  SLACK_BRIDGE_FEATURE_FLAG_KEYS,
  type Tracer,
} from "@botiverse/raft-shared";

import type { Database } from "../db/index";
import { withTraceRoot } from "../tracing/semanticTrace";
import {
  externalAppInstalls,
  externalChannelBindings,
  externalMessageLinks,
  externalReactionCommandAttempts,
  externalReactionCommands,
} from "../db/schema";
import { evaluateFeatureFlag } from "./featureFlagService";
import { slackEmojiByName } from "./slackEmojiCatalog";
import { resolveExternalInstallServerGrantAuthority } from "./externalInstallServerGrantAuthority";
import type { SlackBridgeProviderRuntime } from "./slackBridgeProviderRuntime";
import type { SlackProviderAuthorityFence, SlackWebApiTransportResult } from "./slackProviderAdapter";

const LEASE_MS = 60_000;
const RETRY_MS = 30_000;
/**
 * The reason of an attempt row written right before a provider write (#81 ③, peng): the write may have gone out
 * whatever happens next. The attempt's end replaces it; if that never comes, the row stays an `outcome_unknown`.
 */
export const EXTERNAL_REACTION_WRITE_STARTED = "reaction_write_started";
/** How long a command waits for an older attempt of the same reaction still in flight (waitForSupersededAttempts). */
const PRIOR_ATTEMPT_WAIT_MS = 2_000;

type Command = typeof externalReactionCommands.$inferSelect;
type AttemptOutcome = typeof externalReactionCommandAttempts.$inferInsert["outcome"];

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeError(result: SlackWebApiTransportResult): string | null {
  if (result.kind !== "response") return null;
  return typeof result.body.error === "string" && result.body.error.length <= 160
    ? result.body.error
    : null;
}

function retryAfter(result: SlackWebApiTransportResult): number {
  if (result.kind !== "response") return RETRY_MS;
  const raw = result.headers["retry-after"];
  const seconds = raw && /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds * 1_000 : RETRY_MS;
}

function botPresence(result: SlackWebApiTransportResult, botUserId: string, key: string): boolean | null {
  if (result.kind !== "response" || result.status < 200 || result.status >= 300 || result.body.ok !== true) {
    return null;
  }
  const message = record(result.body.message) ? result.body.message : null;
  if (!message || !Array.isArray(message.reactions)) return false;
  return message.reactions.some((item) => record(item)
    && typeof item.name === "string"
    && (item.name === key || slackEmojiByName(item.name)?.slackName === key)
    && Array.isArray(item.users) && item.users.includes(botUserId));
}

export type ExternalReactionWorkerResult =
  | { kind: "empty" }
  | { kind: "blocked"; commandId: string; reason: string }
  | { kind: "attempted"; commandId: string; state: Command["state"]; outcome: AttemptOutcome };

type Claim = { command: Command; originState: Command["state"] };

/**
 * Claims the next due command of `provider` (#botiverse-raft-IM-bridge:#81 ③: each provider's worker takes only its
 * own rows), superseding it instead when a newer revision of the same reaction exists.
 */
export async function claimExternalReactionCommand(input: {
  db: Database;
  provider: Command["provider"];
  leaseOwner: string;
  claimAt: Date;
  /**
   * #81 ③ (peng): do not send while an older revision of the same reaction may still be in flight (claimed, then
   * superseded before its attempt recorded its end): its late write could land after this one. The command waits
   * PRIOR_ATTEMPT_WAIT_MS at a time until that attempt records its end, or for one lease at most. (An older write
   * that ended without knowing what the provider did is the provider worker's to settle: feishuBridgeReactionWorker.)
   */
  waitForSupersededAttempts?: boolean;
}): Promise<null | { superseded: string } | { waiting: string } | Claim> {
  const { claimAt } = input;
  return input.db.transaction(async (tx) => {
    const [candidate] = await tx.select().from(externalReactionCommands).where(and(
      eq(externalReactionCommands.provider, input.provider),
      or(
        and(
          inArray(externalReactionCommands.state, ["queued", "retry_wait", "outcome_unknown"]),
          lte(externalReactionCommands.nextAttemptAt, claimAt),
        ),
        and(
          eq(externalReactionCommands.state, "dispatching"),
          lte(externalReactionCommands.leaseExpiresAt, claimAt),
        ),
      ),
    )).orderBy(asc(externalReactionCommands.nextAttemptAt), asc(externalReactionCommands.createdAt))
      .for("update", { skipLocked: true }).limit(1);
    if (!candidate) return null;
    const [newer] = await tx.select({ id: externalReactionCommands.id })
      .from(externalReactionCommands).where(and(
        eq(externalReactionCommands.messageLinkId, candidate.messageLinkId),
        eq(externalReactionCommands.providerReactionKey, candidate.providerReactionKey),
      )).orderBy(desc(externalReactionCommands.desiredRevision)).limit(1);
    if (newer?.id !== candidate.id) {
      await tx.update(externalReactionCommands).set({
        state: "superseded",
        leaseOwner: null,
        leaseExpiresAt: null,
        terminalAt: claimAt,
        updatedAt: claimAt,
      }).where(eq(externalReactionCommands.id, candidate.id));
      return { superseded: candidate.id };
    }
    if (input.waitForSupersededAttempts) {
      const [inFlight] = await tx.select({ id: externalReactionCommands.id }).from(externalReactionCommands).where(and(
        eq(externalReactionCommands.messageLinkId, candidate.messageLinkId),
        eq(externalReactionCommands.providerReactionKey, candidate.providerReactionKey),
        lt(externalReactionCommands.desiredRevision, candidate.desiredRevision),
        eq(externalReactionCommands.state, "superseded"),
        gt(externalReactionCommands.terminalAt, new Date(claimAt.getTime() - LEASE_MS)),
        // Claimed, and its attempt has not recorded its end (a lease long at most). A "write started" row is not an
        // end: the write may still be in flight.
        sql`${externalReactionCommands.attempts} > (
          SELECT count(*) FROM ${externalReactionCommandAttempts}
          WHERE ${externalReactionCommandAttempts.commandId} = ${externalReactionCommands.id}
            AND ${externalReactionCommandAttempts.safeReasonCode} <> ${EXTERNAL_REACTION_WRITE_STARTED}
        )`,
      )).limit(1);
      if (inFlight) {
        await tx.update(externalReactionCommands).set({
          nextAttemptAt: new Date(claimAt.getTime() + PRIOR_ATTEMPT_WAIT_MS),
          updatedAt: claimAt,
        }).where(eq(externalReactionCommands.id, candidate.id));
        return { waiting: candidate.id };
      }
    }
    const originState = candidate.state === "dispatching" ? "outcome_unknown" : candidate.state;
    const [claimed] = await tx.update(externalReactionCommands).set({
      state: "dispatching",
      attempts: candidate.attempts + 1,
      leaseOwner: input.leaseOwner,
      leaseExpiresAt: new Date(claimAt.getTime() + LEASE_MS),
      leaseGeneration: candidate.leaseGeneration + 1,
      updatedAt: claimAt,
    }).where(and(
      eq(externalReactionCommands.id, candidate.id),
      eq(externalReactionCommands.leaseGeneration, candidate.leaseGeneration),
    )).returning();
    return claimed ? { command: claimed, originState } : null;
  });
}

/**
 * Whether the claimed command may still be sent: its install, pair and message link current, the server's grant
 * current, and the provider's bridge flag on (`enabled`); `paused` when only the flag is off.
 */
export async function resolveExternalReactionAuthority(
  db: Database,
  command: Command,
  enabled: (executor: Database, serverId: string) => Promise<boolean>,
) {
  return db.transaction(async (tx) => {
    const [install] = await tx.select().from(externalAppInstalls).where(and(
      sql`${externalAppInstalls.id}::text = ${command.installId}`,
      eq(externalAppInstalls.registrationId, command.appRegistrationId),
      eq(externalAppInstalls.providerAuthorityId, command.providerAuthorityId),
      eq(externalAppInstalls.connectionEpoch, command.connectionEpoch),
      eq(externalAppInstalls.state, "active"),
    )).limit(1);
    const [binding] = await tx.select().from(externalChannelBindings).where(and(
      sql`${externalChannelBindings.id}::text = ${command.bindingId}`,
      sql`${externalChannelBindings.installId}::text = ${command.installId}`,
      eq(externalChannelBindings.registrationId, command.appRegistrationId),
      eq(externalChannelBindings.bindingEpoch, command.bindingEpoch),
      eq(externalChannelBindings.connectionEpoch, command.connectionEpoch),
      eq(externalChannelBindings.providerConversationId, command.providerConversationId),
      eq(externalChannelBindings.state, "active"),
    )).limit(1);
    if (!install?.botUserId || !binding) return null;
    const target = await resolveExternalConversationTarget({ executor: tx, authorityChannelId: binding.channelId });
    if (!target || target.level !== "top_level" || (target.kind === "joint" && target.role !== "host")) return null;
    const [link] = await tx.select().from(externalMessageLinks).where(and(
      eq(externalMessageLinks.id, command.messageLinkId),
      eq(externalMessageLinks.raftMessageId, command.raftMessageId),
      eq(externalMessageLinks.providerMessageId, command.providerMessageId),
      externalMessageReceiptScope(tx, { ...command, canonicalRaftChannelId: target.storageChannelId }),
    )).limit(1);
    if (!link) return null;
    const serverAuthority = await resolveExternalInstallServerGrantAuthority(tx, {
      installId: install.id,
      serverId: binding.serverId,
      registrationId: binding.registrationId,
    }, { lock: true });
    if (!serverAuthority.current || binding.grantEpoch !== serverAuthority.grant.grantEpoch) return null;
    return await enabled(tx as unknown as Database, binding.serverId)
      ? { kind: "active" as const, install, binding }
      : { kind: "paused" as const };
  });
}

/** The bridge flag is off: back to where the command was, the attempt not counted, tried again later. */
export async function pauseExternalReactionCommand(db: Database, claim: Claim, claimAt: Date): Promise<void> {
  const { command } = claim;
  await db.update(externalReactionCommands).set({
    state: claim.originState,
    attempts: command.attempts - 1,
    nextAttemptAt: new Date(claimAt.getTime() + RETRY_MS),
    leaseOwner: null,
    leaseExpiresAt: null,
    lastErrorClass: "bridge_disabled",
    updatedAt: claimAt,
  }).where(and(
    eq(externalReactionCommands.id, command.id),
    eq(externalReactionCommands.leaseGeneration, command.leaseGeneration),
    eq(externalReactionCommands.state, "dispatching"),
  ));
}

/** The pair, install, link or grant is no longer current: the command ends, nothing sent. */
export async function revokeExternalReactionCommand(db: Database, command: Command, claimAt: Date): Promise<void> {
  await db.update(externalReactionCommands).set({
    state: "revoked",
    leaseOwner: null,
    leaseExpiresAt: null,
    lastErrorClass: "reaction_authority_revoked",
    terminalAt: claimAt,
    updatedAt: claimAt,
  }).where(and(
    eq(externalReactionCommands.id, command.id),
    eq(externalReactionCommands.leaseGeneration, command.leaseGeneration),
    eq(externalReactionCommands.state, "dispatching"),
  ));
}

/**
 * No credential to call the provider with: tried again later, nothing sent. `state`: `outcome_unknown` keeps an
 * earlier lost answer's question open (the next attempt checks first; #81 peng).
 */
export async function retryExternalReactionCommandLater(
  db: Database,
  command: Command,
  claimAt: Date,
  reason: string,
  state: "retry_wait" | "outcome_unknown" = "retry_wait",
): Promise<void> {
  await db.update(externalReactionCommands).set({
    state,
    nextAttemptAt: new Date(claimAt.getTime() + RETRY_MS),
    leaseOwner: null,
    leaseExpiresAt: null,
    lastErrorClass: reason,
    updatedAt: claimAt,
  }).where(and(
    // Only while this lease still holds it: a command superseded meanwhile is terminal (peng #18193).
    eq(externalReactionCommands.id, command.id),
    eq(externalReactionCommands.state, "dispatching"),
    eq(externalReactionCommands.leaseGeneration, command.leaseGeneration),
    command.leaseOwner === null ? sql`false` : eq(externalReactionCommands.leaseOwner, command.leaseOwner),
  ));
}

/**
 * Whether this lease still holds the command with at least `marginMs` left: checked right before each write to the
 * provider, so a worker that stalled (a slow token, a long list) never writes for a command superseded or re-claimed
 * meanwhile (peng #18193).
 */
export async function recordExternalReactionWriteStarted(db: Database, command: Command, at: Date): Promise<void> {
  await db.insert(externalReactionCommandAttempts).values({
    commandId: command.id,
    desiredRevision: command.desiredRevision,
    attemptNumber: command.attempts,
    ioPhase: "unknown",
    outcome: "outcome_unknown",
    safeReasonCode: EXTERNAL_REACTION_WRITE_STARTED,
    terminalAt: at,
    createdAt: at,
  }).onConflictDoNothing();
}

export async function externalReactionLeaseHeld(db: Database, command: Command, at: Date, marginMs: number): Promise<boolean> {
  if (command.leaseOwner === null) return false;
  const [row] = await db.select({ id: externalReactionCommands.id }).from(externalReactionCommands).where(and(
    eq(externalReactionCommands.id, command.id),
    eq(externalReactionCommands.state, "dispatching"),
    eq(externalReactionCommands.leaseOwner, command.leaseOwner),
    eq(externalReactionCommands.leaseGeneration, command.leaseGeneration),
    gt(externalReactionCommands.leaseExpiresAt, new Date(at.getTime() + marginMs)),
  )).limit(1);
  return !!row;
}

export type ExternalReactionAttemptResult = {
  nextState: Command["state"];
  outcome: AttemptOutcome;
  reason: string;
  ioPhase: "before_send" | "after_send" | "unknown";
  retryAfterMs: number | null;
  observedBotPresence: boolean | null;
};

/** Records one attempt and moves the command to its next state, if this lease still holds it. */
export async function finishExternalReactionCommand(db: Database, input: {
  command: Command;
  leaseOwner: string;
  claimAt: Date;
  completedAt: Date;
  result: ExternalReactionAttemptResult;
}): Promise<void> {
  const { command, claimAt, completedAt } = input;
  const { nextState, outcome, reason, ioPhase, retryAfterMs, observedBotPresence } = input.result;
  const terminal = ["accepted", "deterministic_failure", "revoked", "quarantined", "superseded"].includes(nextState);
  await db.transaction(async (tx) => {
    const [current] = await tx.select().from(externalReactionCommands)
      .where(eq(externalReactionCommands.id, command.id)).for("update").limit(1);
    if (!current) return;
    if (current.state === "accepted" && current.terminalAt) return;
    await tx.insert(externalReactionCommandAttempts).values({
      commandId: command.id,
      desiredRevision: command.desiredRevision,
      attemptNumber: command.attempts,
      ioPhase,
      outcome,
      safeReasonCode: reason,
      retryAfterMs,
      observedBotPresence,
      observedAt: observedBotPresence === null ? null : completedAt,
      terminalAt: completedAt,
      createdAt: claimAt,
    }).onConflictDoUpdate({
      target: [externalReactionCommandAttempts.commandId, externalReactionCommandAttempts.attemptNumber],
      set: {
        ioPhase, outcome, safeReasonCode: reason, retryAfterMs, observedBotPresence,
        observedAt: observedBotPresence === null ? null : completedAt, terminalAt: completedAt,
      },
      // Only the provider worker's own "write started" record (EXTERNAL_REACTION_WRITE_STARTED) is replaced by the
      // attempt's end; any other row of this attempt number stays as it was.
      setWhere: eq(externalReactionCommandAttempts.safeReasonCode, EXTERNAL_REACTION_WRITE_STARTED),
    });
    await tx.update(externalReactionCommands).set({
      state: nextState,
      nextAttemptAt: terminal
        ? completedAt
        : new Date(completedAt.getTime() + (retryAfterMs ?? RETRY_MS)),
      leaseOwner: null,
      leaseExpiresAt: null,
      lastErrorClass: nextState === "accepted" ? null : reason,
      terminalAt: terminal ? completedAt : null,
      updatedAt: completedAt,
    }).where(and(
      eq(externalReactionCommands.id, command.id),
      eq(externalReactionCommands.state, "dispatching"),
      eq(externalReactionCommands.leaseOwner, input.leaseOwner),
      eq(externalReactionCommands.leaseGeneration, command.leaseGeneration),
    ));
  });
}

const slackEnabled = async (executor: Database, serverId: string) => (await evaluateFeatureFlag({
  key: SLACK_BRIDGE_FEATURE_FLAG_KEYS.master,
  serverId,
}, executor)).enabled;

export async function processExternalReactionCommandOnce(input: {
  db: Database;
  provider: SlackBridgeProviderRuntime;
  leaseOwner: string;
  now?: () => Date;
}): Promise<ExternalReactionWorkerResult> {
  const now = input.now ?? currentDate;
  const claimAt = now();
  const claim = await claimExternalReactionCommand({ db: input.db, provider: "slack", leaseOwner: input.leaseOwner, claimAt });
  if (!claim) return { kind: "empty" };
  if ("superseded" in claim) return { kind: "blocked", commandId: claim.superseded, reason: "superseded" };
  if ("waiting" in claim) return { kind: "blocked", commandId: claim.waiting, reason: "prior_attempt_in_flight" };
  const command = claim.command;

  const authority = await resolveExternalReactionAuthority(input.db, command, slackEnabled);
  if (authority?.kind === "paused") {
    await pauseExternalReactionCommand(input.db, claim, claimAt);
    return { kind: "blocked", commandId: command.id, reason: "bridge_disabled" };
  }
  if (!authority) {
    await revokeExternalReactionCommand(input.db, command, claimAt);
    return { kind: "blocked", commandId: command.id, reason: "reaction_authority_revoked" };
  }
  const fence: SlackProviderAuthorityFence = {
    installId: command.installId,
    providerAppId: authority.install.providerAppId,
    providerAuthorityId: command.providerAuthorityId,
    providerConversationId: command.providerConversationId,
    connectionEpoch: command.connectionEpoch,
    credentialRevision: authority.install.credentialRevision,
    bindingId: command.bindingId,
    bindingEpoch: command.bindingEpoch,
  };
  const credential = await input.provider.credentialResolver.resolve({ authority: fence, now: claimAt });
  if (!credential) {
    await retryExternalReactionCommandLater(input.db, command, claimAt, "reaction_credential_unavailable");
    return { kind: "blocked", commandId: command.id, reason: "reaction_credential_unavailable" };
  }

  const reconcile = claim.originState === "outcome_unknown";
  let result: SlackWebApiTransportResult;
  try {
    result = await input.provider.transport.call({
      method: reconcile
        ? "reactions.get"
        : command.desiredPresent
          ? "reactions.add"
          : "reactions.remove",
      credentialHandle: credential,
      authority: fence,
      body: reconcile
        ? { channel: command.providerConversationId, timestamp: command.providerMessageId, full: true }
        : {
          channel: command.providerConversationId,
          timestamp: command.providerMessageId,
          name: command.providerReactionKey,
        },
    });
  } catch {
    await input.provider.releaseCredential(credential);
    result = { kind: "transport_failure", phase: "after_send", code: "unavailable" };
  }
  const completedAt = now();
  let nextState: Command["state"];
  let outcome: AttemptOutcome;
  let reason: string;
  let ioPhase: "before_send" | "after_send" | "unknown";
  let retryAfterMs: number | null = null;
  let observedBotPresence: boolean | null = null;
  if (reconcile) {
    const error = safeError(result);
    observedBotPresence = botPresence(result, authority.install.botUserId!, command.providerReactionKey);
    if (observedBotPresence === command.desiredPresent) {
      nextState = "accepted";
      outcome = command.desiredPresent ? "reconciled_present" : "reconciled_absent";
      reason = "reaction_state_reconciled";
      ioPhase = "after_send";
    } else if (observedBotPresence !== null) {
      nextState = "retry_wait";
      outcome = command.desiredPresent ? "reconciled_absent" : "reconciled_present";
      reason = "reaction_state_reconciled_mismatch";
      ioPhase = "after_send";
    } else if (result.kind === "response" && result.status === 429) {
      nextState = "outcome_unknown";
      outcome = "rate_limited";
      reason = "reaction_reconcile_rate_limited";
      ioPhase = "before_send";
      retryAfterMs = retryAfter(result);
    } else if (error === "invalid_auth" || error === "token_revoked") {
      nextState = "revoked";
      outcome = "revoked";
      reason = "reaction_provider_authority_revoked";
      ioPhase = "after_send";
    } else if (error === "missing_scope" || error === "channel_not_found") {
      nextState = "deterministic_failure";
      outcome = "deterministic_failure";
      reason = "reaction_reconcile_rejected";
      ioPhase = "after_send";
    } else {
      nextState = "outcome_unknown";
      outcome = "outcome_unknown";
      reason = "reaction_reconcile_unavailable";
      ioPhase = "unknown";
    }
  } else if (result.kind === "transport_failure") {
    const before = result.phase === "before_send";
    nextState = before ? "retry_wait" : "outcome_unknown";
    outcome = before ? "transient_failure" : "outcome_unknown";
    reason = before ? "reaction_request_not_sent" : "reaction_request_outcome_unknown";
    ioPhase = result.phase;
  } else {
    const error = safeError(result);
    if (result.status === 429) {
      nextState = "retry_wait";
      outcome = "rate_limited";
      reason = "reaction_rate_limited";
      ioPhase = "before_send";
      retryAfterMs = retryAfter(result);
    } else if (result.status >= 200 && result.status < 300 && result.body.ok === true) {
      nextState = "accepted";
      outcome = "accepted";
      reason = "reaction_provider_accepted";
      ioPhase = "after_send";
    } else if (
      (command.desiredPresent && error === "already_reacted")
      || (!command.desiredPresent && error === "no_reaction")
    ) {
      nextState = "accepted";
      outcome = "already_satisfied";
      reason = "reaction_already_satisfied";
      ioPhase = "after_send";
    } else if (error === "fatal_error" || error === "internal_error" || result.status >= 500) {
      nextState = "outcome_unknown";
      outcome = "outcome_unknown";
      reason = "reaction_provider_outcome_unknown";
      ioPhase = "unknown";
    } else {
      nextState = error === "invalid_auth" || error === "token_revoked" ? "revoked" : "deterministic_failure";
      outcome = nextState === "revoked" ? "revoked" : "deterministic_failure";
      reason = nextState === "revoked" ? "reaction_provider_authority_revoked" : "reaction_provider_rejected";
      ioPhase = "after_send";
    }
  }
  await finishExternalReactionCommand(input.db, {
    command,
    leaseOwner: input.leaseOwner,
    claimAt,
    completedAt,
    result: { nextState, outcome, reason, ioPhase, retryAfterMs, observedBotPresence },
  });
  return { kind: "attempted", commandId: command.id, state: nextState, outcome };
}

export function createExternalReactionWorkerRuntime(input: {
  db: Database;
  provider: SlackBridgeProviderRuntime;
  leaseOwner: string;
  intervalMs?: number;
  now?: () => Date;
  onError?(error: unknown): void;
  tracer?: Tracer;
}) {
  return createExternalReactionLoop({
    spanName: "server.slack_bridge.reaction.tick",
    runOnce: () => processExternalReactionCommandOnce(input),
    ...(input.intervalMs ? { intervalMs: input.intervalMs } : {}),
    ...(input.onError ? { onError: input.onError } : {}),
    ...(input.tracer ? { tracer: input.tracer } : {}),
  });
}

/** One provider's reaction worker loop: a command per tick, each tick a root span. */
export function createExternalReactionLoop(input: {
  spanName: string;
  runOnce(): Promise<unknown>;
  intervalMs?: number;
  onError?(error: unknown): void;
  tracer?: Tracer;
}) {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      // Each tick is a root span, so the onError report is tied to it.
      await withTraceRoot(
        input.tracer,
        input.spanName,
        { surface: "server", kind: "internal" },
        async () => {
          try {
            await input.runOnce();
          } catch (error) {
            input.onError?.(error);
            throw error;
          }
        },
      );
    } catch {
      // Already reported through onError inside the span.
    } finally {
      running = false;
    }
  };
  return {
    start() {
      if (timer) return;
      timer = setClockInterval(() => { void tick(); }, input.intervalMs ?? 1_000) as ReturnType<typeof setInterval>;
      void tick();
    },
    async stop() {
      if (timer) clearClockInterval(timer);
      timer = null;
      while (running) await new Promise((resolve) => setTimeout(resolve, 5));
    },
    tick,
  };
}
