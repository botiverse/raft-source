import { createApiTest } from "../test/integration/apiTest";
// The agent:create_external card (#raft-architecture:#64): an agent proposes
// an external agent it will run; a person confirms it in one transaction
// (POST /api/actions/:id/create-external-agent: the agent, its channels, the
// login handoff, the card); the proposer claims the login once, within 24
// hours, with its own key (POST /internal/agent-api/actions/:id/
// external-agent-login/claim); the person who confirmed or an owner/admin may
// cancel it first. Behind agent_create_external_card_v0, off by default.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { vi } from "vitest";
import {
  ACTION_CARD_SPEC_CAPABILITIES,
  BasicTracer,
  MemoryTraceSink,
  AGENT_CREATE_EXTERNAL_CARD_FEATURE_FLAG_KEY,
  PRO_AGENT_SEAT_BLOCK_SIZE,
  stripActionCardSpec,
  type ActionCardMetadata,
  type ActionCardSpecReadCard,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import {
  actionCards,
  agentCredentials,
  agents,
  channelConversionJobs,
  channelAgents,
  channels,
  externalAgentCardOrigins,
  featureFlags,
  integrationAuditEvents,
  messages,
  serverAgentMembers,
  serverMembers as serverMembersTable,
  sessionFamilies,
  subscriptions,
  users,
} from "../db/schema";
import * as channelService from "../services/channelService";
import * as agentService from "../services/agentService";
import { createAgent, deleteAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { updateAgentScopes } from "../services/agentScopesService";
import { ActionCardError, prepareActionCard } from "../services/actionCardsService";
import { withStoredActionCardSpec } from "../services/actionCardPresentation";
import { claimExternalAgentLogin } from "../services/externalAgentCardService";
import { __setAgentCredentialMintRateLimitsForTests, enforceAgentCredentialMintRate } from "../services/agentCredentialMintLimits";
import { RefusalError } from "../lib/refusal";
import { barrier, cardRow, headers, post, seed, type Fixture } from "../test/actionCardFormFixture";
import { waitForRequestSpans } from "../test/handlerTraceEvents";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function setFlag(on: boolean) {
  await getDb().insert(featureFlags).values({ key: AGENT_CREATE_EXTERNAL_CARD_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: on, randomizationUnit: "server", salt: "ext-agent-card" })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on } });
}

async function world(app: Parameters<typeof seed>[0], options: { flag?: boolean } = {}) {
  await setFlag(options.flag ?? true);
  const f = await seed(app);
  const second = await channelService.createChannel(f.server.id, `ext-second-${randomUUID().slice(0, 6)}`);
  await channelService.addAgent(second.id, f.agent.id);
  return { ...f, second };
}
type World = Awaited<ReturnType<typeof world>>;

const newName = () => `ext-${randomUUID().slice(0, 8)}`;

async function prepareExternal(f: World, action: Record<string, unknown> = {}) {
  return prepareActionCard({
    serverId: f.server.id,
    requesterAgentId: f.agent.id,
    targetChannelId: f.channel.id,
    agentAuthored: true,
    action: { type: "agent:create_external", name: newName(), description: "Runs the nightly import", channels: [f.channel.id, f.second.id], ...action } as never,
  });
}

async function confirm(baseUrl: string, f: World, messageId: string, body: Record<string, unknown> = {}, who: "owner" | "alice" = "owner") {
  const card = await cardRow(messageId);
  const action = (card.payload ?? {}) as { name?: string; channels?: string[]; runBy?: string };
  return post(baseUrl, f as unknown as Fixture, who, `${messageId}/create-external-agent`, {
    expectedConfirmationVersion: card.confirmationVersion,
    name: action.name,
    runBy: action.runBy ?? "proposer",
    channelIds: action.channels ?? [],
    ...body,
  });
}

async function claim(baseUrl: string, key: string, cardRef: string, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/internal/agent-api/actions/${cardRef}/external-agent-login/claim`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...extraHeaders },
  });
  const text = await res.text();
  return { status: res.status, text, cacheControl: res.headers.get("cache-control"), body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

async function storedMetadata(messageId: string): Promise<ActionCardMetadata> {
  const [row] = await getDb().select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, messageId));
  return row!.actionMetadata as ActionCardMetadata;
}

async function origin(messageId: string) {
  const [row] = await getDb().select().from(externalAgentCardOrigins).where(eq(externalAgentCardOrigins.cardMessageId, messageId));
  return row;
}

async function credentialsOf(agentId: string) {
  return getDb().select().from(agentCredentials).where(eq(agentCredentials.agentId, agentId));
}

async function otherAgentKey(f: World) {
  const other = await createAgent(f.server.id, `other-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await channelService.addAgent(f.channel.id, other.id);
  await updateAgentScopes({ agentId: other.id, scopes: ["action:prepare", "message:read"], updatedByUserId: f.owner.id });
  return (await mintAgentCredential({ agentId: other.id, scopes: ["read", "tasks"], name: "other", issuedVia: "computer", createdByUserId: null })).apiKey;
}

/** A card prepared and confirmed by the owner with runBy proposer: the agent made, the handoff waiting. */
async function confirmed(app: { baseUrl: string }, f: World) {
  const card = await prepareExternal(f);
  const done = await confirm(app.baseUrl, f, card.messageId);
  assert.equal(done.status, 200, done.text);
  const result = done.body.metadata.result as Extract<ActionCardMetadata["result"], { kind: "external-agent" }>;
  return { messageId: card.messageId, agentId: result!.id };
}

const SPEC_CAPABILITIES_BEFORE_13 = ACTION_CARD_SPEC_CAPABILITIES.filter((capability) => capability !== "intent.create_external_agent");

