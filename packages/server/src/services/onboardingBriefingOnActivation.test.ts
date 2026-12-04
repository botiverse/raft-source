import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { getDb } from "../db/index";
import { users } from "../db/schema";
import { createServer, linkOfficialOnboardingAgent } from "./serverService";
import { createAgent } from "./agentService";
import { createOwnerFactsCooldown, OWNER_FACTS_COOLDOWN_SECONDS, startOnboardingBriefingOnActivation } from "./onboardingBriefingOnActivation";
import type { AgentOrchestrator } from "./agentOrchestrator";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

/**
 * The hole this closes, in the user's words: click "Let's Go" while the computer is asleep,
 * then turn the computer on the next morning.
 *
 * The briefing is a transient delivery, correctly not sent to an agent whose machine is dark.
 * The retry was wired to four HTTP routes, and a waking computer touches none of them.
 *
 * TWO EARLIER VERSIONS OF THIS FILE WERE GREEN AND WRONG. They fired on a fabricated
 * `agent:lifecycle` event — first demanding an inactive→active edge, then any transition into
 * active. Neither exists: switching a computer off does not set its agents inactive, so the
 * row reads `active` throughout and the server emits nothing about the agent at all. Both
 * tests passed because both hand-built the event they were testing.
 *
 * `machine:online` is what the system really emits, confirmed with a probe on a live daemon
 * reconnect BEFORE this was written. It fires at the handshake, before a below-floor Computer
 * is refused at `ready` (#149), so the listener now takes `machine:ready-accepted`, emitted by
 * the orchestrator on a connection's first accepted ready (agentOrchestrator.versionRefusal
 * tests that it is not emitted for a refused one).
 */

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: "test-hash",
    emailVerified: true,
  }).returning();
  return user;
}

const machineOnline = (serverId: string) => ({ machineId: "machine-1", serverId });
const READY_ACCEPTED = "machine:ready-accepted";
/** A per-test cooldown: memory only, with a clock the test moves. */
function testCooldown() {
  let nowMs = 1_000_000;
  return {
    cooldown: createOwnerFactsCooldown({ now: () => nowMs, redis: () => null }),
    advance: (ms: number) => { nowMs += ms; },
  };
}

test("a computer coming back briefs the onboarding agent — no HTTP route, no wake-up event", async ({ app }) => {

  const orchestrator = new EventEmitter() as unknown as AgentOrchestrator;
  try {
    const owner = await seedUser("brief-owner");
    const server = await createServer("Brief", `brief-${randomUUID()}`, owner.id);
    const cindy = await createAgent(server.id, "cindy", { runtime: "claude" });
    await linkOfficialOnboardingAgent(server.id, cindy.id);

    const trigger = vi.fn(async () => true);
    const stop = startOnboardingBriefingOnActivation({
      io: {} as never,
      orchestrator,
      trigger: trigger as never,
      deliverOwnerFacts: (async () => true) as never,
      ownerFactsCooldown: testCooldown().cooldown,
    });

    // The computer comes back. The daemon reconnects and the machine goes online. That is the
    // ONLY signal — no request, no click, and no agent event, because the agent never left.
    (orchestrator as unknown as EventEmitter).emit(READY_ACCEPTED, machineOnline(server.id));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(trigger.mock.calls.length, 1, "she is briefed when her computer comes back");
    const [, , serverIdArg, agentIdArg] = trigger.mock.calls[0] as unknown as [unknown, unknown, string, string];
    assert.equal(serverIdArg, server.id);
    assert.equal(agentIdArg, cindy.id, "the server's onboarding agent, read fresh from the row");

    stop();
  } finally {
    await app.close();
  }
});

