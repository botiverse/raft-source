import { isOwnerDispatch } from "../services/ownerDispatchMark";
import { type OwnerConfirmRequest } from "../services/ownerRouteDispatch";
import { clientIpForRateLimit } from "../lib/clientIpForRateLimit";
import { assertChannelWritableInTransaction } from "../services/channelConversionFenceService";
// User-facing API for committing action cards.
//
// Mounted at /api/actions after requireAuth + requireServer.
//
// Two endpoints:
// - POST /:messageId/execute: agent fully prefilled the action; click runs
//   the underlying create under the user's identity. Each card kind declares
//   the second step it takes (services/actionCardSecondFactor.ts); without it,
//   403 `second_factor_step_up_required` with the methods, and nothing runs.
// - POST /:messageId/mark-executed: dialog-driven flow (channel:create,
//   agent:create, channel:add_member; integration:connect_mcp's picker)
//   — frontend ran the regular create dialog/API and now records the
//   resource reference so the card flips to Done.

import { Router, type Router as RouterType } from "express";
import { setRequestTraceErrorCode } from "../middleware/requestObservability";
import { z } from "zod";
import type { Request, RequestHandler, Response } from "express";
import type { Server as SocketServer } from "socket.io";
import * as actionCardsService from "../services/actionCardsService";
import * as seatRequestService from "../services/seatRequestService";
import * as productEventsService from "../services/productEventsService";
import { requestClient, requestClientPlatform } from "../services/productEventContext";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { actionCards, messages } from "../db/schema";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import {
  ACTION_CARD_ALREADY_EXECUTED_ERROR_CODE,
  ACTION_CARD_FORM_INVALID_ERROR_CODE,
  AGENT_UPGRADE_CARD_GATES,
  PREPARED_REQUEST_ACTION_TYPE,
  SEAT_REQUEST_REASON_MAX_LENGTH,
  asServerId,
  createExternalAgentFromCardRequestSchema,
  isPlainEndableCardType,
  seatsAddPurposeSchema,
  type ActionCardAction,
  type ActionCardAlreadyExecutedBody,
  type ActionCardConfirmationVersionMismatchBody,
  type ActionCardEndedBody,
  type ActionCardFormInvalidBody,
  type ActionCardFormSubmission,
} from "@botiverse/raft-shared";
import { ActionCardConfirmationVersionMismatchError, reconfirmActionCard } from "../services/actionCardConversionService";
import { withStoredActionCardSpec } from "../services/actionCardPresentation";
import { servedActionCardMetadata } from "../services/actionCardExpiry";
import { sendJsonServerError } from "./errorResponse";
import { webSessionFamilyOf } from "../services/sessionService";
import { RefusalError, isRefusalStatus, refuse, sentenceQuoting } from "../lib/refusal";
import { actionCardSecondFactorRefusal } from "../services/actionCardSecondFactor";
import * as messageService from "../services/messageService";
import { CapacityLimitError } from "../services/planService";
import { AssistantReservedHandleError, HandleConfusableError, isPrincipalHandleConflictError } from "../services/principalHandleService";
import { FencedAuthorizationDeniedError, ServerMembershipRevokedError } from "../lib/actorMembershipFence";
import { guardUuidPathParams } from "../lib/uuidPathParams";
import { listToAnswer } from "../services/toAnswerList";

/**
 * The owner a person's request goes to. Optional: for a member the server
 * hides its people from, the server picks the owner and doesn't read this
 * (seatRequestService.ownerToAsk); anyone else must name one.
 */
const requestOwnerSchema = z.uuid().optional();
/** POST /api/actions/seat-requests (seatRequestService.requestSeats). */
const seatRequestBodySchema = z.strictObject({
  ownerUserId: requestOwnerSchema,
  purpose: seatsAddPurposeSchema,
  reason: z.string().max(SEAT_REQUEST_REASON_MAX_LENGTH).optional(),
});
/** POST /api/actions/upgrade-requests (seatRequestService.requestUpgrade); the reason's own rules are plan:upgrade's. */
const upgradeRequestBodySchema = z.strictObject({
  ownerUserId: requestOwnerSchema,
  reason: z.string().max(2000),
  gate: z.enum(AGENT_UPGRADE_CARD_GATES).optional(),
});

export const actionsRouter: RouterType = Router();
/**
 * What a card message that doesn't exist answers (assertActionCardVisibleToUser's
 * ActionCardError body). A :messageId that is no uuid names no card: it gets the
 * same 404 before its handler, not the uuid cast's 500 (#proj-deploy:#77).
 */
const CARD_MESSAGE_NOT_FOUND_REFUSAL = { code: "NOT_FOUND", error: "Card message not found" } as const;
guardUuidPathParams(actionsRouter, { messageId: CARD_MESSAGE_NOT_FOUND_REFUSAL });

/** A seat or upgrade request's body that doesn't parse: the schema's first message (the fallback when there is none, or it can't be a refusal sentence). */
function refuseInvalidBody(res: Response, message: string | undefined): void {
  const fallback = "The request is not valid";
  refuse(res, 400, { code: "INVALID_REQUEST", error: message === undefined ? fallback : sentenceQuoting([message], message, fallback) });
}

function getIo(req: Request): SocketServer | null {
  return (req.app.get("io") ?? null) as SocketServer | null;
}

function getOrchestrator(req: Request): AgentOrchestrator | null {
  return (req.app.get("agentOrchestrator") ?? null) as AgentOrchestrator | null;
}

/** A stale-version press on this route's card: the card as served now, to redraw from (actionCardsService). */
function withCurrentCardOnVersionMismatch(req: Request, err: unknown): Promise<void> {
  return actionCardsService.withCurrentCardOnVersionMismatch(err, { messageId: String(req.params.messageId), serverId: req.serverId, userId: req.userId });
}