test("prepare: the card names the proposer's consent above Create agent (execute); an older reader keeps it and opens the dialog's button in web, never the dialog", async ({ app }) => {
  const f = await world(app);
  const card = await prepareExternal(f, { name: "nightly-import" });
  const row = await cardRow(card.messageId);
  assert.equal(row.state, "prepared");
  const action = row.payload as { channels: string[]; runBy?: string; name: string };
  assert.deepEqual(new Set(action.channels), new Set([f.channel.id, f.second.id]), "channels stored as ids");
  const served = withStoredActionCardSpec(await storedMetadata(card.messageId));
  const spec = served.presentation!.card as ActionCardSpecReadCard;
  const text = JSON.stringify(spec);
  assert.match(text, /will run and control this agent and will get its login/);
  assert.doesNotMatch(text, /Uses 1 seat/, "no seat line on the card (schemaVersion 15)");
  // Create agent executes the card as proposed; a reader that knows the intent opens the dialog from the secondary,
  // one before schemaVersion 13 keeps the execute and gets "Open in web" for the dialog.
  const current = stripActionCardSpec(spec, ACTION_CARD_SPEC_CAPABILITIES)!;
  const older = stripActionCardSpec(spec, SPEC_CAPABILITIES_BEFORE_13)!;
  const buttons = (rendered: typeof current) => Object.values(rendered.spec.elements).filter((node) => node.type === "Button").map((node) => (node.props as { action: { kind: string; intent?: string } }).action);
  assert.deepEqual(buttons(current), [{ kind: "execute" }, { kind: "open", intent: "create_external_agent" }]);
  assert.deepEqual(buttons(older), [{ kind: "execute" }, { kind: "open_web" }]);
});

test("prepare: flag off refuses it as an unknown type; no seat refuses it with the reason; a fourth waiting card is refused", async ({ app }) => {
  const f = await world(app, { flag: false });
  // As a type the server doesn't know (an agent's prepare: INVALID_ACTION, the types it may use listed without it).
  await assert.rejects(prepareExternal(f), (err: unknown) => err instanceof ActionCardError && err.status < 500 && !JSON.stringify(err.details ?? {}).includes('"agent:create_external"'));
  await setFlag(true);

  for (let i = 0; i < 3; i += 1) await prepareExternal(f);
  await assert.rejects(prepareExternal(f), (err: unknown) => err instanceof ActionCardError && err.status === 409 && err.code === "TOO_MANY_PENDING");

  // A Pro server with one seat: its owner holds it, so no agent seat is free.
  const g = await world(app);
  await getDb().insert(subscriptions).values({
    serverId: g.server.id, plan: "pro", provider: "stripe", stripeCustomerId: `cus_${randomUUID()}`, stripeSubscriptionId: `sub_${randomUUID()}`,
    stripeProPackItemId: `si_pro_${randomUUID()}`, status: "active", provisionedHumanSeats: 1, provisionedAgentSeats: PRO_AGENT_SEAT_BLOCK_SIZE,
    proPackQuantity: 1, trialFreePackQuantity: 1, firstPackTrialEndsAt: new Date(Date.now() + 86_400_000),
    currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000), createdByUserId: g.owner.id, updatedByUserId: g.owner.id,
  });
  await assert.rejects(prepareExternal(g), (err: unknown) => err instanceof ActionCardError && err.code === "SEATS_EXHAUSTED" && /no free agent seat/.test(err.message));
});

test("confirm: one transaction makes the external agent, its channels and a waiting handoff; no key exists; the proposer is told how to claim", async ({ app }) => {
  const f = await world(app);
  const card = await prepareExternal(f);
  const done = await confirm(app.baseUrl, f, card.messageId, { channelIds: [f.channel.id] });
  assert.equal(done.status, 200, done.text);
  const result = done.body.metadata.result as Record<string, any>;
  assert.equal(result.kind, "external-agent");
  assert.equal(result.runBy, "proposer");
  assert.equal(result.login, "waiting");
  assert.deepEqual(result.channelIds, [f.channel.id], "only the channels the person kept");
  assert.equal(done.body.metadata.state, "executed");
  assert.equal((await cardRow(card.messageId)).state, "executed");

  const [made] = await getDb().select().from(agents).where(eq(agents.id, result.id));
  assert.equal(made!.runtime, "external");
  assert.equal(made!.creatorId, f.owner.id);
  const joined = await getDb().select().from(channelAgents).where(eq(channelAgents.agentId, result.id));
  // The kept channel, not the dropped one (the server's own channels, like #all, are its business).
  assert.ok(joined.some((row) => row.channelId === f.channel.id));
  assert.ok(!joined.some((row) => row.channelId === f.second.id));

  const handoff = await origin(card.messageId);
  assert.equal(handoff!.agentId, result.id);
  assert.equal(handoff!.proposedByAgentId, f.agent.id);
  assert.equal(handoff!.runByAgentId, f.agent.id);
  assert.equal(handoff!.confirmedByUserId, f.owner.id);
  assert.ok(handoff!.loginExpiresAt!.getTime() > Date.now() + 23 * 3_600_000);
  assert.equal(handoff!.loginClaimedAt, null);
  assert.deepEqual(await credentialsOf(result.id), [], "the key does not exist before the claim");

  const [thread] = await getDb().select().from(channels).where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, card.messageId)));
  const replies = thread ? await getDb().select().from(messages).where(eq(messages.channelId, thread.id)) : [];
  assert.ok(replies.some((row) => row.content.includes("raft agent login claim")), "the proposer is told how to claim");

  // A second confirm finds the card done: nothing more is made.
  const again = await confirm(app.baseUrl, f, card.messageId, { name: newName() });
  assert.equal(again.status, 409, again.text);
  assert.equal((await getDb().select().from(externalAgentCardOrigins).where(eq(externalAgentCardOrigins.cardMessageId, card.messageId))).length, 1);
});

