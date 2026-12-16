// #proj-chat:#74: a generated view on the agent API v2 send (`ui`), behind
// `message_gen_ui_v0`. The view's check runs in its real process here
// (messageUiCheckWorker.mjs), except where a test stands in for it.
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  MESSAGE_GEN_UI_FEATURE_FLAG_KEY, MESSAGE_UI_DISABLED_ERROR, MESSAGE_UI_LIMITS, MESSAGE_UI_REGISTRY_VERSION,
  type AgentApiAgentContextResponse, type AgentApiMessageEnvelope, type MessageUiMetadata,
} from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { channelAgents, channels, featureFlagRules, featureFlags, jointChannels, jointChannelServers, messages, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { classifyOrdinaryMessageExternalProjection } from "../services/ordinaryMessageExternalProjection";
import { withoutAgentHiddenActionCardSpec } from "../services/actionCardPresentation";
import { __setMessageUiCheckerForTests, __setMessageUiSendLimitsForTests, messageUiSourceHash } from "../services/messageUi/messageUiService";

const test = createApiTest();

type Fixture = { serverId: string; channelId: string; channelName: string; agentId: string; ownerId: string; apiKey: string; otherApiKey: string };

async function seedFixture(options: { flag?: boolean } = {}): Promise<Fixture> {
  const db = getDb();
  const suffix = randomUUID();
  const [owner] = await db.insert(users).values({
    email: `message-ui-${suffix}@slock.test`,
    name: `muowner${suffix.slice(0, 8)}`,
    displayName: "View Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
  }).returning();
  const server = await createServer("Message UI Test", `message-ui-${suffix}`, owner!.id);
  const agent = await createAgent(server.id, "ChartBot", { runtime: "claude", model: "sonnet" });
  const other = await createAgent(server.id, "ReaderBot", { runtime: "claude", model: "sonnet" });
  const channel = await createChannel(server.id, "metrics");
  await addHuman(channel.id, owner!.id);
  await addAgent(channel.id, agent.id);
  await addAgent(channel.id, other.id);
  const minted = await mintAgentCredential({ agentId: agent.id, scopes: ["send", "read"], name: "message-ui-test", issuedVia: "computer", createdByUserId: null });
  const otherMinted = await mintAgentCredential({ agentId: other.id, scopes: ["send", "read"], name: "message-ui-test", issuedVia: "computer", createdByUserId: null });
  if (options.flag !== false) await setFlag(server.id);
  __setMessageUiSendLimitsForTests({});
  __setMessageUiCheckerForTests(null);
  return { serverId: server.id, channelId: channel.id, channelName: channel.name, agentId: agent.id, ownerId: owner!.id, apiKey: minted.apiKey, otherApiKey: otherMinted.apiKey };
}

async function setFlag(serverId: string): Promise<void> {
  const db = getDb();
  await db.insert(featureFlags).values({ key: MESSAGE_GEN_UI_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: MESSAGE_GEN_UI_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [serverId] });
}

async function sendV2(baseUrl: string, fixture: Fixture, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/internal/agent-api/v2/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${fixture.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any, text: "" };
}

async function readHistory(baseUrl: string, apiKey: string, target: string) {
  const res = await fetch(`${baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(target)}&consume=false`, { headers: { Authorization: `Bearer ${apiKey}` } });
  assert.equal(res.status, 200);
  const text = await res.text();
  return { text, messages: (JSON.parse(text) as { messages: AgentApiMessageEnvelope[] }).messages };
}

async function channelMessages(channelId: string) {
  return getDb().select().from(messages).where(eq(messages.channelId, channelId));
}

const TEXT = "Signups fell 18% in week 49, all of it on Android.";
const VIEW = `export default function Signups() {
  const [unit, setUnit] = useState("count");
  const data = [{ week: "W48", ios: 410, android: 520 }, { week: "W49", ios: 405, android: 358 }];
  return (
    <div>
      <button onClick={() => setUnit(unit === "count" ? "share" : "count")}>Show {unit === "count" ? "share" : "count"}</button>
      <Chart type="line" data={data} x="week" y={["ios", "android"]} title="Signups by platform" />
      <a href="https://example.com/dashboard">Dashboard</a>
    </div>
  );
}
`;

test("a valid view is checked in its own process and stored with the sender's text: source, hash, registry version, first render", async ({ app }) => {
  const fixture = await seedFixture();
  const sent = await sendV2(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: TEXT, ui: VIEW });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.state, "sent");
  assert.deepEqual(sent.body.messageUi, { sourceHash: messageUiSourceHash(VIEW) }, "the receipt says a view was stored");

  const [row] = await getDb().select().from(messages).where(eq(messages.id, sent.body.messageId));
  assert.equal(row!.content, TEXT, "the text is the sender's own");
  assert.equal(row!.searchText?.includes("useState"), false, "the source is not indexed");
  const metadata = row!.actionMetadata as MessageUiMetadata;
  assert.deepEqual(
    [metadata.kind, metadata.version, metadata.source, metadata.sourceHash, metadata.registryVersion],
    ["message-ui", 1, VIEW, messageUiSourceHash(VIEW), MESSAGE_UI_REGISTRY_VERSION],
  );
  assert.equal(metadata.snapshot.protocolVersion, 2);
  assert.equal(metadata.snapshot.root.tag, "div");
  const tags = (metadata.snapshot.root.children ?? []).map((child) => typeof child === "string" ? "#text" : child.tag);
  assert.deepEqual(tags, ["button", "Chart", "a"], "Sprout's sanitized first render, the registered Chart kept");
});