function handleError(req: Request, res: Response, err: unknown): void {
  // A historical joint task's conversation, from a participant workspace: refused as a send or a reaction there is.
  if (err instanceof actionCardsService.ActionCardConversationReadOnlyError) {
    refuse(res, 403, { code: err.code, error: err.message });
    return;
  }
  // The kind's second step (services/actionCardSecondFactor.ts): the same body
  // as every gated route (routes/secondFactor.ts), so the client steps up and retries.
  if (err instanceof actionCardsService.ActionCardSecondFactorRequiredError) {
    // refusal-ok: top-level `methods`, the step-up body every gated route answers (routes/secondFactor.ts)
    res.status(403).json({ error: err.message, code: "second_factor_step_up_required", methods: err.methods });
    return;
  }
  // form.v1 (spec §3.4): 422 FORM_INVALID carries the issues, 409
  // ALREADY_EXECUTED the card; FORM_REQUIRED (422) is a plain ActionCardError.
  if (err instanceof actionCardsService.ActionCardFormInvalidError) {
    const body: ActionCardFormInvalidBody = { error: err.message, code: ACTION_CARD_FORM_INVALID_ERROR_CODE, errorCode: ACTION_CARD_FORM_INVALID_ERROR_CODE, issues: err.issues };
    res.status(err.status).json(body);
    return;
  }
  // A press on a plain card its agent withdrew or a person closed: its own code and the card, to redraw from.
  if (err instanceof actionCardsService.ActionCardEndedError) {
    setRequestTraceErrorCode(res, err.code);
    const body: ActionCardEndedBody = {
      error: err.message,
      code: err.code as ActionCardEndedBody["code"],
      errorCode: err.code as ActionCardEndedBody["code"],
      metadata: withStoredActionCardSpec(err.metadata),
    };
    res.status(err.status).json(body);
    return;
  }
  // A press under a confirmation version the card has moved past (reopened, confirmed again): any card type,
  // with the card as served now when the route attached it (withCurrentCardOnVersionMismatch), to redraw from.
  if (err instanceof ActionCardConfirmationVersionMismatchError) {
    setRequestTraceErrorCode(res, err.code);
    const body: ActionCardConfirmationVersionMismatchBody = {
      error: err.message,
      code: err.code,
      errorCode: err.code,
      ...(err.metadata ? { metadata: err.metadata } : {}),
    };
    res.status(err.status).json(body);
    return;
  }
  if (err instanceof actionCardsService.ActionCardAlreadyExecutedError) {
    const body: ActionCardAlreadyExecutedBody = {
      error: err.message,
      code: ACTION_CARD_ALREADY_EXECUTED_ERROR_CODE,
      errorCode: ACTION_CARD_ALREADY_EXECUTED_ERROR_CODE,
      metadata: withStoredActionCardSpec(err.metadata),
    };
    res.status(err.status).json(body);
    return;
  }
  // The body's own code on the request span too (a card message's
  // NOT_FOUND had none there). Every error body here (4xx refusals, and the
  // typed errors' 5xx) carries the code as both `code` (the refusal
  // envelope's name) and `errorCode` (older clients').
  if (err instanceof actionCardsService.ActionCardError) {
    setRequestTraceErrorCode(res, err.code);
    res.status(err.status).json({ error: err.message, code: err.code, errorCode: err.code });
    return;
  }
  if (err && typeof err === "object" && "status" in err && "code" in err && "message" in err) {
    const typed = err as { status: number; code: string; message: string; details?: Record<string, unknown> };
    // `details`: more of the refusal beside it (a request card's route refusal: routeStatus, routeCode, the card as served).
    const details = typed.details && typeof typed.details === "object"
      ? { ...typed.details, ...(typed.details.metadata ? { metadata: withStoredActionCardSpec(typed.details.metadata) } : {}) }
      : {};
    setRequestTraceErrorCode(res, typed.code);
    res.status(typed.status).json({ ...details, error: typed.message, code: typed.code, errorCode: typed.code });
    return;
  }
  sendJsonServerError(req, res, { error: "Internal error", logPrefix: "[actions] unexpected error:", err });
}

actionsRouter.post("/migration-export", async (req, res) => {
  void req;
  refuse(res, 410, { code: "migration_action_card_not_supported", error: "Migration action cards are no longer supported. Use POST /api/agents/:agentId/migrate." });
});

/**
 * A card behind the plan's history window is not this person's to act on
 * (services/historyWindow.ts). Visibility first, so a card they can't see is
 * never said to exist; both refuse 404 through the error handler
 * (actionCardsService.assertActionCardUsableByUser, the rule a card dialog's
 * write uses too). Cards keep their own visibility rule
 * (services/messageResourceAccess.ts wraps the message one). Returns the
 * card's action type from the same read.
 */
async function cardInHistoryWindow(req: Request): Promise<{ actionType: string | null }> {
  const { actionType } = await actionCardsService.assertActionCardUsableByUser({
    messageId: String(req.params.messageId),
    serverId: req.serverId!,
    userId: req.userId!,
  });
  return { actionType };
}

/** The app's product feedback limiter (app.ts), the one `/api/product-feedback` is mounted behind. */
export const PRODUCT_FEEDBACK_LIMITER = "productFeedbackLimiter";
/** The app's per-person limit on answering question cards (app.ts; question-card spec §5.7). */
export const QUESTION_ANSWER_LIMITER = "questionAnswerLimiter";
/** How many question-card answers one person may send an hour (spec §5.7). */
export const QUESTION_ANSWER_RATE_LIMIT_PER_HOUR = 120;

/**
 * A feedback card's form files the feedback as the dialog does, so it spends
 * the dialog's per-person budget: the same limiter instance (its store and
 * key), run before execute so a refused send never reaches Hands or the card.
 * Every attempt counts, as on the dialog, including a retry after Hands
 * failed. A question card's answer spends the person's answer budget
 * (QUESTION_ANSWER_LIMITER) the same way. False once it answered (429, the
 * limiter's body).
 */
