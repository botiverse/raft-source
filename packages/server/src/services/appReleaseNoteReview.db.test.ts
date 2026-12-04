// App Admin's review of App release notes (#proj-apps:#111 PR 2a; migration
// app_release_note_review, docs/raft-app/release-notes.md#review), against a
// real database: the gate on all three entries (a person who is a Botiverse
// owner or admin; never an agent, a Botiverse admin agent included), the
// state transitions and their refusals, the reason bounds, what other Servers
// read once a note is approved and once it is taken down, and the outbox row
// each decision writes, delivered to the note's writer (a person's Activity
// notice; an agent's inbox-only notice) once.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";
import {
  APP_RELEASE_NOTES_FEATURE_FLAG_KEY,
  RELEASE_NOTE_NOTICES_SYSTEM_APP,
  releaseNoteReviewAgentNoticeSchema,
} from "@botiverse/raft-shared";
import type { Database, DatabaseExecutor } from "../db/index";
import {
  agents,
  appReleaseNotes,
  integrationAuditEvents,
  marketplaceReviewOutbox,
  notificationOutbox,
  oauthClientInstalls,
  oauthClients,
  serverAgentMembers,
  serverMembers,
  servers,
  thirdPartyAgentEvents,
  users,
} from "../db/schema";
import type { FirstPartyApp } from "../platform/apps";
import { __setReleaseNoteReviewAppsForTests } from "./appReleaseNoteReviewNotices";
import { dbTest as test } from "../test/integration/dbTest";
import type { createSeed } from "../test/integration/seed";
import { recordAgentCliInboxItems } from "./agentCliInboxItems";
import { INBOX_ITEMS_LAUNCH_AT_ENV } from "./agentInboxItems";
import { createAgent } from "./agentService";
import { listAppReleaseNotesForDevelopers, listVisibleAppReleaseNotes } from "./appReleaseNotesService";
import { AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, createFeatureFlag } from "./featureFlagService";
import { __resetInboxItemsLaunchWarningsForTests } from "./inboxItemsLaunch";
import { drainMarketplaceReviewOutboxApp, type MarketplaceReviewSideEffectSinks } from "./marketplaceReviewOutbox";
import { createOAuthClient } from "./oauthService";
import { vi } from "vitest";

type Seed = ReturnType<typeof createSeed>;
const BOTIVERSE_SERVER_ID = "95f993fa-2a68-4797-b8ae-7beb7d984ada";

