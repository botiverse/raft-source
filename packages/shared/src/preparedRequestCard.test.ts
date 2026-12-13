// RFC 085 request:prepare in shared: what an agent may send, what a card stores, how the card is drawn (its form keyed
// by the digest it shows), and the state older clients are served for a declined card.
import assert from "node:assert/strict";
import { actionCardActionSchema, isClosedActionCard, isDeclinedActionCard, storedActionCardActionSchema, withAgentReadActionCardState, withServedActionCardState, ACTION_CARD_STATES_SERVED_AS } from "./actionCards";
import {
  buildActionCardSpec, buildParsedActionCardSpec, buildPreparedRequestForms, withActionCardForms, type ActionCardSpecBuildContext,
} from "./actionCardSpecBuilder";
import {
  PREPARED_REQUEST_DECISION_FIELD,
  PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH,
  isPreparedRequestAgentAction,
  preparedRequestRefusalMessage,
  preparedRequestActionSchema,
  preparedRequestAgentActionSchema,
  preparedRequestFormId,
  preparedRequestPlanActionSchema,
  preparedRequestPlanAgentActionSchema,
  isPreparedRequestPlanAgentAction,
  PREPARED_REQUEST_PLAN_MAX_STEPS,
  type PreparedRequestAction,
  type PreparedRequestPlanAction,
  type PreparedRequestPlanStep,
} from "./preparedRequestCard";

const CHANNEL = "6f1389e2-5b60-4337-8e0d-e801dd9918f9";
const PERSON = "fa876988-bb1a-413f-8048-d618873b8588";
const AGENT = "e57cc630-2846-43b3-b7da-24249c11619c";
const DIGEST = "08cc157dae0e49cd813d13b47f057c938ff4597e274f0e9bd0a9986529d2aba1";

const stored = (extra: Partial<PreparedRequestAction> = {}): PreparedRequestAction => ({
  type: "request:prepare",
  operation: "channel:archive",
  route: "POST /api/channels/:id/archive",
  params: { id: CHANNEL },
  body: {},
  permission: "archiveChannels",
  addressee: { kind: "user", userId: PERSON, handle: "martin" },
  note: "Ops asked. <b>not markup</b> @everyone",
  template: "channel.archive",
  summaryModel: { channel: { kind: "channel", id: CHANNEL }, visibility: { kind: "text", text: "public" } },
  display: { title: "actionCard.field.channel", verb: "actionCard.assistantOwnerAction.form.confirm", fields: [{ label: "actionCard.field.channel", value: "channel" }] },
  digest: DIGEST,
  attempt: 1,
  ...extra,
});

test("an agent sends an operation, its args and the person; never what the server writes", () => {
  const sent = { type: "request:prepare", to: "@martin", operation: "channel:archive", args: { channel: "#ops" }, note: "why" };
  assert.equal(preparedRequestAgentActionSchema.safeParse(sent).success, true);
  assert.equal(isPreparedRequestAgentAction(sent), true);
  for (const extra of [{ route: "POST /api/x" }, { digest: DIGEST }, { summaryModel: {} }, { params: { id: CHANNEL } }]) {
    assert.equal(preparedRequestAgentActionSchema.safeParse({ ...sent, ...extra }).success, false, JSON.stringify(extra));
  }
  assert.equal(preparedRequestAgentActionSchema.safeParse({ ...sent, operation: "DELETE /api/servers/:id" }).success, false);
  assert.equal(preparedRequestAgentActionSchema.safeParse({ ...sent, args: { nested: { a: 1 } } }).success, false);
  // Not an agent card type: with the flag off, prepare refuses it as a type it doesn't know.
  assert.equal(actionCardActionSchema.safeParse(sent).success, false);
});

test("a stored card: its fields name model entries, its copy is message keys, and it is a stored card type", () => {
  assert.equal(preparedRequestActionSchema.safeParse(stored()).success, true);
  assert.equal(storedActionCardActionSchema.safeParse(stored()).success, true);
  assert.equal(preparedRequestActionSchema.safeParse(stored({ display: { ...stored().display, fields: [{ label: "actionCard.field.channel", value: "missing" }] } })).success, false);
  assert.equal(preparedRequestActionSchema.safeParse(stored({ display: { ...stored().display, title: "actionCard.no.such.key" } })).success, false);
  assert.equal(preparedRequestActionSchema.safeParse({ ...stored(), route: "GET /api/channels/:id" }).success, false);
  assert.equal(preparedRequestActionSchema.safeParse({ ...stored(), query: "x=1" }).success, false, "never a query string");
});

