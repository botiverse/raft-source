/**
 * RFC 085 §9 (amendment): a plan card. An agent puts several operations of the
 * delegable list on one `request:prepare` card; the person confirms once, and
 * the server runs them in order, each exactly as its own card would run.
 *
 * The CTO's bounds, and where each is held:
 *   1. Orchestration only: every step is an operation of the list
 *      (preparableEntry), run through the one runner (ownerRouteDispatcher) as
 *      a one-operation card's request is; a plan adds no route, body or param.
 *   2. What the card shows is what runs: every step's request and model are
 *      fixed at prepare, under one digest (preparedRequestPlanDigest) that the
 *      card's form id carries; a confirm runs only a stored plan that still
 *      parses, matches its digest and is all listed (runnablePlan). At most 8
 *      steps (the shared schema).
 *   3. No cross-step references in v1: every step is independent, its args
 *      values as on its own card (the shared schema takes nothing else).
 *   4. No consequential (C tier) step: an entry marked `consequential`
 *      (agent:create, agent:archive, agent:restart) is refused at prepare and never runs from
 *      a stored plan (preparableStep, runnablePlan).
 *   5. Execution: in order, each step's route as the person at that moment
 *      (their live confirm request, the route's own middleware); stop at the
 *      first refusal (no rollback): the card stays open at the next attempt,
 *      the failed step `failed`, the rest `skipped`; a step that ran is `ran`
 *      on the card before the next one starts, so no retry or second confirm
 *      runs it again (the claim, and per-step idempotency keys besides).
 *   6. Counting: one open card toward the per-person cap (one row); each step
 *      one request in the 24-hour budget (assertPreparedRequestBudget), and
 *      each step's route its own rate limits when it runs (no bypass).
 *   7. Same limits as a single card: each step goes through the same prepare
 *      code (resolvePreparedOperation: args schema, the agent's visibility with
 *      the uniform refusals, params and body schemas, the runtime backstop).
 *
 * Re-check at confirm: before step 1 runs, every step still to run is
 * re-checked as its own card would be (its schemas, its model rebuilt as the
 * person), and its shown text rebuilt as at prepare (the conversation's
 * names: a renamed channel, person or agent leaves the model alone but not
 * the text); one changed step moves the whole card to `reconfirm_required`
 * (with the preparing agent's visibility checked, as Warden asked), showing
 * it as it is now, and nothing runs. The steps are independent, so nothing
 * is re-checked between them.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  PREPARED_REQUEST_ACTION_TYPE,
  PREPARED_REQUEST_PLAN_MAX_STEPS,
  PREPARED_REQUEST_PLAN_OPERATION,
  PREPARED_REQUEST_PLAN_SHOWN_MAX_LENGTH,
  asServerId,
  preparedRequestFormId,
  preparedRequestPlanActionSchema,
  preparedRequestPlanAgentActionSchema,
  preparedRequestRefusalMessage,
  type ActionCardMetadata,
  type ActionCardResult,
  type ActionCardSpecNames,
  type PreparedRequestAction,
  type PreparedRequestModel,
  type PreparedRequestPlanAction,
  type PreparedRequestPlanStep,
  type ServerId,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, messages, users } from "../db/schema";
import { canonicalJson } from "../lib/canonicalJson";
import { RefusalError } from "../lib/refusal";
import type { ActionCardToPost, PrepareActionCardArgs } from "./actionCardsService";
import type { OwnerRouteAnswer } from "./ownerRouteDispatch";
import { delegableCardEntryForRoute, type DelegableCardEntry } from "./delegableCardRegistry";
import { delegableBodyBackstopKey, delegableRouteBackstopRule } from "./delegableRouteBackstop";
import type { DelegableRefusal } from "./delegableCardRoutes";
import { preparingAgentViewer, type DelegableViewer } from "./delegableSummaryTemplates";
import {
  PreparedRequestBuildError,
  PreparedRequestCardError,
  claimPreparedRequestCard,
  emitUpdated,
  endChangedWith,
  isOwnClaim,
  lockCard,
  nextMetadata,
  preparedRequestHooks,
  preparedRequestRouteRequest,
  preparedRequestSummaryText,
  preparedRequestTitleText,
  recordPreparedRequestAudit,
  recordPreparedRequestAuditWithRetry,
  releasePreparedRequestClaim,
  replyToPreparer,
  requestNotAvailable,
  retryPreparedRequestAudit,
  sameSummaryModel,
  storeChangedAction,
  storedMetadata,
  type CardScope,
  type PersonCard,
  type PreparedRequestAuditInput,
  type PreparedRequestClaim,
} from "./preparedRequestCards";
import type { ConfirmPreparedRequestInput } from "./preparedRequestCommit";

type Step = PreparedRequestPlanStep;

// ── The digest and the stored plan ──────────────────────────────────────────

/** sha256 hex of what the person confirms: every step's request and model, in order. Not where they stand. */
export function preparedRequestPlanDigest(steps: readonly Pick<Step, "operation" | "route" | "params" | "body" | "summaryModel">[]): string {
  return createHash("sha256").update(canonicalJson({
    plan: steps.map((step) => ({ operation: step.operation, route: step.route, params: step.params, body: step.body, summaryModel: step.summaryModel })),
  })).digest("hex");
}