test("execute: Create agent makes the agent exactly as the card proposes, through the dialog's confirm; the session family is recorded and the proposer's claim goes through; a second press (either way) makes nothing more", async ({ app }) => {
  const f = await world(app);
  const card = await prepareExternal(f, { name: "one-tap-import" });
  const row = await cardRow(card.messageId);
  const done = await post(app.baseUrl, f as unknown as Fixture, "owner", `${card.messageId}/execute`, { expectedConfirmationVersion: row.confirmationVersion });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.body.metadata.state, "executed");
  const result = done.body.metadata.result as Extract<ActionCardMetadata["result"], { kind: "external-agent" }>;
  assert.equal(result.name, "one-tap-import", "the card's name");
  assert.equal(result.runBy, "proposer");
  assert.equal(result.login, "waiting");
  assert.deepEqual(new Set(result.channelIds), new Set([f.channel.id, f.second.id]), "every channel the card names");
  assert.equal((done.body as unknown as { agentId: string }).agentId, result.id, "the dialog route's answer");
  const [made] = await getDb().select({ description: agents.description, runtime: agents.runtime }).from(agents).where(eq(agents.id, result.id));
  assert.equal(made!.description, "Runs the nightly import");
  const recorded = await origin(card.messageId);
  assert.equal(recorded!.confirmedByUserId, f.owner.id);
  assert.equal(recorded!.runByAgentId, f.agent.id);
  assert.ok(recorded!.confirmedByWebSessionFamilyId, "the owner's web sign-in, which the claim checks");
  assert.deepEqual(await credentialsOf(result.id), [], "no key before the claim");

  // A second press: execute replays the done card (200, as execute does for every card), the dialog refuses it; nothing more is made.
  const again = await post(app.baseUrl, f as unknown as Fixture, "owner", `${card.messageId}/execute`, { expectedConfirmationVersion: row.confirmationVersion });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.metadata.state, "executed");
  assert.equal((again.body.metadata.result as { id?: string }).id, result.id, "the same agent");
  const viaDialog = await confirm(app.baseUrl, f, card.messageId);
  assert.equal(viaDialog.status, 409, viaDialog.text);
  assert.equal(viaDialog.body.code, "BAD_STATE");
  const named = await getDb().select({ id: agents.id }).from(agents).where(and(eq(agents.serverId, f.server.id), eq(agents.name, "one-tap-import")));
  assert.equal(named.length, 1, "one agent");

  const claimed = await claim(app.baseUrl, f.agentKey, card.messageId);
  assert.equal(claimed.status, 201, claimed.text);
  assert.equal((await credentialsOf(result.id)).length, 1);
});

test("execute: two presses at once make one agent; both answer with the done card", async ({ app }) => {
  const f = await world(app);
  const card = await prepareExternal(f);
  const row = await cardRow(card.messageId);
  const press = () => post(app.baseUrl, f as unknown as Fixture, "owner", `${card.messageId}/execute`, { expectedConfirmationVersion: row.confirmationVersion });
  // Both past the preflight (the card still prepared) before either creates: the loser is refused inside the create.
  const original = agentService.createAgent;
  const bothIn = barrier(2);
  const spy = vi.spyOn(agentService, "createAgent").mockImplementation(async (...args) => {
    await bothIn();
    return original(...args);
  });
  let both: Awaited<ReturnType<typeof press>>[];
  try {
    both = await Promise.all([press(), press()]);
    assert.equal(spy.mock.calls.length, 2, "both reached the create");
  } finally {
    spy.mockRestore();
  }
  assert.deepEqual(both.map((res) => res.status), [200, 200], JSON.stringify(both.map((res) => res.text)));
  assert.deepEqual(both.map((res) => res.body.metadata.state), ["executed", "executed"]);
  const name = (row.payload as { name: string }).name;
  const named = await getDb().select({ id: agents.id }).from(agents).where(and(eq(agents.serverId, f.server.id), eq(agents.name, name)));
  assert.equal(named.length, 1, "one agent");
});

test("execute: a person-run card is made with no handoff; a stale confirmation version is refused", async ({ app }) => {
  const f = await world(app);
  const human = await prepareExternal(f, { runBy: "human" });
  const stale = await post(app.baseUrl, f as unknown as Fixture, "owner", `${human.messageId}/execute`, { expectedConfirmationVersion: (await cardRow(human.messageId)).confirmationVersion + 1 });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.body.code ?? stale.body.errorCode, "CONFIRMATION_VERSION_MISMATCH");
  assert.equal((await cardRow(human.messageId)).state, "prepared");
  // Without a version: the card's current one, unless a channel conversion changed the card (as execute's own gate).
  const converted = await prepareExternal(f);
  const [job] = await getDb().insert(channelConversionJobs).values({ serverId: f.server.id, sourceChannelId: f.channel.id, sourceChannelType: "channel", status: "done" }).returning();
  await getDb().update(actionCards).set({ conversionJobId: job!.id, confirmationVersion: 2 }).where(eq(actionCards.messageId, converted.messageId));
  const unversioned = await post(app.baseUrl, f as unknown as Fixture, "owner", `${converted.messageId}/execute`, {});
  assert.equal(unversioned.status, 409, unversioned.text);
  assert.equal(unversioned.body.code, "CONFIRMATION_VERSION_REQUIRED");
  assert.equal((await cardRow(converted.messageId)).state, "prepared");
  assert.equal(await origin(converted.messageId), undefined);
  const done = await post(app.baseUrl, f as unknown as Fixture, "owner", `${human.messageId}/execute`, {});
  assert.equal(done.status, 200, done.text);
  const result = done.body.metadata.result as Extract<ActionCardMetadata["result"], { kind: "external-agent" }>;
  assert.equal(result.runBy, "human");
  assert.equal(result.login, undefined);
  assert.equal((await origin(human.messageId))!.runByAgentId, null);
});