async function withinLimit(req: Request, res: Response, key: typeof PRODUCT_FEEDBACK_LIMITER | typeof QUESTION_ANSWER_LIMITER): Promise<boolean> {
  const limiter = req.app.get(key) as RequestHandler | undefined;
  if (!limiter) {
    res.status(500).json({ error: "The rate limiter is unavailable" });
    return false;
  }
  return new Promise<boolean>((resolve, reject) => {
    // next() lets it through; a refusal sends the 429 without calling next.
    Promise.resolve(limiter(req, res, (err?: unknown) => (err === undefined ? resolve(true) : reject(err))))
      .then(() => resolve(false), reject);
  });
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const carriesForm = (body: Record<string, unknown>): boolean => Object.hasOwn(body, "form") && body.form !== undefined;

/**
 * `form` on an execute body: exactly `{ id: string, values: object }`, else
 * 400. What the values hold is checked against the card's form (422).
 */
function parseExecuteForm(body: Record<string, unknown>): ActionCardFormSubmission | undefined {
  if (!carriesForm(body)) return undefined;
  const form = body.form;
  const shaped = isPlainObject(form)
    && Object.keys(form).every((key) => key === "id" || key === "values")
    && typeof form.id === "string"
    && isPlainObject(form.values);
  if (!shaped) {
    throw new actionCardsService.ActionCardError(400, "INVALID_FORM_SUBMISSION", "form must be { id: string, values: object } with no other keys");
  }
  return { id: form.id as string, values: form.values as ActionCardFormSubmission["values"] };
}

// POST /api/actions/:messageId/execute
actionsRouter.post("/:messageId/execute", async (req, res) => {
  try {
    const card = await cardInHistoryWindow(req);
    const body = (isPlainObject(req.body) ? req.body : {}) as { expectedState?: unknown; expectedConfirmationVersion?: unknown } & Record<string, unknown>;
    // Only a feedback card's form: other cards, and an execute without a form, are not feedback sends.
    if (carriesForm(body) && card.actionType === "feedback:submit" && !await withinLimit(req, res, PRODUCT_FEEDBACK_LIMITER)) return;
    if (carriesForm(body) && card.actionType === "question:ask" && !await withinLimit(req, res, QUESTION_ANSWER_LIMITER)) return;
    // A request a request-card Confirm dispatched never runs a card itself (no dispatch inside a dispatch).
    const runsOwnRoute = card.actionType === PREPARED_REQUEST_ACTION_TYPE;
    if (isOwnerDispatch(req)) {
      refuse(res, 403, { code: "OWNER_ACTION_NESTED_DISPATCH", error: "An action an assistant asked for can't confirm another one" });
      return;
    }
    // The card's Create agent: the dialog's own confirm with the card as proposed (one code path, every check of it).
    if (card.actionType === "agent:create_external") {
      await confirmExternalAgentCardRoute(req, res, {
        from: "execute",
        expectedConfirmationVersion: typeof body.expectedConfirmationVersion === "number" ? body.expectedConfirmationVersion : undefined,
      });
      return;
    }
    const form = parseExecuteForm(body);
    if (card.actionType === PREPARED_REQUEST_ACTION_TYPE && form) {
      // RFC 085: a request card is decided by its own paths: Decline ends it without running anything
      // (preparedRequestCards.ts), Confirm runs its request as this person (preparedRequestCommit.ts).
      const requestCards = await import("../services/preparedRequestCards");
      const decision = requestCards.preparedRequestDecisionOf(form);
      const decided = decision === "decline"
        ? await requestCards.declinePreparedRequestCard({
          messageId: req.params.messageId, serverId: req.serverId!, userId: req.userId!, form, io: getIo(req), orchestrator: getOrchestrator(req),
        })
        : decision === "confirm"
          ? await (await import("../services/preparedRequestCommit")).confirmPreparedRequestCard({
            messageId: req.params.messageId, serverId: req.serverId!, userId: req.userId!, webSessionFamilyId: webSessionFamilyOf(req), form,
            ...(typeof body.expectedConfirmationVersion === "number" ? { expectedConfirmationVersion: body.expectedConfirmationVersion } : {}),
            ownerRequest: ownerConfirmRequestOf(req), io: getIo(req), orchestrator: getOrchestrator(req),
          })
          : null;
      if (decided) {
        res.json({ messageId: decided.messageId, metadata: withStoredActionCardSpec(decided.metadata) });
        return;
      }
    }
    if (card.actionType === PREPARED_REQUEST_ACTION_TYPE) {
      // Without a decision (no form, or another value): execute's own answer (a form card's FORM_REQUIRED or
      // FORM_INVALID), unless the card waits to be confirmed again after its summary changed.
      await (await import("../services/preparedRequestCards")).assertPreparedRequestCardConfirmable(req.params.messageId);
    }
    const expectedState =
      body.expectedState === "prepared" || body.expectedState === "executed"
        ? body.expectedState
        : undefined;
    const out = await actionCardsService.executeActionCard({
      messageId: req.params.messageId,
      serverId: req.serverId!,
      userId: req.userId!,
      webSessionFamilyId: webSessionFamilyOf(req),
      expectedState,
      expectedConfirmationVersion: typeof body.expectedConfirmationVersion === "number" ? body.expectedConfirmationVersion : undefined,
      ...(form ? { form } : {}),
      // A form handler's client facts (a feedback form files them): the
      // request's headers only, never the body.
      client: requestClient(req.get("x-raft-client-platform"), req.get("user-agent")),
      // A request card's Confirm runs the stored route as this very person
      // (their Authorization header, through the app): preparedRequestCards.ts.
      ...(runsOwnRoute && form ? { ownerRequest: ownerConfirmRequestOf(req) } : {}),
      io: getIo(req),
      orchestrator: getOrchestrator(req),
    });
    // An idempotent replay answers with the stored card, which may predate presentation.card.
    res.json({ messageId: out.messageId, metadata: withStoredActionCardSpec(out.metadata) });
  } catch (err) {
    await withCurrentCardOnVersionMismatch(req, err);
    handleError(req, res, err);
  }
});

// POST /api/actions/:messageId/close
//
// The `close` press (action-card.v1 schemaVersion 11; actionCardSpec.ts
// ActionCardSpecAction). A person who may answer a question card closes it
// without answering (actionCardsService.closeQuestionCard): the card ends
// `closed`, and its agent is told. A channel:invite_external card's Decline is
// the same press (actionCardsService.declineExternalInviteCard): only the
// host's owner or admin, and nothing is sent. A plain card
// (PLAIN_ENDABLE_CARD_TYPES) is closed by whoever may press it, a no for that
// request (actionCardsService.closePlainActionCard). No body. Idempotent: a card that
// already ended (answered, handled, withdrawn, closed, stored expired) answers
// 200 with the card as it is and `alreadyEnded: true`, and nothing changes.
// 403: this person may not; 409: a conversation move holds the card, or its
// type has no close.
actionsRouter.post("/:messageId/close", async (req, res) => {
  try {
    const card = await cardInHistoryWindow(req);
    const close = card.actionType === "channel:invite_external"
      ? actionCardsService.declineExternalInviteCard
      : isPlainEndableCardType(card.actionType)
        ? actionCardsService.closePlainActionCard
        : actionCardsService.closeQuestionCard;
    const out = await close({
      messageId: req.params.messageId,
      serverId: req.serverId!,
      userId: req.userId!,
      io: getIo(req),
      orchestrator: getOrchestrator(req),
    });
    res.json({ messageId: out.messageId, metadata: withStoredActionCardSpec(out.metadata), ...(out.alreadyEnded ? { alreadyEnded: true } : {}) });
  } catch (err) {
    handleError(req, res, err);
  }
});

/**
 * The live Confirm request, as a request card's Confirm runs the stored
 * route (preparedRequestCards.ts): its Authorization, Cookie and Origin
 * only (the route runs in the card's own server, never this request's
 * X-Server-Id), and the owner's address as the rate limits read it. Held
 * for this request only; nothing of it is stored with the card.
 */
function ownerConfirmRequestOf(req: Request): OwnerConfirmRequest {
  const headers: OwnerConfirmRequest["headers"] = {};
  const authorization = req.get("authorization");
  const cookie = req.get("cookie");
  const origin = req.get("origin");
  if (authorization) headers.authorization = authorization;
  if (cookie) headers.cookie = cookie;
  if (origin) headers.origin = origin;
  return { app: req.app as unknown as OwnerConfirmRequest["app"], headers, clientIp: clientIpForRateLimit(req) };
}

// POST /api/actions/:messageId/event
//
// Client-emitted product-funnel events for an action card. Whitelist is
// narrow and split by emitter:
//
//   - `action_card.open` / `action_card.dismiss` — dialog open + close-
//     without-submit signals. Always client-emitted.
//   - `action_card.execute_attempt` / `action_card.execute_fail` —
//     dialog-driven submit lifecycle (CreateAgentDialog /
//     CreateChannelDialog / AddMembersDialog). The dialogs run their own
//     create API and don't reach `mark-executed` on failure, so the FE
//     emits these directly. Per Dozy guardrail (msg=a1dbc464):
//     `execute_success` is NEVER client-emittable — it must come from the
//     server-authoritative path (executeActionCard / markActionCardExecuted)
//     so a client can't manufacture funnel "successes".
//   - `action_card.expired` — system-only (cron); not in client whitelist.
//
// The DB check constraint is the second line of defense.
//
// We also gate the request to a real action card the user has channel
// access to — otherwise anyone could pollute someone else's funnel by
// posting to a random card message id. Per Leiysky/Dozy review
// (msg=086dc014 / msg=9d0f10bd): orphan UUID probes belong to security/API
// metrics, NOT to product_events.
//
// `subject_id` is the canonical `action_cards.id`, NOT the carrier message
// id (Dozy + meichen msg=174ba78c). FE only knows the message id; we
// resolve it here.
//
// `metadata.action_type` is ALWAYS derived server-side from the validated
// card metadata; any client-supplied `action_type` is dropped. Same for
// `error_code` / `http_status` from server-side classification on the
// inline path. Client may supply `error_class` (low-cardinality enum) on
// `execute_fail` and `dismiss_reason` on `dismiss`.
const CLIENT_EVENT_TYPES = new Set([
  "action_card.open",
  "action_card.dismiss",
  "action_card.execute_attempt",
  "action_card.execute_fail",
]);

const ACTION_CARD_ERROR_CLASSES = new Set([
  "validation",
  "permission",
  "not_found",
  "conflict",
  "network",
  "unknown",
]);

actionsRouter.post("/:messageId/event", async (req, res) => {
  try {
    const body = (req.body ?? {}) as {
      eventType?: unknown;
      metadata?: unknown;
      idempotencyKey?: unknown;
    };
    if (typeof body.eventType !== "string" || !CLIENT_EVENT_TYPES.has(body.eventType)) {
      refuse(res, 400, {
        code: "invalid_request",
        error:
          "eventType must be one of action_card.open, action_card.dismiss, action_card.execute_attempt, action_card.execute_fail",
      });
      return;
    }

    // Visibility first, as execute/reconfirm (cardInHistoryWindow): an
    // unknown id, a message in a channel this person can't read, and a card
    // behind the history window all get the visibility check's own refusal,
    // so an outsider holding a message id never learns whether it exists or
    // is a card. Only a message they can see is then said not to be a card.
    await cardInHistoryWindow(req);
    const db = getDb();
    const [row] = await db.select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, req.params.messageId));
    const meta = (row?.actionMetadata ?? null) as { kind?: string; action?: ActionCardAction } | null;
    if (!meta || meta.kind !== "action-card") {
      throw new actionCardsService.ActionCardError(400, "NOT_ACTION_CARD", "Message is not an action card");
    }

    // Resolve carrier message id → canonical action_cards.id. This is the
    // grain agreed with Dozy + meichen (msg=174ba78c): subject_id is the
    // product entity, not its message surface.
    const [cardRow] = await db
      .select({ id: actionCards.id })
      .from(actionCards)
      .where(eq(actionCards.messageId, req.params.messageId));
    if (!cardRow) {
      // Card row missing for an action-card-typed message is a corruption
      // signal — refuse rather than silently emit with a stale subject id.
      refuse(res, 404, { code: "action_card_not_found", error: "Action card row not found for message" });
      return;
    }

    // Filter metadata to known low-cardinality fields only — clients must
    // not be able to dump arbitrary JSON into the funnel table. Each
    // recognised field is type-checked.
    const safeMetadata: productEventsService.ActionCardEventMetadata = {};
    const m = (body.metadata ?? {}) as Record<string, unknown>;
    if (
      m.dismiss_reason === "close_button" ||
      m.dismiss_reason === "esc" ||
      m.dismiss_reason === "backdrop" ||
      m.dismiss_reason === "route_change"
    ) {
      safeMetadata.dismiss_reason = m.dismiss_reason;
    }
    if (typeof m.latency_ms === "number" && m.latency_ms >= 0 && m.latency_ms < 1_000_000) {
      safeMetadata.latency_ms = Math.round(m.latency_ms);
    }

    // `action_type` is ALWAYS derived from validated server-side card
    // metadata. Any `m.action_type` from the client payload is ignored —
    // letting the client pick this dimension would give them a free knob
    // to spoof funnel groupings (Dozy / meichen review 2026-05-13).
    if (
      meta.action?.type === "channel:create" ||
      meta.action?.type === "agent:create" ||
      meta.action?.type === "channel:add_member" ||
      meta.action?.type === "channel:invite_external" ||
      meta.action?.type === "integration:approve_agent_login" ||
      meta.action?.type === "integration:install_marketplace_app" ||
      meta.action?.type === "integration:register_app" ||
      meta.action?.type === "integration:update_app_registration" ||
      meta.action?.type === "feedback:submit" ||
      meta.action?.type === "plan:upgrade"
    ) {
      safeMetadata.action_type = meta.action.type;
    }

    // `error_class` (low-cardinality bucket) accepted on execute_fail only.
    // Raw `error_message` is NEVER accepted from clients — same boundary
    // as the server-side classifier. `error_code` accepted only as a
    // bounded-length categorical refiner.
    if (body.eventType === "action_card.execute_fail") {
      if (typeof m.error_class === "string" && ACTION_CARD_ERROR_CLASSES.has(m.error_class)) {
        safeMetadata.error_class = m.error_class as productEventsService.ActionCardErrorClass;
      }
      if (typeof m.error_code === "string" && m.error_code.length > 0 && m.error_code.length <= 64) {
        safeMetadata.error_code = m.error_code;
      }
      if (typeof m.http_status === "number" && m.http_status >= 100 && m.http_status < 600) {
        safeMetadata.http_status = Math.round(m.http_status);
      }
    }

    const idempotencyKey =
      typeof body.idempotencyKey === "string" && body.idempotencyKey.length > 0 && body.idempotencyKey.length <= 128
        ? body.idempotencyKey
        : undefined;

    await productEventsService.recordActionCardEvent({
      cardId: cardRow.id,
      eventType: body.eventType as productEventsService.ActionCardEventType,
      actor: { type: "human", id: req.userId! },
      source: "web",
      idempotencyKey,
      metadata: safeMetadata,
      platform: requestClientPlatform(req.get("x-raft-client-platform"), req.get("user-agent")),
    });

    res.status(204).end();
  } catch (err) {
    handleError(req, res, err);
  }
});

