// RFC 085 §4.2-§4.4: the prepared-request card (`request:prepare`).
//
// An agent names an operation on the server's delegable list (the server's
// services/delegableCardRoutes.ts, empty until the first templates) and the
// person who is to confirm it. The server resolves the agent's args to the
// route's path params and body under the agent's visibility, builds the
// summary model (the resolved ids and values the person approves), stores
// the card with a digest of route, params, body and model, and posts it in
// the conversation. Only the named person commits: the server runs that exact
// request as them through the route's own middleware (dispatchOwnerRoute),
// or they decline.
//
// Two schemas, as question:ask: what an agent sends
// (preparedRequestAgentActionSchema) and what a card stores
// (preparedRequestActionSchema). The agent's shape is not in the agent card
// union (actionCards.ts actionCardActionSchema): while the server flag
// `prepared_request_card_v0` is off, prepare refuses the type exactly as it
// refuses a type it doesn't know, and the server's prepare picks the type up
// before that union only when the flag is on.
//
// Everything a viewer sees on the card is the server's: the template's copy
// (actionCardMessages keys, `display`) over the model's ids (EntityRefs, so
// each viewer's client names what it can see), the agent's `note` as raw text
// under Reason. The card carries no route answer but one: a route refusal is
// kept as its status, code and the route's own sentence (`refusal`, the
// sentence cut to one plain line, preparedRequestRefusalMessage), so everyone
// who sees the card reads why the last try didn't go through, not only the
// person who pressed (Tenny, #triage:#700). The sentence is kept only for a
// code the route's entry lists (the server's DelegableCardRoute
// shownRefusalCodes: fixed sentences, never a lower layer's text passed
// through; #proj-apps:#67); any other refusal keeps its code alone. It is drawn as plain text, never
// markup, as the agent's note is. The agent's read of the card leaves the
// sentence out (the server's withoutAgentHiddenActionCardSpec): it hears the
// code, as before.

import { z } from "zod";
import { lazySchema } from "./lazySchema";
import { isActionCardMessageKey } from "./actionCardMessageKeys";
import { SERVER_CAPABILITY_KEYS } from "./serverPermissions";

export const PREPARED_REQUEST_ACTION_TYPE = "request:prepare" as const;

/** At most this many open cards per agent and named person (RFC 085 §4.2); the next prepare is refused and names them. */
export const PREPARED_REQUEST_OPEN_PER_PERSON = 5;
/** The agent's note, shown under Reason as its own raw text. */
export const PREPARED_REQUEST_NOTE_MAX_LENGTH = 500;
/** An operation's agent-facing name: `noun:verb` (`agent:stop`, `channel:archive`). */
export const PREPARED_REQUEST_OPERATION_PATTERN = /^[a-z][a-z0-9_]{0,31}:[a-z][a-z0-9_]{0,31}$/;
/** A route as the delegable list keys it: method and the Express path under /api. */
export const PREPARED_REQUEST_ROUTE_PATTERN = /^(POST|PUT|PATCH|DELETE) \/api\/[A-Za-z0-9_:/.-]{1,280}$/;
/** A summary model entry's name; it is also the Msg param the template's copy fills with it. */
export const PREPARED_REQUEST_MODEL_NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,31}$/;
/** A Msg takes at most 8 params (actionCardSpec maxParams); the title takes every model entry. */
export const PREPARED_REQUEST_MODEL_MAX_ENTRIES = 8;
/** The decision field of the card's form. */
export const PREPARED_REQUEST_DECISION_FIELD = "decision";

/**
 * The card's form id carries the digest the person was shown (RFC 085 §4.2:
 * "the person's client posts the card id and the digest it showed"): `d` and
 * the digest's first 31 hex digits, within a form id's 32 characters. A client
 * that posts the form it drew posts that digest; a form built from an older
 * summary names a form the card no longer has and is refused.
 */
export function preparedRequestFormId(digest: string): string {
  return `d${digest.slice(0, 31)}`;
}

const argName = lazySchema("preparedRequestArgName", () => z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/));
/** An arg in the agent's own words: a handle, a name, a role, a number, a flag, or a list of names. */
const argValue = lazySchema("preparedRequestArgValue", () => z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null(), z.array(z.string().max(500)).max(50)]));