test("a server with no onboarding agent is left alone", async ({ app }) => {

  const orchestrator = new EventEmitter() as unknown as AgentOrchestrator;
  try {
    const owner = await seedUser("brief-none");
    const server = await createServer("No Cindy", `nocindy-${randomUUID()}`, owner.id);

    const trigger = vi.fn(async () => true);
    const stop = startOnboardingBriefingOnActivation({
      io: {} as never,
      orchestrator,
      trigger: trigger as never,
      deliverOwnerFacts: (async () => true) as never,
      ownerFactsCooldown: testCooldown().cooldown,
    });

    // Machines reconnect all day on servers that finished onboarding long ago, or never began
    // it. Nothing is owed there, and this listener runs on every one of them.
    (orchestrator as unknown as EventEmitter).emit(READY_ACCEPTED, machineOnline(server.id));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(trigger.mock.calls.length, 0);

    stop();
  } finally {
    await app.close();
  }
});

test("a failing briefing does not take the reconnect down with it", async ({ app }) => {

  const orchestrator = new EventEmitter() as unknown as AgentOrchestrator;
  try {
    const owner = await seedUser("brief-throw");
    const server = await createServer("Throw", `throw-${randomUUID()}`, owner.id);
    const cindy = await createAgent(server.id, "cindy", { runtime: "claude" });
    await linkOfficialOnboardingAgent(server.id, cindy.id);

    const errors: string[] = [];
    const stop = startOnboardingBriefingOnActivation({
      io: {} as never,
      orchestrator,
      trigger: (async () => {
        throw new Error("cindy's runtime is on fire");
      }) as never,
      deliverOwnerFacts: (async () => true) as never,
      ownerFactsCooldown: testCooldown().cooldown,
      onError: (_error, serverId) => errors.push(serverId),
    });

    // This runs on every machine reconnect in the system. It must never be the reason somebody
    // else's computer fails to come back.
    (orchestrator as unknown as EventEmitter).emit(READY_ACCEPTED, machineOnline(server.id));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(errors, [server.id], "reported, not swallowed and not thrown");

    stop();
  } finally {
    await app.close();
  }
});

test("the owner facts go over on every wake, at most once per cooldown — even long after onboarding finished", async ({ app }) => {

  const orchestrator = new EventEmitter() as unknown as AgentOrchestrator;
  try {
    const owner = await seedUser("brief-facts");
    const server = await createServer("Facts", `facts-${randomUUID()}`, owner.id);
    const cindy = await createAgent(server.id, "cindy", { runtime: "claude" });
    await linkOfficialOnboardingAgent(server.id, cindy.id);

    const facts = vi.fn(async () => true);
    const trigger = vi.fn(async () => false);
    const clock = testCooldown();
    const stop = startOnboardingBriefingOnActivation({
      io: {} as never,
      orchestrator,
      // The opener says "already sent, nothing to do" — the state of every server that
      // finished onboarding weeks ago.
      trigger: trigger as never,
      deliverOwnerFacts: facts as never,
      ownerFactsCooldown: clock.cooldown,
    });
    const ready = async () => {
      (orchestrator as unknown as EventEmitter).emit(READY_ACCEPTED, machineOnline(server.id));
      await new Promise((resolve) => setImmediate(resolve));
    };

    // #149: a flapping Computer reconnects and readies again and again. Each delivery wakes
    // Cindy, so within the cooldown only the first one goes.
    await ready();
    clock.advance(60_000);
    await ready();
    clock.advance(60_000);
    await ready();
    assert.equal(facts.mock.calls.length, 1, "one delivery per cooldown, however often it reconnects");
    assert.equal(trigger.mock.calls.length, 3, "the opener trigger (idempotent itself) still runs every time");

    // The opener is a MESSAGE (once); the owner facts are CONTEXT (every session, or the
    // session does not have them). Cindy told us as much herself: asked what the survey said,
    // a fully-onboarded Cindy answered "you never told me". So after the cooldown they go again.
    clock.advance(OWNER_FACTS_COOLDOWN_SECONDS * 1000);
    await ready();
    assert.equal(facts.mock.calls.length, 2, "context is re-established after the cooldown, not stamped once");

    stop();
  } finally {
    await app.close();
  }
});