// POST /api/actions/:messageId/mark-executed
//
// Used by the dialog-driven flows: channel:create, agent:create and
// channel:add_member open the existing create dialog with prefilled fields,
// integration:connect_mcp its connection picker. The user submits via the
// regular API (e.g. POST /api/agents), and on success the frontend calls this
// endpoint with the resulting resource reference so the card flips to Done
// with a link.
actionsRouter.post("/:messageId/mark-executed", async (req, res) => {
  try {
    await cardInHistoryWindow(req);
    const body = (req.body ?? {}) as { result?: unknown };
    if (!body.result || typeof body.result !== "object") {
      refuse(res, 400, { code: "invalid_request", error: "result is required" });
      return;
    }
    const out = await actionCardsService.markActionCardExecuted({
      messageId: req.params.messageId,
      serverId: req.serverId!,
      userId: req.userId!,
      result: body.result as Parameters<typeof actionCardsService.markActionCardExecuted>[0]["result"],
      expectedConfirmationVersion: typeof (body as { expectedConfirmationVersion?: unknown }).expectedConfirmationVersion === "number"
        ? (body as { expectedConfirmationVersion: number }).expectedConfirmationVersion
        : undefined,
      io: getIo(req),
      orchestrator: getOrchestrator(req),
    });
    // An idempotent replay answers with the stored card, which may predate presentation.card.
    res.json({ messageId: out.messageId, metadata: withStoredActionCardSpec(out.metadata) });
  } catch (err) {
    await withCurrentCardOnVersionMismatch(req, err);
    handleError(req, res, err);
  }
});