beforeEach(() => {
  __resetInboxItemsLaunchWarningsForTests();
  vi.stubEnv(INBOX_ITEMS_LAUNCH_AT_ENV, "2026-01-01T00:00:00.000Z");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * Botiverse with an admin and a member (people), and an admin agent; a
 * developer's home Server with a shared App (third_party_global) installed on
 * another Server; release notes on (and inbox items) everywhere.
 */
async function world(seed: Seed, db: Database, options: { flag?: boolean } = {}) {
  if (options.flag !== false) await createFeatureFlag({ key: APP_RELEASE_NOTES_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  await createFeatureFlag({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const botiverseOwner = await seed.human();
  await db.insert(servers).values({ id: BOTIVERSE_SERVER_ID, name: "Botiverse", slug: `botiverse-${randomUUID().slice(0, 8)}`, ownerId: botiverseOwner.id }).onConflictDoNothing();
  await db.insert(serverMembers).values({ serverId: BOTIVERSE_SERVER_ID, userId: botiverseOwner.id, role: "owner" }).onConflictDoNothing();
  const reviewer = await seed.human();
  const botiverseMember = await seed.human();
  const outsider = await seed.human();
  await db.insert(serverMembers).values([
    { serverId: BOTIVERSE_SERVER_ID, userId: reviewer.id, role: "admin" },
    { serverId: BOTIVERSE_SERVER_ID, userId: botiverseMember.id, role: "member" },
  ]);
  const adminAgent = await createAgent(BOTIVERSE_SERVER_ID, `rn-admin-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: reviewer.id });
  await db.insert(serverAgentMembers).values({ serverId: BOTIVERSE_SERVER_ID, agentId: adminAgent.id, role: "admin" }).onConflictDoUpdate({
    target: [serverAgentMembers.serverId, serverAgentMembers.agentId], set: { role: "admin" },
  });

  const developer = await seed.human();
  const home = await seed.server({ owner: developer });
  const otherOwner = await seed.human();
  const other = await seed.server({ owner: otherOwner });
  const suffix = randomUUID().slice(0, 8);
  const { client } = await createOAuthClient({
    serverId: home.id, createdByUserId: developer.id, appType: "third_party_global", clientId: `rn-review-${suffix}`, name: `Vault ${suffix}`,
  });
  await db.insert(oauthClientInstalls).values({ serverId: other.id, clientId: client.id, installedByUserId: otherOwner.id, status: "active" });
  const developerAgent = await createAgent(home.id, `rn-dev-agent-${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: developer.id });
  await recordAgentCliInboxItems(developerAgent.id, null, true);
  return { botiverseOwner, reviewer, botiverseMember, outsider, adminAgent, developer, developerAgent, home, other, client };
}
type World = Awaited<ReturnType<typeof world>>;

/** A note waiting for review, written by the developer (or its agent), `ageMs` ago. */
async function pendingNote(db: Database, w: World, input: { title?: string; by?: "human" | "agent"; ageMs?: number } = {}) {
  const [note] = await db.insert(appReleaseNotes).values({
    clientId: w.client.id,
    title: input.title ?? "Faster sync",
    body: "Sync now runs every minute.",
    state: "pending_review",
    createdByType: input.by ?? "human",
    createdById: input.by === "agent" ? w.developerAgent.id : w.developer.id,
    createdAt: new Date(Date.now() - (input.ageMs ?? 0)),
  }).returning();
  return note!;
}

async function result<T = Record<string, unknown>>(db: DatabaseExecutor, query: ReturnType<typeof sql>): Promise<T> {
  const { rows } = await db.execute<{ result: T }>(query);
  return rows[0]!.result;
}
const list = (db: DatabaseExecutor, limit: number | null, actorType: string, actorId: string, state: string | null = null) =>
  result<{ notes: Array<Record<string, unknown>>; hasMore: boolean }>(db, sql`SELECT public.app_admin_list_release_note_reviews(${state}::text, ${limit}::integer, ${actorType}::text, ${actorId}::uuid) AS result`);
const decide = (db: DatabaseExecutor, noteId: string, decision: string, reason: string | null, actorType: string, actorId: string) =>
  result(db, sql`SELECT public.app_admin_decide_release_note_review(${noteId}::uuid, ${decision}::text, ${reason}::text, ${actorType}::text, ${actorId}::uuid) AS result`);
const takeDown = (db: DatabaseExecutor, noteId: string, reason: string | null, actorType: string, actorId: string) =>
  result(db, sql`SELECT public.app_admin_take_down_release_note(${noteId}::uuid, ${reason}::text, ${actorType}::text, ${actorId}::uuid) AS result`);

/** The SQLSTATE (and DETAIL) a call is refused with. */
async function refusal(run: Promise<unknown>): Promise<{ code: string; detail?: unknown }> {
  try {
    await run;
  } catch (error) {
    const cause = (error as { cause?: { code?: string; detail?: string } }).cause ?? (error as { code?: string; detail?: string });
    // The review class's DETAIL is JSON; a CHECK's is Postgres's own text.
    const detail = cause.detail && String(cause.code).startsWith("RVW") ? JSON.parse(cause.detail) as unknown : cause.detail;
    return { code: String(cause.code), ...(detail ? { detail } : {}) };
  }
  assert.fail("expected the call to be refused");
}
const code = async (run: Promise<unknown>) => (await refusal(run)).code;

const noteRow = async (db: Database, id: string) => (await db.select().from(appReleaseNotes).where(eq(appReleaseNotes.id, id)))[0]!;
const outboxOf = (db: Database, clientId: string) =>
  db.select().from(marketplaceReviewOutbox).where(eq(marketplaceReviewOutbox.clientId, clientId)).orderBy(asc(marketplaceReviewOutbox.seq));
const visibleTitles = async (serverId: string, clientId: string) =>
  (await listVisibleAppReleaseNotes({ readerServerId: serverId, clientId }))?.notes.map((note) => note.title) ?? null;

const noSinks: MarketplaceReviewSideEffectSinks = {
  async appBotRemoved() { throw new Error("not expected"); },
  permissionUpdatesChanged() { throw new Error("not expected"); },
};

test("every entry refuses an agent (a Botiverse admin agent too), a Botiverse member and an outsider with RVW07, changing nothing; a Botiverse owner or admin may", async ({ db, seed }) => {
  const w = await world(seed, db);
  const note = await pendingNote(db, w);
  const refused: Array<[string, string]> = [["agent", w.adminAgent.id], ["human", w.botiverseMember.id], ["human", w.outsider.id], ["agent", w.developerAgent.id]];
  for (const [type, id] of refused) {
    assert.equal(await code(list(db, null, type, id)), "RVW07", `list ${type}`);
    // The gate goes before the state is read: a bad state still answers RVW07.
    assert.equal(await code(list(db, null, type, id, "rejected")), "RVW07", `list ${type}, bad state`);
    assert.equal(await code(decide(db, note.id, "approve", null, type, id)), "RVW07", `decide ${type}`);
    assert.equal(await code(takeDown(db, note.id, "Misleading", type, id)), "RVW07", `take down ${type}`);
  }
  // The gate goes first: a refused caller learns nothing about the note, even one that does not exist.
  assert.equal(await code(decide(db, randomUUID(), "approve", null, "human", w.outsider.id)), "RVW07");
  assert.equal(await code(decide(db, note.id, "approve", null, "robot", w.reviewer.id)), "RVW01");
  assert.equal((await noteRow(db, note.id)).state, "pending_review");
  assert.deepEqual(await outboxOf(db, w.client.id), []);

  // A Botiverse admin and the Botiverse owner may.
  assert.equal((await list(db, null, "human", w.reviewer.id)).notes.length, 1);
  assert.equal((await list(db, null, "human", w.botiverseOwner.id)).notes.length, 1);
  assert.equal((await decide(db, note.id, "approve", null, "human", w.botiverseOwner.id)).state, "approved");
});

test("the list: waiting notes only, oldest first, bounded, with the App and the writer", async ({ db, seed }) => {
  const w = await world(seed, db);
  const newest = await pendingNote(db, w, { title: "Newest", ageMs: 1_000 });
  const oldest = await pendingNote(db, w, { title: "Oldest", ageMs: 3_000, by: "agent" });
  const middle = await pendingNote(db, w, { title: "Middle", ageMs: 2_000 });
  await db.insert(appReleaseNotes).values({ clientId: w.client.id, title: "Internal", body: "x", state: "internal", createdByType: "human", createdById: w.developer.id });

  const first = await list(db, 2, "human", w.reviewer.id);
  assert.deepEqual(first.notes.map((note) => note.noteId), [oldest.id, middle.id]);
  assert.equal(first.hasMore, true);
  const all = await list(db, null, "human", w.reviewer.id);
  assert.deepEqual(all.notes.map((note) => note.title), ["Oldest", "Middle", "Newest"]);
  assert.equal(all.hasMore, false);
  const [agentNote] = all.notes;
  assert.deepEqual(
    [agentNote!.clientId, agentNote!.clientKey, agentNote!.appName, agentNote!.appType, agentNote!.homeServerId, agentNote!.body, agentNote!.createdByType, agentNote!.createdById, agentNote!.createdByName],
    [w.client.id, w.client.clientId, w.client.name, "third_party_global", w.home.id, "Sync now runs every minute.", "agent", w.developerAgent.id, w.developerAgent.displayName ?? w.developerAgent.name],
  );
  assert.equal(all.notes[2]!.noteId, newest.id);
  for (const limit of [0, 201, -1]) assert.equal(await code(list(db, limit, "human", w.reviewer.id)), "RVW01", String(limit));
  assert.deepEqual(all.notes.map((note) => [note.state, note.reviewedAt, note.reviewedById, note.reviewedByName]), [
    ["pending_review", null, null, null], ["pending_review", null, null, null], ["pending_review", null, null, null],
  ]);
  assert.deepEqual((await list(db, null, "human", w.reviewer.id, "pending_review")).notes.map((note) => note.title), ["Oldest", "Middle", "Newest"]);
  for (const state of ["rejected", "withdrawn", "internal", "", "APPROVED"]) {
    assert.equal(await code(list(db, null, "human", w.reviewer.id, state)), "RVW01", state);
  }
});

test("the approved list: notes approved now only, newest reviewed first, with the reviewer; never waiting, rejected, withdrawn or taken down", async ({ db, seed }) => {
  const w = await world(seed, db);
  const first = await pendingNote(db, w, { title: "First approved" });
  const second = await pendingNote(db, w, { title: "Second approved" });
  const takenDown = await pendingNote(db, w, { title: "Taken down" });
  const withdrawn = await pendingNote(db, w, { title: "Withdrawn" });
  const rejected = await pendingNote(db, w, { title: "Rejected" });
  await pendingNote(db, w, { title: "Waiting" });
  await decide(db, first.id, "approve", null, "human", w.reviewer.id);
  await decide(db, takenDown.id, "approve", null, "human", w.reviewer.id);
  await decide(db, withdrawn.id, "approve", null, "human", w.reviewer.id);
  await decide(db, second.id, "approve", null, "human", w.botiverseOwner.id);
  await decide(db, rejected.id, "reject", "No.", "human", w.reviewer.id);
  await takeDown(db, takenDown.id, "Misleading.", "human", w.reviewer.id);
  await db.update(appReleaseNotes).set({ state: "withdrawn", withdrawnAt: new Date(), withdrawnByType: "human", withdrawnById: w.developer.id }).where(eq(appReleaseNotes.id, withdrawn.id));
  // Reviewed at distinct times, the second one last.
  await db.update(appReleaseNotes).set({ reviewedAt: new Date(Date.now() - 60_000) }).where(eq(appReleaseNotes.id, first.id));

  const approved = await list(db, null, "human", w.reviewer.id, "approved");
  assert.deepEqual(approved.notes.map((note) => note.title), ["Second approved", "First approved"]);
  assert.equal(approved.hasMore, false);
  const [newest] = approved.notes;
  assert.deepEqual(
    [newest!.noteId, newest!.state, newest!.body, newest!.reviewedByType, newest!.reviewedById, newest!.reviewedByName, typeof newest!.reviewedAt, newest!.clientKey],
    [second.id, "approved", "Sync now runs every minute.", "human", w.botiverseOwner.id, w.botiverseOwner.displayName ?? w.botiverseOwner.name, "string", w.client.clientId],
  );
  const one = await list(db, 1, "human", w.reviewer.id, "approved");
  assert.deepEqual([one.notes.map((note) => note.title), one.hasMore], [["Second approved"], true]);
  // The waiting list is unchanged by it.
  assert.deepEqual((await list(db, null, "human", w.reviewer.id)).notes.map((note) => note.title), ["Waiting"]);
});

test("approve and reject decide a waiting note once, each with its audit event and outbox row; a note not waiting is RVW04 with its state", async ({ db, seed }) => {
  const w = await world(seed, db);
  const approved = await pendingNote(db, w, { title: "Approve me" });
  const rejected = await pendingNote(db, w, { title: "Reject me" });

  const yes = await decide(db, approved.id, "approve", null, "human", w.reviewer.id);
  assert.deepEqual([yes.noteId, yes.clientId, yes.state, yes.rejectReason], [approved.id, w.client.id, "approved", null]);
  const afterYes = await noteRow(db, approved.id);
  assert.deepEqual([afterYes.state, afterYes.reviewedByType, afterYes.reviewedById, afterYes.reviewedAt !== null, afterYes.rejectReason], ["approved", "human", w.reviewer.id, true, null]);

  const no = await decide(db, rejected.id, "reject", "  Says nothing about the update.  ", "human", w.reviewer.id);
  assert.deepEqual([no.state, no.rejectReason], ["rejected", "Says nothing about the update."]);
  const afterNo = await noteRow(db, rejected.id);
  assert.deepEqual([afterNo.state, afterNo.rejectReason, afterNo.reviewedById], ["rejected", "Says nothing about the update.", w.reviewer.id]);

  // Not waiting any more: nothing changes, and the state says why.
  assert.deepEqual(await refusal(decide(db, approved.id, "approve", null, "human", w.reviewer.id)), { code: "RVW04", detail: { state: "approved" } });
  assert.deepEqual(await refusal(decide(db, rejected.id, "approve", null, "human", w.reviewer.id)), { code: "RVW04", detail: { state: "rejected" } });
  const internal = (await db.insert(appReleaseNotes).values({ clientId: w.client.id, title: "Internal", body: "x", state: "internal", createdByType: "human", createdById: w.developer.id }).returning())[0]!;
  assert.deepEqual(await refusal(decide(db, internal.id, "approve", null, "human", w.reviewer.id)), { code: "RVW04", detail: { state: "internal" } });
  assert.equal(await code(decide(db, randomUUID(), "approve", null, "human", w.reviewer.id)), "RVW02");

  const outbox = await outboxOf(db, w.client.id);
  assert.deepEqual(outbox.map((row) => [row.kind, row.serverId, row.releaseNoteId, row.cause, row.deliveredAt]), [
    ["release_note_decided", w.home.id, approved.id, "app.release_note_approved", null],
    ["release_note_decided", w.home.id, rejected.id, "app.release_note_rejected", null],
  ]);
  const audit = await db.select().from(integrationAuditEvents).where(eq(integrationAuditEvents.clientId, w.client.id)).orderBy(asc(integrationAuditEvents.createdAt));
  const decisions = audit.filter((event) => event.eventType.startsWith("app.release_note_"));
  assert.deepEqual(decisions.map((event) => [event.eventType, event.serverId, event.actorType, event.actorId, event.metadata]), [
    ["app.release_note_approved", w.home.id, "human", w.reviewer.id, { clientKey: w.client.clientId, noteId: approved.id }],
    ["app.release_note_rejected", w.home.id, "human", w.reviewer.id, { clientKey: w.client.clientId, noteId: rejected.id, reason: "Says nothing about the update." }],
  ]);
});

test("a reject reason is required, one line of 1 to 500 characters; an approval takes none; the decision must be approve or reject", async ({ db, seed }) => {
  const w = await world(seed, db);
  const note = await pendingNote(db, w);
  for (const reason of [null, "", "   ", "x".repeat(501), "two\nlines", "tab\there"]) {
    assert.equal(await code(decide(db, note.id, "reject", reason, "human", w.reviewer.id)), "RVW01", JSON.stringify(reason));
  }
  assert.equal(await code(decide(db, note.id, "approve", "Looks fine", "human", w.reviewer.id)), "RVW01");
  assert.equal(await code(decide(db, note.id, "publish", null, "human", w.reviewer.id)), "RVW01");
  assert.equal((await noteRow(db, note.id)).state, "pending_review");
  const longest = "y".repeat(500);
  assert.equal((await decide(db, note.id, "reject", longest, "human", w.reviewer.id)).rejectReason, longest);
});

test("take down: only an approved note, with a reason; it is withdrawn by the reviewer and no other Server reads it any more", async ({ db, seed }) => {
  const w = await world(seed, db);
  const note = await pendingNote(db, w, { title: "Faster sync" });
  // Waiting: other Servers don't read it, and it can't be taken down yet.
  assert.deepEqual(await visibleTitles(w.other.id, w.client.id), []);
  assert.deepEqual(await refusal(takeDown(db, note.id, "Misleading", "human", w.reviewer.id)), { code: "RVW04", detail: { state: "pending_review" } });

  await decide(db, note.id, "approve", null, "human", w.reviewer.id);
  // Approved: read on the other Server and on the App's own.
  assert.deepEqual(await visibleTitles(w.other.id, w.client.id), ["Faster sync"]);
  assert.deepEqual(await visibleTitles(w.home.id, w.client.id), ["Faster sync"]);

  for (const reason of [null, " ", "z".repeat(501), "a\nb"]) {
    assert.equal(await code(takeDown(db, note.id, reason, "human", w.reviewer.id)), "RVW01", JSON.stringify(reason));
  }
  const down = await takeDown(db, note.id, " It promises a feature that isn't there. ", "human", w.botiverseOwner.id);
  assert.deepEqual([down.state, down.withdrawReason], ["withdrawn", "It promises a feature that isn't there."]);
  const after = await noteRow(db, note.id);
  assert.deepEqual(
    [after.state, after.withdrawnAt !== null, after.withdrawnByType, after.withdrawnById, after.withdrawReason, after.reviewedById],
    ["withdrawn", true, "human", w.botiverseOwner.id, "It promises a feature that isn't there.", w.reviewer.id],
  );
  assert.deepEqual(await visibleTitles(w.other.id, w.client.id), []);
  assert.deepEqual(await visibleTitles(w.home.id, w.client.id), []);
  // Its developers still list it, with Raft's reason.
  const developers = await listAppReleaseNotesForDevelopers({ sourceServerId: w.home.id, app: { by: "id", id: w.client.id }, actor: { type: "human", id: w.developer.id } });
  assert.deepEqual(developers.notes.map((row) => [row.title, row.state, row.withdrawReason]), [["Faster sync", "withdrawn", "It promises a feature that isn't there."]]);

  assert.deepEqual(await refusal(takeDown(db, note.id, "Again", "human", w.reviewer.id)), { code: "RVW04", detail: { state: "withdrawn" } });
  const rejected = await pendingNote(db, w);
  await decide(db, rejected.id, "reject", "No", "human", w.reviewer.id);
  assert.deepEqual(await refusal(takeDown(db, rejected.id, "No", "human", w.reviewer.id)), { code: "RVW04", detail: { state: "rejected" } });
  assert.deepEqual((await outboxOf(db, w.client.id)).map((row) => row.cause), ["app.release_note_approved", "app.release_note_taken_down", "app.release_note_rejected"]);
});

test("the outbox tells a person who wrote the note once per decision, in Activity, naming the App, the title and the reason", async ({ db, seed }) => {
  const w = await world(seed, db);
  const approved = await pendingNote(db, w, { title: "Faster sync" });
  const rejected = await pendingNote(db, w, { title: "Dark mode" });
  await decide(db, approved.id, "approve", null, "human", w.reviewer.id);
  // The approval is delivered while it still stands; then a rejection and a take-down.
  assert.equal((await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks })).delivered, 1);
  await decide(db, rejected.id, "reject", "Describe what changed.", "human", w.reviewer.id);
  await takeDown(db, approved.id, "Misleading.", "human", w.reviewer.id);

  assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks }), { clientId: w.client.id, delivered: 2, failed: 0, busy: false });
  const notices = async () => db.select().from(notificationOutbox)
    .where(and(eq(notificationOutbox.receiverId, w.developer.id), sql`${notificationOutbox.eventKey} LIKE 'app_release_note_review:%'`))
    .orderBy(asc(notificationOutbox.eventKey));
  const told = await notices();
  const byKey = new Map(told.map((row) => [row.eventKey, row]));
  assert.equal(told.length, 3);
  const payload = (key: string) => byKey.get(key)!.payload as { title: string; body: string; route: unknown; event: string };
  assert.deepEqual(payload(`app_release_note_review:${approved.id}:approved`), {
    ...payload(`app_release_note_review:${approved.id}:approved`),
    title: "Release note approved: Faster sync",
    body: `Raft approved this release note of ${w.client.name}. Every Server that can see the App shows it now.`,
    event: "system_notice",
    route: { type: "app", serverId: w.home.id, appId: w.client.id },
  });
  assert.equal(payload(`app_release_note_review:${rejected.id}:rejected`).body, `Raft rejected this release note of ${w.client.name}. To publish a corrected one, write a new note. Reason: Describe what changed.`);
  assert.equal(payload(`app_release_note_review:${approved.id}:taken_down`).title, "Release note taken down: Faster sync");
  assert.match(payload(`app_release_note_review:${approved.id}:taken_down`).body, /No other Server shows it any more\. Reason: Misleading\.$/);
  for (const row of told) assert.deepEqual([row.serverId, row.category], [w.home.id, "system_notice"]);

  // The rows going again (a crash before the commit) tell nothing twice.
  await db.update(marketplaceReviewOutbox).set({ deliveredAt: null }).where(eq(marketplaceReviewOutbox.clientId, w.client.id));
  assert.equal((await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks })).delivered, 3);
  assert.equal((await notices()).length, 3);
});

