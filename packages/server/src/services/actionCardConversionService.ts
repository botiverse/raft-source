import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { currentDate, type ActionCardAction, type ActionCardMetadata } from "@botiverse/raft-shared";
import { type DatabaseExecutor, type DatabaseTransaction } from "../db/index";
import { assertActionCardNotExpired, type ActionCardPreparedFacts } from "./actionCardExpiry";
import { withStoredActionCardSpec } from "./actionCardPresentation";
import {
  actionCards,
  channels,
  channelConversionJobs,
  messages,
} from "../db/schema";
import {
  assertChannelConversionWritable,
  getActiveChannelConversionFence,
  lockActionCardScope,
  lockChannelConversionResourceSharedInTransaction,
  resolveChannelConversionLockTarget,
} from "./channelConversionFenceService";
import { isOnlineMovePhase } from "./channelConversionReadScope";
import { ChannelConversionError } from "./channelConversionPhaseContext";

/** The schema arms are intentionally closed. Unknown future cards must
 * fail closed at the execution boundary until they get a conversion policy. */
export const ACTION_CARD_CONVERSION_SCHEMA_POLICY: {
  [K in ActionCardAction["type"]]: "live" | "legacy_disabled";
} = {
  "channel:create": "live",
  "agent:create": "live",
  // As agent:create: its confirm route runs it, after a reconfirm like any other card.
  "agent:create_external": "live",
  // As agent:create: the migration dialog's own route runs it, after a reconfirm like any other card.
  "agent:migrate": "live",
  // As agent:migrate: its confirm page's own route runs it; a converting conversation freezes the card like any other.
  "agent:migrate_batch": "live",
  "channel:add_member": "live",
  // As channel:add_member: the dialog's own routes send, after a reconfirm like any other card.
  "channel:invite_external": "live",
  "integration:approve_agent_login": "live",
  "integration:install_marketplace_app": "live",
  "integration:register_app": "live",
  "integration:update_app_registration": "legacy_disabled",
  "integration:recover_app_owner": "live",
  // Fail-closed until someone decides what channel conversion should do with a pending connection
  // card. This file's own rule: "Unknown future cards must fail closed at the execution boundary
  // until they get a conversion policy." Marking it live to make a typecheck pass would be exactly
  // the silent widening that rule exists to prevent.
  "integration:connect_mcp": "legacy_disabled",
  "feedback:submit": "live",
  // No execution boundary to fail closed: the card only opens the upgrade
  // dialog. It freezes and asks for reconfirmation like any other card.
  "plan:upgrade": "live",
  // Nothing leaves Raft when it is answered (its form handler records the
  // answers): it freezes and asks for reconfirmation like any other card.
  "question:ask": "live",
};

export const ACTION_CARD_CONVERSION_SCHEMA_TYPES = Object.freeze(
  Object.keys(ACTION_CARD_CONVERSION_SCHEMA_POLICY) as ActionCardAction["type"][],
);

/** Test-only production-path mutation switches used by the conversion
 * contract. They are intentionally injected at the service boundary so the
 * witness exercises route/service/transaction behavior rather than a source
 * string assertion. */
export type ActionCardConversionMutationForTest =
  | "execute_fence_bypass"
  | "regular_writer_fence_bypass"
  | "failed_retry_unfreeze"
  | "confirmation_gate_bypass"
  | "execute_audit_lock_split"
  | "execute_source_lock_bypass"
  | "register_app_pre_guard";

let actionCardConversionMutationForTest: ActionCardConversionMutationForTest | null = null;
let beforeLockedConfirmationReadForTest:
  | ((tx: DatabaseExecutor, messageId: string) => Promise<void>)
  | null = null;
let betweenActionCardFreezeReadAndWriteForTest: (() => Promise<void>) | null = null;

const actionCardSourceLockAuthorityBrand: unique symbol = Symbol("action-card-source-lock-authority");

export type ActionCardSourceLockAuthority = {
  readonly [actionCardSourceLockAuthorityBrand]: true;
  readonly serverId: string;
  readonly sourceChannelId: string;
};

function sourceLockAuthorityCovers(
  authority: ActionCardSourceLockAuthority | undefined,
  target: { serverId: string; sourceChannelId: string },
): boolean {
  return authority?.serverId === target.serverId
    && authority.sourceChannelId === target.sourceChannelId;
}

function sourceLockAuthorityForTarget(target: {
  serverId: string;
  sourceChannelId: string;
}): ActionCardSourceLockAuthority {
  return {
    [actionCardSourceLockAuthorityBrand]: true,
    serverId: target.serverId,
    sourceChannelId: target.sourceChannelId,
  };
}

export function setActionCardConversionMutationForTest(
  mutation: ActionCardConversionMutationForTest | null,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("action-card conversion mutation hooks are test-only");
  }
  actionCardConversionMutationForTest = mutation;
}

export function isActionCardConversionMutationForTest(
  mutation: ActionCardConversionMutationForTest,
): boolean {
  return actionCardConversionMutationForTest === mutation;
}

export function setBeforeLockedActionCardConfirmationReadForTest(
  hook: ((tx: DatabaseExecutor, messageId: string) => Promise<void>) | null,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("action-card confirmation hooks are test-only");
  }
  beforeLockedConfirmationReadForTest = hook;
}

/**
 * Runs inside a conversion's freeze, after it read the cards it freezes and
 * before it writes them: where a withdraw or an expiry would land if it did
 * not wait for the source lock (actionCardFormSubmit.realPg.test.ts).
 */
export function setBetweenActionCardFreezeReadAndWriteForTest(hook: (() => Promise<void>) | null): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("action-card conversion hooks are test-only");
  }
  betweenActionCardFreezeReadAndWriteForTest = hook;
}

export class ActionCardConversionFrozenError extends Error {
  readonly status = 409 as const;
  readonly code = "action_card_conversion_frozen" as const;

  constructor(public readonly conversionEpoch: string | null = null) {
    super("This action card is frozen while channel conversion is active; retry after conversion completes.");
    this.name = "ActionCardConversionFrozenError";
  }
}

export class ActionCardReconfirmationRequiredError extends Error {
  readonly status = 409 as const;
  readonly code = "action_card_reconfirmation_required" as const;