test("confirm only tightens the card: runBy proposer on a person-run card, or a channel the card doesn't name, is refused and nothing is made", async ({ app }) => {
  const f = await world(app);
  const human = await prepareExternal(f, { runBy: "human", channels: [f.channel.id] });
  const widened = await confirm(app.baseUrl, f, human.messageId, { runBy: "proposer" });
  assert.equal(widened.status, 409, widened.text);
  assert.equal(widened.body.code, "CONFIRM_WIDENS_CARD");

  const extra = await channelService.createChannel(f.server.id, `ext-extra-${randomUUID().slice(0, 6)}`);
  const more = await confirm(app.baseUrl, f, human.messageId, { runBy: "human", channelIds: [f.channel.id, extra.id] });
  assert.equal(more.status, 409, more.text);
  assert.equal(more.body.code, "CONFIRM_WIDENS_CARD");
  assert.equal((await cardRow(human.messageId)).state, "prepared");
  assert.equal(await origin(human.messageId), undefined);

  // Tightening is fine: a person-run agent has no handoff at all.
  const ok = await confirm(app.baseUrl, f, human.messageId, { runBy: "human", channelIds: [] });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((ok.body.metadata.result as Record<string, unknown>).login, undefined);
  assert.equal((await origin(human.messageId))!.loginExpiresAt, null);
  // Nothing to claim on it.
  const claimed = await claim(app.baseUrl, f.agentKey, human.messageId);
  assert.equal(claimed.status, 404, claimed.text);
  assert.equal(claimed.body.code, "handoff_not_found");
});

test("claim: the proposer gets the key once (no-store, delivered to it, issued by the confirmer, never in the audit row); the card says claimed", async ({ app }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);
  const first = await claim(app.baseUrl, f.agentKey, messageId.slice(0, 8));
  assert.equal(first.status, 201, first.text);
  assert.equal(first.cacheControl, "no-store");
  assert.equal(first.body.agentId, agentId);
  assert.equal(first.body.serverId, f.server.id);
  assert.match(first.body.apiKey, /^sk_agent_/);

  const [credential] = await credentialsOf(agentId);
  assert.equal(credential!.id, first.body.credentialId);
  assert.equal(credential!.deliveredToAgentId, f.agent.id);
  assert.equal(credential!.createdByUserId, f.owner.id);
  assert.equal(credential!.issuedVia, "human");
  assert.equal((await origin(messageId))!.loginCredentialId, credential!.id);
  // The agent's page says it (Warden, #64 ebd9838e item 3): issued by the confirmer, delivered to the proposer.
  const listed = await fetch(`${app.baseUrl}/api/agents/${agentId}/credentials`, { headers: headers(f as unknown as Fixture, "owner") });
  assert.equal(listed.status, 200, await listed.clone().text());
  const inventory = await listed.json() as { credentials: Array<Record<string, unknown>> };
  assert.deepEqual(inventory.credentials.map((c) => [c.id, c.issuedVia, c.issuedByUserId, c.deliveredToAgentId]), [[credential!.id, "human", f.owner.id, f.agent.id]]);
  assert.ok(!JSON.stringify(inventory).includes(first.body.apiKey), "the list carries no key");

  const audit = await getDb().select().from(integrationAuditEvents).where(eq(integrationAuditEvents.eventType, "agent_credential.issued"));
  const row = audit.find((event) => (event.metadata as Record<string, unknown>)?.credentialId === credential!.id);
  assert.ok(row, "audited");
  assert.equal((row!.metadata as Record<string, unknown>).deliveredToAgentId, f.agent.id);
  assert.ok(!JSON.stringify(audit).includes(first.body.apiKey), "the raw key is in no audit row");
  assert.ok(!JSON.stringify(await storedMetadata(messageId)).includes(first.body.apiKey), "nor on the card");

  assert.equal(((await storedMetadata(messageId)).result as { login?: string }).login, "claimed");

  const second = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(second.status, 409, second.text);
  assert.equal(second.body.code, "handoff_claimed");
  assert.equal((await credentialsOf(agentId)).length, 1);
});

test("claim through the CLI: the raw key is in the answer only, never in a server log line, a span, the agent's activity record or a socket event", async ({ app, onTestFinished }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);

  const sink = new MemoryTraceSink();
  const previousTracer = app.app.get("serverTracer");
  app.app.set("serverTracer", new BasicTracer({ sink }));
  onTestFinished(() => { app.app.set("serverTracer", previousTracer); });
  const logged: unknown[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    const spy = vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args); });
    onTestFinished(() => spy.mockRestore());
  }
  const orchestrator = app.app.get("agentOrchestrator") as { recordRaftCliAction?: unknown };
  const previousRecord = orchestrator.recordRaftCliAction;
  const activity: unknown[] = [];
  orchestrator.recordRaftCliAction = (id: string, event: unknown) => { activity.push({ id, event }); };
  onTestFinished(() => { orchestrator.recordRaftCliAction = previousRecord; });
  const emittedBefore = f.emitted.length;

  const claimed = await claim(app.baseUrl, f.agentKey, messageId, { "X-Raft-Client": "cli" });
  assert.equal(claimed.status, 201, claimed.text);
  const key = claimed.body.apiKey as string;
  assert.match(key, /^sk_agent_/);

  const spans = await waitForRequestSpans(() => sink.getAllSpans().filter((span) => span.name === "server.http.request"));
  const all = sink.getAllSpans();
  assert.ok(all.flatMap((span) => span.events).some((event) => event.name === "agents.credentials.claimed_from_card"), "the claim is traced");
  assert.ok(spans.length > 0);
  assert.ok(!JSON.stringify(all).includes(key), "the raw key is on no span, attribute or event");

  const recorded = activity as Array<{ id: string; event: Record<string, unknown> }>;
  assert.equal(recorded.length, 1, "one activity row");
  assert.equal(recorded[0]!.id, f.agent.id);
  assert.deepEqual(Object.keys(recorded[0]!.event).sort(), ["command", "correlationId", "summary", "target"], "ids and a summary only");
  assert.equal(recorded[0]!.event.target, agentId);
  assert.ok(!JSON.stringify(activity).includes(key), "the raw key is not in the activity record");
  assert.ok(!logged.map((args) => JSON.stringify(args, (_k, v) => v instanceof Error ? v.stack ?? v.message : v)).join("\n").includes(key), "the raw key is in no server log line");
  assert.ok(!JSON.stringify(f.emitted.slice(emittedBefore)).includes(key), "nor in any socket event (the redrawn card)");
});