test("the outbox tells an agent that wrote the note in its inbox, never waking it; a later decision on the note replaces the unread one", async ({ db, seed }) => {
  const w = await world(seed, db);
  const note = await pendingNote(db, w, { title: "Faster sync", by: "agent" });
  await decide(db, note.id, "approve", null, "human", w.reviewer.id);
  assert.equal((await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks })).delivered, 1);
  const events = () => db.select().from(thirdPartyAgentEvents)
    .where(and(eq(thirdPartyAgentEvents.agentId, w.developerAgent.id), eq(thirdPartyAgentEvents.systemApp, RELEASE_NOTE_NOTICES_SYSTEM_APP)))
    .orderBy(asc(thirdPartyAgentEvents.createdAt));
  const [first] = await events();
  assert.ok(first, "queued");
  assert.deepEqual([first.delivery, first.wakeCoalescedAt !== null, first.status, first.objectRef], ["inbox", true, "queued", `release-note/${note.id}`]);
  assert.match(first.summary, new RegExp(`^${w.client.name}: Raft approved your release note "Faster sync" at \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}Z\\. Every Server that can see the App shows it now\\.$`));
  const event = (first.payload as { app_event: Record<string, unknown> }).app_event;
  assert.deepEqual([event.app, event.kind, event.decision], ["release-note-notices", "release_note_review", "approved"]);
  assert.equal(releaseNoteReviewAgentNoticeSchema.safeParse(event).success, true);

  await takeDown(db, note.id, "Misleading.", "human", w.reviewer.id);
  assert.equal((await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks })).delivered, 1);
  const after = await events();
  assert.deepEqual(after.map((row) => [row.status, (row.payload as { app_event: { decision: string } }).app_event.decision]), [["expired", "approved"], ["queued", "taken_down"]]);
  assert.match(after[1]!.summary, /took down your release note "Faster sync" at .*\. No other Server shows it any more\. Reason: Misleading\.$/);
  // Nothing went to a person.
  assert.equal((await db.select().from(notificationOutbox).where(sql`${notificationOutbox.eventKey} LIKE ${`app_release_note_review:${note.id}:%`}`)).length, 0);
});