test("a dropped owner-facts delivery does not hold the cooldown", async ({ app }) => {

  const orchestrator = new EventEmitter() as unknown as AgentOrchestrator;
  try {
    const owner = await seedUser("brief-dropped");
    const server = await createServer("Dropped", `dropped-${randomUUID()}`, owner.id);
    const cindy = await createAgent(server.id, "cindy", { runtime: "claude" });
    await linkOfficialOnboardingAgent(server.id, cindy.id);

    const results = [false, true, true];
    const facts = vi.fn(async () => results.shift() ?? true);
    const stop = startOnboardingBriefingOnActivation({
      io: {} as never,
      orchestrator,
      trigger: (async () => false) as never,
      deliverOwnerFacts: facts as never,
      ownerFactsCooldown: testCooldown().cooldown,
    });
    for (let i = 0; i < 3; i += 1) {
      (orchestrator as unknown as EventEmitter).emit(READY_ACCEPTED, machineOnline(server.id));
      await new Promise((resolve) => setImmediate(resolve));
    }
    // Dropped (agent not reachable): retried on the next wake; delivered: then held.
    assert.equal(facts.mock.calls.length, 2);

    stop();
  } finally {
    await app.close();
  }
});

test("the handshake alone (machine:online) briefs nobody", async ({ app }) => {

  const orchestrator = new EventEmitter() as unknown as AgentOrchestrator;
  try {
    const owner = await seedUser("brief-handshake");
    const server = await createServer("Handshake", `handshake-${randomUUID()}`, owner.id);
    const cindy = await createAgent(server.id, "cindy", { runtime: "claude" });
    await linkOfficialOnboardingAgent(server.id, cindy.id);

    const facts = vi.fn(async () => true);
    const trigger = vi.fn(async () => true);
    const stop = startOnboardingBriefingOnActivation({
      io: {} as never,
      orchestrator,
      trigger: trigger as never,
      deliverOwnerFacts: facts as never,
      ownerFactsCooldown: testCooldown().cooldown,
    });
    // A below-floor Computer gets this far and is then refused at ready (#149).
    (orchestrator as unknown as EventEmitter).emit("machine:online", machineOnline(server.id));
    await new Promise((resolve) => setImmediate(resolve));
    // Positive control, queued behind it: once the accepted ready has been handled, the
    // handshake event would have been too.
    (orchestrator as unknown as EventEmitter).emit(READY_ACCEPTED, machineOnline(server.id));
    await vi.waitFor(() => assert.equal(trigger.mock.calls.length, 1));
    assert.equal(facts.mock.calls.length, 1, "only the accepted ready delivered");

    stop();
  } finally {
    await app.close();
  }
});

test("the cooldown is shared through Redis, and falls back to this replica's window when Redis fails", async () => {
  const keys = new Map<string, string>();
  let failing = false;
  const fakeRedis = {
    set: async (key: string, value: string, ..._args: unknown[]) => {
      if (failing) throw new Error("redis down");
      if (keys.has(key)) return null;
      keys.set(key, value);
      return "OK";
    },
    del: async (key: string) => {
      if (failing) throw new Error("redis down");
      return keys.delete(key) ? 1 : 0;
    },
  };
  // Two replicas, one Redis.
  const a = createOwnerFactsCooldown({ redis: () => fakeRedis as never });
  const b = createOwnerFactsCooldown({ redis: () => fakeRedis as never });
  assert.equal(await a.claim("cindy"), true);
  assert.equal(await b.claim("cindy"), false, "another replica sees the window");
  await a.release("cindy");
  assert.equal(await b.claim("cindy"), true, "a released window is free again");

  failing = true;
  const c = createOwnerFactsCooldown({ redis: () => fakeRedis as never });
  assert.equal(await c.claim("cindy-2"), true);
  assert.equal(await c.claim("cindy-2"), false, "Redis down: still bounded per replica");
});