test("claim: two at once mint exactly one key", async ({ app }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);
  const both = await Promise.all([claim(app.baseUrl, f.agentKey, messageId), claim(app.baseUrl, f.agentKey, messageId)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], both.map((r) => r.text).join(" | "));
  assert.equal(both.find((r) => r.status === 409)!.body.code, "handoff_claimed");
  assert.equal((await credentialsOf(agentId)).length, 1);
});

test("claim: another agent gets the same 404 as no handoff", async ({ app }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);
  const otherKey = await otherAgentKey(f);
  const stolen = await claim(app.baseUrl, otherKey, messageId);
  assert.equal(stolen.status, 404, stolen.text);
  assert.equal(stolen.body.code, "handoff_not_found");
  const none = await claim(app.baseUrl, otherKey, randomUUID());
  assert.equal(none.status, 404);
  assert.equal(none.body.error, stolen.body.error, "the same answer");
  assert.deepEqual(await credentialsOf(agentId), []);
});

test("claim: past 24 hours it is refused and the card says expired; a waiting card past its deadline is served as expired", async ({ app }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);
  await getDb().update(externalAgentCardOrigins).set({ loginExpiresAt: new Date(Date.now() - 1000) }).where(eq(externalAgentCardOrigins.cardMessageId, messageId));
  // Before any claim: stored `waiting`, served `expired` (with its deadline in the past).
  const stored = await storedMetadata(messageId);
  const past = { ...stored, result: { ...stored.result!, loginClaimExpiresAt: new Date(Date.now() - 1000).toISOString() } } as ActionCardMetadata;
  assert.equal((withStoredActionCardSpec(past).result as { login?: string }).login, "expired");
  assert.equal((withStoredActionCardSpec(stored).result as { login?: string }).login, "waiting");

  const late = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(late.status, 409, late.text);
  assert.equal(late.body.code, "handoff_expired");
  assert.deepEqual(await credentialsOf(agentId), []);
  assert.equal(((await storedMetadata(messageId)).result as { login?: string }).login, "expired");
});

test("cancel: the confirmer or an owner/admin, before the claim; then the claim is refused; a member who didn't confirm may not", async ({ app }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);
  // The card itself offers Cancel login while the login waits (schemaVersion 14), and drops it once it no longer does.
  const presentation = async () => JSON.stringify(withStoredActionCardSpec(await storedMetadata(messageId)).presentation);
  assert.match(await presentation(), /"intent":"cancel_external_agent_login"/);
  // A member who didn't confirm: the same 404 as no handoff, so nobody learns of one they can't act on.
  const byAlice = await post(app.baseUrl, f as unknown as Fixture, "alice", `${messageId}/external-agent-login/cancel`, {});
  assert.equal(byAlice.status, 404, byAlice.text);
  assert.equal(byAlice.body.code, "handoff_not_found");

  const cancelled = await post(app.baseUrl, f as unknown as Fixture, "owner", `${messageId}/external-agent-login/cancel`, {});
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal((cancelled.body as unknown as { login: string }).login, "cancelled");
  const again = await post(app.baseUrl, f as unknown as Fixture, "owner", `${messageId}/external-agent-login/cancel`, {});
  assert.equal(again.status, 200);
  assert.equal((again.body as unknown as { alreadyCancelled: boolean }).alreadyCancelled, true);
  assert.equal(((await storedMetadata(messageId)).result as { login?: string }).login, "cancelled");
  assert.doesNotMatch(await presentation(), /cancel_external_agent_login/);

  const refused = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.body.code, "handoff_cancelled");
  assert.deepEqual(await credentialsOf(agentId), []);
  // The agent stays.
  const [made] = await getDb().select({ deletedAt: agents.deletedAt }).from(agents).where(eq(agents.id, agentId));
  assert.equal(made!.deletedAt, null);
});

test("claim re-checks at claim time: the new agent deleted, the proposer removed from the server, the flag off", async ({ app }) => {
  const f = await world(app);
  const deleted = await confirmed(app, f);
  await deleteAgent(deleted.agentId);
  const afterDelete = await claim(app.baseUrl, f.agentKey, deleted.messageId);
  assert.equal(afterDelete.status, 409, afterDelete.text);
  assert.equal(afterDelete.body.code, "agent_deleted");

  const flagged = await confirmed(app, f);
  await setFlag(false);
  const off = await claim(app.baseUrl, f.agentKey, flagged.messageId);
  assert.equal(off.status, 409, off.text);
  assert.equal(off.body.code, "feature_disabled");
  await setFlag(true);

  // The proposer leaves the server (its key may already be refused at the door; the service says why if not).
  const removed = await confirmed(app, f);
  await getDb().delete(serverAgentMembers).where(and(eq(serverAgentMembers.serverId, f.server.id), eq(serverAgentMembers.agentId, f.agent.id)));
  await assert.rejects(
    claimExternalAgentLogin({ serverId: f.server.id, agentId: f.agent.id, cardRef: removed.messageId }),
    (err: unknown) => err instanceof RefusalError && err.refusal.code === "proposer_not_on_server",
  );
  assert.deepEqual(await credentialsOf(removed.agentId), []);
  assert.deepEqual(await credentialsOf(deleted.agentId), []);
  assert.deepEqual(await credentialsOf(flagged.agentId), []);
});

test("confirm: flag off is 404 and makes nothing", async ({ app }) => {
  const f = await world(app);
  const card = await prepareExternal(f);
  await setFlag(false);
  const off = await confirm(app.baseUrl, f, card.messageId);
  assert.equal(off.status, 404, off.text);
  assert.equal(off.body.code, "FEATURE_DISABLED");
  assert.equal((await cardRow(card.messageId)).state, "prepared");
  assert.equal(await origin(card.messageId), undefined);
});