test("a decision whose note went with its App is delivered, telling no one", async ({ db, seed }) => {
  const w = await world(seed, db);
  const note = await pendingNote(db, w);
  await decide(db, note.id, "approve", null, "human", w.reviewer.id);
  await db.delete(oauthClients).where(eq(oauthClients.id, w.client.id));
  assert.equal((await db.select().from(appReleaseNotes).where(eq(appReleaseNotes.id, note.id))).length, 0, "the note went with its App");
  assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks }), { clientId: w.client.id, delivered: 1, failed: 0, busy: false });
  assert.deepEqual(await reviewNotices(db, note.id), []);
});

/** Every notice of a note's decisions: people's Activity rows and agents' inbox events. */
async function reviewNotices(db: Database, noteId: string): Promise<string[]> {
  const people = await db.select({ key: notificationOutbox.eventKey }).from(notificationOutbox)
    .where(sql`${notificationOutbox.eventKey} LIKE ${`app_release_note_review:${noteId}:%`}`);
  const agentEvents = await db.select({ ref: thirdPartyAgentEvents.objectRef }).from(thirdPartyAgentEvents)
    .where(and(eq(thirdPartyAgentEvents.systemApp, RELEASE_NOTE_NOTICES_SYSTEM_APP), eq(thirdPartyAgentEvents.objectRef, `release-note/${noteId}`)));
  return [...people.map((row) => `person ${row.key}`), ...agentEvents.map((row) => `agent ${row.ref}`)];
}

