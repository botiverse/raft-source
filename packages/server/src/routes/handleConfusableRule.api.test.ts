// No two confusable handles (#wg-rbac:#137 rule 2): a NEW human or agent
// handle is refused when its confusable key A or B (shared handleSkeleton.ts)
// equals another person's (people: everywhere), a live agent's on the same
// server (agents), or across the two, a member's of that server. Reserved
// names are refused by key A, in two tiers. The refusal names no account.
// Existing collisions stay (handle_keys_exempt rows): they load, stay
// editable, and are still compared with new handles.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import type { createSeed } from "../test/integration/seed";
import { getDb } from "../db/index";
import { agents, users } from "../db/schema";
import { createAgent } from "../services/agentService";
import { handleKeyColumns } from "../services/principalHandleService";
import { addMember } from "../services/serverService";

const test = createApiTest();
/** Letters only, so a digit in the tag never adds a confusable of its own. */
const tag = () => randomUUID().replace(/[^a-f]/g, "").slice(0, 6).padEnd(6, "x");
const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

type Seed = ReturnType<typeof createSeed>;

/** A person whose handle holds its keys, as one chosen since the rule (or backfilled). */
function keyedHuman(seed: Seed, name: string, exempt = false) {
  return seed.human({ name, ...handleKeyColumns(name, { exempt }) });
}

function pendingHuman(seed: Seed) {
  return seed.human({ name: `pending_${randomUUID().replace(/-/g, "").slice(0, 20)}`, profileSetupCompletedAt: null });
}

test("identity setup refuses a handle confusable with another person's, by key A or key B, naming no one", async ({ seed, http }) => {
  const t = tag();
  await keyedHuman(seed, `ringo${t}`);
  await keyedHuman(seed, `lvan${t}`);
  const person = await pendingHuman(seed);
  const client = http.as(person);

  // ring0 and RINGO by key A; Ivan (capital I) passing for lvan by key B.
  for (const name of [`ring0${t}`, `RINGO${t}`, `Ivan${t}`]) {
    const precheck = await (await client.get(`/api/auth/me/username-available?name=${encodeURIComponent(name)}`)).json() as { available: boolean; reason?: string; message?: string };
    assert.equal(precheck.available, false, name);
    assert.equal(precheck.reason, "confusable", name);
    assert.equal(precheck.message, "Username is too similar to an existing name. Choose another name.");

    const refused = await client.request("/api/auth/me/complete-profile", post({ name, displayName: "Someone" }));
    assert.equal(refused.status, 409, name);
    const body = await refused.json() as { code: string; error: string };
    assert.equal(body.code, "PROFILE_SETUP_NAME_CONFUSABLE");
    assert.doesNotMatch(body.error, new RegExp(t), "the existing handle is not echoed");
  }

  const accepted = await client.request("/api/auth/me/complete-profile", post({ name: `ringer${t}`, displayName: "Someone" }));
  assert.equal(accepted.status, 200);
  const [row] = await getDb().select().from(users).where(eq(users.id, person.id));
  assert.deepEqual([row!.handleKeyA, row!.handleKeysExempt], [`ringer${t}`, false], "the chosen handle holds its keys");
});

test("identity setup refuses a handle confusable with an agent on a server the person is already on", async ({ seed, http }) => {
  const t = tag();
  const owner = await seed.human();
  const server = await seed.server({ owner });
  await createAgent(server.id, `nova${t}`, { runtime: "external", model: "external" });
  const elsewhere = await seed.server({ owner });
  await createAgent(elsewhere.id, `vega${t}`, { runtime: "external", model: "external" });
  const person = await pendingHuman(seed);
  await addMember(server.id, person.id);

  const refused = await http.as(person).request("/api/auth/me/complete-profile", post({ name: `N0va${t}`, displayName: "Nova" }));
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { code: string }).code, "PROFILE_SETUP_NAME_CONFUSABLE");
  const accepted = await http.as(person).request("/api/auth/me/complete-profile", post({ name: `Vega${t}`, displayName: "Vega" }));
  assert.equal(accepted.status, 200, "an agent on a server the person is not on does not count");
});

test("reserved handles: a person may not be security, admin or a look-alike; an agent may be security, not raft or slack", async ({ seed, http }) => {
  for (const name of ["security", "Adrnin", "rnoderator", "SUPPORT", "external", "OFFICIAL"]) {
    const person = await pendingHuman(seed);
    const refused = await http.as(person).request("/api/auth/me/complete-profile", post({ name, displayName: "Someone" }));
    assert.equal(refused.status, 400, name);
    assert.equal((await refused.json() as { code: string }).code, "PROFILE_SETUP_NAME_RESERVED", name);
  }

  const owner = await seed.human();
  const server = await seed.server({ owner });
  const editor = http.as(owner, server);
  const security = await editor.request("/api/agents", post({ name: "security", external: true }));
  assert.equal(security.status, 200, "an agent called security describes its job");
  for (const name of ["raft", "RAFT", "s1ack", "external", "staff"]) {
    const refused = await editor.request("/api/agents", post({ name, external: true }));
    assert.equal(refused.status, 400, name);
    const body = await refused.json() as { code: string; error: string };
    assert.equal(body.code, "agent_name_invalid", name);
    assert.match(body.error, /is reserved/);
  }
});

