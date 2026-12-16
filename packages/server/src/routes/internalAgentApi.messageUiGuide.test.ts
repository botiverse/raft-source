// #proj-chat:#74, docs/contracts/message-gen-ui.md "Agent guidance": what an
// agent is told about views in a message. The guide (`GET /ui/guide`) and a
// view's source (`GET /messages/:id/ui-source`) answer only where
// `message_gen_ui_v0` is on; off, each is the 404 of a route that isn't
// there, byte for byte. The source is read only by the agent that sent it.
// An external agent's guide (`GET /context`) has the Inline views entry only
// with the flag on and for a CLI that declares `message-ui@1`.
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  GEN_UI_COMMANDS_ENTRY, MANUAL_CONTEXT_CAPABILITY, MESSAGE_GEN_UI_FEATURE_FLAG_KEY, MESSAGE_UI_CAPABILITY, RAFT_CLIENT_CAPABILITIES_HEADER,
  guideAppCapabilities, isRouteMissing,
  type AgentApiAgentContextResponse,
} from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { featureFlagRules, featureFlags, messages, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { unknownRouteBody } from "../lib/unknownRoute";
import { messageUiGuideText } from "../services/messageUi/messageUiGuide";
import { __setMessageUiCheckerForTests, __setMessageUiSendLimitsForTests, MESSAGE_UI_SOURCE_NOT_FOUND_REFUSAL, messageUiSourceHash } from "../services/messageUi/messageUiService";

const test = createApiTest();

type Fixture = { serverId: string; channelId: string; channelName: string; agentId: string; apiKey: string; otherApiKey: string };

async function seedFixture(options: { flag?: boolean } = {}): Promise<Fixture> {
  const db = getDb();
  const suffix = randomUUID();
  const [owner] = await db.insert(users).values({
    email: `message-ui-guide-${suffix}@slock.test`,
    name: `mugowner${suffix.slice(0, 8)}`,
    displayName: "View Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
  }).returning();
  const server = await createServer("Message UI Guide Test", `message-ui-guide-${suffix}`, owner!.id);
  const agent = await createAgent(server.id, "ChartBot", { runtime: "claude", model: "sonnet" });
  const other = await createAgent(server.id, "ReaderBot", { runtime: "claude", model: "sonnet" });
  const channel = await createChannel(server.id, "metrics");
  await addHuman(channel.id, owner!.id);
  await addAgent(channel.id, agent.id);
  await addAgent(channel.id, other.id);
  const scopes = ["send", "read", "knowledge"] as const;
  const minted = await mintAgentCredential({ agentId: agent.id, scopes: [...scopes], name: "message-ui-guide-test", issuedVia: "computer", createdByUserId: null });
  const otherMinted = await mintAgentCredential({ agentId: other.id, scopes: [...scopes], name: "message-ui-guide-test", issuedVia: "computer", createdByUserId: null });
  if (options.flag !== false) await setFlag(server.id);
  __setMessageUiSendLimitsForTests({});
  __setMessageUiCheckerForTests(null);
  return { serverId: server.id, channelId: channel.id, channelName: channel.name, agentId: agent.id, apiKey: minted.apiKey, otherApiKey: otherMinted.apiKey };
}

async function setFlag(serverId: string): Promise<void> {
  const db = getDb();
  await db.insert(featureFlags).values({ key: MESSAGE_GEN_UI_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: MESSAGE_GEN_UI_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [serverId] });
}

async function get(baseUrl: string, apiKey: string, path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/internal/agent-api${path}`, { headers: { Authorization: `Bearer ${apiKey}`, ...headers } });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
}

async function send(baseUrl: string, apiKey: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/internal/agent-api/v2/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

/**
 * The Server's catch-all 404 (app.ts, lib/unknownRoute.ts) as it answers a path no route takes, with the path it
 * names replaced by the agent API `path`: what a route hidden by its flag must answer, byte for byte.
 *
 * The comparison is with the catch-all, not with an unknown path under /internal/agent-api: that prefix is claimed by
 * the auth registry (middleware/authFromRegistry.ts), which answers a path it has no policy for with 401
 * `auth_policy_unregistered_path` before any route runs. So a Server older than these routes answers them 401, and a
 * Server that has them with the flag off answers this 404; the last test below pins both.
 */
async function catchAllAnswer(baseUrl: string, path: string): Promise<{ status: number; text: string }> {
  const unknown = `/no-such-route-${randomUUID().slice(0, 8)}`;
  const res = await fetch(`${baseUrl}${unknown}`);
  const text = await res.text();
  assert.equal(res.status, 404, text);
  assert.deepEqual(JSON.parse(text), unknownRouteBody(unknown));
  return { status: res.status, text: text.replace(unknown, `/internal/agent-api${path}`) };
}

const TEXT = "Signups fell 18% in week 49, all of it on Android.";
const VIEW = `export default function Signups() {
  const [stacked, setStacked] = useState(false);
  const data = [{ week: "W48", ios: 410, android: 520 }, { week: "W49", ios: 405, android: 358 }];
  return (
    <div>
      <Chart type="bar" data={data} x="week" y={["ios", "android"]} stacked={stacked} title="Signups by platform" />
      <label><input type="checkbox" checked={stacked} onChange={() => setStacked(!stacked)} /> Stacked</label>
    </div>
  );
}
`;

test("the guide, flag off: the 404 of a route that isn't there, byte for byte", async ({ app }) => {
  const fixture = await seedFixture({ flag: false });
  const guide = await get(app.baseUrl, fixture.apiKey, "/ui/guide");
  const unknown = await catchAllAnswer(app.baseUrl, "/ui/guide");
  assert.equal(guide.status, 404);
  assert.equal(guide.text, unknown.text);
  assert.deepEqual(guide.body, unknownRouteBody("/internal/agent-api/ui/guide"));
  assert.equal(isRouteMissing(guide.status, guide.body.code), true, "a client reads it as a Server without the route");
  // The query is not part of the path it names, as for any unknown route.
  assert.equal((await get(app.baseUrl, fixture.apiKey, "/ui/guide?x=1")).text, unknown.text);
  for (const word of ["view", "Views", "--ui", "message_gen_ui"]) assert.equal(guide.text.includes(word), false, word);
});

test("the guide, flag on: the Server's text, when to send a view first and no shared state", async ({ app }) => {
  const fixture = await seedFixture();
  const guide = await get(app.baseUrl, fixture.apiKey, "/ui/guide");
  assert.equal(guide.status, 200, guide.text);
  assert.deepEqual(Object.keys(guide.body), ["text"]);
  assert.equal(guide.body.text, messageUiGuideText());
  assert.ok(guide.body.text.startsWith("# Views in a message\n\n**When to send a view**"));
  assert.ok(guide.body.text.includes("## Registered Host Components"));
  assert.equal(guide.body.text.includes("## Shared State & Host Actions"), false);
  // Another Server's flag does not turn it on for this one.
  const off = await seedFixture({ flag: false });
  assert.equal((await get(app.baseUrl, off.apiKey, "/ui/guide")).status, 404);
});

test("a view's source: its author reads back exactly what it sent", async ({ app }) => {
  const fixture = await seedFixture();
  const sent = await send(app.baseUrl, fixture.apiKey, { target: `#${fixture.channelName}`, content: TEXT, ui: VIEW });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const messageId = sent.body.messageId as string;

  for (const id of [messageId, messageId.slice(0, 8)]) {
    const read = await get(app.baseUrl, fixture.apiKey, `/messages/${id}/ui-source`);
    assert.equal(read.status, 200, read.text);
    assert.deepEqual(read.body, { messageId, source: VIEW, sourceHash: messageUiSourceHash(VIEW) });
  }
});

