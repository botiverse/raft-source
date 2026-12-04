// One script per handle (UTS #39 Highly Restrictive, #wg-rbac:#137 rule 1): a
// NEW human or agent handle mixing Latin with Cyrillic or Greek (`оwner` with
// a Cyrillic о) is refused where it is chosen: registration, identity setup
// and its availability precheck, agent create. A personal assistant's
// `<owner>-assistant` handle is checked on the owner's part. Channel names and
// existing handles are not checked.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { CURRENT_LEGAL_ACCEPTANCE } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agents, users } from "../db/schema";
import { createAgent } from "../services/agentService";
import { assistantHandleCandidates } from "../services/assistantService";

const test = createApiTest();
const tag = () => randomUUID().slice(0, 6);
/** A random suffix in Cyrillic letters only (a hex one would add Latin a-f). */
const cyrillicTag = () => tag().replace(/[0-9a-f]/g, (digit) => "абвгдежзиклмнопр"[parseInt(digit, 16)]!);
const CYRILLIC_O = "о";
const GREEK_OMICRON = "ο";
const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function register(baseUrl: string, name: string) {
  const response = await fetch(`${baseUrl}/api/auth/register`, post({
    email: `script-${tag()}@slock.test`,
    password: "password123",
    name,
    acceptTerms: true,
    termsVersion: CURRENT_LEGAL_ACCEPTANCE.termsVersion,
    privacyVersion: CURRENT_LEGAL_ACCEPTANCE.privacyVersion,
  }));
  return { status: response.status, body: await response.json() as { code?: string; error?: string } };
}

test("registration refuses a mixed-script handle and takes a single-script one", async ({ app }) => {
  for (const name of [`${CYRILLIC_O}wner${tag()}`, `${GREEK_OMICRON}wner${tag()}`]) {
    const refused = await register(app.baseUrl, name);
    assert.equal(refused.status, 400, name);
    assert.equal(refused.body.code, "invalid_input");
    assert.match(refused.body.error ?? "", /one script only/);
    assert.equal((await getDb().select({ id: users.id }).from(users).where(eq(users.name, name))).length, 0);
  }
  assert.equal((await register(app.baseUrl, `владелец${cyrillicTag()}`)).status, 200, "Cyrillic alone");
  assert.equal((await register(app.baseUrl, `raft中文${tag()}`)).status, 200, "Latin with Han");
});

test("identity setup: the precheck and complete-profile refuse a mixed-script handle", async ({ seed, http }) => {
  const person = await seed.human({ name: `pending_${randomUUID().replace(/-/g, "").slice(0, 20)}`, profileSetupCompletedAt: null });
  const client = http.as(person);
  const mixed = `${CYRILLIC_O}wner-${tag()}`;

  const precheck = await client.get(`/api/auth/me/username-available?name=${encodeURIComponent(mixed)}`);
  const precheckBody = await precheck.json() as { available: boolean; reason?: string; message?: string };
  assert.equal(precheckBody.available, false);
  assert.equal(precheckBody.reason, "invalid");
  assert.match(precheckBody.message ?? "", /one script only/);

  const refused = await client.request("/api/auth/me/complete-profile", post({ name: mixed, displayName: "Owner" }));
  assert.equal(refused.status, 400);
  assert.equal((await refused.json() as { code: string }).code, "PROFILE_SETUP_NAME_INVALID");

  const single = `owner-${tag()}`;
  const accepted = await client.request("/api/auth/me/complete-profile", post({ name: single, displayName: "Owner" }));
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json() as { name: string }).name, single);
});

test("agent create refuses a mixed-script handle; channel names keep their own rule", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const editor = http.as(owner, server);

  for (const name of [`${CYRILLIC_O}wner${tag()}`, `${GREEK_OMICRON}wner${tag()}`, `${CYRILLIC_O}${GREEK_OMICRON}${tag()}`]) {
    const refused = await editor.request("/api/agents", post({ name, external: true }));
    assert.equal(refused.status, 400, name);
    const body = await refused.json() as { code: string; error: string };
    assert.equal(body.code, "agent_name_invalid");
    assert.match(body.error, /^Agent name must use letters from one script only/);
  }
  await assert.rejects(
    createAgent(server.id, `${CYRILLIC_O}wner${tag()}`, { runtime: "external", model: "external" }),
    /one script only/,
    "the service refuses it too",
  );
  const created = await editor.request("/api/agents", post({ name: `bot中文${tag()}`, external: true }));
  assert.equal(created.status, 200, "Latin with Han");

  const channel = await editor.request("/api/channels", post({ name: `${CYRILLIC_O}wner-${tag()}` }));
  assert.equal(channel.status, 200, "a channel name is not a handle");
});

test("an existing mixed-script agent keeps its handle and stays editable; a Cyrillic owner's assistant is created", async ({ seed, http }) => {
  const owner = await seed.human({ name: `владелец${cyrillicTag()}` });
  const server = await seed.server({ owner });
  // Written before the rule (an internal write; the routes would refuse it now).
  const legacyName = `${CYRILLIC_O}wner${tag()}`;
  const [legacy] = await getDb().insert(agents).values({ serverId: server.id, name: legacyName, displayName: "Legacy", runtime: "external", model: "external", creatorType: "user", creatorId: owner.id }).returning();
  const edited = await http.as(owner, server).request(`/api/agents/${legacy!.id}`, { ...post({ displayName: "Legacy renamed" }), method: "PATCH" });
  assert.equal(edited.status, 200, "an existing handle is not rechecked");
  assert.equal((await getDb().select({ name: agents.name }).from(agents).where(eq(agents.id, legacy!.id)))[0]!.name, legacyName);

  // createMyAssistant's create (assistantHandleCandidates): the Latin suffix Raft adds is not the owner's choice.
  const assistantHandle = assistantHandleCandidates(owner.name)[0]!;
  assert.equal(assistantHandle, `${owner.name}-assistant`);
  const assistant = await createAgent(server.id, assistantHandle, { runtime: "external", model: "external", kind: "personal_assistant", creatorType: "user", creatorId: owner.id });
  assert.equal(assistant.name, assistantHandle);
  await assert.rejects(
    createAgent(server.id, `${CYRILLIC_O}wner-assistant`, { runtime: "external", model: "external", kind: "personal_assistant" }),
    /one script only/,
    "the owner's part is still checked",
  );
});