type ExternalAgentResult = { login?: string; loginRefusal?: { code: string; at: string } };

test("claim refused for the confirmer (lost access, signed out): the proposer gets the code and what to tell them; the card says why; a later claim clears it", async ({ app }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);

  // The confirmer no longer holds createAgents here (a user with no role on the server stands in).
  await getDb().update(externalAgentCardOrigins).set({ confirmedByUserId: f.outsider.id }).where(eq(externalAgentCardOrigins.cardMessageId, messageId));
  const lost = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(lost.status, 409, lost.text);
  assert.equal(lost.body.code, "confirmer_lost_access");
  assert.match(lost.body.suggestedNextAction, /sign the agent in from its page/);
  let result = (await storedMetadata(messageId)).result as ExternalAgentResult;
  assert.equal(result.login, "waiting");
  assert.equal(result.loginRefusal?.code, "confirmer_lost_access");
  assert.match(JSON.stringify(withStoredActionCardSpec(await storedMetadata(messageId)).presentation), /createExternalAgent\.login\.refused\.confirmerLostAccess/);

  // The sign-in they confirmed from was ended.
  const [family] = await getDb().insert(sessionFamilies).values({ userId: f.owner.id, revokedAt: new Date(), revokedReason: "logout" }).returning({ id: sessionFamilies.id });
  await getDb().update(externalAgentCardOrigins).set({ confirmedByUserId: f.owner.id, confirmedByWebSessionFamilyId: family!.id }).where(eq(externalAgentCardOrigins.cardMessageId, messageId));
  const signedOut = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(signedOut.status, 409, signedOut.text);
  assert.equal(signedOut.body.code, "confirmer_signed_out");
  assert.match(signedOut.body.suggestedNextAction, /confirm a new card/);
  result = (await storedMetadata(messageId)).result as ExternalAgentResult;
  assert.equal(result.loginRefusal?.code, "confirmer_signed_out");
  assert.ok(Number.isFinite(Date.parse(result.loginRefusal!.at)));
  assert.deepEqual(await credentialsOf(agentId), []);

  // Put right within the window: the claim goes through and the card no longer carries the refusal.
  await getDb().update(sessionFamilies).set({ revokedAt: null, revokedReason: null }).where(eq(sessionFamilies.id, family!.id));
  const ok = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(ok.status, 201, ok.text);
  result = (await storedMetadata(messageId)).result as ExternalAgentResult;
  assert.equal(result.login, "claimed");
  assert.equal(result.loginRefusal, undefined);
});

test("claim fails closed when the confirm recorded no web sign-in (a session that is not a person's own web one): confirmer_signed_out, no key", async ({ app }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);
  const recorded = (await origin(messageId))!.confirmedByWebSessionFamilyId;
  assert.ok(recorded, "the owner confirmed from a web sign-in");

  // As a confirm from any other session stores it (sessionService.webSessionFamilyOf: null).
  await getDb().update(externalAgentCardOrigins).set({ confirmedByWebSessionFamilyId: null }).where(eq(externalAgentCardOrigins.cardMessageId, messageId));
  const refused = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.body.code, "confirmer_signed_out");
  assert.equal(refused.body.key, undefined, "no key in the answer");
  assert.deepEqual(await credentialsOf(agentId), [], "no key minted");
  assert.equal((await origin(messageId))!.loginClaimedAt, null, "the login still waits");

  // The positive control: with the web sign-in it was confirmed from, the same claim goes through.
  await getDb().update(externalAgentCardOrigins).set({ confirmedByWebSessionFamilyId: recorded }).where(eq(externalAgentCardOrigins.cardMessageId, messageId));
  const ok = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(ok.status, 201, ok.text);
  assert.equal((await credentialsOf(agentId)).length, 1);
});

test("an agent made from a card carries cardOrigin on GET /api/agents/:id; another agent does not", async ({ app }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);
  // The fixture's recording orchestrator, with what the agent read asks of it.
  Object.assign(app.app.get("agentOrchestrator") as object, { getActivity: async () => ({ activity: "offline" }), getRunningWorkersCounts: async () => new Map() });
  const res = await fetch(`${app.baseUrl}/api/agents/${agentId}`, { headers: headers(f as unknown as Fixture, "alice") });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { cardOrigin?: Record<string, unknown> };
  const origin = { proposedByAgentId: f.agent.id, runByAgentId: f.agent.id, confirmedByUserId: f.owner.id, cardMessageId: messageId };
  // The page's view adds where the login stands and whether this person (alice, a member who didn't confirm) may cancel it.
  const { loginClaimExpiresAt, ...served } = body.cardOrigin ?? {};
  assert.deepEqual(served, { ...origin, loginState: "waiting", canCancelLogin: false });
  assert.equal(typeof loginClaimExpiresAt, "string");
  const announced = f.emitted.find((emit) => emit.event === "agent:created" && (emit.payload as { agent?: { id?: string } }).agent?.id === agentId);
  assert.deepEqual((announced?.payload as { agent: { cardOrigin?: unknown } } | undefined)?.agent.cardOrigin, origin, "agent:created carries the origin (no viewer: no login view)");
  const plain = await fetch(`${app.baseUrl}/api/agents/${f.agent.id}`, { headers: headers(f as unknown as Fixture, "alice") });
  assert.equal(((await plain.json()) as { cardOrigin?: unknown }).cardOrigin, undefined);
});

// ---------------------------------------------------------------------------
// Tenny's review of #18647 at 6faa8d5f (#raft-architecture:#64 73850d09) and #62 2e213965
// ---------------------------------------------------------------------------