test("agents read the text and a marker, never the source: the author's read says it is its own", async ({ app }) => {
  const fixture = await seedFixture();
  const sent = await sendV2(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: TEXT, ui: VIEW });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));

  for (const [apiKey, own] of [[fixture.apiKey, true], [fixture.otherApiKey, false]] as const) {
    const history = await readHistory(app.baseUrl, apiKey, `#${fixture.channelName}`);
    const read = history.messages.find((message) => message.id === sent.body.messageId) as AgentApiMessageEnvelope & { actionMetadata?: Record<string, unknown> };
    assert.equal(read.content, TEXT);
    assert.deepEqual(read.message_ui, own ? { view: "local", shown: "web", own: true } : { view: "local", shown: "web" });
    assert.deepEqual(read.actionMetadata, { kind: "message-ui", version: 1 }, "the metadata leaves with its kind only");
    for (const secret of ["useState", "Signups by platform", "setUnit", "snapshot", "sourceHash"]) {
      assert.equal(history.text.includes(secret), false, `an agent's read holds no "${secret}"`);
    }
  }
});

test("flag off: the send is refused and nothing is posted; the agent context says so; on: the context says genUi", async ({ app }) => {
  const fixture = await seedFixture({ flag: false });
  const context = async () => (await (await fetch(`${app.baseUrl}/internal/agent-api/context`, { headers: { Authorization: `Bearer ${fixture.apiKey}` } })).json() as AgentApiAgentContextResponse).features;
  assert.equal((await context())?.genUi, undefined, "absent while off");
  const refused = await sendV2(app.baseUrl, fixture, { target: `#${fixture.channelName}`, content: TEXT, ui: VIEW });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.deepEqual([refused.body.code, refused.body.error], ["message_ui_disabled", MESSAGE_UI_DISABLED_ERROR]);
  assert.equal((await channelMessages(fixture.channelId)).length, 0, "never sent without its view");

  const on = await seedFixture();
  const onContext = (await (await fetch(`${app.baseUrl}/internal/agent-api/context`, { headers: { Authorization: `Bearer ${on.apiKey}` } })).json() as AgentApiAgentContextResponse).features;
  assert.equal(onContext?.genUi, true);
});

test("the text is required, the source is capped at 32 KiB, and a card and a view don't share a message", async ({ app }) => {
  const fixture = await seedFixture();
  let checks = 0;
  __setMessageUiCheckerForTests(async () => { checks += 1; return { kind: "unavailable", reason: "crashed" }; });
  const target = `#${fixture.channelName}`;

  const noText = await sendV2(app.baseUrl, fixture, { target, ui: VIEW });
  assert.deepEqual([noText.status, noText.body.code], [400, "message_ui_text_required"], JSON.stringify(noText.body));
  const blankText = await sendV2(app.baseUrl, fixture, { target, content: "  \n ", ui: VIEW });
  assert.deepEqual([blankText.status, blankText.body.code], [400, "message_ui_text_required"]);

  const big = `export default function Big() { return <div>${"x".repeat(MESSAGE_UI_LIMITS.maxSourceBytes)}</div>; }`;
  const tooLarge = await sendV2(app.baseUrl, fixture, { target, content: TEXT, ui: big });
  assert.deepEqual([tooLarge.status, tooLarge.body.code], [400, "message_ui_invalid"]);
  assert.match(tooLarge.body.error, /the limit is 32768/);
  const empty = await sendV2(app.baseUrl, fixture, { target, content: TEXT, ui: "   " });
  assert.deepEqual([empty.status, empty.body.code], [400, "message_ui_invalid"]);

  const card = { version: 1, root: "t", elements: { t: { type: "Text", props: { text: "hi" } } } };
  const both = await sendV2(app.baseUrl, fixture, { target, content: TEXT, ui: VIEW, card });
  assert.deepEqual([both.status, both.body.code], [400, "message_ui_with_card"]);

  assert.equal(checks, 0, "none of these started the check");
  assert.equal((await channelMessages(fixture.channelId)).length, 0);
  __setMessageUiCheckerForTests(null);
});