/** What an agent sends to prepare one: `{"type":"request:prepare","to":"@person","operation":"agent:stop","args":{...},"note":"why"}`. */
export const preparedRequestAgentActionSchema = lazySchema("preparedRequestAgentActionSchema", () => z.strictObject({
  type: z.literal(PREPARED_REQUEST_ACTION_TYPE),
  /** The one person who may confirm it: their handle (`@name`). */
  to: z.string().trim().min(1).max(200),
  operation: z.string().regex(PREPARED_REQUEST_OPERATION_PATTERN, "an operation name such as agent:stop"),
  args: z.record(argName, argValue).refine((args) => Object.keys(args).length <= 20, "at most 20 args").default({}),
  note: z.string().trim().min(1).max(PREPARED_REQUEST_NOTE_MAX_LENGTH).optional(),
}));
export type PreparedRequestAgentAction = z.infer<typeof preparedRequestAgentActionSchema>;

/** Whether an action as sent names this type (before any schema: prepare picks it up by its type alone). */
export function isPreparedRequestAgentAction(action: unknown): boolean {
  return typeof action === "object" && action !== null && (action as { type?: unknown }).type === PREPARED_REQUEST_ACTION_TYPE;
}

const PREPARED_REQUEST_ENTITY_KINDS = ["user", "agent", "channel", "computer"] as const;

/**
 * One value the person approves: an entity by id (a client names it from what
 * it can see), or a value as text (a role, a model). Never a display name:
 * names change without the request changing, so the model compares ids.
 */
export const preparedRequestModelValueSchema = lazySchema("preparedRequestModelValueSchema", () => z.union([
  z.strictObject({ kind: z.enum(PREPARED_REQUEST_ENTITY_KINDS), id: z.uuid() }),
  z.strictObject({ kind: z.literal("text"), text: z.string().min(1).max(200) }),
]));
export type PreparedRequestModelValue = z.infer<typeof preparedRequestModelValueSchema>;
export type PreparedRequestModel = Record<string, PreparedRequestModelValue>;

const modelName = lazySchema("preparedRequestModelName", () => z.string().regex(PREPARED_REQUEST_MODEL_NAME_PATTERN));
const messageKey = lazySchema("preparedRequestMessageKey", () => z.string().max(200).refine(isActionCardMessageKey, "not an action-card message key"));

/**
 * How the card draws the model, from the route's summary template (RFC 085
 * §4.3): message keys only, the copy in every locale living in
 * actionCardMessages. `title` (verb plus object) takes every model entry as a
 * param by its name; `verb` labels the confirm ("Stop agent"); each field is a
 * label over one model entry.
 */
export const preparedRequestDisplaySchema = lazySchema("preparedRequestDisplaySchema", () => z.strictObject({
  title: messageKey,
  verb: messageKey,
  fields: z.array(z.strictObject({ label: messageKey, value: modelName })).max(PREPARED_REQUEST_MODEL_MAX_ENTRIES),
}));
export type PreparedRequestDisplay = z.infer<typeof preparedRequestDisplaySchema>;

/** A refusal's sentence on the card: at most this many characters, on one line. */
export const PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH = 300;

/**
 * The sentence a refusal shows on the card, from the route's `error` (or
 * ours): untrusted text, so one plain line (control and direction characters
 * and line breaks as spaces, runs of spaces as one), at most
 * PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH characters (cut with "…"),
 * ending as a sentence ends, since the card's copy goes on after it.
 * Undefined when there is nothing to show.
 */
export function preparedRequestRefusalMessage(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  // Control, format (direction marks, zero-width, BOM) and line characters as spaces, but the joiner emoji sequences
  // need; a lone surrogate (a sentence cut inside a character) as U+FFFD, so the stored JSON is well formed.
  const line = raw
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => (char === "\u200d" ? char : " "))
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
    .replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  const chars = [...line];
  // One character is kept for the closing mark.
  const shown = chars.length > PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH - 1
    ? `${chars.slice(0, PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH - 2).join("").trimEnd()}…`
    : line;
  return /[.!?…。！？]$/u.test(shown) ? shown : `${shown}.`;
}

/**
 * A refusal on the last attempt (the card stays open): its status and code,
 * and the route's sentence (`message`, preparedRequestRefusalMessage), never
 * the rest of its body. A refusal stored before the sentence was kept has none.
 */
const refusalSchema = lazySchema("preparedRequestRefusalSchema", () => z.strictObject({
  status: z.number().int().min(400).max(499),
  code: z.string().min(1).max(80),
  message: z.string().min(1).max(PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH).optional(),
  attempt: z.number().int().min(1),
  at: z.iso.datetime(),
}));