test("an approval delivered after the note was taken down or withdrawn tells nothing; the take-down still does", async ({ db, seed }) => {
  const w = await world(seed, db);
  const takenDown = await pendingNote(db, w, { title: "Taken down" });
  const withdrawn = await pendingNote(db, w, { title: "Withdrawn", by: "agent" });
  await decide(db, takenDown.id, "approve", null, "human", w.reviewer.id);
  await decide(db, withdrawn.id, "approve", null, "human", w.reviewer.id);
  await takeDown(db, takenDown.id, "Misleading.", "human", w.reviewer.id);
  // The developers withdraw the other one themselves before the worker runs.
  await db.update(appReleaseNotes).set({ state: "withdrawn", withdrawnAt: new Date(), withdrawnByType: "agent", withdrawnById: w.developerAgent.id }).where(eq(appReleaseNotes.id, withdrawn.id));
  assert.equal((await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks })).delivered, 3);
  assert.deepEqual(await reviewNotices(db, takenDown.id), [`person app_release_note_review:${takenDown.id}:taken_down`]);
  assert.deepEqual(await reviewNotices(db, withdrawn.id), []);
});

test("with app_release_notes_v0 off for the home Server, neither a person nor an agent is told", async ({ db, seed }) => {
  const w = await world(seed, db, { flag: false });
  const byPerson = await pendingNote(db, w);
  const byAgent = await pendingNote(db, w, { by: "agent" });
  await decide(db, byPerson.id, "approve", null, "human", w.reviewer.id);
  await decide(db, byAgent.id, "reject", "No.", "human", w.reviewer.id);
  assert.equal((await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks })).delivered, 2);
  assert.deepEqual([...await reviewNotices(db, byPerson.id), ...await reviewNotices(db, byAgent.id)], []);
});