test("agent create refuses a handle confusable with an agent or a member on the same server; the service does too", async ({ seed, http }) => {
  const t = tag();
  const owner = await seed.human();
  const member = await keyedHuman(seed, `ivy${t}`);
  await keyedHuman(seed, `fern${t}`); // not on this server
  const server = await seed.server({ owner, members: [member] });
  const other = await seed.server({ owner });
  const editor = http.as(owner, server);

  assert.equal((await editor.request("/api/agents", post({ name: `helper${t}`, external: true }))).status, 200);
  // Helper (case) and he1per (digit) by key A; heIper (capital I for l) by key B; the member by key A.
  for (const name of [`Helper${t}`, `he1per${t}`, `heIper${t}`, `Ivy${t}`, `IVY${t}`]) {
    const refused = await editor.request("/api/agents", post({ name, external: true }));
    assert.equal(refused.status, 409, name);
    const body = await refused.json() as { code: string; error: string };
    assert.equal(body.code, "handle_confusable", name);
    assert.equal(body.error, "Agent name is too similar to an existing name. Choose another name.");
  }
  await assert.rejects(
    createAgent(server.id, `HELPER${t}`, { runtime: "external", model: "external" }),
    /too similar to an existing name/,
    "the service refuses it too",
  );

  assert.equal((await http.as(owner, other).request("/api/agents", post({ name: `Helper${t}`, external: true }))).status, 200, "another server's agents do not count");
  assert.equal((await editor.request("/api/agents", post({ name: `Fern${t}`, external: true }))).status, 200, "a person not on this server does not count");
});

test("existing collisions stay: both rows load and stay editable, a new handle confusable with either is refused, a distinct one is taken", async ({ seed, http }) => {
  const t = tag();
  const owner = await seed.human();
  const server = await seed.server({ owner });
  // Written before the rule; the backfill keyed both and left the later one exempt.
  const insert = (name: string, exempt: boolean) => getDb().insert(agents).values({
    serverId: server.id, name, displayName: name, runtime: "external", model: "external", creatorType: "user", creatorId: owner.id,
    ...handleKeyColumns(name, { exempt }),
  }).returning();
  const [older] = await insert(`echo${t}`, false);
  const [younger] = await insert(`Echo${t}`, true);
  const editor = http.as(owner, server);

  const list = await (await editor.get("/api/agents")).json() as Array<{ id: string }>;
  assert.ok(list.some((a) => a.id === older!.id) && list.some((a) => a.id === younger!.id), "both still load");
  for (const agent of [older!, younger!]) {
    const edited = await editor.request(`/api/agents/${agent.id}`, { ...post({ displayName: "Renamed" }), method: "PATCH" });
    assert.equal(edited.status, 200);
  }
  assert.equal((await editor.request("/api/agents", post({ name: `ECHO${t}`, external: true }))).status, 409);
  assert.equal((await editor.request("/api/agents", post({ name: `echoes${t}`, external: true }))).status, 200);

  // People: an exempt person keeps their account; a new handle like theirs is refused.
  await keyedHuman(seed, `quill${t}`);
  const personB = await keyedHuman(seed, `Quill${t}`, true);
  const me = await (await http.as(personB).get("/api/auth/me")).json() as { name: string };
  assert.equal(me.name, `Quill${t}`);
  const newcomer = await pendingHuman(seed);
  const refused = await http.as(newcomer).request("/api/auth/me/complete-profile", post({ name: `QUILL${t}`, displayName: "Q" }));
  assert.equal(refused.status, 409);
});

test("personal assistants of two people whose handles collided before the rule are both created", async ({ seed }) => {
  const t = tag();
  const first = await keyedHuman(seed, `wren${t}`);
  const second = await keyedHuman(seed, `Wren${t}`, true);
  const server = await seed.server({ owner: first, members: [second] });
  for (const owner of [first, second]) {
    const assistant = await createAgent(server.id, `${owner.name}-assistant`, { runtime: "external", model: "external", kind: "personal_assistant", creatorType: "user", creatorId: owner.id });
    assert.equal(assistant.name, `${owner.name}-assistant`);
  }
  // An ordinary agent may not take a handle confusable with an assistant's: refused by the name alone.
  await assert.rejects(createAgent(server.id, `Wren${t}-Assistant`, { runtime: "external", model: "external" }), /reserved/);
});