async function cancelByAgent(baseUrl: string, f: World, who: "owner" | "alice" | "bob", agentId: string) {
  const res = await fetch(`${baseUrl}/api/agents/${agentId}/external-agent-login/cancel`, { method: "POST", headers: headers(f as unknown as Fixture, who) });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

test("cancel depends only on the handoff: an admin who can't see the card's conversation cancels it, by card or from the agent's page; the page says who may", async ({ app }) => {
  const f = await world(app);
  await getDb().update(serverMembersTable).set({ role: "admin" }).where(and(eq(serverMembersTable.serverId, f.server.id), eq(serverMembersTable.userId, f.bob.id)));
  // A private conversation of the owner and the proposer only: bob (admin) can't see the card.
  const dm = await channelService.createChannel(f.server.id, `ext-private-${randomUUID().slice(0, 6)}`, undefined, "private");
  await channelService.addHuman(dm.id, f.owner.id);
  await channelService.addAgent(dm.id, f.agent.id);
  const card = await prepareActionCard({
    serverId: f.server.id, requesterAgentId: f.agent.id, targetChannelId: dm.id, agentAuthored: true,
    action: { type: "agent:create_external", name: newName(), channels: [f.channel.id] } as never,
  });
  const done = await confirm(app.baseUrl, f, card.messageId);
  assert.equal(done.status, 200, done.text);
  const agentId = (done.body.metadata.result as { id: string }).id;
  const seen = await fetch(`${app.baseUrl}/api/actions/${card.messageId}`, { headers: headers(f as unknown as Fixture, "bob") });
  assert.notEqual(seen.status, 200, "bob can't read the card");

  // The agent page: where the login stands and whether this person may cancel it.
  Object.assign(app.app.get("agentOrchestrator") as object, { getActivity: async () => ({ activity: "offline" }), getRunningWorkersCounts: async () => new Map() });
  const page = async (who: "owner" | "alice" | "bob") => {
    const res = await fetch(`${app.baseUrl}/api/agents/${agentId}`, { headers: headers(f as unknown as Fixture, who) });
    return { status: res.status, body: await res.json() as { cardOrigin?: Record<string, unknown> } };
  };
  const byOwner = await page("owner");
  assert.equal(byOwner.status, 200);
  assert.equal(byOwner.body.cardOrigin?.loginState, "waiting");
  assert.equal(typeof byOwner.body.cardOrigin?.loginClaimExpiresAt, "string");
  assert.equal(byOwner.body.cardOrigin?.canCancelLogin, true);
  const byAlice = await page("alice");
  assert.equal(byAlice.status, 200);
  assert.equal(byAlice.body.cardOrigin?.canCancelLogin, false, "a member who didn't confirm");
  const byBob = await page("bob");
  assert.equal(byBob.status, 200);
  assert.equal(byBob.body.cardOrigin?.canCancelLogin, true, "an admin, who can't see the card");

  // A member who didn't confirm can't, by agent either.
  const refused = await cancelByAgent(app.baseUrl, f, "alice", agentId);
  assert.equal(refused.status, 404, refused.text);
  assert.equal(refused.body.code, "handoff_not_found");
  assert.equal(typeof refused.body.suggestedNextAction, "string");

  // The admin, by card id, without seeing it.
  const byCard = await post(app.baseUrl, f as unknown as Fixture, "bob", `${card.messageId}/external-agent-login/cancel`, {});
  assert.equal(byCard.status, 200, byCard.text);
  assert.equal((byCard.body as unknown as { login: string }).login, "cancelled");
  // Again, by agent: already cancelled.
  const again = await cancelByAgent(app.baseUrl, f, "bob", agentId);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.alreadyCancelled, true);
  assert.equal(((await storedMetadata(card.messageId)).result as { login?: string }).login, "cancelled");
  const after = await page("owner");
  assert.equal(after.body.cardOrigin?.loginState, "cancelled");
  assert.equal(after.body.cardOrigin?.canCancelLogin, false);

  // The conversation gone: the owner still cancels the next one by its agent.
  const second = await confirmed(app, f);
  await getDb().update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, f.channel.id));
  const byAgent = await cancelByAgent(app.baseUrl, f, "owner", second.agentId);
  assert.equal(byAgent.status, 200, byAgent.text);
  const claimAfter = await claim(app.baseUrl, f.agentKey, second.messageId);
  assert.equal(claimAfter.body.code, "handoff_cancelled");
});

test("a refused claim, however often repeated, spends none of the confirmer's mint budget and rewrites the card once", async ({ app, onTestFinished }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);
  __setAgentCredentialMintRateLimitsForTests({ perUser: 2, perAgent: 2 });
  onTestFinished(() => __setAgentCredentialMintRateLimitsForTests(null));

  await getDb().update(externalAgentCardOrigins).set({ confirmedByUserId: f.outsider.id }).where(eq(externalAgentCardOrigins.cardMessageId, messageId));
  const first = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(first.body.code, "confirmer_lost_access");
  const [afterFirst] = await getDb().select({ updatedAt: messages.updatedAt, actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, messageId));
  const updatesAfterFirst = f.emitted.length;
  for (let i = 0; i < 5; i += 1) {
    const again = await claim(app.baseUrl, f.agentKey, messageId);
    assert.equal(again.status, 409, again.text);
    assert.equal(again.body.code, "confirmer_lost_access");
  }
  const [afterLoop] = await getDb().select({ updatedAt: messages.updatedAt, actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, messageId));
  assert.equal(afterLoop!.updatedAt.getTime(), afterFirst!.updatedAt.getTime(), "the same refusal doesn't rewrite the card");
  assert.deepEqual(afterLoop!.actionMetadata, afterFirst!.actionMetadata);
  assert.equal(f.emitted.length, updatesAfterFirst, "nor push it");

  // Put right: the budget (2) is untouched, so the claim mints.
  await getDb().update(externalAgentCardOrigins).set({ confirmedByUserId: f.owner.id }).where(eq(externalAgentCardOrigins.cardMessageId, messageId));
  const ok = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(ok.status, 201, ok.text);
  assert.equal((await credentialsOf(agentId)).length, 1);
});