/** What a `request:prepare` card stores (action_cards.payload, and the carrier's metadata.action). */
export const preparedRequestActionSchema = lazySchema("preparedRequestActionSchema", () => z.strictObject({
  type: z.literal(PREPARED_REQUEST_ACTION_TYPE),
  operation: z.string().regex(PREPARED_REQUEST_OPERATION_PATTERN),
  /** The delegable route it runs, as the list keys it ("POST /api/channels/:id/archive"). */
  route: z.string().regex(PREPARED_REQUEST_ROUTE_PATTERN),
  /** The route's path params, as its params schema parsed them. Never a query string. */
  params: z.record(z.string().regex(/^[A-Za-z]\w{0,31}$/), z.string().min(1).max(200)),
  /** The body, exactly as the route's body schema parsed it (only its output is kept and sent). */
  body: z.record(z.string(), z.json()),
  /** The capability the list names for the route: a client folds the card for a viewer without it. The route decides. */
  permission: z.enum(SERVER_CAPABILITY_KEYS),
  /** The one person who may confirm or decline, by id; `handle` as their row has it. */
  addressee: z.strictObject({ kind: z.literal("user"), userId: z.uuid(), handle: z.string().min(1).max(200) }),
  note: z.string().min(1).max(PREPARED_REQUEST_NOTE_MAX_LENGTH).optional(),
  /** The route's summary template (the list's `summaryTemplate`). */
  template: z.string().min(1).max(80),
  /** The summary model: the resolved ids and values the person approves (RFC 085 §4.2 step 3). */
  summaryModel: z.record(modelName, preparedRequestModelValueSchema)
    .refine((model) => Object.keys(model).length <= PREPARED_REQUEST_MODEL_MAX_ENTRIES, `at most ${PREPARED_REQUEST_MODEL_MAX_ENTRIES} entries`),
  display: preparedRequestDisplaySchema,
  /** sha256 hex of the canonical { route, params, body, summaryModel }: what the person confirms. */
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  /**
   * The commit attempt the next confirm makes, from 1. A route refusal (4xx)
   * reopens the card for the next one; the route's idempotency key is the
   * card's message id and this number.
   */
  attempt: z.number().int().min(1).max(10_000),
  refusal: refusalSchema.optional(),
  /** When the server rebuilt the model at a commit and it differed from what was prepared (RFC 085 §4.2 step 2). */
  changedAt: z.iso.datetime().optional(),
  /**
   * The card waits to be confirmed again because its summary changed (set
   * with `reconfirm_required`, cleared when the person confirms again), as
   * opposed to a channel conversion asking for it, which its own path answers.
   */
  changePending: z.literal(true).optional(),
}).superRefine((action, ctx) => {
  for (const [index, field] of action.display.fields.entries()) {
    if (!Object.hasOwn(action.summaryModel, field.value)) ctx.addIssue({ code: "custom", path: ["display", "fields", index, "value"], message: "not a model entry" });
  }
}));
export type PreparedRequestAction = z.infer<typeof preparedRequestActionSchema>;

// ── A plan card: several request-card operations, confirmed once ────────────
//
// RFC 085 amendment (rfcs/085-delegable-operations.md §9): an agent may put up
// to PREPARED_REQUEST_PLAN_MAX_STEPS operations of the delegable list on one
// `request:prepare` card, in the order they run. It is the same card type, so
// every rule of a request card holds for it as a whole (one named person,
// Decline, withdraw, 30 days, one open card toward the per-person cap); each
// step is prepared, summarized and run exactly as its own card would be. The
// steps are independent: none takes anything from another (no cross-step
// references in v1; rfcs/085-amendment-request-plan-card.md bound 3).

/** At most this many steps on a plan card (the CTO's bound, and what a card can draw: one element a step). */
export const PREPARED_REQUEST_PLAN_MAX_STEPS = 8;
/** At least this many: one operation is its own card. */
export const PREPARED_REQUEST_PLAN_MIN_STEPS = 2;
/** A step's frozen summary on the card (`shown`): at most this many characters. */
export const PREPARED_REQUEST_PLAN_SHOWN_MAX_LENGTH = 500;
/** The `operation` a plan card stores: not an entry of the list, so nothing but the plan path runs it. */
export const PREPARED_REQUEST_PLAN_OPERATION = "request:plan" as const;
/** One step as an agent sends it: an operation of the list and its args, exactly as `operation`/`args` of a one-operation card. */
const planAgentStepSchema = lazySchema("preparedRequestPlanAgentStepSchema", () => z.strictObject({
  operation: z.string().regex(PREPARED_REQUEST_OPERATION_PATTERN, "an operation name such as channel:create"),
  args: z.record(argName, argValue).refine((args) => Object.keys(args).length <= 20, "at most 20 args").default({}),
}));