test("the card: the decision form keyed by the digest it shows, the note as plain text, a refusal by its code only", () => {
  const forms = buildPreparedRequestForms(stored());
  assert.deepEqual(Object.keys(forms), [preparedRequestFormId(DIGEST)]);
  assert.equal(preparedRequestFormId(DIGEST), `d${DIGEST.slice(0, 31)}`);
  assert.match(preparedRequestFormId(DIGEST), /^[a-z][a-z0-9_]{0,31}$/);
  const form = forms[preparedRequestFormId(DIGEST)]!;
  assert.deepEqual(form.fields.map((field) => field.name), [PREPARED_REQUEST_DECISION_FIELD]);

  const built = buildParsedActionCardSpec(stored({ refusal: { status: 403, code: "http_403", attempt: 1, at: "2026-11-13T07:00:00.000Z" } }), {
    requesterAgentId: AGENT,
    names: { channels: { [CHANNEL]: "ops" }, users: { [PERSON]: "martin" } },
  }, (action, ctx) => withForms(action as PreparedRequestAction, ctx)); // the form handler's assembly, as the server's actionCardSpecFor
  assert.ok(built.ok, JSON.stringify(built));
  const text = JSON.stringify(built.card);
  assert.ok(text.includes("Ops asked. <b>not markup</b> @everyone"), "the note, as its own text");
  assert.ok(text.includes("http_403"));
  assert.ok(text.includes(`"fallback":"ops"`));
  assert.ok(text.includes(`"form":"${preparedRequestFormId(DIGEST)}"`), "the card's button opens the digest's form");
});

test("a refusal with the route's sentence: everyone who reads the card reads it beside the code, as plain text", () => {
  const sentence = "Only this agent's creator or a server owner or admin can stop it.";
  const refusal = { status: 403, code: "insufficient_role", message: sentence, attempt: 1, at: "2026-11-30T03:33:58.609Z" };
  assert.equal(preparedRequestActionSchema.safeParse(stored({ refusal })).success, true);
  const built = buildParsedActionCardSpec(stored({ attempt: 2, refusal }), { requesterAgentId: AGENT },
    (action, ctx) => withForms(action as PreparedRequestAction, ctx));
  assert.ok(built.ok, JSON.stringify(built));
  const node = built.card.spec.elements.refused;
  assert.ok(node?.type === "Notice", "the refusal's notice");
  const msg = node.props.text;
  assert.ok(typeof msg !== "string");
  assert.equal(msg.key, "actionCard.preparedRequest.refusedWithReason");
  assert.equal(msg.text.en, "The last try didn't go through: {reason} ({code})", "the reason first, the code last; no try again");
  assert.deepEqual(msg.params, { code: "insufficient_role", reason: sentence }, "the sentence is a plain-text param, never copy");
  assert.equal(node.props.tone, "warning");
  // A refusal stored before the sentence was kept: its code alone, as before.
  const old = buildParsedActionCardSpec(stored({ attempt: 2, refusal: { status: 400, code: "http_400", attempt: 1, at: "2026-11-30T03:33:02.745Z" } }), {});
  assert.ok(old.ok);
  const oldNode = old.card.spec.elements.refused;
  assert.ok(oldNode?.type === "Notice" && typeof oldNode.props.text !== "string");
  assert.equal(oldNode.props.text.key, "actionCard.preparedRequest.refused");
  assert.deepEqual(oldNode.props.text.params, { code: "http_400" });
  // The stored sentence is bounded.
  for (const message of ["", "x".repeat(PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH + 1)]) {
    assert.equal(preparedRequestActionSchema.safeParse(stored({ refusal: { ...refusal, message } })).success, false, `${message.length} characters`);
  }
});