test("Sprout's check refuses a view that does not compile, does not run, or uses what is not registered, with its diagnostics", async ({ app }) => {
  const fixture = await seedFixture();
  const target = `#${fixture.channelName}`;

  const syntax = await sendV2(app.baseUrl, fixture, { target, content: TEXT, ui: "export default function Broken() { return <div>" });
  assert.deepEqual([syntax.status, syntax.body.code], [400, "message_ui_invalid"], JSON.stringify(syntax.body));
  assert.match(syntax.body.diagnostics, /\[COMPILE_ERROR\] line 1/);
  assert.match(syntax.body.diagnostics, /Next: fix the file and run the same command again\./);

  const runtime = await sendV2(app.baseUrl, fixture, { target, content: TEXT, ui: "export default function Broken() { return <div>{missing.value}</div>; }" });
  assert.deepEqual([runtime.status, runtime.body.code], [400, "message_ui_invalid"]);
  assert.match(runtime.body.diagnostics, /'missing' is not defined/);

  const loop = await sendV2(app.baseUrl, fixture, { target, content: TEXT, ui: "export default function Spin() { while (true) {} return <div />; }" });
  assert.deepEqual([loop.status, loop.body.code], [400, "message_ui_invalid"]);
  assert.match(loop.body.diagnostics, /\[INTERRUPTED\]/);

  const unregistered = await sendV2(app.baseUrl, fixture, { target, content: TEXT, ui: "export default function Uses() { return <div><Dialog>hi</Dialog></div>; }" });
  assert.deepEqual([unregistered.status, unregistered.body.code], [400, "message_ui_invalid"]);
  assert.match(unregistered.body.diagnostics, /<Dialog>/);
  assert.match(unregistered.body.error, /parts of it were dropped or replaced/);

  assert.equal((await channelMessages(fixture.channelId)).length, 0, "nothing was posted");
});

test("phase 1 takes no shared state, wake rules or imports", async ({ app }) => {
  const fixture = await seedFixture();
  const target = `#${fixture.channelName}`;
  const shared = await sendV2(app.baseUrl, fixture, {
    target, content: TEXT,
    ui: `export const shared = { votes: { kind: "counter", write: "channelMembers" } };\nexport default function Poll() { const votes = useShared("votes"); return <button onClick={() => votes.add(1)}>{votes.value}</button>; }`,
  });
  assert.deepEqual([shared.status, shared.body.code], [400, "message_ui_unsupported"], JSON.stringify(shared.body));
  assert.match(shared.body.error, /export const shared/);

  const imported = await sendV2(app.baseUrl, fixture, { target, content: TEXT, ui: `import dayjs from "dayjs";\nexport default function Day() { return <div>{String(dayjs)}</div>; }` });
  assert.deepEqual([imported.status, imported.body.code], [400, "message_ui_unsupported"], JSON.stringify(imported.body));
  assert.match(imported.body.error, /"dayjs"/);
  assert.equal((await channelMessages(fixture.channelId)).length, 0);
});

test("a conversation shared with another Server takes no view", async ({ app }) => {
  const fixture = await seedFixture();
  const db = getDb();
  const host = await createServer("View Joint Host", `view-joint-host-${randomUUID()}`, fixture.ownerId);
  const [canonical, hostLocal, local] = await db.insert(channels).values([
    { serverId: host.id, name: "view-joint-canonical", type: "joint" },
    { serverId: host.id, name: "view-joint-host", type: "joint" },
    { serverId: fixture.serverId, name: "view-joint-local", type: "joint" },
  ]).returning();
  const [joint] = await db.insert(jointChannels).values({ canonicalChannelId: canonical!.id, createdByServerId: host.id, createdByUserId: fixture.ownerId }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: host.id, localChannelId: hostLocal!.id, role: "host", status: "active", joinedByUserId: fixture.ownerId },
    { jointChannelId: joint!.id, serverId: fixture.serverId, localChannelId: local!.id, role: "participant", status: "active", joinedByUserId: fixture.ownerId },
  ]);
  await db.insert(channelAgents).values({ channelId: local!.id, agentId: fixture.agentId });
  let checks = 0;
  __setMessageUiCheckerForTests(async () => { checks += 1; return { kind: "unavailable", reason: "crashed" }; });

  const refused = await sendV2(app.baseUrl, fixture, { target: `#${local!.name}`, content: TEXT, ui: VIEW });
  assert.deepEqual([refused.status, refused.body.code], [400, "message_ui_unsupported_target"], JSON.stringify(refused.body));
  assert.equal(checks, 0);
  assert.equal((await channelMessages(canonical!.id)).length, 0);
  // The same message as text goes through.
  const text = await sendV2(app.baseUrl, fixture, { target: `#${local!.name}`, content: TEXT });
  assert.equal(text.status, 200, JSON.stringify(text.body));
  __setMessageUiCheckerForTests(null);
});

