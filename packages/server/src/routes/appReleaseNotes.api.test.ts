import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { APP_RELEASE_NOTES_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { appReleaseNotes, featureFlagRules, featureFlags, oauthClientInstalls, oauthClientMaintainers, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { addMember, createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createOAuthClient, createOAuthClientShareLink } from "../services/oauthService";

// App release notes (#proj-apps:#111, docs/raft-app/release-notes.md): the
// state a note is written in (by the App's type), who reads which state from
// which Server (an internal note is never promoted by sharing the App),
// immutability, withdraw, the pending cap and hourly write limit, the flag, and
// who may write.
const test = createApiTest();

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

/** app_release_notes_v0 as Feature Flag Admin makes it: default off, on for `serverIds` by an allow rule. */
async function flagOn(serverIds: readonly string[]) {
  const db = getDb();
  await db.insert(featureFlags).values({ key: APP_RELEASE_NOTES_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "app-release-notes" })
    .onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: APP_RELEASE_NOTES_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [...serverIds] });
}

/**
 * A source Server (owner, admin, member; an owner agent of the Apps and a
 * member's agent) and another Server (owner, member, agent); a server_local
 * App and a third_party_global App on the source, the latter installed on the other.
 */
async function seed(options: { flag?: ("source" | "other")[] } = {}) {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser("rn-owner");
  const admin = await seedUser("rn-admin");
  const member = await seedUser("rn-member");
  const otherOwner = await seedUser("rn-other-owner");
  const otherMember = await seedUser("rn-other-member");
  const source = await createServer("Release Notes Source", `rn-src-${suffix}`, owner.id);
  const other = await createServer("Release Notes Other", `rn-oth-${suffix}`, otherOwner.id);
  await addMember(source.id, admin.id, "admin");
  await addMember(source.id, member.id, "member");
  await addMember(other.id, otherMember.id, "member");
  const flag = options.flag ?? ["source", "other"];
  if (flag.length > 0) await flagOn(flag.map((which) => (which === "source" ? source.id : other.id)));

  const { client: local } = await createOAuthClient({ serverId: source.id, createdByUserId: owner.id, clientId: `rn-local-${suffix}`, name: `Local ${suffix}` });
  const { client: global } = await createOAuthClient({ serverId: source.id, createdByUserId: owner.id, appType: "third_party_global", clientId: `rn-global-${suffix}`, name: `Global ${suffix}` });
  await getDb().insert(oauthClientInstalls).values({ serverId: other.id, clientId: global.id, installedByUserId: otherOwner.id, status: "active" });

  const ownerAgent = await createAgent(source.id, `RnOwner${suffix.slice(0, 4)}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: member.id });
  const memberAgent = await createAgent(source.id, `RnMember${suffix.slice(0, 4)}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: member.id });
  const otherAgent = await createAgent(other.id, `RnOther${suffix.slice(0, 4)}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: otherOwner.id });
  for (const client of [local, global]) {
    await getDb().insert(oauthClientMaintainers).values({ clientId: client.id, principalType: "agent", agentId: ownerAgent.id, role: "owner", assignedByType: "system" });
  }
  const key = async (agentId: string) => (await mintAgentCredential({ agentId, scopes: ["read", "send"], name: "release-notes-test", issuedVia: "computer", createdByUserId: null })).apiKey;
  return {
    suffix, owner, admin, member, otherOwner, otherMember, source, other, local, global,
    keys: { owner: await key(ownerAgent.id), member: await key(memberAgent.id), other: await key(otherAgent.id) },
  };
}
type World = Awaited<ReturnType<typeof seed>>;

const human = async (email: string, serverId: string) => ({ Authorization: `Bearer ${await tokenForHuman(email)}`, "X-Server-Id": serverId, "Content-Type": "application/json" });
const agentHeaders = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" });

type NoteBody = { id: string; title: string; body: string; state?: string };
type ListBody = { available: boolean; notes: NoteBody[]; hasMore: boolean; app: { clientKey: string } };
type Refusal = { code?: string; errorCode?: string; error: string };
const codeOf = (body: Refusal) => body.code ?? body.errorCode;

function api(baseUrl: string) {
  return {
    write: async (email: string, serverId: string, clientId: string, note: Record<string, unknown>) => fetch(`${baseUrl}/api/integrations/clients/${clientId}/release-notes`, {
      method: "POST", headers: await human(email, serverId), body: JSON.stringify(note),
    }),
    devList: async (email: string, serverId: string, clientId: string) => fetch(`${baseUrl}/api/integrations/clients/${clientId}/release-notes`, { headers: await human(email, serverId) }),
    withdraw: async (email: string, serverId: string, clientId: string, noteId: string, body: Record<string, unknown> = {}) => fetch(`${baseUrl}/api/integrations/clients/${clientId}/release-notes/${noteId}/withdraw`, {
      method: "POST", headers: await human(email, serverId), body: JSON.stringify(body),
    }),
    read: async (email: string, serverId: string, clientId: string) => fetch(`${baseUrl}/api/integrations/marketplace/${clientId}/release-notes`, { headers: await human(email, serverId) }),
    agentAdd: (apiKey: string, body: Record<string, unknown>) => fetch(`${baseUrl}/internal/agent-api/integrations/app/release-notes`, {
      method: "POST", headers: agentHeaders(apiKey), body: JSON.stringify(body),
    }),
    agentList: (apiKey: string, client: string) => fetch(`${baseUrl}/internal/agent-api/integrations/app/release-notes?client=${encodeURIComponent(client)}`, { headers: agentHeaders(apiKey) }),
    agentWithdraw: (apiKey: string, body: Record<string, unknown>) => fetch(`${baseUrl}/internal/agent-api/integrations/app/release-notes/withdraw`, {
      method: "POST", headers: agentHeaders(apiKey), body: JSON.stringify(body),
    }),
    agentRead: (apiKey: string, service: string) => fetch(`${baseUrl}/internal/agent-api/integrations/release-notes?service=${encodeURIComponent(service)}`, { headers: agentHeaders(apiKey) }),
  };
}

/** A written note: 201 from the web route, 200 from the agent API (as every agent write). */
async function created(res: Response): Promise<NoteBody & { state: string }> {
  assert.ok(res.status === 201 || res.status === 200, `${res.status} ${await res.clone().text()}`);
  return (await res.json() as { note: NoteBody & { state: string } }).note;
}

async function titles(res: Response): Promise<string[]> {
  assert.equal(res.status, 200, await res.clone().text());
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  return (await res.json() as ListBody).notes.map((note) => note.title);
}

/** What PR 2's App Admin decision will do: the note approved by a reviewer. */
async function approve(noteId: string, reviewerId: string) {
  await getDb().update(appReleaseNotes).set({ state: "approved", reviewedByType: "human", reviewedById: reviewerId, reviewedAt: new Date() })
    .where(eq(appReleaseNotes.id, noteId));
}

test("a server_local App's note is internal, read on its own Server only; another App's waits for review and is read everywhere once approved", async ({ app }) => {
  const w = await seed();
  const call = api(app.baseUrl);

  const internal = await created(await call.write(w.admin.email, w.source.id, w.local.id, { title: "  Faster sync  ", body: "Sync runs every minute.\r\n\r\n- Folders too   " }));
  assert.equal(internal.state, "internal");
  assert.equal(internal.title, "Faster sync");
  assert.equal(internal.body, "Sync runs every minute.\n\n- Folders too");
  const pending = await created(await call.write(w.owner.email, w.source.id, w.global.id, { title: "New search", body: "Search is faster." }));
  assert.equal(pending.state, "pending_review");

  // Source Server: internal yes; pending no (members and agents alike).
  assert.deepEqual(await titles(await call.read(w.member.email, w.source.id, w.local.id)), ["Faster sync"]);
  assert.deepEqual(await titles(await call.read(w.member.email, w.source.id, w.global.id)), []);
  assert.deepEqual(await titles(await call.agentRead(w.keys.member, w.local.clientId)), ["Faster sync"]);
  // The other Server never sees the server_local App; the global one has nothing approved yet.
  assert.equal((await call.read(w.otherMember.email, w.other.id, w.local.id)).status, 404);
  assert.deepEqual(await titles(await call.read(w.otherMember.email, w.other.id, w.global.id)), []);

  await approve(pending.id, w.owner.id);
  assert.deepEqual(await titles(await call.read(w.otherMember.email, w.other.id, w.global.id)), ["New search"]);
  assert.deepEqual(await titles(await call.agentRead(w.keys.other, w.global.clientId)), ["New search"]);
  assert.deepEqual(await titles(await call.read(w.member.email, w.source.id, w.global.id)), ["New search"]);

  // The developers' list has every note with its state.
  const dev = await call.devList(w.admin.email, w.source.id, w.global.id);
  assert.equal(dev.status, 200);
  assert.deepEqual((await dev.json() as ListBody).notes.map((note) => [note.title, note.state]), [["New search", "approved"]]);
});

test("sharing a server_local App does not promote its internal notes: another Server still can't read them, the source still can", async ({ app }) => {
  const w = await seed();
  const call = api(app.baseUrl);
  await created(await call.write(w.admin.email, w.source.id, w.local.id, { title: "Before sharing", body: "Internal to the source." }));

  const link = await createOAuthClientShareLink({ serverId: w.source.id, clientId: w.local.id, targetServerSlug: w.other.slug, createdByUserId: w.owner.id });
  assert.ok(link, "the App is shared (now third_party_global)");
  await getDb().insert(oauthClientInstalls).values({ serverId: w.other.id, clientId: w.local.id, installedByUserId: w.otherOwner.id, status: "active" });

  assert.deepEqual(await titles(await call.read(w.otherMember.email, w.other.id, w.local.id)), [], "the other Server sees the App, not its internal note");
  assert.deepEqual(await titles(await call.agentRead(w.keys.other, w.local.clientId)), []);
  assert.deepEqual(await titles(await call.read(w.member.email, w.source.id, w.local.id)), ["Before sharing"]);
  // A note written after sharing waits for review.
  assert.equal((await created(await call.write(w.admin.email, w.source.id, w.local.id, { title: "After sharing", body: "Reviewed first." }))).state, "pending_review");
});

test("a note never changes: no update route; withdraw hides it from every reader and keeps it in the developers' list", async ({ app }) => {
  const w = await seed();
  const call = api(app.baseUrl);
  const note = await created(await call.write(w.admin.email, w.source.id, w.local.id, { title: "To withdraw", body: "Soon gone." }));

  for (const method of ["PATCH", "PUT"]) {
    const res = await fetch(`${app.baseUrl}/api/integrations/clients/${w.local.id}/release-notes/${note.id}`, {
      method, headers: await human(w.admin.email, w.source.id), body: JSON.stringify({ title: "Changed", body: "Changed." }),
    });
    assert.equal(res.status, 404, `${method}: there is no update route`);
  }
  const [stored] = await getDb().select().from(appReleaseNotes).where(eq(appReleaseNotes.id, note.id));
  assert.equal(stored?.title, "To withdraw");

  // A member can't withdraw; the reason is one line.
  assert.equal((await call.withdraw(w.member.email, w.source.id, w.local.id, note.id)).status, 403);
  const badReason = await call.withdraw(w.admin.email, w.source.id, w.local.id, note.id, { reason: "two\nlines" });
  assert.equal(badReason.status, 400);
  assert.equal(codeOf(await badReason.json() as Refusal), "APP_RELEASE_NOTE_INVALID");

  const withdrawn = await call.withdraw(w.admin.email, w.source.id, w.local.id, note.id, { reason: "Wrong version" });
  assert.equal(withdrawn.status, 200, await withdrawn.clone().text());
  const body = await withdrawn.json() as { note: NoteBody & { withdrawReason: string; withdrawnAt: string }; alreadyWithdrawn: boolean };
  assert.equal(body.note.state, "withdrawn");
  assert.equal(body.note.withdrawReason, "Wrong version");
  assert.equal(body.alreadyWithdrawn, false);
  const again = await call.withdraw(w.admin.email, w.source.id, w.local.id, note.id);
  assert.equal((await again.json() as { alreadyWithdrawn: boolean }).alreadyWithdrawn, true, "a retry is safe");

  assert.deepEqual(await titles(await call.read(w.member.email, w.source.id, w.local.id)), []);
  assert.deepEqual(await titles(await call.agentRead(w.keys.member, w.local.clientId)), []);
  const dev = await call.devList(w.admin.email, w.source.id, w.local.id);
  assert.deepEqual((await dev.json() as ListBody).notes.map((n) => [n.title, n.state]), [["To withdraw", "withdrawn"]]);

  // The App's owner agent withdraws through the agent API, by client id.
  const second = await created(await call.write(w.admin.email, w.source.id, w.local.id, { title: "Second", body: "Also gone." }));
  const unknownNote = await call.agentWithdraw(w.keys.owner, { clientKey: w.local.clientId, noteId: randomUUID() });
  assert.equal(unknownNote.status, 404);
  assert.equal(codeOf(await unknownNote.json() as Refusal), "APP_RELEASE_NOTE_NOT_FOUND");
  const byAgent = await call.agentWithdraw(w.keys.owner, { clientKey: w.local.clientId, noteId: second.id });
  assert.equal(byAgent.status, 200, await byAgent.clone().text());
  const [row] = await getDb().select().from(appReleaseNotes).where(eq(appReleaseNotes.id, second.id));
  assert.deepEqual([row?.state, row?.withdrawnByType, row?.withdrawReason], ["withdrawn", "agent", null]);
});

test("at most 5 notes wait for review; an App writes at most 10 notes an hour", async ({ app }) => {
  const w = await seed();
  const call = api(app.baseUrl);
  for (let i = 1; i <= 5; i++) {
    await created(await call.agentAdd(w.keys.owner, { clientKey: w.global.clientId, title: `Pending ${i}`, body: "Waiting." }));
  }
  const sixth = await call.agentAdd(w.keys.owner, { clientKey: w.global.clientId, title: "Pending 6", body: "Waiting." });
  assert.equal(sixth.status, 409);
  assert.equal(codeOf(await sixth.json() as Refusal), "APP_RELEASE_NOTES_PENDING_LIMIT");

  // Nine notes already this hour (internal: no pending cap), the tenth goes, the eleventh is refused.
  await getDb().insert(appReleaseNotes).values(Array.from({ length: 9 }, (_, i) => ({
    clientId: w.local.id, title: `Earlier ${i}`, body: "Earlier.", state: "internal" as const, createdByType: "human" as const, createdById: w.admin.id,
  })));
  await created(await call.write(w.admin.email, w.source.id, w.local.id, { title: "Tenth", body: "Fits." }));
  const eleventh = await call.write(w.admin.email, w.source.id, w.local.id, { title: "Eleventh", body: "Too many." });
  assert.equal(eleventh.status, 429);
  assert.equal(codeOf(await eleventh.json() as Refusal), "APP_RELEASE_NOTES_RATE_LIMITED");
  assert.ok(Number(eleventh.headers.get("retry-after")) > 0);
  // Notes older than the hour don't count.
  await getDb().update(appReleaseNotes).set({ createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) }).where(eq(appReleaseNotes.clientId, w.local.id));
  await created(await call.write(w.admin.email, w.source.id, w.local.id, { title: "Next hour", body: "Fits again." }));
});

test("the limits on a note's content are refused with a sentence and nothing is written", async ({ app }) => {
  const w = await seed();
  const call = api(app.baseUrl);
  for (const bad of [
    { title: "", body: "Body." },
    { title: "x".repeat(41), body: "Body." },
    { title: "Two\nlines", body: "Body." },
    { title: "Title", body: "" },
    { title: "Title", body: "y".repeat(2001) },
    { title: "Title", body: "Bell \u0007 here" },
  ]) {
    const res = await call.write(w.admin.email, w.source.id, w.local.id, bad);
    assert.equal(res.status, 400, JSON.stringify(bad).slice(0, 60));
    assert.equal(codeOf(await res.json() as Refusal), "APP_RELEASE_NOTE_INVALID");
  }
  // 40 characters of an astral script is 40 code points (the CHECK counts them as Postgres does).
  await created(await call.write(w.admin.email, w.source.id, w.local.id, { title: "😀".repeat(40), body: "\tIndented line" }));
  assert.equal((await getDb().select().from(appReleaseNotes).where(eq(appReleaseNotes.clientId, w.local.id))).length, 1);
});

test("off on the App's Server: writes refuse APP_RELEASE_NOTES_UNAVAILABLE; off on the reader's Server: no notes, available false", async ({ app }) => {
  const w = await seed({ flag: ["other"] });
  const call = api(app.baseUrl);
  const off = await call.write(w.admin.email, w.source.id, w.global.id, { title: "Off", body: "Not written." });
  assert.equal(off.status, 403);
  assert.equal(codeOf(await off.json() as Refusal), "APP_RELEASE_NOTES_UNAVAILABLE");
  const agentOff = await call.agentAdd(w.keys.owner, { clientKey: w.global.clientId, title: "Off", body: "Not written." });
  assert.equal(codeOf(await agentOff.json() as Refusal), "APP_RELEASE_NOTES_UNAVAILABLE");
  const devList = await call.devList(w.admin.email, w.source.id, w.global.id);
  assert.deepEqual(await devList.json() as ListBody, { app: { clientId: w.global.id, clientKey: w.global.clientId, clientName: w.global.name }, available: false, notes: [], hasMore: false });

  // A note written while it was on (here: directly), then read where the flag is off.
  const [note] = await getDb().insert(appReleaseNotes).values({ clientId: w.global.id, title: "Approved", body: "Read where on.", state: "approved", createdByType: "human", createdById: w.owner.id, reviewedByType: "human", reviewedById: w.owner.id, reviewedAt: new Date() }).returning();
  assert.ok(note);
  const sourceRead = await call.read(w.member.email, w.source.id, w.global.id);
  assert.deepEqual(await sourceRead.json() as ListBody, { app: { clientId: w.global.id, clientKey: w.global.clientId, clientName: w.global.name }, available: false, notes: [], hasMore: false });
  assert.deepEqual(await titles(await call.read(w.otherMember.email, w.other.id, w.global.id)), ["Approved"], "on for the reader's Server");
  const withdrawOff = await call.withdraw(w.admin.email, w.source.id, w.global.id, note.id);
  assert.equal(codeOf(await withdrawOff.json() as Refusal), "APP_RELEASE_NOTES_UNAVAILABLE");
});

test("who may write: manageIntegrations on the App's own Server, or the App's owner agent or a server admin agent; nobody elsewhere", async ({ app }) => {
  const w: World = await seed();
  const call = api(app.baseUrl);

  const member = await call.write(w.member.email, w.source.id, w.local.id, { title: "Member", body: "No." });
  assert.equal(member.status, 403);
  assert.equal(codeOf(await member.json() as Refusal), "insufficient_role");
  assert.equal((await call.devList(w.member.email, w.source.id, w.local.id)).status, 403);

  // The other Server's owner, on their own Server, can't write for an App that isn't theirs.
  const elsewhere = await call.write(w.otherOwner.email, w.other.id, w.global.id, { title: "Elsewhere", body: "No." });
  assert.equal(elsewhere.status, 404);

  const memberAgent = await call.agentAdd(w.keys.member, { clientKey: w.local.clientId, title: "Agent", body: "No." });
  assert.equal(memberAgent.status, 403);
  assert.equal(codeOf(await memberAgent.json() as Refusal), "APP_MANAGE_AUTHORITY_REQUIRED");
  assert.equal((await call.agentList(w.keys.member, w.local.clientId)).status, 403);
  const otherAgent = await call.agentAdd(w.keys.other, { clientKey: w.global.clientId, title: "Agent", body: "No." });
  assert.equal(otherAgent.status, 404, "an App of another Server is not found");

  const byOwnerAgent = await call.agentAdd(w.keys.owner, { clientKey: w.local.clientId, title: "Owner agent", body: "Yes." });
  const note = await created(byOwnerAgent);
  assert.equal(note.state, "internal");
  const list = await call.agentList(w.keys.owner, w.local.clientId);
  assert.deepEqual((await list.json() as ListBody).notes.map((n) => [n.title, n.state]), [["Owner agent", "internal"]]);
  assert.equal((await getDb().select().from(appReleaseNotes).where(eq(appReleaseNotes.clientId, w.local.id))).length, 1, "refusals wrote nothing");

  // Readers: a guest-free member of a Server that can't see the App gets 404.
  const unknownService = await call.agentRead(w.keys.other, w.local.clientId);
  assert.equal(unknownService.status, 404);
});