/** A step as its own one-operation card would hold it: for its summary, its request and its audit. */
export function planStepAction(plan: PreparedRequestPlanAction, index: number): PreparedRequestAction {
  const step = plan.plan.steps[index]!;
  return {
    type: PREPARED_REQUEST_ACTION_TYPE,
    operation: step.operation,
    route: step.route,
    params: step.params,
    body: step.body,
    permission: step.permission,
    addressee: plan.addressee,
    template: step.template,
    summaryModel: step.summaryModel,
    display: step.display,
    digest: plan.digest,
    attempt: plan.attempt,
  };
}

/** A step's summary as the card shows it: its template's copy with the names everyone in the conversation may see. */
function shownOf(step: Pick<Step, "display" | "summaryModel">, names: ActionCardSpecNames): string {
  const text = preparedRequestSummaryText(step, names);
  return text.length <= PREPARED_REQUEST_PLAN_SHOWN_MAX_LENGTH ? text : `${text.slice(0, PREPARED_REQUEST_PLAN_SHOWN_MAX_LENGTH - 1)}…`;
}

/**
 * The stored plan, still what may run (before anything is claimed): it parses
 * as a plan card, its digest is its steps', and every step is an entry of the
 * list as it is now (its operation and template unchanged, not consequential,
 * no route the backstop refuses), its request still fitting the entry's
 * schemas. Anything else: request_not_available, and nothing runs.
 */
export function runnablePlan(action: PreparedRequestPlanAction): DelegableCardEntry[] {
  const parsed = preparedRequestPlanActionSchema.safeParse(action);
  if (!parsed.success || preparedRequestPlanDigest(action.plan.steps) !== action.digest) {
    console.error("[request-cards] a stored plan does not hold together", parsed.success ? "digest" : parsed.error.issues[0]?.path.join("."));
    throw requestNotAvailable();
  }
  return action.plan.steps.map((step) => {
    const entry = delegableCardEntryForRoute(step.route, step.operation);
    const blocked = delegableRouteBackstopRule(step.route);
    if (!entry || blocked || entry.route.consequential || entry.route.operation.name !== step.operation || entry.route.summaryTemplate !== step.template) {
      console.error("[request-cards] a stored plan step can't run from a card", step.route, blocked?.name ?? "");
      throw requestNotAvailable();
    }
    const params = entry.route.paramsSchema.safeParse(step.params);
    const body = entry.route.bodySchema.safeParse(step.body);
    if (!params.success || !body.success || canonicalJson(params.data) !== canonicalJson(step.params) || canonicalJson(body.data) !== canonicalJson(step.body)) {
      throw new PreparedRequestCardError(409, "request_changed_unavailable", "This request no longer fits what its operations allow, so it can't be confirmed as prepared. Nothing ran.");
    }
    return entry;
  });
}

// ── Prepare ──────────────────────────────────────────────────────────────────

/** A refusal of one step, with its number in front of the same code and sentence (the uniform refusals stay uniform). */
function stepRefusal(number: number, operation: string, err: unknown): unknown {
  if (!(err instanceof RefusalError)) return err;
  const error = `Step ${number} (${operation}): ${err.refusal.error}`;
  return new RefusalError(err.status, { ...err.refusal, error: error.length <= 500 ? error : `${error.slice(0, 498)}…` });
}

async function inStep<T>(number: number, operation: string, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw stepRefusal(number, operation, err);
  }
}