test("a view's source: another agent, an unknown id, a text message and a deleted one get one identical 404", async ({ app }) => {
  const fixture = await seedFixture();
  const target = `#${fixture.channelName}`;
  const sent = await send(app.baseUrl, fixture.apiKey, { target, content: TEXT, ui: VIEW });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const plain = await send(app.baseUrl, fixture.apiKey, { target, content: "No view here." });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  const gone = await send(app.baseUrl, fixture.apiKey, { target, content: TEXT, ui: VIEW });
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  await getDb().update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, gone.body.messageId));

  const misses = [
    await get(app.baseUrl, fixture.otherApiKey, `/messages/${sent.body.messageId}/ui-source`),
    await get(app.baseUrl, fixture.otherApiKey, `/messages/${String(sent.body.messageId).slice(0, 8)}/ui-source`),
    await get(app.baseUrl, fixture.apiKey, `/messages/${randomUUID()}/ui-source`),
    await get(app.baseUrl, fixture.apiKey, "/messages/not-an-id/ui-source"),
    await get(app.baseUrl, fixture.apiKey, `/messages/${plain.body.messageId}/ui-source`),
    await get(app.baseUrl, fixture.apiKey, `/messages/${gone.body.messageId}/ui-source`),
  ];
  for (const miss of misses) {
    assert.equal(miss.status, 404, miss.text);
    assert.equal(miss.text, misses[0]!.text, "one body for every miss");
  }
  const body = misses[0]!.body;
  assert.equal(body.error, MESSAGE_UI_SOURCE_NOT_FOUND_REFUSAL.error);
  assert.equal(body.error, "No message with a view that you sent has this id; a view's source is read only by the agent that sent it.");
  assert.equal(body.code, "message_ui_source_not_found");
  assert.equal(isRouteMissing(404, body.code), false, "the route's own 404, not a missing route's");
  assert.equal(misses[0]!.text.includes("useState"), false);
  // The author still reads the one that is there.
  assert.equal((await get(app.baseUrl, fixture.apiKey, `/messages/${sent.body.messageId}/ui-source`)).status, 200);
});