  constructor() {
    super("Confirm this action card again before it runs. Other servers connected to this channel after it was created.");
    this.name = "ActionCardReconfirmationRequiredError";
  }
}

/**
 * Converted cards carry a durable confirmation credential.  A caller that
 * omits that credential is not allowed to fall back to the pre-conversion
 * execution contract; this is deliberately distinct from a stale credential
 * so clients can refresh/reconfirm instead of retrying blindly.
 */
export class ActionCardConfirmationRequiredError extends Error {
  readonly status = 409 as const;
  readonly code = "CONFIRMATION_VERSION_REQUIRED" as const;

  constructor() {
    super("This action card requires its current confirmation version after channel conversion; reconfirm the card and retry.");
    this.name = "ActionCardConfirmationRequiredError";
  }
}

export class ActionCardConfirmationVersionMismatchError extends Error {
  readonly status = 409 as const;
  readonly code = "CONFIRMATION_VERSION_MISMATCH" as const;
  /**
   * The card as served now, set by the route once it knows the caller may see
   * it (actionCardsService.withCurrentCardOnVersionMismatch), so the client
   * redraws it (ActionCardConfirmationVersionMismatchBody). Never set here.
   */
  metadata?: ActionCardMetadata;

  constructor() {
    super("This action card confirmation is stale; reconfirm the card and retry.");
    this.name = "ActionCardConfirmationVersionMismatchError";
  }
}

/** A card-writability refusal from assertActionCardWritable*: an expected 409, not a server fault. */
export type ActionCardConversionError =
  | ActionCardConversionFrozenError
  | ActionCardReconfirmationRequiredError
  | ActionCardConfirmationRequiredError
  | ActionCardConfirmationVersionMismatchError;

export function isActionCardConversionError(err: unknown): err is ActionCardConversionError {
  return err instanceof ActionCardConversionFrozenError
    || err instanceof ActionCardReconfirmationRequiredError
    || err instanceof ActionCardConfirmationRequiredError
    || err instanceof ActionCardConfirmationVersionMismatchError;
}

/**
 * The 409 body of a card-writability refusal on a dialog route (agents,
 * channels): `{ error, code }`, and for a version mismatch also `errorCode`
 * and the card as served now when the route attached it
 * (ActionCardConfirmationVersionMismatchBody).
 */
export function actionCardConversionRefusalBody(err: ActionCardConversionError): { error: string; code: string; errorCode?: string; metadata?: ActionCardMetadata } {
  if (err instanceof ActionCardConfirmationVersionMismatchError) {
    return { error: err.message, code: err.code, errorCode: err.code, ...(err.metadata ? { metadata: err.metadata } : {}) };
  }
  return { error: err.message, code: err.code };
}

export type ConversionActionCardJob = {
  id: string;
  serverId: string;
  sourceChannelId: string;
  conversionEpoch: string;
};

export type ActionCardConversionContext = {
  sourceChannelId: string;
  serverId: string;
  conversionJobId: string | null;
  conversionEpoch: string | null;
  freezeState: "ready" | "frozen" | "reconfirm_required";
  confirmationVersion: number;
};

function cardMetadataWithState(
  raw: unknown,
  state: "prepared" | "executed" | "frozen" | "reconfirm_required",
  extra: Record<string, unknown> = {},
): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const metadata = raw as Record<string, unknown>;
  if (metadata.kind !== "action-card") return raw;
  const next: Record<string, unknown> = { ...metadata, state, ...extra };
  // Cancellation restores the pre-conversion card contract.  Do not leave
  // stale job/epoch credentials in the carrier metadata: a subsequent
  // conversion must bind a fresh epoch and an old receipt must not look like
  // the card is still attached to a canceled job.
  if (state === "prepared") {
    delete next.conversionJobId;
    delete next.conversionEpoch;
  }
  return next;
}

/**
 * The open cards a conversion of `sourceChannelId` freezes. The final
 * conditions are the freeze's coverage and are unchanged: the card's message
 * is in the channel, or in a thread of it (by the thread's parent message), or
 * it is a channel:add_member card naming the channel. The candidates come from
 * indexes (#wg-rbac:#100), never from every open card: the channel's cards by
 * root_channel_id (for a thread or task conversation asked for itself, its
 * root's), the cards whose root is not known (NULL), and the card messages
 * naming the channel. Every card the conditions match is among them:
 * a card's root is the channel its carrier's conversion goes through, written
 * only under that channel's conversion lock (actionCardRootForInsertSql) and
 * cleared, before a conversion moves anything, by the database trigger
 * action_cards_clear_roots_on_conversion (migration action_card_root_channel)
 * when the job row is written, by any server image, and again by
 * clearActionCardRoots after this read.
 * Before, it fetched the message of every open card on every server: 7.8 s
 * cold on the production replica, inside the start's lock of the channel.
 */
export async function actionCardScopeRows(tx: DatabaseExecutor, sourceChannelId: string) {
  const rows = await tx.execute(sql`
    WITH candidate AS (
      SELECT id FROM action_cards
       WHERE state = 'prepared' AND root_channel_id = ${sourceChannelId}::uuid
      UNION
      -- Asked for a sub-conversation (a conversion source is always a root,
      -- but the conditions take any channel): its cards carry its root's id.
      SELECT id FROM action_cards
       WHERE state = 'prepared'
         AND root_channel_id = (SELECT root.id FROM (${actionCardRootOfCarrierSql(sql`${sourceChannelId}::uuid`)}) root)
         AND root_channel_id <> ${sourceChannelId}::uuid
      UNION
      SELECT id FROM action_cards
       WHERE state = 'prepared' AND root_channel_id IS NULL
      UNION
      SELECT named_card.id
        FROM messages named_message
        JOIN action_cards named_card ON named_card.message_id = named_message.id
       WHERE ((named_message.action_metadata -> 'action') ->> 'channel') = ${sourceChannelId}
         AND named_card.state = 'prepared'
         AND named_card.action_type = 'channel:add_member'
    )
    SELECT
      card.id::text AS "cardId",
      card.message_id::text AS "messageId",
      card.action_type::text AS "actionType",
      card.freeze_state::text AS "freezeState",
      card.state::text AS "state",
      card.payload AS "payload",
      message.action_metadata AS "actionMetadata"
    FROM candidate
    JOIN action_cards card ON card.id = candidate.id
    JOIN messages message ON message.id = card.message_id
    LEFT JOIN channels carrier ON carrier.id = message.channel_id
    LEFT JOIN messages parent_message ON parent_message.id = carrier.parent_message_id
    WHERE card.state = 'prepared'
      AND (
        message.channel_id = ${sourceChannelId}
        OR (carrier.type = 'thread' AND parent_message.channel_id = ${sourceChannelId})
        OR (carrier.type = 'task' AND carrier.parent_channel_id = ${sourceChannelId})
        OR (card.action_type = 'channel:add_member' AND message.action_metadata->'action'->>'channel' = ${sourceChannelId})
      )
    ORDER BY card.created_at, card.id
  `);
  return rows.rows as Array<{
    cardId: string;
    messageId: string;
    actionType: string;
    freezeState: string;
    state: string;
    payload: unknown;
    actionMetadata: unknown;
  }>;
}