/** Resolves an agent's plan card into the card prepare posts (preparedRequestPrepare.resolvePreparedRequestForPost hands it here). */
export async function resolvePreparedRequestPlanForPost(args: PrepareActionCardArgs): Promise<ActionCardToPost> {
  const { issuesOf, preparableEntry, resolvePreparedOperation, resolvePreparedRequestFrame } = await import("./preparedRequestPrepare");
  const sentSteps = (args.action as { plan?: { steps?: unknown } }).plan?.steps;
  if (Array.isArray(sentSteps) && sentSteps.length > PREPARED_REQUEST_PLAN_MAX_STEPS) {
    throw new RefusalError(400, {
      code: "plan_too_many_steps",
      error: `A plan card holds at most ${PREPARED_REQUEST_PLAN_MAX_STEPS} steps and this one has ${sentSteps.length}: split it into two cards.`,
    });
  }
  const parsed = preparedRequestPlanAgentActionSchema.safeParse(args.action);
  if (!parsed.success) {
    throw new RefusalError(400, {
      code: "INVALID_ACTION",
      error: `The plan card failed validation: ${issuesOf("", args.action, parsed.error)}. Fix those fields and prepare it again.`,
    });
  }
  const sent = parsed.data;

  // Every step's operation first, before anything is looked up: on the list, and not consequential.
  // fanout-ok: a plan has at most 8 steps (schema max)
  const entries = await Promise.all(sent.plan.steps.map((step, index) => inStep(index + 1, step.operation, () => {
    const entry = preparableEntry(step.operation);
    if (entry.route.consequential) {
      throw new RefusalError(400, {
        code: "plan_step_consequential",
        error: `${step.operation} can't be a step of a plan card: it is confirmed only on a card of its own, so prepare it by itself.`,
      });
    }
    return entry;
  })));

  // The preparing agent, the conversation it posts in, and the person it is for: as any request card.
  const { agent, target, addressee, viewer } = await resolvePreparedRequestFrame(args, sent.to);
  const serverId = asServerId(args.serverId);
  const ctx = { serverId, agentId: args.requesterAgentId, channelId: target.id, viewer };

  const steps: Step[] = [];
  const createdNames = new Set<string>();
  for (const [index, sentStep] of sent.plan.steps.entries()) {
    const entry = entries[index]!;
    const number = index + 1;
    const built = await inStep(number, sentStep.operation, async () => {
      const resolved = await resolvePreparedOperation(entry, sentStep.operation, sentStep.args, ctx);
      if (sentStep.operation === "channel:create") {
        const name = String(resolved.body.name);
        if (createdNames.has(name)) {
          throw new RefusalError(409, { code: "channel_name_taken", error: `An earlier step of this plan already creates #${name}: choose another name.` });
        }
        createdNames.add(name);
      }
      return resolved;
    });
    const names = await entry.template.names(built.model, { serverId, viewer: { kind: "conversation", channelId: target.id } });
    const step: Step = {
      operation: sentStep.operation,
      route: entry.routeKey,
      params: built.params,
      body: built.body as Step["body"],
      permission: entry.route.permission,
      template: entry.route.summaryTemplate,
      summaryModel: built.model,
      display: entry.template.display,
      shown: shownOf({ display: entry.template.display, summaryModel: built.model }, names),
      status: "pending",
    };
    steps.push(step);
  }

  const unsigned = {
    type: PREPARED_REQUEST_ACTION_TYPE,
    operation: PREPARED_REQUEST_PLAN_OPERATION,
    addressee: { kind: "user" as const, userId: addressee.userId, handle: addressee.handle },
    ...(sent.note ? { note: sent.note } : {}),
    plan: { steps },
    attempt: 1,
  };
  const stored = preparedRequestPlanActionSchema.safeParse({ ...unsigned, digest: preparedRequestPlanDigest(steps) });
  if (!stored.success) {
    throw new Error(`plan card does not fit the stored schema: ${stored.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  }
  const action = stored.data;

  // The card's fallback names: every step's, for everyone in the conversation, and who prepared it and for whom.
  const conversationNames = await planNames(action, entries, serverId, { kind: "conversation", channelId: target.id });
  const cardNames: ActionCardSpecNames = {
    ...conversationNames,
    users: { ...conversationNames.users, [addressee.userId]: addressee.handle },
    agents: { ...conversationNames.agents, [agent.id]: agent.displayName || agent.name },
  };
  // The echo: every step as the agent may read it (a personal assistant: as its owner does), in order.
  const agentNames = await planNames(action, entries, serverId, viewer);
  const listed = (render: (step: PreparedRequestAction) => string) => action.plan.steps.map((_, index) => `${index + 1}. ${render(planStepAction(action, index))}`).join("; ");
  return {
    action,
    storedAction: action,
    cardPayload: action,
    cardNames,
    agent,
    target,
    currentComputerId: null,
    preparedRequest: {
      summary: `Run ${steps.length} steps in order: ${listed((step) => preparedRequestSummaryText(step, agentNames))}`,
      title: `Run ${steps.length} steps in order: ${listed((step) => preparedRequestTitleText(step, agentNames))}`,
      for: `@${addressee.handle}`,
      operation: PREPARED_REQUEST_PLAN_OPERATION,
      result: "reply",
    },
  };
}

/** Every step's names for `viewer`, merged (a step whose names can't be read names nothing). */
async function planNames(action: PreparedRequestPlanAction, entries: readonly DelegableCardEntry[], serverId: ServerId, viewer: DelegableViewer): Promise<ActionCardSpecNames> {
  const merged: Required<Pick<ActionCardSpecNames, "users" | "agents" | "channels">> = { users: {}, agents: {}, channels: {} };
  for (const [index, step] of action.plan.steps.entries()) {
    const names = await entries[index]!.template.names(step.summaryModel, { serverId, viewer }).catch(() => ({} as ActionCardSpecNames));
    Object.assign(merged.users, names.users);
    Object.assign(merged.agents, names.agents);
    Object.assign(merged.channels, names.channels);
  }
  return merged;
}

// ── Re-check: before anything runs ──────────────────────────────────────────

/**
 * Every step still to run, its model rebuilt under `viewer`. A step `viewer`
 * can't see (or that no longer holds) answers its refusal.
 */
async function rebuiltModels(
  action: PreparedRequestPlanAction,
  entries: readonly DelegableCardEntry[],
  serverId: string,
  viewer: DelegableViewer,
): Promise<{ ok: true; models: Map<number, PreparedRequestModel> } | { ok: false; index: number; refusal: DelegableRefusal }> {
  const models = new Map<number, PreparedRequestModel>();
  for (const [index, step] of action.plan.steps.entries()) {
    if (step.status === "ran") continue;
    const built = await entries[index]!.template.model({ params: step.params, body: step.body }, { serverId: asServerId(serverId), viewer });
    if (!built.ok) return { ok: false, index, refusal: built };
    models.set(index, built.model);
  }
  return { ok: true, models };
}

const CHANGED_UNAVAILABLE = "This changed since it was prepared and now covers something the agent that prepared it can't see, so it can't be confirmed. Nothing ran.";

/**
 * The steps whose card line no longer says what is true: a model rebuilt now (`models`) that differs from the
 * stored one, or the same model whose text, rebuilt as at prepare (its template's copy with the names everyone in
 * the conversation may see now), differs from the stored `shown` (a renamed channel, person or agent: the ids
 * are the same, the name on the card is stale). Each with its model as it is now.
 */
async function changedSteps(
  action: PreparedRequestPlanAction,
  entries: readonly DelegableCardEntry[],
  models: ReadonlyMap<number, PreparedRequestModel>,
  scope: Pick<CardScope, "serverId" | "channelId">,
): Promise<Map<number, PreparedRequestModel>> {
  const changed = new Map<number, PreparedRequestModel>();
  for (const [index, model] of models) {
    const step = action.plan.steps[index]!;
    if (!sameSummaryModel(model, step.summaryModel)) { changed.set(index, model); continue; }
    const names = await entries[index]!.template.names(model, { serverId: asServerId(scope.serverId), viewer: { kind: "conversation", channelId: scope.channelId } })
      .catch(() => ({} as ActionCardSpecNames));
    if (shownOf({ display: step.display, summaryModel: model }, names) !== step.shown) changed.set(index, model);
  }
  return changed;
}

/**
 * Some steps' summaries changed (`changed`: their models as the person sees
 * them now, and so their shown text: changedSteps). As for one card (changeCard): the preparing agent must see all of
 * it, else the card ends `changed_since_prepared`; otherwise the whole card
 * waits to be confirmed again with the new summaries. Either way nothing runs:
 * this throws.
 */
async function changePlan(
  scope: CardScope,
  action: PreparedRequestPlanAction,
  entries: readonly DelegableCardEntry[],
  changed: Map<number, PreparedRequestModel>,
  claim: PreparedRequestClaim | null,
  again = false,
): Promise<never> {
  const asAgent = await rebuiltModels(action, entries, scope.serverId, await preparingAgentViewer(scope.requesterAgentId));
  if (!asAgent.ok || [...changed].some(([index, model]) => !sameSummaryModel(asAgent.models.get(index) ?? {}, model))) {
    await endChangedWith(scope, action, await planNames(action, entries, asServerId(scope.serverId), { kind: "conversation", channelId: scope.channelId }), claim);
    throw new PreparedRequestCardError(409, "request_changed_unavailable", CHANGED_UNAVAILABLE);
  }
  const steps = action.plan.steps.map((step, index) => (changed.has(index) ? { ...step, summaryModel: changed.get(index)! } : step));
  const draft: PreparedRequestPlanAction = { ...action, plan: { steps }, changedAt: new Date().toISOString(), changePending: true };
  const names = await planNames(draft, entries, asServerId(scope.serverId), { kind: "conversation", channelId: scope.channelId });
  // Each changed step shown as it is now (its own template's names, for everyone in the conversation).
  // fanout-ok: a plan has at most 8 steps (schema max), one template names() lookup each
  const shownSteps = await Promise.all(steps.map(async (step, index) => {
    if (!changed.has(index)) return step;
    const stepNames = await entries[index]!.template.names(step.summaryModel, { serverId: asServerId(scope.serverId), viewer: { kind: "conversation", channelId: scope.channelId } }).catch(() => ({}));
    return { ...step, shown: shownOf(step, stepNames) };
  }));
  const { refusal: _refusal, ...next } = { ...draft, plan: { steps: shownSteps }, digest: preparedRequestPlanDigest(shownSteps) };
  await storeChangedAction(scope, next, names, claim);
  throw new PreparedRequestCardError(409, "action_card_reconfirmation_required", again
    ? "This changed again: check what it says now and confirm it again."
    : "This changed since it was prepared: check what it says now and confirm it again.");
}

/**
 * Confirm again on a plan card (preparedRequestCards.reconfirmPreparedRequestCard): the stored plan still runnable,
 * and every step still to run whose request is known as the preparing agent sees it now and as the card shows it.
 * Returns when the card may open again; throws otherwise.
 */
export async function recheckPreparedRequestPlanForReconfirm(scope: CardScope, action: PreparedRequestPlanAction): Promise<void> {
  const entries = runnablePlan(action);
  const asAgent = await rebuiltModels(action, entries, scope.serverId, await preparingAgentViewer(scope.requesterAgentId));
  if (!asAgent.ok) {
    await endChangedWith(scope, action, await planNames(action, entries, asServerId(scope.serverId), { kind: "conversation", channelId: scope.channelId }), null);
    throw new PreparedRequestCardError(409, "request_changed_unavailable", CHANGED_UNAVAILABLE);
  }
  const moved = await changedSteps(action, entries, asAgent.models, scope);
  if (moved.size > 0) await changePlan(scope, action, entries, moved, null, true);
}

// ── Confirm: run the steps ──────────────────────────────────────────────────

type StepRun =
  | { kind: "ran"; status: number; requestId: string }
  | {
    kind: "refused"; status: number | null; code: string; message?: string; requestId: string | null; routeStatus?: number;
    /** The route's step-up gate refused it (the dispatch mark said so): its sentence and methods, for the person's answer only. */
    stepUp?: { sentence: string | null; methods: unknown[] };
  }
  | { kind: "unknown"; status: number | null; requestId: string };

/**
 * Confirms a plan card (preparedRequestCommit.confirmPreparedRequestCard hands it here after the checks every
 * confirm takes: the person's full session, the card theirs and open, not frozen, the form the card's current one).
 */
export async function confirmPreparedRequestPlan(
  input: ConfirmPreparedRequestInput,
  card: PersonCard,
  action: PreparedRequestPlanAction,
): Promise<{ messageId: string; metadata: ActionCardMetadata }> {
  const { isPreparedRequestCardEnabled } = await import("./preparedRequestPrepare");
  const commit = await import("./preparedRequestCommit");
  if (!await isPreparedRequestCardEnabled(card.serverId)) throw requestNotAvailable();
  const entries = runnablePlan(action);

  // 1. Claim: one confirm at a time, as for one card.
  await preparedRequestHooks().beforeClaim?.();
  const claim = await claimPreparedRequestCard(input.messageId, input.userId, action.attempt);
  if (!claim) throw new PreparedRequestCardError(409, "REQUEST_ALREADY_CONFIRMING", "This request is already being confirmed.");
  const scope: CardScope = {
    messageId: input.messageId, serverId: card.serverId, channelId: card.channelId, requesterAgentId: card.requesterAgentId,
    userId: input.userId, io: input.io, orchestrator: input.orchestrator,
  };
  let ran = false;
  try {
    await commit.funnel(card.id, input.userId, "action_card.execute_attempt");
    // 2. Re-check every step still to run, as the person, before anything runs.
    const asPerson = await rebuiltModels(action, entries, card.serverId, { kind: "user", userId: input.userId });
    if (!asPerson.ok) throw new PreparedRequestCardError(asPerson.refusal.status, asPerson.refusal.refusal.code, `Step ${asPerson.index + 1}: ${asPerson.refusal.refusal.error}`);
    // Every step's model and its line on the card, once, before step 1: the steps are independent, so nothing a
    // step does is a change to another's (no re-check between them).
    const changed = await changedSteps(action, entries, asPerson.models, scope);
    if (changed.size > 0) await changePlan(scope, action, entries, changed, claim);
    if (action.changedAt) {
      // Confirmed again after a change: the preparing agent must still see all of it (Warden), as for one card.
      const asAgent = await rebuiltModels(action, entries, card.serverId, await preparingAgentViewer(card.requesterAgentId));
      if (!asAgent.ok || [...asAgent.models].some(([index, model]) => !sameSummaryModel(model, action.plan.steps[index]!.summaryModel))) {
        await endChangedWith(scope, action, await planNames(action, entries, asServerId(card.serverId), { kind: "conversation", channelId: card.channelId }), claim);
        throw new PreparedRequestCardError(409, "request_changed_unavailable", CHANGED_UNAVAILABLE);
      }
    }

    // 3. Run each step still to run, in order; a step that ran is on the card before the next starts.
    let current = action;
    for (const [index, entry] of entries.entries()) {
      const step = current.plan.steps[index]!;
      if (step.status === "ran") continue;
      const outcome = await runStep(input, scope, current, index, entry, () => { ran = true; });
      if (outcome.kind === "ran") {
        current = await markRan(scope, card, claim, current, index, outcome);
        continue;
      }
      if (outcome.kind === "refused") {
        if (outcome.stepUp) {
          // The person verifies and presses again: this answer only, nothing on the card; the next press goes on
          // from this step (the route refused before it ran; the steps before it stay done). Released and audited.
          await releasePreparedRequestClaim(input.messageId, claim);
          await recordPreparedRequestAuditWithRetry(stepAudit(card, scope.messageId, current, index, input.userId, "refused", outcome.routeStatus ?? null, outcome.code, outcome.requestId));
          await commit.funnel(card.id, input.userId, "action_card.execute_fail", { status: outcome.routeStatus ?? 403, code: outcome.code });
          const { ActionCardSecondFactorRequiredError } = await import("./actionCardsService");
          throw new ActionCardSecondFactorRequiredError(
            outcome.stepUp.sentence ?? "Confirm it's you with your second step, then confirm again.",
            outcome.stepUp.methods as ConstructorParameters<typeof ActionCardSecondFactorRequiredError>[1],
          );
        }
        await stopAt(scope, card, claim, current, index, outcome);
        await commit.funnel(card.id, input.userId, "action_card.execute_fail", { status: outcome.status ?? 409, code: outcome.code });
        const served = await commit.cardNow(input.messageId);
        const before = current.plan.steps.slice(0, index).some((step) => step.status === "ran")
          ? "The steps before it stay done; nothing was undone."
          : "No step ran.";
        throw new PreparedRequestCardError(409, "request_refused",
          `Step ${index + 1} didn't go through (${outcome.code}), so the plan stopped there. ${before} The steps after it did not run; confirm again to go on from step ${index + 1}.`,
          { routeStatus: outcome.status, routeCode: outcome.code, step: index + 1, metadata: served.metadata });
      }
      // No answer in time, a 5xx or a throw: it may have run, so the card ends and nothing runs again.
      await finish(scope, card, claim, current, { outcome: "unknown", status: outcome.status, index, requestId: outcome.requestId });
      const metadata = await storedMetadata(getDb(), input.messageId);
      if (!metadata) throw new PreparedRequestCardError(410, "REQUEST_CARD_GONE", `Step ${index + 1} may have run, and the card went with its conversation.`);
      return { messageId: input.messageId, metadata };
    }
    // 4. Every step ran.
    await finish(scope, card, claim, current, { outcome: "success", status: 200, index: null, requestId: null });
    const metadata = await storedMetadata(getDb(), input.messageId);
    if (!metadata) throw new PreparedRequestCardError(410, "REQUEST_CARD_GONE", "It ran, and the card went with its conversation.");
    return { messageId: input.messageId, metadata };
  } catch (err) {
    // Released only while no step has been sent this time (and only this press's own claim): once one started, it
    // may have run, so the claim stays and the sweep ends the card as unknown (never run again).
    if (!ran) await releasePreparedRequestClaim(input.messageId, claim);
    throw err;
  }
}