/**
 * The one refusal of GET /:messageId/external-invite-addresses, whatever the
 * reason (anti-probe): what a card message that doesn't exist answers.
 */
const EXTERNAL_INVITE_ADDRESSES_REFUSAL = CARD_MESSAGE_NOT_FOUND_REFUSAL;

// GET /api/actions/:messageId/external-invite-addresses
//
// An open channel:invite_external card's addresses, `{ emails }`, for the
// person about to send them from the "Invite people outside" dialog
// (#wg-rbac:#123; Warden ca4a0ab4, cindyz f9bdbd5b). The card's message
// carries only their count; this is the one read of the addresses, and only
// for someone who may send them: a person who can see the card and holds
// federateChannels on its host server, the check its mark-executed and
// Decline run (actionCardsService.readExternalInviteCardAddresses), while the
// card is open. Anyone or anything else (a member without the right, a Guest,
// another server's reader, a card handled, declined or expired, another card
// type, no card, the flag off) gets the same 404 a missing card gets; an
// agent's key is refused before this as on every web route. Never cached.
actionsRouter.get("/:messageId/external-invite-addresses", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const emails = await actionCardsService.readExternalInviteCardAddresses({
      messageId: String(req.params.messageId),
      serverId: req.serverId!,
      userId: req.userId!,
    });
    if (!emails) {
      refuse(res, 404, EXTERNAL_INVITE_ADDRESSES_REFUSAL);
      return;
    }
    res.json({ emails });
  } catch (err) {
    handleError(req, res, err);
  }
});