test("a writer who left the home Server, a retired one and a deleted agent are told nothing", async ({ db, seed }) => {
  const w = await world(seed, db);
  const left = await pendingNote(db, w);
  const byAgent = await pendingNote(db, w, { by: "agent" });
  await decide(db, left.id, "approve", null, "human", w.reviewer.id);
  await decide(db, byAgent.id, "approve", null, "human", w.reviewer.id);
  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, w.home.id), eq(serverMembers.userId, w.developer.id)));
  await db.update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, w.developerAgent.id));
  assert.equal((await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks })).delivered, 2);
  assert.deepEqual([...await reviewNotices(db, left.id), ...await reviewNotices(db, byAgent.id)], []);

  // Back on the Server, but retired.
  await db.insert(serverMembers).values({ serverId: w.home.id, userId: w.developer.id, role: "owner" });
  await db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, w.developer.id));
  const retired = await pendingNote(db, w);
  await decide(db, retired.id, "approve", null, "human", w.reviewer.id);
  assert.equal((await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks })).delivered, 1);
  assert.deepEqual(await reviewNotices(db, retired.id), []);
});

/** A first-party app that hears of decisions, its notice failing (with SQL) the first `failures` times it is asked. */
function flakyApp(w: World, failures: number) {
  const calls = { failed: 0, succeeded: 0 };
  const app: FirstPartyApp = {
    id: "flaky-notices",
    flag: APP_RELEASE_NOTES_FEATURE_FLAG_KEY,
    objectKinds: [],
    systemApp: "system.flaky-notices",
    releaseNoteReviews: {
      async decided(_decision, { executor }) {
        // Written first: a failing pass must leave none of it.
        await executor.insert(notificationOutbox).values({
          receiverType: "user", receiverId: w.developer.id, serverId: w.home.id, kind: null, unreadEligible: true,
          personalMention: false, eventKey: `flaky-notice:${calls.failed}`, category: "system_notice", activityAt: new Date(),
        });
        if (calls.failed < failures) {
          calls.failed += 1;
          await executor.execute(sql`SELECT 1 / 0`);
        }
        calls.succeeded += 1;
      },
    },
  };
  return { app, calls };
}