/**
 * A request card (RFC 085, request:prepare) waiting to be confirmed again
 * because its summary changed (`changePending`, preparedRequestCards.ts): it is
 * open, so a conversion holds it like any open card. The freeze binds it and
 * drops `changePending` from it (row and message alike), so from then on it is
 * the conversion's to have confirmed again, by the conversion's own path; its
 * `changedAt` stays, and its confirm still re-checks the preparing agent.
 */
function isRequestCardChangePending(row: { actionType: string; freezeState: string; payload: unknown }): boolean {
  return row.actionType === "request:prepare" && row.freezeState === "reconfirm_required"
    && typeof row.payload === "object" && row.payload !== null && (row.payload as { changePending?: unknown }).changePending === true;
}

function withoutChangePending(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const { changePending: _pending, ...rest } = value as Record<string, unknown>;
  return rest;
}

/**
 * A conversion start (or a rolled-back retry's re-freeze) found an open card
 * in its scope already frozen with another conversion that is still active:
 * a channel:add_member card posted in A naming B is in both A's and B's
 * scope, and a card is frozen with one conversion at a time. Taking it over
 * would leave A's cutover and cancel without it (and B's cancel would reopen
 * it while A still moves it); skipping it would let B move a card it does not
 * hold (and A's cancel reopen it while B still moves it). So the start is
 * refused, in its transaction (nothing of it is written), until the other
 * conversion finishes or is canceled.
 */
export class ActionCardBoundToOtherConversionError extends ChannelConversionError {
  constructor(public readonly otherJobId: string) {
    super(
      "An action card in this channel is held by another channel's conversion that is still running. Try again after that conversion finishes.",
      "action_card_bound_to_other_conversion",
    );
    this.name = "ActionCardBoundToOtherConversionError";
  }
}

/**
 * The scope's card rows, locked FOR UPDATE in id order, then read again in a
 * second statement under the held locks, with the conversion each one is frozen with if that conversion is
 * still active (pending, running or failed) and is not `jobId`.
 *
 * Why a row lock: two starts of different channels (A and B) hold different
 * exclusive conversion locks, so both can read the same add_member card (in
 * A, naming B) unbound. The row lock serializes them on the card itself: the
 * second waits for the first to commit (or roll back) and then reads the
 * binding the first wrote, and is refused. A card's writer that binds it at
 * post time (postActionCard) holds the shared conversion lock of every scope
 * the card is in, so a start of any of them waits for it under its exclusive
 * lock before it gets here; a cancel or cutover of A writes the row under A's
 * exclusive lock, and the row lock orders it with B's freeze the same way.
 *
 * Deadlocks: the freeze's UPDATE below always took these same row locks,
 * after the start's exclusive conversion lock; this takes them earlier, in
 * the same transaction and in id order, so two freezes never wait on each
 * other in opposite orders. A card's writers take their conversion locks
 * (shared) and action-card lock before they insert or update a card row
 * (postActionCard, lockActionCardSourceInTransaction), so a writer that holds
 * a card row already holds what it needs of the source a freeze has locked:
 * the freeze waits on it, never it on the freeze.
 */
async function lockActionCardRowsForFreeze(tx: DatabaseExecutor, cardIds: readonly string[], jobId: string) {
  if (cardIds.length === 0) return [];
  const ids = sql.join(cardIds.map((id) => sql`${id}::uuid`), sql`, `);
  // Two statements (Cody, #16354). The first only takes the row locks, in id
  // order; it may wait for another start's commit. Under READ COMMITTED a
  // statement that waited returns the locked row's newest version but reads
  // every joined table with its own, older snapshot, so a holder job the other
  // start inserted would be invisible to it. The second statement takes a
  // new snapshot after the locks are held: it sees the winner's committed
  // job, binding and message metadata.
  await tx.execute(sql`
    SELECT card.id FROM action_cards card
     WHERE card.id IN (${ids})
     ORDER BY card.id
       FOR UPDATE OF card
  `);
  const rows = await tx.execute(sql`
    SELECT
      card.id::text AS "cardId",
      card.message_id::text AS "messageId",
      card.action_type::text AS "actionType",
      card.freeze_state::text AS "freezeState",
      card.state::text AS "state",
      card.payload AS "payload",
      message.action_metadata AS "actionMetadata",
      holder.id::text AS "otherActiveJobId"
    FROM action_cards card
    JOIN messages message ON message.id = card.message_id
    LEFT JOIN channel_conversion_jobs holder
      ON holder.id = card.conversion_job_id
     AND holder.id <> ${jobId}::uuid
     AND holder.status IN ('pending', 'running', 'failed')
    WHERE card.id IN (${ids})
    ORDER BY card.id
  `);
  return rows.rows as Array<{
    cardId: string;
    messageId: string;
    actionType: string;
    freezeState: string;
    state: string;
    payload: unknown;
    actionMetadata: unknown;
    otherActiveJobId: string | null;
  }>;
}