/**
 * What an agent sends to prepare a plan card:
 * `{"type":"request:prepare","to":"@person","plan":{"steps":[{"operation":"channel:create","args":{...}},
 * {"operation":"task:assign","args":{...}}]},"note":"why"}`.
 */
export const preparedRequestPlanAgentActionSchema = lazySchema("preparedRequestPlanAgentActionSchema", () => z.strictObject({
  type: z.literal(PREPARED_REQUEST_ACTION_TYPE),
  to: z.string().trim().min(1).max(200),
  plan: z.strictObject({
    steps: z.array(planAgentStepSchema).min(PREPARED_REQUEST_PLAN_MIN_STEPS, `a plan has at least ${PREPARED_REQUEST_PLAN_MIN_STEPS} steps (one operation is its own card)`)
      .max(PREPARED_REQUEST_PLAN_MAX_STEPS, `a plan has at most ${PREPARED_REQUEST_PLAN_MAX_STEPS} steps`),
  }),
  note: z.string().trim().min(1).max(PREPARED_REQUEST_NOTE_MAX_LENGTH).optional(),
}));
export type PreparedRequestPlanAgentAction = z.infer<typeof preparedRequestPlanAgentActionSchema>;

/** Whether an action as sent is a plan card (a request card with `plan`), before any schema. */
export function isPreparedRequestPlanAgentAction(action: unknown): boolean {
  return isPreparedRequestAgentAction(action) && Object.hasOwn(action as object, "plan");
}

/**
 * A step's state on the card: `pending` (not run yet), `ran` (its route
 * answered 2xx: never run again), `failed` (its route refused it, 4xx: the
 * card stays open and a confirm tries it again), `skipped` (after a failed
 * step: not run; a confirm tries it after the failed one).
 */
export const PREPARED_REQUEST_PLAN_STEP_STATUSES = ["pending", "ran", "failed", "skipped"] as const;
export type PreparedRequestPlanStepStatus = (typeof PREPARED_REQUEST_PLAN_STEP_STATUSES)[number];

/**
 * One step as a plan card stores it: the operation's request exactly as its
 * own card would hold it (route, params, body, permission, template, model,
 * display), and where it stands.
 */
export const preparedRequestPlanStepSchema = lazySchema("preparedRequestPlanStepSchema", () => z.strictObject({
  operation: z.string().regex(PREPARED_REQUEST_OPERATION_PATTERN),
  route: z.string().regex(PREPARED_REQUEST_ROUTE_PATTERN),
  params: z.record(z.string().regex(/^[A-Za-z]\w{0,31}$/), z.string().min(1).max(200)),
  body: z.record(z.string(), z.json()),
  permission: z.enum(SERVER_CAPABILITY_KEYS),
  template: z.string().min(1).max(80),
  summaryModel: z.record(modelName, preparedRequestModelValueSchema)
    .refine((model) => Object.keys(model).length <= PREPARED_REQUEST_MODEL_MAX_ENTRIES, `at most ${PREPARED_REQUEST_MODEL_MAX_ENTRIES} entries`),
  display: preparedRequestDisplaySchema,
  /**
   * The step's summary as the card shows it, frozen when the model was built (at prepare, and again when it
   * changed): its template's copy in English with the names everyone in the conversation may see, else a
   * neutral word ("Create channel #launch (Visibility: private …)"). Not in the digest: names change without the
   * request changing.
   */
  shown: z.string().min(1).max(PREPARED_REQUEST_PLAN_SHOWN_MAX_LENGTH),
  status: z.enum(PREPARED_REQUEST_PLAN_STEP_STATUSES),
  /** Its last run's answer: the route's status and code (a refusal's sentence when its entry lists the code). Never its body. */
  outcome: z.strictObject({
    status: z.number().int().min(100).max(599).nullable(),
    code: z.string().min(1).max(80).optional(),
    message: z.string().min(1).max(PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH).optional(),
    attempt: z.number().int().min(1),
    at: z.iso.datetime(),
  }).optional(),
}).superRefine((step, ctx) => {
  for (const [index, field] of step.display.fields.entries()) {
    if (!Object.hasOwn(step.summaryModel, field.value)) ctx.addIssue({ code: "custom", path: ["display", "fields", index, "value"], message: "not a model entry" });
  }
}));
export type PreparedRequestPlanStep = z.infer<typeof preparedRequestPlanStepSchema>;