// "To answer" (待回答, #triage:#654; services/toAnswerList.ts,
// docs/contracts/to-answer.md): the open question and request cards waiting
// on the caller in this Server, newest first, and how many. Each card passes
// canView on the caller's conversation for it, the history window and the
// card's own authority; never an answer. Never cached.
actionsRouter.get("/to-answer", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    res.json(await listToAnswer({ serverId: asServerId(req.serverId!), userId: req.userId! }));
  } catch (err) {
    handleError(req, res, err);
  }
});

// Seat requests (task #10 #proj-commercial): a member or admin asks an owner for
// Pro seats with a card in their DM; the owner adds the seats and completes it.
// Authority as for every card: whether the caller can see the card first
// (cardInHistoryWindow), then what its type takes (an owner). seatRequestService.ts.
actionsRouter.post("/seat-requests", async (req, res) => {
  try {
    const body = seatRequestBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      refuseInvalidBody(res, body.error.issues[0]?.message);
      return;
    }
    const out = await seatRequestService.requestSeats({
      io: getIo(req),
      orchestrator: getOrchestrator(req),
      serverId: req.serverId!,
      requesterUserId: req.userId!,
      ownerUserId: body.data.ownerUserId,
      purpose: body.data.purpose,
      reason: body.data.reason,
    });
    res.status(out.existing ? 200 : 201).json(out);
  } catch (err) {
    handleError(req, res, err);
  }
});

// A member or admin of a Free server asks an owner for Pro (the upgrade dialog's
// "ask an owner"): the same plan:upgrade card an agent offers it with.
actionsRouter.post("/upgrade-requests", async (req, res) => {
  try {
    const body = upgradeRequestBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      refuseInvalidBody(res, body.error.issues[0]?.message);
      return;
    }
    const out = await seatRequestService.requestUpgrade({
      io: getIo(req),
      orchestrator: getOrchestrator(req),
      serverId: req.serverId!,
      requesterUserId: req.userId!,
      ownerUserId: body.data.ownerUserId,
      gate: body.data.gate,
      reason: body.data.reason,
    });
    res.status(out.existing ? 200 : 201).json(out);
  } catch (err) {
    handleError(req, res, err);
  }
});

// Before an owner pays for a request: can the requester still do it, and how
// many seats are short now. Owners only.
actionsRouter.get("/:messageId/seat-request", async (req, res) => {
  try {
    await cardInHistoryWindow(req);
    res.json(await seatRequestService.checkSeatRequest({
      io: getIo(req),
      orchestrator: getOrchestrator(req),
      serverId: req.serverId!,
      userId: req.userId!,
      messageId: req.params.messageId,
    }));
  } catch (err) {
    handleError(req, res, err);
  }
});

actionsRouter.post("/:messageId/seats-added", async (req, res) => {
  try {
    await cardInHistoryWindow(req);
    const out = await seatRequestService.completeSeatRequest({
      io: getIo(req),
      orchestrator: getOrchestrator(req),
      serverId: req.serverId!,
      userId: req.userId!,
      messageId: req.params.messageId,
    });
    // Served as every card is (withStoredActionCardSpec).
    res.json({ messageId: req.params.messageId, metadata: withStoredActionCardSpec(out.metadata), outcome: out.outcome });
  } catch (err) {
    handleError(req, res, err);
  }
});

// After an agent's seat request is done, the owner sends the requester an
// ordinary agent:create card in the same DM (named from the outcome only;
// one per request, a repeat answers with it).
actionsRouter.post("/:messageId/send-create-agent-card", async (req, res) => {
  try {
    await cardInHistoryWindow(req);
    const out = await seatRequestService.sendCreateAgentCard({
      io: getIo(req),
      orchestrator: getOrchestrator(req),
      serverId: req.serverId!,
      userId: req.userId!,
      messageId: req.params.messageId,
    });
    res.status(out.existing ? 200 : 201).json(out);
  } catch (err) {
    handleError(req, res, err);
  }
});

// POST /api/actions/:messageId/create-external-agent
//
// The person's confirm of an `agent:create_external` card, from the external
// agent dialog (#raft-architecture:#64; shared externalAgentLoginHandoff.ts,
// createExternalAgentFromCardRequestSchema). Only where
// `agent_create_external_card_v0` is on (else 404 FEATURE_DISABLED). The
// person may see and operate the card (createAgents), passed their second
// step (step_up, agent_credential_mint), and may only tighten it (409
// CONFIRM_WIDENS_CARD). One transaction (externalAgentCardService
// .confirmExternalAgentCard): the agent, its channels, the login handoff and
// the executed card. Then, as POST /api/agents with `external: true`: the
// creator's DM, `agent:created`, the channels' notices; the card is pushed and
// its agent told. No key is made here. createAgent's refusals answer as on
// POST /api/agents (seats, name).
actionsRouter.post("/:messageId/create-external-agent", async (req, res) => {
  await confirmExternalAgentCardRoute(req, res, { from: "dialog", body: req.body });
});