/**
 * Runs one step: builds its request, checks it against the runtime backstop
 * again, and sends it through the one runner as the person. Its
 * Idempotency-Key is the card's id, the attempt and the step.
 */
async function runStep(
  input: ConfirmPreparedRequestInput,
  scope: CardScope,
  plan: PreparedRequestPlanAction,
  index: number,
  entry: DelegableCardEntry,
  started: () => void,
): Promise<StepRun> {
  const step = plan.plan.steps[index]!;
  let request;
  try {
    request = preparedRequestRouteRequest({ route: step.route, params: step.params, body: step.body }, entry.route.paramsSchema);
  } catch (err) {
    if (!(err instanceof PreparedRequestBuildError)) throw err;
    console.error("[request-cards] could not build a plan step's request", err.message);
    return { kind: "refused", status: null, code: "request_not_runnable", requestId: null };
  }
  if (delegableRouteBackstopRule(`${request.method} ${request.path}`) || delegableBodyBackstopKey(request.body)) {
    console.error("[request-cards] the runtime backstop refused a plan step as it would run", request.method, request.path);
    return { kind: "refused", status: null, code: "request_not_available", requestId: null };
  }
  const { ownerRouteDispatcher, OWNER_DISPATCH_TIMEOUT_CODE } = await import("./ownerRouteDispatch");
  const requestId = randomUUID();
  started();
  let answer: OwnerRouteAnswer | null = null;
  try {
    answer = await ownerRouteDispatcher()({
      ownerRequest: input.ownerRequest,
      serverId: scope.serverId,
      request,
      cardMessageId: input.messageId,
      idempotencyKey: `${input.messageId}:${plan.attempt}:${index + 1}`,
      requestId,
    });
  } catch (err) {
    console.warn("[request-cards] a plan step's run threw", err instanceof Error ? err.message : err);
  }
  if (answer && answer.status >= 400 && answer.status < 500 && answer.body.code !== OWNER_DISPATCH_TIMEOUT_CODE) {
    const { routeCodeOf } = await import("./preparedRequestCommit");
    const code = routeCodeOf(answer);
    // Only the step-up gate's own refusal, read from the dispatch mark (never the body's code), as for one card.
    if (answer.stepUpRequired === true) {
      const sentence = typeof answer.body.error === "string" && answer.body.error.trim() ? answer.body.error.trim().slice(0, 500) : null;
      return { kind: "refused", status: answer.status, code, requestId, routeStatus: answer.status, stepUp: { sentence, methods: Array.isArray(answer.body.methods) ? answer.body.methods : [] } };
    }
    const message = entry.route.shownRefusalCodes?.includes(code) ? preparedRequestRefusalMessage(answer.body.error) : undefined;
    return { kind: "refused", status: answer.status, code, ...(message ? { message } : {}), requestId, routeStatus: answer.status };
  }
  if (answer && answer.status >= 200 && answer.status < 300) {
    return { kind: "ran", status: answer.status, requestId };
  }
  return { kind: "unknown", status: answer?.status ?? null, requestId };
}