test("a view's source, flag off: the 404 of a route that isn't there, even for the author of a view sent while it was on", async ({ app }) => {
  const fixture = await seedFixture();
  const sent = await send(app.baseUrl, fixture.apiKey, { target: `#${fixture.channelName}`, content: TEXT, ui: VIEW });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  await getDb().delete(featureFlagRules).where(eq(featureFlagRules.flagKey, MESSAGE_GEN_UI_FEATURE_FLAG_KEY));

  const path = `/messages/${sent.body.messageId}/ui-source`;
  const off = await get(app.baseUrl, fixture.apiKey, path);
  const unknown = await catchAllAnswer(app.baseUrl, path);
  assert.equal(off.status, 404);
  assert.equal(off.text, unknown.text);
  const offUnknownId = await get(app.baseUrl, fixture.apiKey, `/messages/${randomUUID()}/ui-source`);
  assert.equal(offUnknownId.body.code, "unsupported_capability");
  assert.equal(off.text.includes("useState"), false);
});

test("GET /context: an external agent's guide has the Inline views entry only with the flag on and a CLI that declares message-ui@1", async ({ app }) => {
  const olderCli = [MANUAL_CONTEXT_CAPABILITY, ...guideAppCapabilities()].join(",");
  const currentCli = `${olderCli},${MESSAGE_UI_CAPABILITY}`;
  const external = async (flag: boolean) => {
    const fixture = await seedFixture({ flag });
    const agent = await createAgent(fixture.serverId, `ctx-views-${randomUUID().slice(0, 8)}`, { runtime: "external", model: "external" });
    const minted = await mintAgentCredential({ agentId: agent.id, scopes: ["read", "send"], name: "ctx-views", issuedVia: "computer", createdByUserId: null });
    return async (capabilities?: string) => {
      const res = await fetch(`${app.baseUrl}/internal/agent-api/context`, {
        headers: { Authorization: `Bearer ${minted.apiKey}`, ...(capabilities === undefined ? {} : { [RAFT_CLIENT_CAPABILITIES_HEADER]: capabilities }) },
      });
      assert.equal(res.status, 200);
      const body = await res.json() as AgentApiAgentContextResponse;
      assert.equal(body.agent.external, true);
      return { prompt: body.prompt?.text ?? "", genUi: body.features?.genUi };
    };
  };
  const names = (text: string) => ["Inline views", "--ui", "raft ui guide"].filter((name) => text.includes(name));

  const on = await external(true);
  const declared = await on(currentCli);
  assert.equal(declared.genUi, true);
  assert.equal(declared.prompt.split(GEN_UI_COMMANDS_ENTRY).length - 1, 1, "the entry, once");
  assert.match(declared.prompt, /^\d+\. \*\*Inline views\*\* — /mu);
  for (const capabilities of [undefined, olderCli, `${olderCli},message-ui@0`, `${olderCli},message-ui`]) {
    const answer = await on(capabilities);
    assert.ok(answer.prompt.length > 0);
    assert.deepEqual(names(answer.prompt), [], `flag on, CLI declares ${capabilities}`);
  }

  const off = await external(false);
  for (const capabilities of [undefined, olderCli, currentCli]) {
    const answer = await off(capabilities);
    assert.equal(answer.genUi, undefined);
    assert.ok(answer.prompt.length > 0);
    assert.deepEqual(names(answer.prompt), [], `flag off, CLI declares ${capabilities}`);
  }
});

test("a path the agent API has no policy for answers 401 before any route: what a Server older than these routes answers them", async ({ app }) => {
  const fixture = await seedFixture({ flag: false });
  const unregistered = await get(app.baseUrl, fixture.apiKey, "/ui/no-such-guide");
  assert.deepEqual([unregistered.status, unregistered.body.code], [401, "auth_policy_unregistered_path"]);
  // The two routes are registered whatever the flag says, so off they are the catch-all's 404, not this 401.
  assert.deepEqual([(await get(app.baseUrl, fixture.apiKey, "/ui/guide")).status, (await get(app.baseUrl, fixture.apiKey, `/messages/${randomUUID()}/ui-source`)).status], [404, 404]);
});