/** Freeze all prepared executable cards before the first conversion phase. */
export async function freezeActionCardsForConversion(
  tx: DatabaseExecutor,
  job: ConversionActionCardJob,
): Promise<number> {
  const candidates = await actionCardScopeRows(tx, job.sourceChannelId);
  // Read again under each card's row lock (see lockActionCardRowsForFreeze);
  // a card that stopped being open while the lock was awaited is left alone.
  const rows = (await lockActionCardRowsForFreeze(tx, candidates.map((row) => row.cardId), job.id))
    .filter((row) => row.state === "prepared");
  const held = rows.find((row) => row.freezeState === "frozen" && row.otherActiveJobId !== null);
  if (held) throw new ActionCardBoundToOtherConversionError(held.otherActiveJobId!);
  await clearActionCardRoots(tx, job.sourceChannelId);
  await betweenActionCardFreezeReadAndWriteForTest?.();
  // Set-based: two statements however many cards (the online start runs this
  // under its budget, holding the conversion lock); each card and its message
  // get what the former per-card loop wrote.
  const frozen = rows.flatMap((row) => {
    const changePending = isRequestCardChangePending(row);
    if (row.freezeState !== "ready" && row.freezeState !== "frozen" && !changePending) return [];
    const metadata = changePending && typeof row.actionMetadata === "object" && row.actionMetadata !== null
      ? { ...(row.actionMetadata as Record<string, unknown>), action: withoutChangePending((row.actionMetadata as { action?: unknown }).action) }
      : row.actionMetadata;
    return [{
      cardId: row.cardId,
      messageId: row.messageId,
      payload: changePending ? withoutChangePending(row.payload) : null,
      actionMetadata: cardMetadataWithState(metadata, "frozen", {
        conversionJobId: job.id,
        conversionEpoch: job.conversionEpoch,
      }),
    }];
  });
  if (frozen.length === 0) return 0;
  const now = currentDate().toISOString();
  const jsonOrNull = (value: unknown) => value === null || value === undefined ? null : JSON.stringify(value);
  await tx.execute(sql`
    UPDATE ${actionCards} card
       SET conversion_job_id = ${job.id}::uuid,
           conversion_source_channel_id = ${job.sourceChannelId}::uuid,
           conversion_epoch = ${job.conversionEpoch}::uuid,
           freeze_state = 'frozen',
           payload = CASE WHEN frozen.replace_payload THEN frozen.payload ELSE card.payload END,
           updated_at = ${now}::timestamptz
      FROM (VALUES ${sql.join(frozen.map((card) => sql`(${card.cardId}::uuid, ${card.payload !== null}::boolean, ${jsonOrNull(card.payload)}::jsonb)`), sql`, `)})
           AS frozen(card_id, replace_payload, payload)
     WHERE card.id = frozen.card_id
       AND card.state = 'prepared'
  `);
  await tx.execute(sql`
    UPDATE ${messages} message
       SET action_metadata = frozen.action_metadata,
           updated_at = ${now}::timestamptz
      FROM (VALUES ${sql.join(frozen.map((card) => sql`(${card.messageId}::uuid, ${jsonOrNull(card.actionMetadata)}::json)`), sql`, `)})
           AS frozen(message_id, action_metadata)
     WHERE message.id = frozen.message_id
  `);
  return frozen.length;
}

/** Successful cutover retires the old confirmation/idempotency credential. */
export async function requireActionCardReconfirmationAfterCutover(
  tx: DatabaseExecutor,
  job: ConversionActionCardJob,
): Promise<number> {
  const rows = await tx.select({
    id: actionCards.id,
    messageId: actionCards.messageId,
    actionMetadata: messages.actionMetadata,
  }).from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId)).where(and(
    eq(actionCards.conversionJobId, job.id),
    eq(actionCards.conversionEpoch, job.conversionEpoch),
    eq(actionCards.state, "prepared"),
    inArray(actionCards.freezeState, ["frozen", "ready"]),
  ));
  for (const row of rows) {
    await tx.update(actionCards).set({
      freezeState: "reconfirm_required",
      confirmationVersion: sql`${actionCards.confirmationVersion} + 1`,
      updatedAt: currentDate(),
    }).where(and(eq(actionCards.id, row.id), eq(actionCards.state, "prepared")));
    await tx.update(messages).set({
      actionMetadata: cardMetadataWithState(row.actionMetadata, "reconfirm_required", {
        conversionJobId: job.id,
        conversionEpoch: job.conversionEpoch,
      }),
      updatedAt: currentDate(),
    }).where(eq(messages.id, row.messageId));
  }
  return rows.length;
}

/** Explicit cancellation is the only path that reopens the old card. */
export async function unfreezeActionCardsAfterCancellation(
  tx: DatabaseExecutor,
  job: ConversionActionCardJob,
): Promise<number> {
  const rows = await tx.select({
    id: actionCards.id,
    messageId: actionCards.messageId,
    actionType: actionCards.actionType,
    payload: actionCards.payload,
    reconfirmedAt: actionCards.reconfirmedAt,
    actionMetadata: messages.actionMetadata,
  }).from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId)).where(and(
    eq(actionCards.conversionJobId, job.id),
    eq(actionCards.conversionEpoch, job.conversionEpoch),
    eq(actionCards.state, "prepared"),
    eq(actionCards.freezeState, "frozen"),
  ));
  for (const row of rows) {
    // A request card the freeze took while it waited to be confirmed again goes back to waiting (Tenny 296b02bc):
    // the freeze dropped its `changePending` so the conversion could own it, and handing it back `ready` would let
    // a plain Confirm run a change nobody confirmed again.
    const pending = requestCardChangeNeverReconfirmed(row);
    await tx.update(actionCards).set({
      conversionJobId: null,
      conversionSourceChannelId: null,
      conversionEpoch: null,
      freezeState: pending ? "reconfirm_required" : "ready",
      ...(pending ? { payload: withChangePending(row.payload) } : {}),
      updatedAt: currentDate(),
    }).where(eq(actionCards.id, row.id));
    const metadata = pending && typeof row.actionMetadata === "object" && row.actionMetadata !== null
      ? { ...(row.actionMetadata as Record<string, unknown>), action: withChangePending((row.actionMetadata as { action?: unknown }).action) }
      : row.actionMetadata;
    await tx.update(messages).set({
      actionMetadata: cardMetadataWithState(metadata, pending ? "reconfirm_required" : "prepared"),
      updatedAt: currentDate(),
    }).where(eq(messages.id, row.messageId));
  }
  return rows.length;
}