test("sends with a view are limited per agent, and a refused view spends no later unit of another agent", async ({ app }) => {
  const fixture = await seedFixture();
  __setMessageUiSendLimitsForTests({ perMinute: 2 });
  const target = `#${fixture.channelName}`;
  for (const n of [1, 2]) {
    const sent = await sendV2(app.baseUrl, fixture, { target, content: `${TEXT} (${n})`, ui: VIEW });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
  }
  const limited = await sendV2(app.baseUrl, fixture, { target, content: `${TEXT} (3)`, ui: VIEW });
  assert.equal(limited.status, 429, JSON.stringify(limited.body));
  assert.match(limited.body.error, /at most 2 a minute/);
  assert.ok(limited.body.retryAfterSeconds >= 1);
  // Text is not limited by it.
  const text = await sendV2(app.baseUrl, fixture, { target, content: "plain text" });
  assert.equal(text.status, 200, JSON.stringify(text.body));
  assert.equal((await channelMessages(fixture.channelId)).length, 3);
  __setMessageUiSendLimitsForTests({});
});

test("a check that can't run refuses the send (503); a view too heavy to check is the view's problem (400)", async ({ app }) => {
  const fixture = await seedFixture();
  const target = `#${fixture.channelName}`;
  __setMessageUiCheckerForTests(async () => ({ kind: "unavailable", reason: "busy" }));
  const unavailable = await sendV2(app.baseUrl, fixture, { target, content: TEXT, ui: VIEW });
  assert.deepEqual([unavailable.status, unavailable.body.code], [503, "message_ui_check_unavailable"], JSON.stringify(unavailable.body));
  __setMessageUiCheckerForTests(async () => ({ kind: "exceeded", reason: "timeout" }));
  const heavy = await sendV2(app.baseUrl, fixture, { target, content: TEXT, ui: VIEW });
  assert.deepEqual([heavy.status, heavy.body.code], [400, "message_ui_invalid"]);
  assert.match(heavy.body.error, /longer than 10 seconds/);
  assert.equal((await channelMessages(fixture.channelId)).length, 0, "never posted unchecked");
  __setMessageUiCheckerForTests(null);
});

test("the same idempotencyKey returns the original message; another view under it is refused; it stays committed with the flag off", async ({ app }) => {
  const fixture = await seedFixture();
  const body = { target: `#${fixture.channelName}`, content: TEXT, ui: VIEW, idempotencyKey: "week-49" };
  const first = await sendV2(app.baseUrl, fixture, body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const again = await sendV2(app.baseUrl, fixture, body);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.messageId, first.body.messageId);
  const other = await sendV2(app.baseUrl, fixture, { ...body, ui: VIEW.replace("Signups by platform", "Signups") });
  assert.deepEqual([other.status, other.body.code], [409, "idempotency_key_reused"], JSON.stringify(other.body));
  const noView = await sendV2(app.baseUrl, fixture, { target: body.target, content: TEXT, idempotencyKey: "week-49" });
  assert.deepEqual([noView.status, noView.body.code], [409, "idempotency_key_reused"], JSON.stringify(noView.body));

  await getDb().delete(featureFlagRules).where(eq(featureFlagRules.flagKey, MESSAGE_GEN_UI_FEATURE_FLAG_KEY));
  const fresh = await sendV2(app.baseUrl, fixture, { ...body, idempotencyKey: "week-50" });
  assert.equal(fresh.body.code, "message_ui_disabled", "a new key runs the flag");
  assert.equal((await channelMessages(fixture.channelId)).length, 1);
});

test("a message with a view is an ordinary message to the Slack mirror (its text goes out), and no agent-facing exit keeps its source", () => {
  const metadata = { kind: "message-ui", version: 1, source: VIEW, sourceHash: messageUiSourceHash(VIEW), registryVersion: MESSAGE_UI_REGISTRY_VERSION, snapshot: { protocolVersion: 2, stateSeq: 0, root: { tag: "div" } } };
  assert.deepEqual(classifyOrdinaryMessageExternalProjection({ senderType: "agent", messageType: "chat", actionMetadata: metadata }), { eligible: true });
  assert.deepEqual(withoutAgentHiddenActionCardSpec(metadata), { kind: "message-ui", version: 1 });
  // A version this Server can't read leaves the same way.
  assert.deepEqual(withoutAgentHiddenActionCardSpec({ kind: "message-ui", version: 2, source: VIEW }), { kind: "message-ui", version: 2 });
});
