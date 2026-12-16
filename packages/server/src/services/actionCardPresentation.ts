// `presentation` on an action card's metadata: the legacy fields
// (buildActionCardPresentation, unchanged) plus `card`, the card as data
// (`action-card.v1`, built by @botiverse/raft-shared's actionCardSpecBuilder).
//
// The server always builds the card and does not read the `action_card_spec`
// flag. The web renders every card from its spec; the App and older desktop
// builds ask that flag whether to, so its row stays on for them. Building
// never breaks a write: a card the builder or the emit parse refuses is left
// out (logged once per type) and the legacy fields go alone, which every
// client already renders.
//
// Agents never read `card` (spec §3.2): it is copy for human clients, every
// agent-facing message view drops it (withoutAgentHiddenActionCardSpec).
//
// A form card (a type with a form handler, actionCardForms.ts) carries the
// handler's forms, its button opens the first one (shared
// withActionCardForms, the same assembly measureQuestionCard measures), and its legacy fields
// refuse a generic approve (genericApprovalAllowed: false, plus a note), so a
// client that does not know forms never executes it without its values. A
// type that also completes by its own path (completesWithoutForm) keeps its
// own card when its forms do not fit.

import { isMessageUiKind } from "@botiverse/raft-shared";
import { withoutAgentHiddenMessageUi } from "./messageUi/agentMessageUiField";
import {
  actionCardSpecNames,
  actionCardSpecWithoutComputerNames,
  buildActionCardPresentation,
  buildActionCardSpec,
  buildParsedActionCardSpec,
  type ActionCardPresentation,
  type ActionCardResult,
  type ActionCardSpecBuildContext,
  type ActionCardSpecCard,
  type ActionCardSpecNames,
  type StoredActionCardAction,
  withActionCardForms,
  withAgentReadActionCardState,
  withServedActionCardState,
} from "@botiverse/raft-shared";
import { ACTION_CARD_FORM_LEGACY_WARNING, actionCardFormHandlerFor } from "./actionCardForms";

type Builder = (action: StoredActionCardAction, ctx: ActionCardSpecBuildContext) => ActionCardSpecCard;
let builderForTest: Builder | null = null;

/** Replace the card builder (null restores it), e.g. with one that throws. Test only. */
export function setActionCardSpecBuilderForTest(builder: Builder | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("action-card builder hooks are test-only");
  builderForTest = builder;
}

const loggedTypes = new Set<string>();
const loggedFormlessTypes = new Set<string>();

function logLeftOut(logged: Set<string>, what: string, type: string, outcome: { issues: { path: (string | number)[]; message: string }[]; error: unknown }): void {
  if (logged.has(type)) return;
  logged.add(type);
  console.warn(`[actionCards] ${what} left out`, {
    type,
    // Paths and schema messages only: never the card's text.
    issues: outcome.issues.slice(0, 5).map((issue) => `${issue.path.join(".")}: ${issue.message}`),
    error: outcome.error instanceof Error ? outcome.error.message : outcome.error ? String(outcome.error) : undefined,
  });
}

/** The card for `action`, as the emit parse returns it; null (logged once per type) when it cannot be built. */
export function actionCardSpecFor(action: StoredActionCardAction, ctx: ActionCardSpecBuildContext = {}): ActionCardSpecCard | null {
  const build: Builder = builderForTest ?? buildActionCardSpec;
  // Form handlers: agent types and server-built ones (a person's seats:add has none).
  const handler = actionCardFormHandlerFor(action?.type ?? "");
  const outcome = buildParsedActionCardSpec(action, ctx, handler
    ? (built, builtCtx) => withActionCardForms(build(built, builtCtx), handler.buildForm(built, builtCtx))
    : build);
  if (outcome.ok) return outcome.card;
  const type = typeof action?.type === "string" ? action.type : "unknown";
  if (handler?.completesWithoutForm) {
    // The type's own card, whose button completes it by the type's own path
    // (feedback:submit: the dialog). Its forms are left out: a submission is
    // then refused as naming no form the card has.
    const formless = buildParsedActionCardSpec(action, ctx, build);
    if (formless.ok) {
      logLeftOut(loggedFormlessTypes, "presentation.card forms", type, outcome);
      return formless.card;
    }
  }
  logLeftOut(loggedTypes, "presentation.card", type, outcome);
  return null;
}

/** The presentation to write with a card's metadata: the legacy fields, and `card` when it builds. */
export function actionCardPresentationFor(action: StoredActionCardAction, ctx: ActionCardSpecBuildContext = {}): ActionCardPresentation {
  const legacy = buildActionCardPresentation(action);
  const presentation = actionCardFormHandlerFor(action.type)
    ? { ...legacy, genericApprovalAllowed: false, warning: legacy.warning ? `${legacy.warning} ${ACTION_CARD_FORM_LEGACY_WARNING}` : ACTION_CARD_FORM_LEGACY_WARNING }
    : legacy;
  const card = actionCardSpecFor(action, ctx);
  return card ? { ...presentation, card } : presentation;
}