test("the mint rate limit and a retired confirmer are refusals with a code and a next step, not 500s", async ({ app, onTestFinished }) => {
  const f = await world(app);
  const { messageId, agentId } = await confirmed(app, f);
  __setAgentCredentialMintRateLimitsForTests({ perUser: 1, perAgent: 5 });
  onTestFinished(() => __setAgentCredentialMintRateLimitsForTests(null));
  await enforceAgentCredentialMintRate({ userId: f.owner.id, agentId: randomUUID() });

  const res = await fetch(`${app.baseUrl}/internal/agent-api/actions/${messageId}/external-agent-login/claim`, {
    method: "POST", headers: { Authorization: `Bearer ${f.agentKey}`, "Content-Type": "application/json" },
  });
  const body = await res.json() as Record<string, any>;
  assert.equal(res.status, 429, JSON.stringify(body));
  assert.equal(body.code, "mint_rate_limited");
  assert.match(body.suggestedNextAction, /^Wait \d+ minutes, then claim again/);
  assert.ok(Number(res.headers.get("retry-after")) > 0);
  assert.deepEqual(await credentialsOf(agentId), []);
  assert.equal(((await storedMetadata(messageId)).result as { login?: string }).login, "waiting");

  // The confirmer's account deleted (retired; account deletion keeps the member row): never minted in their name.
  __setAgentCredentialMintRateLimitsForTests(null);
  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.owner.id));
  const retired = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(retired.status, 409, retired.text);
  assert.equal(retired.body.code, "confirmer_lost_access");
  assert.deepEqual(await credentialsOf(agentId), []);
});

test("every claim refusal carries the step to pass on; a repeat after a successful claim is traced as claim_repeated", async ({ app, onTestFinished }) => {
  const f = await world(app);
  const { messageId } = await confirmed(app, f);
  const notFound = await claim(app.baseUrl, f.agentKey, randomUUID());
  assert.equal(notFound.body.code, "handoff_not_found");
  assert.match(notFound.body.suggestedNextAction, /card id/);

  const sink = new MemoryTraceSink();
  const previousTracer = app.app.get("serverTracer");
  app.app.set("serverTracer", new BasicTracer({ sink }));
  onTestFinished(() => { app.app.set("serverTracer", previousTracer); });
  assert.equal((await claim(app.baseUrl, f.agentKey, messageId)).status, 201);
  const repeat = await claim(app.baseUrl, f.agentKey, messageId);
  assert.equal(repeat.status, 409);
  assert.equal(repeat.body.code, "handoff_claimed");
  assert.match(repeat.body.suggestedNextAction, /issue a new key from the agent's page/);
  await waitForRequestSpans(() => sink.getAllSpans().filter((span) => span.name === "server.http.request"), 2);
  const repeated = sink.getAllSpans().flatMap((span) => span.events).filter((event) => event.name === "agents.credentials.claim_repeated");
  assert.equal(repeated.length, 1);
  assert.equal(repeated[0]!.attrs?.proposer_agent_id, f.agent.id);
  assert.equal(typeof repeated[0]!.attrs?.since_claim_ms, "number");
});

test("short card ids: one that matches two of the agent's own handoffs is ambiguous; another agent's card's short id is the same 404 as none", async ({ app }) => {
  const f = await world(app);
  const a = await confirmed(app, f);
  const b = await confirmed(app, f);
  // Give both cards' handoffs ids that share their first 8 characters.
  const prefix = randomUUID().slice(0, 8);
  const idA = `${prefix}-0000-4000-8000-00000000000a`;
  const idB = `${prefix}-0000-4000-8000-00000000000b`;
  await getDb().update(externalAgentCardOrigins).set({ cardMessageId: idA }).where(eq(externalAgentCardOrigins.agentId, a.agentId));
  await getDb().update(externalAgentCardOrigins).set({ cardMessageId: idB }).where(eq(externalAgentCardOrigins.agentId, b.agentId));
  const ambiguous = await claim(app.baseUrl, f.agentKey, prefix);
  assert.equal(ambiguous.status, 409, ambiguous.text);
  assert.equal(ambiguous.body.code, "ambiguous_card_id");
  assert.match(ambiguous.body.suggestedNextAction, /more characters/);

  const other = await otherAgentKey(f);
  const notTheirs = await claim(app.baseUrl, other, idA.slice(0, 8));
  assert.equal(notTheirs.status, 404, notTheirs.text);
  assert.equal(notTheirs.body.code, "handoff_not_found");
  const notTheirsFull = await claim(app.baseUrl, other, idA);
  assert.deepEqual(notTheirsFull.body, notTheirs.body, "the same answer as no handoff");
  assert.deepEqual(await credentialsOf(a.agentId), []);
});

test("two confirms of one card at once make exactly one agent", async ({ app }) => {
  const f = await world(app);
  const card = await prepareExternal(f);
  const name = ((await cardRow(card.messageId)).payload as { name: string }).name;
  const results = await Promise.all([confirm(app.baseUrl, f, card.messageId), confirm(app.baseUrl, f, card.messageId)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], results.map((r) => r.text).join(" | "));
  const made = await getDb().select({ id: agents.id }).from(agents).where(and(eq(agents.serverId, f.server.id), eq(agents.name, name)));
  assert.equal(made.length, 1);
  const handoffs = await getDb().select().from(externalAgentCardOrigins).where(eq(externalAgentCardOrigins.cardMessageId, card.messageId));
  assert.equal(handoffs.length, 1);
});

test("confirm: a name createAgent would refuse is refused with a code and a next step, and nothing is made", async ({ app }) => {
  const f = await world(app);
  const card = await prepareExternal(f);
  const bad = await confirm(app.baseUrl, f, card.messageId, { name: "Not A Valid Name!" });
  assert.equal(bad.status, 422, bad.text);
  assert.equal(bad.body.code, "INVALID_NAME");
  assert.equal((bad.body as unknown as { suggestedNextAction?: string }).suggestedNextAction, "Choose another name for the agent.");
  assert.equal((await cardRow(card.messageId)).state, "prepared");
});