/**
 * The one confirm of an `agent:create_external` card, for both of its
 * presses (Warden, #raft-architecture 82386d12: one code path, no second
 * copy): the dialog's (POST /:messageId/create-external-agent, the body the
 * person edited) and the card's Create agent (`execute`, action-card.v1
 * schemaVersion 15: the card exactly as proposed, built by
 * externalAgentConfirmBodyFromCard). Every check either press gets is here:
 * the flag, the card's history window and type, who may confirm it
 * (createAgents, sees the card) before the second step and again under the
 * card's lock, the card's own second-factor rule, its 30 days, and the
 * session family recorded for the login claim; an assistant's dispatched
 * request refused (OWNER_ACTION_NESTED_DISPATCH). One difference by press: a
 * second execute on an executed card replays it (200), as execute does for
 * every card; the dialog's answers 409 BAD_STATE. Answers the response itself.
 */
async function confirmExternalAgentCardRoute(
  req: Request,
  res: Response,
  press: { from: "dialog"; body: unknown } | { from: "execute"; expectedConfirmationVersion: number | undefined },
): Promise<void> {
  // Past who may confirm it and the second step: from here an execute on a card now executed replays it.
  let confirmStarted = false;
  try {
    // An assistant's dispatched request never confirms a card, from either press (as execute refuses any card).
    if (isOwnerDispatch(req)) {
      refuse(res, 403, { code: "OWNER_ACTION_NESTED_DISPATCH", error: "An action an assistant asked for can't confirm another one" });
      return;
    }
    const external = await import("../services/externalAgentCardService");
    if (!await external.isAgentCreateExternalCardEnabled(req.serverId!)) {
      refuse(res, 404, { code: "FEATURE_DISABLED", error: "External agent cards are off on this server" });
      return;
    }
    const card = await cardInHistoryWindow(req);
    if (card.actionType !== "agent:create_external") {
      refuse(res, 409, { code: "NOT_EXTERNAL_AGENT_CARD", error: "This card does not propose an external agent" });
      return;
    }
    // The dialog's body as the person edited it; execute's is read from the card once the checks below passed.
    const parsed = press.from === "dialog" ? createExternalAgentFromCardRequestSchema.safeParse(press.body) : null;
    if (parsed && !parsed.success) {
      refuseInvalidBody(res, parsed.error.issues[0]?.message);
      return;
    }
    const messageId = String(req.params.messageId);
    const userId = req.userId!;
    const serverId = req.serverId!;
    await actionCardsService.assertActionCardConversationWritable({ messageId, serverId });
    const db = getDb();
    const [message] = await db.select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, messageId));
    if (!message) throw new actionCardsService.ActionCardError(404, "NOT_FOUND", "Card message not found");
    // Who may confirm it (createAgents, the card's visibility), before the second step is asked for.
    await actionCardsService.assertActionCardWritableByUser({ messageId, channelId: message.channelId, serverId, userId, executor: db });
    const webSessionFamilyId = webSessionFamilyOf(req);
    const secondFactor = await actionCardSecondFactorRefusal({ actionType: "agent:create_external", userId, webSessionFamilyId });
    if (secondFactor) throw new actionCardsService.ActionCardSecondFactorRequiredError(secondFactor.error, secondFactor.methods);
    const fromCard = parsed ?? createExternalAgentFromCardRequestSchema.safeParse(await external.externalAgentConfirmBodyFromCard({
      messageId, serverId, expectedConfirmationVersion: press.from === "execute" ? press.expectedConfirmationVersion : undefined,
    }));
    if (!fromCard.success) {
      refuseInvalidBody(res, fromCard.error.issues[0]?.message);
      return;
    }
    const body = fromCard.data;
    confirmStarted = true;
    const out = await external.confirmExternalAgentCard(
      { serverId, messageId, userId, webSessionFamilyId, body },
      {
        assertCardWritableInTransaction: async (tx, carrier) => {
          await actionCardsService.assertActionCardWritableByUser({
            messageId, channelId: carrier.channelId, serverId, userId, executor: tx as unknown as ReturnType<typeof getDb>, lock: true,
          });
        },
      },
    );
    const io = getIo(req);
    const orchestrator = getOrchestrator(req);
    const { announceExternalAgentCreatedFromCard } = await import("./agents");
    await announceExternalAgentCreatedFromCard({ io: io ?? undefined, serverId, creatorUserId: userId, agent: out.agent });
    for (const channel of out.joinedChannels) {
      io?.to(channel.type === "private" ? `channel:${channel.id}` : `server:${serverId}`).emit("channel:members-updated", { channelId: channel.id });
      if (io && orchestrator) {
        await messageService.broadcastSystemMessage(io, orchestrator, channel.id, `@${out.agent.name} was added to this channel.`, {
          inboxFactPolicy: {
            mode: "record",
            producer: "channel.agent_membership",
            reason: "agent membership changes are shared channel activity",
            causalActor: { type: "user", id: userId },
          },
          historyOnlySubjects: [{ type: "agent" as const, id: out.agent.id, name: out.agent.name }],
        }).catch((err: unknown) => {
          console.warn("[actions] external agent card: channel notice failed", err instanceof Error ? err.message : "unknown error");
        });
      }
    }
    if (io) await actionCardsService.emitActionCardMessageUpdated(io, { id: messageId });
    // Tells the proposer what was made, and (runBy proposer) how to claim its login.
    await actionCardsService.postActionCardResultReply({
      io,
      orchestrator,
      messageId,
      confirmerUserId: userId,
      outcome: { kind: "executed", action: out.metadata.action, result: out.metadata.result },
    });
    res.json({ messageId, metadata: withStoredActionCardSpec(out.metadata), agentId: out.agent.id });
  } catch (err) {
    await withCurrentCardOnVersionMismatch(req, err);
    // The card's own refusals, with the step to take (INVALID_NAME, CONFIRM_WIDENS_CARD, PROPOSER_GONE, BAD_STATE, ...).
    const { ExternalAgentCardError, executedExternalAgentCard } = await import("../services/externalAgentCardService");
    // Execute's press on a card already executed (a second tap, another tab, a retry, the loser of two at once, which
    // may be refused by the preflight's BAD_STATE or by the create's own card gate) answers as execute does for every
    // card: 200 with the card as stored, nothing made. Only once its authority and second step passed. The dialog
    // keeps its refusal.
    if (press.from === "execute" && confirmStarted) {
      const executed = await executedExternalAgentCard(String(req.params.messageId), req.serverId!).catch(() => null);
      if (executed) {
        res.json({ messageId: String(req.params.messageId), metadata: withStoredActionCardSpec(executed) });
        return;
      }
    }
    if (err instanceof ExternalAgentCardError && isRefusalStatus(err.status)) {
      refuse(res, err.status, { code: err.code, error: err.message, ...(err.suggestedNextAction ? { suggestedNextAction: err.suggestedNextAction } : {}) });
      return;
    }
    if (err instanceof CapacityLimitError) {
      // refusal-ok: top-level capacityLimit, as POST /api/agents answers it (the dialog offers Add seats)
      res.status(400).json({ error: err.message, code: err.code, capacityLimit: err.detail });
      return;
    }
    if (err instanceof FencedAuthorizationDeniedError || err instanceof ServerMembershipRevokedError) {
      refuse(res, 403, { code: "FORBIDDEN", error: "You can no longer create agents on this server" });
      return;
    }
    if (err instanceof AssistantReservedHandleError) {
      refuse(res, 400, { code: err.code, error: err.message });
      return;
    }
    if (err instanceof HandleConfusableError) {
      refuse(res, 409, { code: err.code, error: err.message });
      return;
    }
    if (isPrincipalHandleConflictError(err)) {
      refuse(res, 409, { code: "agent_name_taken", error: "That agent name is already taken: choose another name." });
      return;
    }
    handleError(req, res, err);
  }
}