test("a refusal's sentence is one plain line of at most 300 characters that ends as a sentence ends", () => {
  assert.equal(preparedRequestRefusalMessage("Only this agent's creator can stop it."), "Only this agent's creator can stop it.");
  assert.equal(preparedRequestRefusalMessage("External agents do not use Raft-managed runtime lifecycle"), "External agents do not use Raft-managed runtime lifecycle.");
  assert.equal(preparedRequestRefusalMessage("  Not\nallowed\r\n\there\u0000 now!  "), "Not allowed here now!");
  assert.equal(preparedRequestRefusalMessage("abc\u202Edef\u2066ghi"), "abc def ghi.", "no direction overrides");
  assert.equal(preparedRequestRefusalMessage("a\u061Cb\u200Bc\uFEFFd\u2060e"), "a b c d e.", "no invisible format characters");
  assert.equal(preparedRequestRefusalMessage("cut\uD800 here"), "cut\uFFFD here.", "a lone surrogate is replaced");
  assert.equal(preparedRequestRefusalMessage("family 👨\u200D👩\u200D👧"), "family 👨\u200D👩\u200D👧.", "the joiner of an emoji sequence stays");
  assert.equal(preparedRequestRefusalMessage("权限不足。"), "权限不足。");
  for (const raw of [undefined, null, 403, { error: "x" }, "", "   \n\t "]) assert.equal(preparedRequestRefusalMessage(raw), undefined, JSON.stringify(raw));
  const long = preparedRequestRefusalMessage(`${"word ".repeat(200)}end.`)!;
  assert.ok([...long].length <= PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH, `${[...long].length}`);
  assert.ok(long.endsWith("…"));
  const exact = preparedRequestRefusalMessage("y".repeat(PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH))!;
  assert.ok([...exact].length <= PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH && exact.endsWith("…"));
  const emoji = preparedRequestRefusalMessage("😀".repeat(400))!;
  assert.ok([...emoji].length <= PREPARED_REQUEST_REFUSAL_MESSAGE_MAX_LENGTH && !emoji.includes("\uFFFD"), "cut between characters, never inside one");
  assert.equal(preparedRequestActionSchema.safeParse(stored({ refusal: { status: 400, code: "x", message: long, attempt: 1, at: "2026-11-30T03:33:02.745Z" } })).success, true);
});

test("a declined request card's result says who declined, named as the card names its person; nobody recorded: only that nothing changed", () => {
  const declined = { kind: "prepared-request", outcome: "declined", status: null, attempt: 1, decidedByUserId: PERSON, decidedAt: "2026-11-30T03:35:00.000Z" } as const;
  const line = (ctx: ActionCardSpecBuildContext) => {
    const summary = buildActionCardSpec(stored(), ctx).result?.elements.summary;
    assert.ok(summary?.type === "Text" && typeof summary.props.text !== "string", JSON.stringify(summary));
    return summary.props.text;
  };
  const named = line({ result: declined, names: { users: { [PERSON]: "Martin" } } });
  assert.equal(named.key, "actionCard.result.preparedRequest.declinedBy");
  assert.equal(named.text.en, "{person} declined. Nothing changed.");
  assert.deepEqual(named.params, { person: { kind: "user", id: PERSON, fallback: "martin" } }, "an EntityRef, its fallback the card's handle for its person");
  const nobody = line({ result: { ...declined, decidedByUserId: null } });
  assert.equal(nobody.key, "actionCard.result.preparedRequest.nothingChanged");
  assert.equal(nobody.text.en, "Nothing changed.");
});

test("a stop that found nothing running is done, and its result says nothing was stopped; plain success has no result line", () => {
  const success = { kind: "prepared-request", outcome: "success", status: 200, attempt: 1, decidedByUserId: PERSON, decidedAt: "2026-11-30T03:35:00.000Z" } as const;
  const noted = buildActionCardSpec(stored(), { result: { ...success, note: "not_running" } });
  assert.ok(noted.result, "a result line");
  const summary = noted.result.elements.summary;
  assert.ok(summary?.type === "Text" && typeof summary.props.text !== "string");
  assert.equal(summary.props.text.key, "actionCard.result.preparedRequest.notRunning");
  assert.equal(summary.props.text.text.en, "Nothing was running, so nothing was stopped.");
  assert.notEqual(summary.props.tone, "warning", "not an error");
  assert.equal(buildActionCardSpec(stored(), { result: success }).result, undefined, "done says it: the frame's Committed by");
});