/** One step's audit event: the step as its own card, its number, the attempt, the person, the outcome. */
function stepAudit(
  card: PersonCard,
  messageId: string,
  plan: PreparedRequestPlanAction,
  index: number,
  userId: string,
  outcome: "success" | "refused" | "unknown",
  routeStatus: number | null,
  routeCode: string | null,
  requestId: string | null,
): Omit<PreparedRequestAuditInput, "executor"> {
  return {
    kind: "run", card: { id: card.id, messageId, serverId: card.serverId, requesterAgentId: card.requesterAgentId },
    action: planStepAction(plan, index), step: index + 1, attempt: plan.attempt, userId, outcome, routeStatus, routeCode, dispatchRequestId: requestId,
  };
}

/**
 * Writes the plan as it now stands, under this press's claim alone (the route
 * may have changed who may see the card, so no permission is checked again),
 * with its carrier and the step's audit event in the same transaction.
 * False when the claim is gone (the sweep ended the card first) or the card
 * went with its conversation.
 */
async function writeUnderClaim(
  scope: CardScope,
  claim: PreparedRequestClaim,
  next: PreparedRequestPlanAction,
  row: { state?: "executed"; result?: ActionCardResult | null; executedAt?: Date; executedByUserId?: string; submittedInput?: unknown },
  metadataChange: Partial<ActionCardMetadata>,
  audit: Omit<PreparedRequestAuditInput, "executor"> | null,
): Promise<{ written: boolean; audited: boolean }> {
  let audited = audit === null;
  const commit = await import("./preparedRequestCommit");
  const written = await commit.whileCardExists(scope.messageId, () => getDb().transaction(async (tx) => {
    await lockCard(tx, scope.messageId);
    const [updated] = await tx.update(actionCards)
      .set({ payload: next, ...row, updatedAt: new Date() })
      .where(and(eq(actionCards.messageId, scope.messageId), eq(actionCards.state, "prepared"), isOwnClaim(claim)))
      .returning({ id: actionCards.id });
    if (!updated) return false;
    const stored = await storedMetadata(tx, scope.messageId);
    if (stored) await tx.update(messages).set({ actionMetadata: await nextMetadata(stored, next, metadataChange), updatedAt: new Date() }).where(eq(messages.id, scope.messageId));
    if (audit) audited = await recordPreparedRequestAudit({ executor: tx, ...audit });
    return true;
  }));
  if (!written && audit && !await commit.cardExists(scope.messageId)) await recordPreparedRequestAuditWithRetry(audit);
  return { written, audited };
}