// POST /api/actions/:messageId/external-agent-login/cancel
//
// Cancel an `agent:create_external` card's login before its agent claims it:
// the person who confirmed the card, or a server owner/admin, whether or not
// they can see the card's conversation (externalAgentCardService
// .cancelExternalAgentLogin; by agent: POST /api/agents/:id/external-agent-
// login/cancel). The agent stays; a person can still sign it in from its
// page. No body. 200 `{ login: "cancelled", alreadyCancelled }`; 404
// `handoff_not_found` (no waiting handoff on that card that this person may
// cancel); 409 `handoff_claimed` / `handoff_expired`.
actionsRouter.post("/:messageId/external-agent-login/cancel", async (req, res) => {
  try {
    // Only the handoff decides (Tenny, #64 73850d09), not whether this person can see the card's conversation.
    const { cancelExternalAgentLogin } = await import("../services/externalAgentCardService");
    const out = await cancelExternalAgentLogin({ serverId: req.serverId!, messageId: String(req.params.messageId), userId: req.userId!, io: getIo(req) });
    res.json({ login: out.state, alreadyCancelled: out.alreadyCancelled });
  } catch (err) {
    if (err instanceof RefusalError) {
      refuse(res, err.status, err.refusal);
      return;
    }
    handleError(req, res, err);
  }
});

// Explicit post-cutover confirmation. This endpoint is deliberately separate
// from execute/mark-executed: old prepared credentials cannot be silently
// revived by a stale click or a telemetry /event call.
actionsRouter.post("/:messageId/reconfirm", async (req, res) => {
  try {
    const card = await cardInHistoryWindow(req);
    // RFC 085: a request card whose summary changed is confirmed again by its person (preparedRequestCards.ts).
    // One a channel conversion asks to be confirmed again goes down the conversion's path below, with its checks.
    if (card.actionType === PREPARED_REQUEST_ACTION_TYPE) {
      const requestCards = await import("../services/preparedRequestCards");
      if (await requestCards.isPreparedRequestChangePending(req.params.messageId)) {
        const out = await requestCards.reconfirmPreparedRequestCard({ messageId: req.params.messageId, serverId: req.serverId!, userId: req.userId!, io: getIo(req), orchestrator: getOrchestrator(req) });
        res.json({ messageId: out.messageId, metadata: withStoredActionCardSpec(out.metadata), confirmationVersion: out.confirmationVersion });
        return;
      }
    }
    // Outside the transaction below (its surface reads go through the pool), before anything is written.
    await actionCardsService.assertActionCardConversationWritable({ messageId: req.params.messageId, serverId: req.serverId! });
    const db = getDb();
    const out = await db.transaction(async (tx) => {
      const [message] = await tx.select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, req.params.messageId));
      if (!message) throw new actionCardsService.ActionCardError(404, "NOT_FOUND", "Card message not found");
      await assertChannelWritableInTransaction(tx, message.channelId);
      await actionCardsService.assertActionCardWritableByUser({
        messageId: req.params.messageId, channelId: message.channelId,
        userId: req.userId!, serverId: req.serverId!, executor: tx as ReturnType<typeof getDb>, lock: true,
      });
      return reconfirmActionCard(tx, { messageId: req.params.messageId, userId: req.userId! });
    });
    const io = getIo(req);
    if (io) await actionCardsService.emitActionCardMessageUpdated(io, { id: req.params.messageId });
    // Served as every read serves a prepared card: with its deadline (stored without it).
    res.json({ messageId: req.params.messageId, metadata: servedActionCardMetadata(out.metadata, out.card), confirmationVersion: out.confirmationVersion });
  } catch (err) {
    handleError(req, res, err);
  }
});
