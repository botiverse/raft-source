// agent:create's suggestedRuntime is checked at prepare against what this
// server offers for a new agent now, by the runtime admission the agent create
// route uses (runtimeAdmissionService): an unknown or deprecated id, or one
// behind a flag that is off, is refused with the offered ids; Antigravity
// (no longer deprecated) is taken whether its OAR host flag is on or off.
// Never with a cloud agent. Prepare reads the server's answer (no person has
// picked yet).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agents, featureFlagRules, featureFlags, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import * as channelService from "../services/channelService";
import { ActionCardError, prepareActionCard, suggestedRuntimeNotOfferedMessage } from "../services/actionCardsService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

function stubOrchestrator(app: { app: { set: (key: string, value: unknown) => void } }) {
  const deliverMessage = async () => ({ status: "queued", reason: "test" });
  app.app.set("agentOrchestrator", {
    deliverMessage,
    deliverMessagesOnChannel: (_channelId: string, batch: ReadonlyArray<unknown>) => batch.map(() => deliverMessage()),
    loadDeliveryGates: async () => null,
    recordAgentRaftAction: async () => {},
  });
}

async function seedServer() {
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await getDb().insert(users).values({
    email: `rt-owner-${suffix}@test.invalid`,
    name: `rt-owner-${suffix}`,
    displayName: "Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Suggested Runtime", `suggested-rt-${suffix}`, owner!.id);
  const channel = await channelService.createChannel(server.id, `rt-${suffix.slice(0, 6)}`);
  await channelService.addHuman(channel.id, owner!.id);
  const agent = await createAgent(server.id, `rt-agent-${suffix.slice(0, 6)}`, { runtime: "claude" });
  await getDb().update(agents).set({ creatorType: "user", creatorId: owner!.id }).where(eq(agents.id, agent.id));
  await channelService.addAgent(channel.id, agent.id);
  const prepare = (action: Record<string, unknown>) => prepareActionCard({
    serverId: server.id, requesterAgentId: agent.id, targetChannelId: channel.id, agentAuthored: true,
    action: { type: "agent:create", name: `scribe-${randomUUID().slice(0, 6)}`, ...action } as Parameters<typeof prepareActionCard>[0]["action"],
  });
  const refusal = async (action: Record<string, unknown>) => {
    try {
      await prepare(action);
    } catch (error) {
      assert.ok(error instanceof ActionCardError, String(error));
      return { status: error.status, code: error.code, message: error.message };
    }
    return assert.fail("expected a refusal");
  };
  return { owner: owner!, server, prepare, refusal };
}

test("prepare takes a runtime this server offers for new agents, and the card says it was suggested", async ({ app }) => {
  stubOrchestrator(app);
  const { prepare } = await seedServer();
  const card = await prepare({ suggestedRuntime: "codex" });
  const action = card.metadata.action;
  assert.equal(action.type === "agent:create" && action.suggestedRuntime, "codex");
  const spec = JSON.stringify(card.metadata.presentation?.card);
  assert.match(spec, /actionCard\.field\.suggestedRuntime/);
  assert.match(spec, /Codex CLI/);
  // Without it, the card is as before.
  const plain = await prepare({});
  assert.equal(plain.metadata.action.type === "agent:create" && plain.metadata.action.suggestedRuntime, undefined);
});

test("prepare refuses an unknown, deprecated or flag-off runtime, naming the offered ids, and a cloud agent with one", async ({ app }) => {
  stubOrchestrator(app);
  const { server, prepare, refusal } = await seedServer();

  const unknown = await refusal({ suggestedRuntime: "gpt-cli" });
  assert.deepEqual([unknown.status, unknown.code], [422, "RUNTIME_NOT_OFFERED"]);
  assert.match(unknown.message, /^suggestedRuntime "gpt-cli" is not a runtime Raft knows\. Offered: claude \(Claude Code\), codex \(Codex CLI\), /);
  assert.match(unknown.message, /leave suggestedRuntime out so the person picks\.$/);
  assert.doesNotMatch(unknown.message, /gemini|copilot|\bkimi\b(?!-)/, "deprecated ids are not offered");
  assert.match(unknown.message, /antigravity \(Antigravity CLI\)/, "Antigravity is offered");

  const deprecated = await refusal({ suggestedRuntime: "gemini" });
  assert.equal(deprecated.code, "RUNTIME_NOT_OFFERED");
  assert.match(deprecated.message, /"gemini" is deprecated for new agents\. Offered: /);

  // Antigravity: offered with its OAR host flag off, and on.
  const flagOff = await prepare({ suggestedRuntime: "antigravity" });
  assert.equal(flagOff.metadata.action.type === "agent:create" && flagOff.metadata.action.suggestedRuntime, "antigravity");
  await getDb().insert(featureFlags).values({ key: "agent_runtime_oar_antigravity", randomizationUnit: "server", salt: "test", defaultEnabled: false }).onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({ id: randomUUID(), flagKey: "agent_runtime_oar_antigravity", stage: "server", priority: 0, decision: "allow", values: [server.id] });
  const flagOn = await prepare({ suggestedRuntime: "antigravity" });
  assert.equal(flagOn.metadata.action.type === "agent:create" && flagOn.metadata.action.suggestedRuntime, "antigravity");

  // A cloud agent runs on Raft's cloud runtime: no suggested runtime with it.
  const hosted = await refusal({ hosting: "antiproton", suggestedRuntime: "claude" });
  assert.equal(hosted.code, "INVALID_ACTION");
  assert.match(hosted.message, /suggestedRuntime/);
});

// agent:create's suggestedModel / suggestedEffort (#triage:#822): shape only at
// prepare, never against a Computer's model list (the agent may not be able
// to list it); the dialog applies them only where they are offered.
test("prepare keeps any suggestedModel id and a known suggestedEffort, shown on the card; not with a cloud agent", async ({ app }) => {
  stubOrchestrator(app);
  const { prepare, refusal } = await seedServer();
  const card = await prepare({ suggestedRuntime: "codex", suggestedModel: "gpt-no-computer-lists-this", suggestedEffort: "xhigh" });
  const action = card.metadata.action;
  assert.deepEqual(action.type === "agent:create" && [action.suggestedModel, action.suggestedEffort], ["gpt-no-computer-lists-this", "xhigh"]);
  const spec = JSON.stringify(card.metadata.presentation);
  assert.match(spec, /actionCard\.field\.suggestedModel/);
  assert.match(spec, /actionCard\.field\.suggestedEffort/);
  // An effort alone is fine: it applies to whichever model the dialog lands on.
  await prepare({ suggestedEffort: "low" });

  const badEffort = await refusal({ suggestedEffort: "turbo" });
  assert.deepEqual([badEffort.status, badEffort.code], [400, "INVALID_ACTION"]);
  assert.match(badEffort.message, /suggestedEffort/);
  const hostedModel = await refusal({ hosting: "antiproton", suggestedModel: "opus" });
  assert.equal(hostedModel.code, "INVALID_ACTION");
  assert.match(hostedModel.message, /suggestedModel: .*leave out suggestedModel, and set `model` only when the person named one/);
  const hostedEffort = await refusal({ hosting: "antiproton", suggestedEffort: "high" });
  assert.equal(hostedEffort.code, "INVALID_ACTION");
  assert.match(hostedEffort.message, /suggestedEffort: .*no reasoning effort/);
});

// agent:create's suggestedEnvVars (shared actionCardSuggestedEnvVars.ts): the
// card is visible to everyone in the conversation and only proposes; prepare
// refuses each class naming the variable, why, and what to do instead.
test("prepare keeps non-secret suggestedEnvVars and refuses code-loading, routing, controlled and secret ones", async ({ app }) => {
  stubOrchestrator(app);
  const { prepare, refusal } = await seedServer();
  const card = await prepare({ suggestedEnvVars: { CODEX_HOME: "/Users/x/.codex", TEAM: "growth" } });
  assert.deepEqual(card.metadata.action.type === "agent:create" && card.metadata.action.suggestedEnvVars, { CODEX_HOME: "/Users/x/.codex", TEAM: "growth" });

  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ path: "/opt/bin" }, /suggestedEnvVars\.path: changes which programs run on the agent's Computer, so a card can't propose it\. Leave it out; if the agent needs it, the person sets it themselves in the Create agent dialog/],
    [{ LD_PRELOAD: "/x.so" }, /suggestedEnvVars\.LD_PRELOAD: changes which programs run/],
    [{ Https_Proxy: "http://p" }, /suggestedEnvVars\.Https_Proxy: decides where the agent's traffic and credentials go/],
    [{ OPENAI_BASE_URL: "https://gw" }, /suggestedEnvVars\.OPENAI_BASE_URL: decides where/],
    [{ ANTHROPIC_CUSTOM_MODEL_OPTION: "m" }, /suggestedEnvVars\.ANTHROPIC_CUSTOM_MODEL_OPTION: is set by Raft from the runtime's own settings/],
    [{ OPENAI_API_KEY: "x" }, /suggestedEnvVars\.OPENAI_API_KEY: looks like a secret; card contents are visible to everyone in the conversation\. Leave it out; the person enters secret values privately in the Create agent dialog/],
    [{ TEAM: "sk-proj-abc123" }, /suggestedEnvVars\.TEAM: the value looks like a credential/],
    [{ "1BAD": "x" }, /suggestedEnvVars: "1BAD" is not an environment variable name/],
  ];
  for (const [suggestedEnvVars, expected] of cases) {
    const refused = await refusal({ suggestedEnvVars });
    assert.deepEqual([refused.status, refused.code], [400, "INVALID_ACTION"], JSON.stringify(suggestedEnvVars));
    assert.match(refused.message, expected);
    assert.doesNotMatch(refused.message, /sk-proj-abc123/, "a value is never echoed");
  }
  const many = await refusal({ suggestedEnvVars: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`VAR_${i}`, "v"])) });
  assert.match(many.message, /suggestedEnvVars: has 33 variables; a card proposes at most 32/);

  // A cloud agent takes no environment variables.
  const hosted = await refusal({ hosting: "antiproton", suggestedEnvVars: { TEAM: "growth" } });
  assert.equal(hosted.code, "INVALID_ACTION");
  assert.match(hosted.message, /suggestedEnvVars: agent:create with hosting: "antiproton" makes a cloud agent, which takes no environment variables; leave out suggestedEnvVars/);
});