/** A step that ran: `ran` on the card, audited, drawn, before the next step starts. */
async function markRan(scope: CardScope, card: PersonCard, claim: PreparedRequestClaim, plan: PreparedRequestPlanAction, index: number, run: Extract<StepRun, { kind: "ran" }>): Promise<PreparedRequestPlanAction> {
  const steps = plan.plan.steps.map((step, at) => (at === index
    ? { ...step, status: "ran" as const, outcome: { status: run.status, attempt: plan.attempt, at: new Date().toISOString() } }
    : step));
  const next: PreparedRequestPlanAction = { ...plan, plan: { steps } };
  const audit = stepAudit(card, scope.messageId, plan, index, scope.userId, "success", run.status, null, run.requestId);
  const { written, audited } = await writeUnderClaim(scope, claim, next, {}, {}, audit);
  if (!written) {
    // The claim is gone (the sweep ended the card as unknown) or the card is: nothing more runs.
    throw new PreparedRequestCardError(409, "REQUEST_ENDED", `Step ${index + 1} ran, but this request ended meanwhile, so nothing more runs.`);
  }
  if (!audited) await retryPreparedRequestAudit(audit);
  const commit = await import("./preparedRequestCommit");
  await commit.quietly("redraw", () => emitUpdated(scope.io, scope.messageId));
  return next;
}