/**
 * A request card whose summary changed (`changedAt`) and that nobody has confirmed again since (no
 * `reconfirmed_at`, or one older than the change): what `changePending` said before the freeze dropped it.
 */
function requestCardChangeNeverReconfirmed(row: { actionType: string; payload: unknown; reconfirmedAt: Date | null }): boolean {
  if (row.actionType !== "request:prepare" || typeof row.payload !== "object" || row.payload === null) return false;
  const changedAt = (row.payload as { changedAt?: unknown }).changedAt;
  if (typeof changedAt !== "string") return false;
  const changed = Date.parse(changedAt);
  return Number.isFinite(changed) && (row.reconfirmedAt === null || row.reconfirmedAt.getTime() < changed);
}

function withChangePending(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  return { ...(value as Record<string, unknown>), changePending: true };
}

/**
 * A conversion is about to move the channel's conversations: the roots of its
 * open cards stop being known (#wg-rbac:#100). The database trigger
 * action_cards_clear_roots_on_conversion already cleared them when this job
 * row was written (any server image); this second clear runs after the
 * freeze's read, in the start's (and a retry's) transaction, under the
 * channel's exclusive conversion lock, so it holds whatever order later code
 * writes the job row in. A root is written only under the shared side of that
 * lock, so none is written between this and the move.
 */