const flakyNotices = (db: Database) => db.select().from(notificationOutbox).where(sql`${notificationOutbox.eventKey} LIKE 'flaky-notice:%'`);

test("a failing notice fails its row twice, then goes once on the third pass", async ({ db, seed }) => {
  const w = await world(seed, db);
  const note = await pendingNote(db, w, { by: "agent" });
  await decide(db, note.id, "approve", null, "human", w.reviewer.id);
  const { app, calls } = flakyApp(w, 2);
  const restore = __setReleaseNoteReviewAppsForTests([app]);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const attempt of [1, 2]) {
      assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks }), { clientId: w.client.id, delivered: 0, failed: 1, busy: false }, `pass ${attempt}`);
      const [row] = await outboxOf(db, w.client.id);
      assert.deepEqual([row!.deliveredAt, row!.attempts, row!.lastError?.startsWith("Failed query: SELECT 1 / 0")], [null, attempt, true]);
      assert.deepEqual(await flakyNotices(db), [], "a failed pass writes nothing");
    }
    assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks: noSinks }), { clientId: w.client.id, delivered: 1, failed: 0, busy: false });
    assert.equal((await flakyNotices(db)).length, 1, "exactly one notice");
    assert.deepEqual(calls, { failed: 2, succeeded: 1 });
    assert.equal(errors.mock.calls.filter(([message]) => String(message).startsWith("[ReleaseNoteReview]")).length, 0, "nothing dropped, nothing logged");
  } finally {
    errors.mockRestore();
    restore();
  }
  const [row] = await outboxOf(db, w.client.id);
  assert.deepEqual([row!.deliveredAt !== null, row!.attempts, row!.lastError], [true, 3, null]);
});