/**
 * The plan stops at a refused step (no rollback): that step `failed` with the
 * route's status and code (and its sentence where its entry lists the code),
 * the steps after it `skipped`, the card open again at the next attempt with
 * the refusal on its frame. The agent hears `refused` with every step's state.
 */
async function stopAt(scope: CardScope, card: PersonCard, claim: PreparedRequestClaim, plan: PreparedRequestPlanAction, index: number, run: Extract<StepRun, { kind: "refused" }>): Promise<void> {
  const at = new Date().toISOString();
  const steps = plan.plan.steps.map((step, position) => {
    if (position === index) {
      return { ...step, status: "failed" as const, outcome: { status: run.status, code: run.code, ...(run.message ? { message: run.message } : {}), attempt: plan.attempt, at } };
    }
    return position > index && step.status !== "ran" ? { ...step, status: "skipped" as const } : step;
  });
  const next: PreparedRequestPlanAction = {
    ...plan,
    plan: { steps },
    attempt: plan.attempt + 1,
    refusal: { status: run.status !== null && run.status >= 400 && run.status <= 499 ? run.status : 409, code: run.code, ...(run.message ? { message: run.message } : {}), attempt: plan.attempt, at },
  };
  const audit = stepAudit(card, scope.messageId, plan, index, scope.userId, "refused", run.routeStatus ?? run.status, run.code, run.requestId);
  const { written, audited } = await writeUnderClaim(scope, claim, next, { result: null }, {}, audit);
  if (!written) return;
  if (!audited) await retryPreparedRequestAudit(audit);
  await replyToPreparer({ io: scope.io, orchestrator: scope.orchestrator, messageId: scope.messageId, action: next, outcome: "refused", confirmerUserId: scope.userId, code: run.code });
  const commit = await import("./preparedRequestCommit");
  await commit.quietly("redraw", () => emitUpdated(scope.io, scope.messageId));
}