test("prepare refuses an agent:create description longer than a new agent's may be (#triage:#541)", async ({ app }) => {
  stubOrchestrator(app);
  const { prepare, refusal } = await seedServer();
  const fits = await prepare({ description: "y".repeat(300) });
  assert.equal(fits.metadata.action.type === "agent:create" && fits.metadata.action.description?.length, 300);
  const long = await refusal({ description: "y".repeat(301) });
  assert.deepEqual([long.status, long.code], [422, "DESCRIPTION_TOO_LONG"]);
  assert.match(long.message, /at most 300\. .*message after it is created\.$/);
});

test("with no runtime offered, the refusal says to leave suggestedRuntime out, not to pick from an empty list", () => {
  assert.equal(
    suggestedRuntimeNotOfferedMessage("codex", "is not enabled on this server", []),
    'suggestedRuntime "codex" is not enabled on this server. This server offers no runtime for new agents now; leave suggestedRuntime out.',
  );
  assert.equal(
    suggestedRuntimeNotOfferedMessage("gpt-cli", "is not a runtime Raft knows", ["claude", "kimi-sdk"]),
    'suggestedRuntime "gpt-cli" is not a runtime Raft knows. Offered: claude (Claude Code), kimi-sdk (Kimi Code). Use one of these ids, or leave suggestedRuntime out so the person picks.',
  );
});