/**
 * What a plan card stores (action_cards.payload, and the carrier's
 * metadata.action): the frame of a request card (its person, note, attempt,
 * last refusal, change state) over its steps. The digest covers every step's
 * request and model, in order, and nothing of where they stand.
 */
export const preparedRequestPlanActionSchema = lazySchema("preparedRequestPlanActionSchema", () => z.strictObject({
  type: z.literal(PREPARED_REQUEST_ACTION_TYPE),
  operation: z.literal(PREPARED_REQUEST_PLAN_OPERATION),
  addressee: z.strictObject({ kind: z.literal("user"), userId: z.uuid(), handle: z.string().min(1).max(200) }),
  note: z.string().min(1).max(PREPARED_REQUEST_NOTE_MAX_LENGTH).optional(),
  plan: z.strictObject({
    steps: z.array(preparedRequestPlanStepSchema).min(PREPARED_REQUEST_PLAN_MIN_STEPS).max(PREPARED_REQUEST_PLAN_MAX_STEPS),
  }),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  attempt: z.number().int().min(1).max(10_000),
  refusal: refusalSchema.optional(),
  changedAt: z.iso.datetime().optional(),
  changePending: z.literal(true).optional(),
}));
export type PreparedRequestPlanAction = z.infer<typeof preparedRequestPlanActionSchema>;

/** Either card a `request:prepare` row stores: one operation, or a plan of several. */
// A pipe from the type alone, so it can stand in storedActionCardActionSchema's union on `type` (a plain union of two
// options with the same `type` can't).
export const preparedRequestStoredActionSchema = lazySchema("preparedRequestStoredActionSchema", () => z.looseObject({ type: z.literal(PREPARED_REQUEST_ACTION_TYPE) })
  .pipe(z.union([preparedRequestActionSchema, preparedRequestPlanActionSchema])));
export type PreparedRequestStoredAction = PreparedRequestAction | PreparedRequestPlanAction;

/** Whether a stored request card is a plan. */
export function isPreparedRequestPlan(action: PreparedRequestStoredAction): action is PreparedRequestPlanAction {
  return Object.hasOwn(action, "plan");
}

/**
 * The one result kind the preparing agent gets back (RFC 085 §4.2), whatever
 * the route: the outcome, the route's own refusal code when it ran and
 * refused, and the summary as the agent may see it. Never the route's
 * response body: the route ran with the person's visibility.
 *
 * - `success`: the route answered 2xx.
 * - `refused`: the route answered 4xx with `code`; the card is open for another try.
 * - `unknown`: no answer in time, a 5xx, or the process stopped between the
 *   claim and the record: it may have run, and is never run again.
 * - `changed_since_prepared`: the summary changed and now names something the
 *   preparing agent can't see; the card can't be confirmed.
 * - `declined`, `expired` (30 days), `withdrawn` (by the agent).
 */
export const PREPARED_REQUEST_OUTCOMES = ["success", "refused", "unknown", "changed_since_prepared", "declined", "expired", "withdrawn"] as const;
export type PreparedRequestOutcome = (typeof PREPARED_REQUEST_OUTCOMES)[number];

/**
 * What a route's 2xx said beyond "done", as the card's result keeps it
 * (`note`): a closed list, set by the route's entry on the delegable list
 * (the server's DelegableCardRoute.successNote), never the route's body.
 * - `not_running`: a stop found nothing running, so nothing was stopped.
 */
export const PREPARED_REQUEST_SUCCESS_NOTES = ["not_running"] as const;
export type PreparedRequestSuccessNote = (typeof PREPARED_REQUEST_SUCCESS_NOTES)[number];

/** How a card ended, as its `metadata.result` records it (the outcomes that end a card where a person acted). */
export type PreparedRequestCardOutcome = Extract<PreparedRequestOutcome, "success" | "unknown" | "changed_since_prepared" | "declined">;