/**
 * The plan ended: every step ran (`success`), or step `index` got no answer
 * in time, a 5xx or a throw (`unknown`: it may have run, and the card never
 * runs again). Recorded under the claim; the agent hears it with every step's
 * state.
 */
async function finish(
  scope: CardScope,
  card: PersonCard,
  claim: PreparedRequestClaim,
  plan: PreparedRequestPlanAction,
  ended: { outcome: "success" | "unknown"; status: number | null; index: number | null; requestId: string | null },
): Promise<void> {
  const now = new Date();
  const steps = ended.index === null ? plan.plan.steps : plan.plan.steps.map((step, position) => (position === ended.index
    ? { ...step, outcome: { status: ended.status, code: "unknown", attempt: plan.attempt, at: now.toISOString() } }
    : step));
  const { refusal: _refusal, ...rest } = plan;
  const next: PreparedRequestPlanAction = { ...rest, plan: { steps } };
  const result: ActionCardResult = {
    kind: "prepared-request", outcome: ended.outcome, status: ended.status, attempt: plan.attempt, decidedByUserId: scope.userId, decidedAt: now.toISOString(),
  };
  const [person] = await getDb().select({ name: users.name, displayName: users.displayName }).from(users).where(eq(users.id, scope.userId)).limit(1);
  const audit = ended.index === null ? null : stepAudit(card, scope.messageId, plan, ended.index, scope.userId, "unknown", ended.status, null, ended.requestId);
  const { written, audited } = await writeUnderClaim(scope, claim, next, {
    state: "executed", result, executedAt: now, executedByUserId: scope.userId,
    submittedInput: { form: preparedRequestFormId(plan.digest), values: { decision: "confirm" } },
  }, {
    state: "executed", result, executedAt: now.toISOString(), executedByUserId: scope.userId, executedByUserName: person?.displayName || person?.name || null,
  }, audit);
  if (!written) return;
  if (audit && !audited) await retryPreparedRequestAudit(audit);
  await replyToPreparer({ io: scope.io, orchestrator: scope.orchestrator, messageId: scope.messageId, action: next, outcome: ended.outcome, confirmerUserId: scope.userId });
  const commit = await import("./preparedRequestCommit");
  await commit.quietly("redraw", () => emitUpdated(scope.io, scope.messageId));
  await commit.funnel(card.id, scope.userId, ended.outcome === "success" ? "action_card.execute_success" : "action_card.execute_fail", ended.outcome === "success" ? undefined : {});
}