export async function clearActionCardRoots(tx: DatabaseExecutor, sourceChannelId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE action_cards SET root_channel_id = NULL
     WHERE state = 'prepared' AND root_channel_id = ${sourceChannelId}::uuid
  `);
}

/** A channel whose conversion lock a card's writer takes, under that channel's own server. */
export type ActionCardConversionScope = { serverId: string; channelId: string };

/**
 * The root of a card carried in `carrierChannelId`: the channel whose
 * conversion moves the carrier. A thread's parent message's channel, a task
 * conversation's parent channel, otherwise the carrier. Null when it has none
 * (a detached thread, a task without a parent).
 */
export async function resolveActionCardRoot(
  tx: DatabaseExecutor,
  carrierChannelId: string,
): Promise<(ActionCardConversionScope & { type: string }) | null> {
  const result = await tx.execute(sql`
    SELECT root.server_id::text AS "serverId", root.id::text AS "channelId", root.type::text AS "type"
      FROM (${actionCardRootOfCarrierSql(sql`${carrierChannelId}::uuid`)}) root
  `);
  const row = result.rows[0] as { serverId?: unknown; channelId?: unknown; type?: unknown } | undefined;
  return typeof row?.serverId === "string" && typeof row.channelId === "string" && typeof row.type === "string"
    ? { serverId: row.serverId, channelId: row.channelId, type: row.type }
    : null;
}

/** The root channel row (id, server_id, type) of a carrier, as a subquery. */
function actionCardRootOfCarrierSql(carrierChannelId: SQL) {
  return sql`
    SELECT root.id, root.server_id, root.type
      FROM channels carrier
      LEFT JOIN messages parent_message
        ON carrier.type = 'thread' AND parent_message.id = carrier.parent_message_id
      JOIN channels root ON root.id = CASE carrier.type
        WHEN 'thread' THEN parent_message.channel_id
        WHEN 'task' THEN carrier.parent_channel_id
        ELSE carrier.id
      END
     WHERE carrier.id = ${carrierChannelId}
  `;
}

/**
 * The shared conversion locks of a card's writer, deduplicated and taken in
 * one global order (server, then channel), so two writers locking the same
 * channels never wait on each other in opposite orders behind a queued
 * conversion. Returns what it locked.
 */
export async function lockActionCardConversionScopes(
  tx: DatabaseExecutor,
  scopes: ReadonlyArray<ActionCardConversionScope | null | undefined>,
): Promise<ActionCardConversionScope[]> {
  const unique = new Map<string, ActionCardConversionScope>();
  for (const scope of scopes) if (scope) unique.set(`${scope.serverId}:${scope.channelId}`, scope);
  const ordered = [...unique.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, scope]) => scope);
  for (const scope of ordered) {
    await lockChannelConversionResourceSharedInTransaction(tx, scope.serverId, scope.channelId);
  }
  return ordered;
}

/**
 * The root_channel_id to store for a card carried in `carrierChannelId`
 * (#wg-rbac:#100), computed in the writing statement: the carrier's root if
 * it is a DM (never converted) or one of `locked`, the (server, channel) pairs
 * this transaction holds the shared conversion lock of, and no conversion of
 * it is active (pending, running or failed: an online move admits writers
 * without a fence row, and a failed one may still roll back). Otherwise NULL,
 * which the freeze reads by its full conditions. Computed again here, not
 * taken from the pre-lock read, so a carrier that moved while the lock was
 * awaited gets NULL.
 */
export function actionCardRootForInsertSql(
  carrierChannelId: SQL,
  locked: readonly ActionCardConversionScope[],
) {
  const lockedMatch = locked.length === 0
    ? sql`false`
    : sql`(root.server_id, root.id) IN (${sql.join(locked.map((scope) => sql`(${scope.serverId}::uuid, ${scope.channelId}::uuid)`), sql`, `)})`;
  return sql`(
    SELECT root.id
      FROM (${actionCardRootOfCarrierSql(carrierChannelId)}) root
     WHERE (root.type = 'dm' OR ${lockedMatch})
       AND NOT EXISTS (
         SELECT 1 FROM channel_conversion_jobs job
          WHERE job.status IN ('pending', 'running', 'failed')
            AND (job.source_channel_id = root.id OR job.canonical_channel_id = root.id)
       )
  )`;
}

/** A card's source scope: the channel whose conversion lock it takes, and that channel's own server. */
export type ActionCardSourceScope = { serverId: string; sourceChannelId: string };

/**
 * Resolve the source scope of a card carried in `carrierChannelId`: a thread
 * resolves to its parent message's channel and a task conversation to its
 * parent channel (a conversion moves both with that channel, and
 * actionCardScopeRows freezes their cards with it); any other conversation is
 * its own source. A conversion's canonical channel (a parent already moved
 * there during an online move, reached from the thread or, for a server's
 * local face of a joint thread, from its canonical thread) resolves back to
 * the job's source, as resolveChannelConversionLockTarget does, so the card
 * locks the source's key and binds to its job.
 *
 * The server is the source's own (its channel row, or the job's server, which
 * is its source channel's): the conversion takes its exclusive lock under
 * (source server, source channel), so a writer that locked the pair under its
 * own home server (an agent of another server posting into a joint channel or
 * thread) would not be excluded by it.
 */
export async function resolveActionCardSourceScope(
  tx: DatabaseExecutor,
  carrierChannelId: string,
): Promise<ActionCardSourceScope | null> {
  const result = await tx.execute(sql`
    WITH scope AS (
      SELECT CASE
        WHEN carrier.type = 'thread' THEN parent_message.channel_id
        WHEN carrier.type = 'task' AND carrier.parent_channel_id IS NOT NULL THEN carrier.parent_channel_id
        ELSE carrier.id
      END AS channel_id,
      -- A server's local face of a joint thread has no parent message of its
      -- own: its canonical thread's parent message's channel, used only to
      -- find a conversion that already moved that parent (as
      -- resolveChannelConversionLockTarget's thread_projection_scope).
      (SELECT canonical_parent.channel_id
         FROM joint_channel_servers thread_projection
         JOIN joint_channels joint_thread
           ON joint_thread.id = thread_projection.joint_channel_id AND joint_thread.status = 'active'
         JOIN channels canonical_thread
           ON canonical_thread.id = joint_thread.canonical_channel_id AND canonical_thread.type = 'thread'
         JOIN messages canonical_parent ON canonical_parent.id = canonical_thread.parent_message_id
        WHERE carrier.type = 'thread'
          AND thread_projection.local_channel_id = carrier.id
          AND thread_projection.status = 'active'
        LIMIT 1) AS projected_channel_id
      FROM channels carrier
      LEFT JOIN messages parent_message ON parent_message.id = carrier.parent_message_id
      WHERE carrier.id = ${carrierChannelId}
      LIMIT 1
    ), moved AS (
      SELECT job.server_id, job.source_channel_id
        FROM channel_conversion_jobs job, scope
       WHERE job.status IN ('pending', 'running', 'failed')
         AND (job.canonical_channel_id = scope.channel_id OR job.canonical_channel_id = scope.projected_channel_id)
       ORDER BY job.created_at DESC
       LIMIT 1
    )
    SELECT
      COALESCE((SELECT server_id FROM moved), source.server_id)::text AS "serverId",
      COALESCE((SELECT source_channel_id FROM moved), scope.channel_id)::text AS "sourceChannelId"
    FROM scope
    LEFT JOIN channels source ON source.id = scope.channel_id
  `);
  const row = result.rows[0] as { serverId?: unknown; sourceChannelId?: unknown } | undefined;
  return typeof row?.serverId === "string" && typeof row.sourceChannelId === "string"
    ? { serverId: row.serverId, sourceChannelId: row.sourceChannelId }
    : null;
}

/** The source channel of resolveActionCardSourceScope. */
export async function resolveActionCardSourceChannelId(
  tx: DatabaseExecutor,
  carrierChannelId: string,
): Promise<string | null> {
  return (await resolveActionCardSourceScope(tx, carrierChannelId))?.sourceChannelId ?? null;
}

/**
 * The lock target of a card already stored with its source channel
 * (action_cards.conversion_source_channel_id): that channel under its own
 * server, which is the conversion's lock key. Not the card's server
 * (action_cards.server_id, the preparing agent's), which differs for a card an
 * agent of another server posted into a joint channel or thread. Falls back to
 * the card's server only if the channel row is gone.
 */
async function storedActionCardSourceTarget(
  tx: DatabaseExecutor,
  stored: { serverId: string; sourceChannelId: string },
): Promise<{ serverId: string; sourceChannelId: string }> {
  const [source] = await tx.select({ serverId: channels.serverId }).from(channels)
    .where(eq(channels.id, stored.sourceChannelId)).limit(1);
  return { serverId: source?.serverId ?? stored.serverId, sourceChannelId: stored.sourceChannelId };
}

/** The conversion a card posted now must be frozen with and bound to. */
export type ActionCardPostBinding = {
  jobId: string;
  conversionEpoch: string;
  sourceChannelId: string;
};

/**
 * Which conversion, if any, a card posted now in `sourceChannelId`'s scope
 * belongs to. The caller holds lockActionCardScope on the source (the shared
 * conversion lock), so a start, cancel or switch cannot change the answer
 * before the card commits.
 *
 * - A fenced conversion: its fence (the card is stored frozen, as the freeze
 *   at the start would have left it).
 * - No fence: the writer gate (assertChannelConversionWritable) refuses a
 *   retained job that refuses writers. An online move admits writers and has
 *   no fence row by design, so a card posted during one (pending/running, an
 *   online-move phase) is bound to that job too: its freeze already ran, and
 *   the switch has it confirmed again / a cancel reopens it, by job id. After
 *   the switch (`online_switched`) the channel is joint: nothing to bind.
 */
export async function actionCardPostBinding(
  tx: DatabaseExecutor,
  sourceChannelId: string,
): Promise<ActionCardPostBinding | null> {
  const fence = await getActiveChannelConversionFence(tx, sourceChannelId);
  if (fence) return { jobId: fence.jobId, conversionEpoch: fence.conversionEpoch, sourceChannelId };
  await assertChannelConversionWritable(sourceChannelId, tx);
  const [job] = await tx.select({
    id: channelConversionJobs.id,
    conversionEpoch: channelConversionJobs.conversionEpoch,
    status: channelConversionJobs.status,
    phase: channelConversionJobs.phase,
  }).from(channelConversionJobs).where(and(
    eq(channelConversionJobs.sourceChannelId, sourceChannelId),
    inArray(channelConversionJobs.status, ["pending", "running"]),
  )).limit(1);
  if (!job || !isOnlineMovePhase(job.phase)) return null;
  return { jobId: job.id, conversionEpoch: job.conversionEpoch, sourceChannelId };
}

/**
 * Same-transaction execution/dialog/regular-writer gate. `serverId` is the
 * request's server: a card that acts on another server (action_cards.server_id)
 * is refused exactly like a missing card, so a caller cannot probe the state of
 * another server's card by its message id.
 */
export async function assertActionCardWritableInTransaction(
  tx: DatabaseExecutor,
  serverId: string,
  messageId: string,
  expectedConfirmationVersion?: number,
  options: {
    activeFenceError?: "action_card" | "conversion";
    sourceLockAuthority?: ActionCardSourceLockAuthority;
  } = {},
): Promise<{ cardId: string; confirmationVersion: number }> {
  const [initial] = await tx.select({
    id: actionCards.id,
    sourceChannelId: actionCards.conversionSourceChannelId,
    conversionEpoch: actionCards.conversionEpoch,
    serverId: actionCards.serverId,
    carrierChannelId: messages.channelId,
  }).from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId)).where(and(eq(actionCards.messageId, messageId), eq(actionCards.serverId, serverId))).limit(1);
  if (!initial) throw new ActionCardConversionFrozenError();
  const target = initial.sourceChannelId
    ? await storedActionCardSourceTarget(tx, { serverId: initial.serverId, sourceChannelId: initial.sourceChannelId })
    : await resolveChannelConversionLockTarget(tx, initial.carrierChannelId);
  if (target && !sourceLockAuthorityCovers(options.sourceLockAuthority, target)) {
    await lockActionCardScope(tx, target.serverId, target.sourceChannelId);
  }

  // Re-read every card field after the canonical lock.  In particular,
  // conversion start can bind/freeze a previously unbound card while this
  // request is waiting on the advisory lock.
  const [row] = await tx.select({
    id: actionCards.id,
    state: actionCards.state,
    freezeState: actionCards.freezeState,
    confirmationVersion: actionCards.confirmationVersion,
    sourceChannelId: actionCards.conversionSourceChannelId,
    conversionEpoch: actionCards.conversionEpoch,
    conversionJobId: actionCards.conversionJobId,
    serverId: actionCards.serverId,
    carrierChannelId: messages.channelId,
  }).from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId)).where(and(eq(actionCards.messageId, messageId), eq(actionCards.serverId, serverId))).limit(1);
  if (!row) throw new ActionCardConversionFrozenError();
  if (target && row.sourceChannelId && row.sourceChannelId !== target.sourceChannelId) {
    throw new ActionCardConversionFrozenError(row.conversionEpoch);
  }
  const fenceBypass = (actionCardConversionMutationForTest === "execute_fence_bypass" && options.activeFenceError === "conversion")
    || (actionCardConversionMutationForTest === "regular_writer_fence_bypass" && options.activeFenceError === undefined);
  if (row.freezeState === "frozen" && !fenceBypass) {
    throw new ActionCardConversionFrozenError(row.conversionEpoch);
  }
  if (row.freezeState === "reconfirm_required") throw new ActionCardReconfirmationRequiredError();
  if (row.state !== "prepared") throw new ActionCardConversionFrozenError(row.conversionEpoch);
  const requiresConfirmation = row.conversionJobId !== null && row.confirmationVersion > 1;
  if (requiresConfirmation && expectedConfirmationVersion === undefined && actionCardConversionMutationForTest !== "confirmation_gate_bypass") {
    throw new ActionCardConfirmationRequiredError();
  }
  if (expectedConfirmationVersion !== undefined && row.confirmationVersion !== expectedConfirmationVersion && actionCardConversionMutationForTest !== "confirmation_gate_bypass") {
    throw new ActionCardConfirmationVersionMismatchError();
  }
  if (target) {
    const fence = await getActiveChannelConversionFence(tx, target.sourceChannelId);
    if (fence) {
      if (options.activeFenceError === "conversion" && !fenceBypass) {
        await assertChannelConversionWritable(target.sourceChannelId, tx);
      }
      // Action-card callers need the card-specific typed boundary.  The
      // underlying conversion fence is intentionally not surfaced as the
      // generic channel-write error here: regular dialog writers and direct
      // card execution share this gate and must both report a frozen card.
      if (!fenceBypass) {
        throw new ActionCardConversionFrozenError(fence.conversionEpoch);
      }
    }
    // Retained active jobs without a fence are a migration/repair fault.  The
    // foundation writer guard still fails closed instead of allowing a card
    // side effect through that ambiguous window.
    if (!fenceBypass) {
      await assertChannelConversionWritable(target.sourceChannelId, tx);
    }
  }
  return { cardId: row.id, confirmationVersion: row.confirmationVersion };
}

/**
 * Validate only the confirmation credential under the canonical conversion
 * lock.  This is used by idempotent execute/mark paths too, so an old client
 * cannot turn a converted card into an unguarded no-op that hides a missing or
 * stale credential from the route/service contract.
 */
export async function assertActionCardConfirmationInTransaction(
  tx: DatabaseExecutor,
  messageId: string,
  expectedConfirmationVersion?: number,
  options: { sourceLockAuthority?: ActionCardSourceLockAuthority } = {},
): Promise<number> {
  const [initial] = await tx.select({
    sourceChannelId: actionCards.conversionSourceChannelId,
    serverId: actionCards.serverId,
    carrierChannelId: messages.channelId,
  }).from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId)).where(eq(actionCards.messageId, messageId)).limit(1);
  if (!initial) throw new ActionCardConversionFrozenError();
  const target = initial.sourceChannelId
    ? await storedActionCardSourceTarget(tx, { serverId: initial.serverId, sourceChannelId: initial.sourceChannelId })
    : await resolveChannelConversionLockTarget(tx, initial.carrierChannelId);
  if (target && !sourceLockAuthorityCovers(options.sourceLockAuthority, target)) {
    await lockActionCardScope(tx, target.serverId, target.sourceChannelId);
  }
  await beforeLockedConfirmationReadForTest?.(tx, messageId);
  const [row] = await tx.select({
    sourceChannelId: actionCards.conversionSourceChannelId,
    conversionJobId: actionCards.conversionJobId,
    confirmationVersion: actionCards.confirmationVersion,
  }).from(actionCards).where(eq(actionCards.messageId, messageId)).limit(1);
  if (!row) throw new ActionCardConversionFrozenError();
  const requiresConfirmation = row.conversionJobId !== null && row.confirmationVersion > 1;
  if (requiresConfirmation && expectedConfirmationVersion === undefined && actionCardConversionMutationForTest !== "confirmation_gate_bypass") {
    throw new ActionCardConfirmationRequiredError();
  }
  if (expectedConfirmationVersion !== undefined && row.confirmationVersion !== expectedConfirmationVersion && actionCardConversionMutationForTest !== "confirmation_gate_bypass") {
    throw new ActionCardConfirmationVersionMismatchError();
  }
  return row.confirmationVersion;
}

/** Acquire the one canonical source lock for direct action-card execution. */
export async function lockActionCardSourceInTransaction(
  tx: DatabaseExecutor,
  messageId: string,
): Promise<ActionCardSourceLockAuthority | undefined> {
  const [initial] = await tx.select({
    sourceChannelId: actionCards.conversionSourceChannelId,
    serverId: actionCards.serverId,
    carrierChannelId: messages.channelId,
  }).from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId)).where(eq(actionCards.messageId, messageId)).limit(1);
  if (!initial) throw new ActionCardConversionFrozenError();
  const target = initial.sourceChannelId
    ? await storedActionCardSourceTarget(tx, { serverId: initial.serverId, sourceChannelId: initial.sourceChannelId })
    : await resolveChannelConversionLockTarget(tx, initial.carrierChannelId);
  if (!target) return undefined;
  if (isActionCardConversionMutationForTest("execute_source_lock_bypass")) {
    return sourceLockAuthorityForTarget(target);
  }
  await lockActionCardScope(tx, target.serverId, target.sourceChannelId);
  return sourceLockAuthorityForTarget(target);
}

export async function assertActionCardWritable(serverId: string, messageId: string, confirmationVersion?: number): Promise<void> {
  const { getDb } = await import("../db/index");
  await getDb().transaction(async (tx) => {
    await assertActionCardWritableInTransaction(tx, serverId, messageId, confirmationVersion);
  });
}

export async function getActionCardConversionContext(
  tx: DatabaseExecutor,
  messageId: string,
): Promise<ActionCardConversionContext | null> {
  const [row] = await tx.select({
    sourceChannelId: actionCards.conversionSourceChannelId,
    serverId: actionCards.serverId,
    conversionJobId: actionCards.conversionJobId,
    conversionEpoch: actionCards.conversionEpoch,
    freezeState: actionCards.freezeState,
    confirmationVersion: actionCards.confirmationVersion,
  }).from(actionCards).where(eq(actionCards.messageId, messageId)).limit(1);
  if (!row || !row.sourceChannelId) return null;
  return row as ActionCardConversionContext;
}

/** Re-open a card only after a human explicitly confirms it in Joint view. */
export async function reconfirmActionCard(
  tx: DatabaseTransaction,
  args: { messageId: string; userId: string },
): Promise<{ metadata: ActionCardMetadata; confirmationVersion: number; card: ActionCardPreparedFacts }> {
  const [row] = await tx.select({
    id: actionCards.id,
    state: actionCards.state,
    freezeState: actionCards.freezeState,
    sourceChannelId: actionCards.conversionSourceChannelId,
    serverId: actionCards.serverId,
    actionMetadata: messages.actionMetadata,
  }).from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId)).where(eq(actionCards.messageId, args.messageId)).limit(1);
  if (!row) throw new ActionCardConversionFrozenError();
  if (!row.sourceChannelId) throw new ActionCardConversionFrozenError();

  // Reconfirmation is a writer, so the conversion lock must be acquired
  // before any authority/fence decision is trusted.  A conversion can release
  // its fence between an unlocked read and the update otherwise, reviving a
  // stale confirmation in the old transaction window.
  const lockTarget = await storedActionCardSourceTarget(tx, { serverId: row.serverId, sourceChannelId: row.sourceChannelId });
  await lockActionCardScope(tx, lockTarget.serverId, lockTarget.sourceChannelId);

  const [fresh] = await tx.select({
    id: actionCards.id,
    state: actionCards.state,
    freezeState: actionCards.freezeState,
    sourceChannelId: actionCards.conversionSourceChannelId,
    conversionEpoch: actionCards.conversionEpoch,
    actionType: actionCards.actionType,
    requesterUserId: actionCards.requesterUserId,
    createdAt: actionCards.createdAt,
    actionMetadata: messages.actionMetadata,
  }).from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId)).where(eq(actionCards.messageId, args.messageId)).limit(1);
  if (!fresh || fresh.sourceChannelId !== row.sourceChannelId) throw new ActionCardConversionFrozenError();
  if (fresh.freezeState !== "reconfirm_required") throw new ActionCardConversionFrozenError();
  // Confirming again would only re-open a card no path may complete any more.
  if (fresh.state === "prepared") assertActionCardNotExpired(fresh);
  const [source] = await tx.select({ type: channels.type }).from(channels).where(eq(channels.id, fresh.sourceChannelId)).limit(1);
  if (!source || source.type !== "joint") throw new ActionCardConversionFrozenError();
  const fence = await getActiveChannelConversionFence(tx, fresh.sourceChannelId);
  if (fence) throw new ActionCardConversionFrozenError(fence.conversionEpoch);
  const [updated] = await tx.update(actionCards).set({
    freezeState: "ready",
    confirmationVersion: sql`${actionCards.confirmationVersion} + 1`,
    reconfirmedAt: currentDate(),
    reconfirmedByUserId: args.userId,
    updatedAt: currentDate(),
  }).where(and(eq(actionCards.id, row.id), eq(actionCards.freezeState, "reconfirm_required"))).returning({ confirmationVersion: actionCards.confirmationVersion });
  if (!updated) throw new ActionCardReconfirmationRequiredError();
  // A card stored before cards carried `presentation.card` gets one here, like any read of it.
  const metadata = withStoredActionCardSpec(cardMetadataWithState(fresh.actionMetadata, "prepared", {
    reconfirmedAt: currentDate().toISOString(),
    confirmationVersion: updated.confirmationVersion,
  })) as ActionCardMetadata;
  await tx.update(messages).set({ actionMetadata: metadata, updatedAt: currentDate() }).where(eq(messages.id, args.messageId));
  // What the route serves the card with (servedActionCardMetadata); never stored.
  return { metadata, confirmationVersion: updated.confirmationVersion, card: { createdAt: fresh.createdAt, requesterUserId: fresh.requesterUserId } };
}