test("a declined request card is told from an expiry by its result, served expired or stored declined", () => {
  const result = { kind: "prepared-request", outcome: "declined" };
  assert.equal(isDeclinedActionCard({ state: "declined", result }), true);
  assert.equal(isDeclinedActionCard(withServedActionCardState({ state: "declined", result })), true);
  for (const other of [
    { state: "expired" },
    { state: "expired", result: null },
    { state: "expired", result: { kind: "prepared-request", outcome: "changed_since_prepared" } },
    { state: "expired", result: { kind: "assistant-owner-action", outcome: "declined" } },
    { state: "executed", result },
    { state: "withdrawn" },
  ]) assert.equal(isDeclinedActionCard(other), false, JSON.stringify(other));
});

test("declined and closed are served to every client as expired, a state they all know; other states as they are", () => {
  assert.deepEqual(ACTION_CARD_STATES_SERVED_AS, { declined: "expired", closed: "expired" });
  assert.deepEqual(withServedActionCardState({ kind: "action-card", state: "declined", result: { kind: "prepared-request", outcome: "declined" } }),
    { kind: "action-card", state: "expired", result: { kind: "prepared-request", outcome: "declined" } });
  for (const state of ["prepared", "executed", "expired", "withdrawn", "reconfirm_required", "frozen"]) {
    const metadata = { kind: "action-card", state };
    assert.equal(withServedActionCardState(metadata), metadata, state);
  }
  assert.equal(withServedActionCardState(null), null);
});

test("a closed question card: people's clients are served expired with who closed it; an agent reads closed; declined is expired for both", () => {
  const closedBy = { userId: "0f1e2d3c-4b5a-4968-8776-655443322110", handle: "tenny" };
  const stored = { kind: "action-card", state: "closed", closedAt: "2026-10-30T11:00:00Z", closedBy };
  // Served to a person's client: a state the released apps know, with what tells it from an expiry.
  const served = withServedActionCardState(stored);
  assert.deepEqual(served, { ...stored, state: "expired" });
  assert.equal(isClosedActionCard(served), true);
  assert.equal(isClosedActionCard(stored), true);
  // An agent reads the stored state, from storage and from the payload built for people alike.
  assert.equal(withAgentReadActionCardState(stored), stored);
  assert.deepEqual(withAgentReadActionCardState(served), stored);
  // A card that really expired, or ended any other way, is not a closed one, for either reader.
  for (const state of ["expired", "withdrawn", "executed", "prepared"]) {
    const other = { kind: "action-card", state };
    assert.equal(isClosedActionCard(other), false, state);
    assert.equal(isClosedActionCard({ ...other, closedBy: null }), false, state);
    assert.equal(withAgentReadActionCardState(other), other, state);
  }
  // `declined` is unchanged: expired for a person's client, and still expired for an agent.
  const declined = withServedActionCardState({ kind: "action-card", state: "declined", result: { kind: "prepared-request", outcome: "declined" } });
  assert.equal((declined as { state: string }).state, "expired");
  assert.equal(withAgentReadActionCardState(declined), declined);
  assert.equal(withAgentReadActionCardState(null), null);
});

function withForms(action: PreparedRequestAction | PreparedRequestPlanAction, ctx: ActionCardSpecBuildContext) {
  return withActionCardForms(buildActionCardSpec(action, ctx), buildPreparedRequestForms(action));
}

// ── Plan cards (RFC 085 §9) ──────────────────────────────────────────────────

const step = (extra: Partial<PreparedRequestPlanStep> = {}): PreparedRequestPlanStep => ({
  operation: "channel:archive",
  route: "POST /api/channels/:id/archive",
  params: { id: CHANNEL },
  body: {},
  permission: "archiveChannels",
  template: "channel.archive",
  summaryModel: { channel: { kind: "channel", id: CHANNEL } },
  display: { title: "actionCard.field.channel", verb: "actionCard.assistantOwnerAction.form.confirm", fields: [{ label: "actionCard.field.channel", value: "channel" }] },
  shown: "Archive #ops (Channel: #ops)",
  status: "pending",
  ...extra,
});

const plan = (steps: PreparedRequestPlanStep[], extra: Partial<PreparedRequestPlanAction> = {}): PreparedRequestPlanAction => ({
  type: "request:prepare",
  operation: "request:plan",
  addressee: { kind: "user", userId: PERSON, handle: "martin" },
  note: "Set up the launch.",
  plan: { steps },
  digest: DIGEST,
  attempt: 1,
  ...extra,
});