test("a notice that fails three times is logged and dropped: the row and the App's later rows are delivered", async ({ db, seed }) => {
  const w = await world(seed, db);
  const note = await pendingNote(db, w, { by: "agent" });
  await decide(db, note.id, "approve", null, "human", w.reviewer.id);
  // A later row of the same App, of another kind: it waits behind the failing one.
  await db.insert(marketplaceReviewOutbox).values({ clientId: w.client.id, kind: "permission_updates_changed", serverId: w.home.id, cause: "fixture" });
  const { app } = flakyApp(w, Number.POSITIVE_INFINITY);
  const restore = __setReleaseNoteReviewAppsForTests([app]);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const pinged: string[] = [];
  const sinks: MarketplaceReviewSideEffectSinks = { ...noSinks, permissionUpdatesChanged: (serverId) => { pinged.push(serverId); } };
  try {
    for (const attempt of [1, 2]) {
      assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks }), { clientId: w.client.id, delivered: 0, failed: 1, busy: false }, `pass ${attempt}`);
    }
    assert.deepEqual(pinged, [], "the later row waits");
    assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: w.client.id, sinks }), { clientId: w.client.id, delivered: 2, failed: 0, busy: false });
    assert.deepEqual(pinged, [w.home.id]);
    const failures = errors.mock.calls.filter(([message]) => String(message).startsWith("[ReleaseNoteReview]"));
    assert.equal(failures.length, 1);
    assert.deepEqual(
      [(failures[0]![1] as { event: string }).event, (failures[0]![1] as { step: string }).step, (failures[0]![1] as { attempts: number }).attempts],
      ["release_note_review.notice_failed", "flaky-notices", 3],
    );
  } finally {
    errors.mockRestore();
    restore();
  }
  assert.deepEqual(await flakyNotices(db), [], "the dropped notice wrote nothing");
  const rows = await outboxOf(db, w.client.id);
  assert.deepEqual(rows.map((row) => [row.kind, row.deliveredAt !== null, row.attempts, row.lastError]), [
    ["release_note_decided", true, 3, null],
    ["permission_updates_changed", true, 1, null],
  ]);
});

test("the outbox's release_note_id is set exactly for release_note_decided rows", async ({ db }) => {
  const clientId = randomUUID();
  const serverId = randomUUID();
  assert.equal(await code(db.insert(marketplaceReviewOutbox).values({ clientId, kind: "release_note_decided", serverId, cause: "app.release_note_approved" })), "23514");
  assert.equal(await code(db.insert(marketplaceReviewOutbox).values({ clientId, kind: "permission_updates_changed", serverId, releaseNoteId: randomUUID(), cause: "fixture" })), "23514");
  await db.insert(marketplaceReviewOutbox).values({ clientId, kind: "release_note_decided", serverId, releaseNoteId: randomUUID(), cause: "app.release_note_approved" });
});