/** The names a stored presentation's card shows, for a card rebuilt on a state change. */
export function storedActionCardSpecNames(presentation: unknown): ActionCardSpecNames {
  const card = presentation && typeof presentation === "object" ? (presentation as { card?: unknown }).card : undefined;
  return card ? actionCardSpecNames(card) : {};
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Action-card metadata as read from storage, with `presentation.card` built
 * when the card was stored without one (before cards carried it). Pure: the
 * names are short ids and the server name is the one stored on the card.
 *
 * A card stored with no presentation at all (May to July 2026: 12k cards in
 * production, #proj-apps:#40) gets the whole envelope, the legacy fields and
 * the card together, as a card written today has, or nothing: half an
 * envelope would break older clients, which read the legacy fields. Without
 * this, those cards would draw view only: the web runs a card only from its
 * spec.
 *
 * A card with a presentation.card included is served with no computer's
 * name in it (actionCardSpecWithoutComputerNames): cards stored before cards
 * stopped writing them keep the name in their row, which this never
 * changes (no backfill; Tenny, #14234). Every exit that serves a card to a
 * client goes through here: the message reads (enrichWithSenderNames: a
 * channel, a thread, around a message, by activity, sync, by ids, and the
 * socket payloads built from them) and the card routes' answers.
 *
 * So it is also where a state some clients don't know is served as one they
 * do (shared ACTION_CARD_STATES_SERVED_AS: a declined request card, and a
 * question card a person closed, as `expired`); what is stored keeps the real
 * state. The message reads serve people and agents from one payload: an
 * agent's view of it is withoutAgentHiddenActionCardSpec's.
 */
export function withStoredActionCardSpec<T>(metadata: T): T {
  return withServedActionCardState(withStoredActionCardSpecOnly(withExternalAgentLoginServedState(withoutExternalInviteAddresses(metadata))));
}

/**
 * An `agent:create_external` card whose login is still `waiting` past its
 * claim window, served as `expired` (Tenny's note 2 on #18640): nothing
 * writes the expiry until a late claim arrives (externalAgentCardService
 * redraws then), so without this the card would say "Waiting … (within 24
 * hours)" for good. Its result and presentation are built again with
 * `login: "expired"`; the row is not rewritten. Anything else as is.
 */
export function withExternalAgentLoginServedState<T>(metadata: T, now: number = Date.now()): T {
  if (!isRecord(metadata) || metadata.kind !== "action-card") return metadata;
  const action = metadata.action;
  const result = metadata.result;
  if (!isRecord(action) || action.type !== "agent:create_external" || !isRecord(result) || result.kind !== "external-agent") return metadata;
  if (result.login !== "waiting" || typeof result.loginClaimExpiresAt !== "string") return metadata;
  const deadline = Date.parse(result.loginClaimExpiresAt);
  if (!Number.isFinite(deadline) || now <= deadline) return metadata;
  const expired = { ...result, login: "expired" } as ActionCardResult;
  let presentation: ActionCardPresentation | null = null;
  try {
    presentation = actionCardPresentationFor(action as StoredActionCardAction, {
      result: expired,
      names: storedActionCardSpecNames(metadata.presentation),
      ...(typeof metadata.requesterAgentId === "string" ? { requesterAgentId: metadata.requesterAgentId } : {}),
      ...(typeof metadata.targetServerName === "string" ? { serverName: metadata.targetServerName } : {}),
    });
  } catch {
    return { ...metadata, result: expired } as T;
  }
  return { ...metadata, result: expired, presentation } as T;
}

/**
 * A `channel:invite_external` card's metadata without its addresses
 * (#wg-rbac:#123, Warden ca4a0ab4): its action with `addresses`, their count,
 * in place of `emails`, and its presentation built again from that action
 * (the legacy fields and the card of a card stored with `emails` listed
 * them). Cards prepared since keep the addresses off the message
 * (externalInviteCard.ts externalInviteCardToStore), so this only changes
 * cards prepared before, on servers where the card's flag was on: every exit
 * that serves a card passes here (withStoredActionCardSpec,
 * withoutAgentHiddenActionCardSpec), and a mark-executed writes the card
 * back without them. The row itself is not rewritten (no backfill).
 * Anything else is returned as is.
 */
export function withoutExternalInviteAddresses<T>(metadata: T): T {
  if (!isRecord(metadata) || metadata.kind !== "action-card") return metadata;
  const action = metadata.action;
  if (!isRecord(action) || action.type !== "channel:invite_external" || !Object.hasOwn(action, "emails")) return metadata;
  const { emails, ...rest } = action;
  const stripped = { ...rest, addresses: Array.isArray(emails) ? emails.length : 0 } as StoredActionCardAction;
  const { presentation: _listed, ...withoutPresentation } = metadata;
  let presentation: ActionCardPresentation | null = null;
  try {
    presentation = actionCardPresentationFor(stripped, {
      names: storedActionCardSpecNames(_listed),
      result: (isRecord(metadata.result) ? metadata.result : null) as ActionCardResult | null,
      ...(typeof metadata.requesterAgentId === "string" ? { requesterAgentId: metadata.requesterAgentId } : {}),
      ...(typeof metadata.targetServerName === "string" ? { serverName: metadata.targetServerName } : {}),
    });
  } catch {
    // Served with no presentation rather than the one that lists the addresses.
  }
  return { ...withoutPresentation, action: stripped, ...(presentation ? { presentation } : {}) } as T;
}

function withStoredActionCardSpecOnly<T>(metadata: T): T {
  if (!isRecord(metadata) || metadata.kind !== "action-card") return metadata;
  const presentation = metadata.presentation;
  if (isRecord(presentation) && presentation.card !== undefined) {
    const card = actionCardSpecWithoutComputerNames(presentation.card);
    return card === presentation.card ? metadata : { ...metadata, presentation: { ...presentation, card } };
  }
  const action = metadata.action;
  if (!isRecord(action) || typeof action.type !== "string") return metadata;
  const ctx: ActionCardSpecBuildContext = {
    result: (isRecord(metadata.result) ? metadata.result : null) as ActionCardResult | null,
    ...(typeof metadata.targetServerName === "string" ? { serverName: metadata.targetServerName } : {}),
    // A person's card names who asked (seats:add's note).
    ...(typeof metadata.requesterUserId === "string" ? { requesterUserId: metadata.requesterUserId } : {}),
  };
  if (!isRecord(presentation)) {
    const envelope = wholeActionCardPresentation(action as StoredActionCardAction, ctx);
    return envelope ? { ...metadata, presentation: envelope } : metadata;
  }
  const card = actionCardSpecFor(action as StoredActionCardAction, ctx);
  return card ? { ...metadata, presentation: { ...presentation, card } } : metadata;
}

/** The legacy fields and the card for a card stored with no presentation; null unless the card builds. */
function wholeActionCardPresentation(action: StoredActionCardAction, ctx: ActionCardSpecBuildContext): ActionCardPresentation | null {
  let envelope: ActionCardPresentation | undefined;
  try {
    envelope = actionCardPresentationFor(action, ctx);
  } catch {
    // The legacy fields of a row this old may not build; it keeps no presentation, as before.
    return null;
  }
  // A type with no legacy builder (migration:export) has no envelope at all.
  return isRecord(envelope) && envelope.card ? envelope : null;
}

/**
 * Action-card metadata as an agent may read it: without `presentation.card`,
 * without an invite card's addresses (withoutExternalInviteAddresses), without
 * a request card's refusal sentence (withoutRefusalMessage), and with a closed question card's state as stored (`closed`), whether it
 * comes from storage or from a read built for people's clients, which has it
 * as `expired` (shared withAgentReadActionCardState). Every agent-facing
 * exit of a card passes here (and a generated view's metadata, #proj-chat:#74,
 * which leaves with its kind only: withoutAgentHiddenMessageUi): the Agent API's message envelope, an agent's
 * own mutation answers, prepare and withdraw, the legacy machine-key routes.
 */
export function withoutAgentHiddenActionCardSpec<T>(metadata: T): T {
  // #proj-chat:#74: a generated view's source and snapshot never reach an agent either; this is the same exit.
  if (isMessageUiKind(metadata)) return withoutAgentHiddenMessageUi(metadata);
  if (!isRecord(metadata) || metadata.kind !== "action-card") return metadata;
  const read = withAgentReadActionCardState(withoutRefusalMessage(withExternalAgentLoginServedState(withoutExternalInviteAddresses(metadata))));
  const presentation = read.presentation;
  if (!isRecord(presentation) || !Object.hasOwn(presentation, "card")) return read;
  const { card: _card, ...legacy } = presentation;
  return { ...read, presentation: legacy };
}

/**
 * A `request:prepare` card without its refusal's sentence (`refusal.message`):
 * the route wrote it to the person it ran as, with their visibility, and the
 * people in the conversation read it on the card (Tenny, #triage:#700); the
 * preparing agent hears the code, as its reply says, and reads no more of the
 * route's answer than that.
 */
function withoutRefusalMessage<T>(metadata: T): T {
  if (!isRecord(metadata)) return metadata;
  const action = metadata.action;
  if (!isRecord(action) || action.type !== "request:prepare" || !isRecord(action.refusal) || !Object.hasOwn(action.refusal, "message")) return metadata;
  const { message: _message, ...refusal } = action.refusal;
  return { ...metadata, action: { ...action, refusal } };
}

/** A message row as an agent may read it: its action-card metadata without `presentation.card`. */
export function messageWithoutAgentHiddenActionCardSpec<T>(message: T): T {
  if (!isRecord(message) || !Object.hasOwn(message, "actionMetadata")) return message;
  const actionMetadata = withoutAgentHiddenActionCardSpec(message.actionMetadata);
  return actionMetadata === message.actionMetadata ? message : { ...message, actionMetadata };
}