const createStep = () => step({ operation: "channel:create", route: "POST /api/channels", params: {}, template: "channel.create", summaryModel: { name: { kind: "text", text: "launch" } }, display: { title: "actionCard.field.channel", verb: "actionCard.assistantOwnerAction.form.confirm", fields: [] } });

test("a plan as an agent sends it: 2 to 8 independent steps, each an operation and its args; no step names another", () => {
  const sent = (steps: unknown[]) => ({ type: "request:prepare", to: "@martin", plan: { steps } });
  const archive = { operation: "channel:archive", args: { channel: "#ops" } };
  assert.equal(preparedRequestPlanAgentActionSchema.safeParse(sent([archive, archive])).success, true);
  assert.equal(isPreparedRequestPlanAgentAction(sent([archive])), true, "picked up by its shape, before any schema");
  assert.equal(preparedRequestPlanAgentActionSchema.safeParse(sent([archive])).success, false, "one step is its own card");
  assert.equal(preparedRequestPlanAgentActionSchema.safeParse(sent(Array.from({ length: PREPARED_REQUEST_PLAN_MAX_STEPS + 1 }, () => archive))).success, false);
  // No cross-step reference in v1: an arg is a value, as on a one-operation card.
  assert.equal(preparedRequestPlanAgentActionSchema.safeParse(sent([archive, { operation: "channel:update", args: { channel: { fromStep: 1 } } }])).success, false);
  assert.equal(preparedRequestPlanAgentActionSchema.safeParse({ ...sent([archive, archive]), operation: "channel:archive" }).success, false, "never both");
  assert.equal(preparedRequestAgentActionSchema.safeParse(sent([archive, archive])).success, false);
});

test("a stored plan: a stored card type; its steps take no reference; at most 8 steps", () => {
  const ok = plan([createStep(), step()]);
  assert.equal(preparedRequestPlanActionSchema.safeParse(ok).success, true);
  assert.equal(storedActionCardActionSchema.safeParse(ok).success, true);
  assert.equal(storedActionCardActionSchema.safeParse(stored()).success, true, "a one-operation card still parses");
  assert.equal(preparedRequestPlanActionSchema.safeParse(plan([createStep(), { ...step(), fromStep: 1 } as PreparedRequestPlanStep])).success, false, "no reference field");
  assert.equal(preparedRequestPlanActionSchema.safeParse(plan(Array.from({ length: PREPARED_REQUEST_PLAN_MAX_STEPS + 1 }, () => step()))).success, false);
  assert.equal(preparedRequestPlanActionSchema.safeParse({ ...ok, route: "POST /api/channels" }).success, false, "no route of its own");
});

test("a plan card of 8 steps fits the card: every step a numbered line with where it stands, the refusal, the note and the button", () => {
  const steps = Array.from({ length: PREPARED_REQUEST_PLAN_MAX_STEPS }, (_, index) => step({
    shown: `Archive #ops-${index} (Channel: #ops-${index}) ${"x".repeat(400)}`,
    status: index < 2 ? "ran" : index === 2 ? "failed" : "skipped",
    ...(index === 2 ? { outcome: { status: 403, code: "channel_archive_forbidden", attempt: 1, at: "2026-11-13T07:00:00.000Z" } } : {}),
  }));
  const action = plan(steps, {
    attempt: 2, changedAt: "2026-11-13T06:00:00.000Z",
    refusal: { status: 403, code: "channel_archive_forbidden", message: "Only admins can archive channels.", attempt: 1, at: "2026-11-13T07:00:00.000Z" },
  });
  const built = buildParsedActionCardSpec(action, { requesterAgentId: AGENT, names: { users: { [PERSON]: "martin" } } }, (card, ctx) => withForms(card as PreparedRequestPlanAction, ctx));
  assert.ok(built.ok, JSON.stringify(built));
  const text = JSON.stringify(built.card);
  for (let n = 1; n <= PREPARED_REQUEST_PLAN_MAX_STEPS; n += 1) assert.ok(text.includes(`"step${n}"`), `step ${n}`);
  for (const key of ["plan.title", "plan.verb", "plan.step.ran", "plan.step.failed", "plan.step.skipped", "refusedWithReason", "changed"]) {
    assert.ok(text.includes(`actionCard.preparedRequest.${key}`), key);
  }
  assert.ok(text.includes("Set up the launch."));
  assert.deepEqual(Object.keys(buildPreparedRequestForms(action)), [preparedRequestFormId(DIGEST)]);
});
