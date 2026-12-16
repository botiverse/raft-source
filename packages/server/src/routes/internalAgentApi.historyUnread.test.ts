import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { AGENT_READ_PAGE_BUDGET, agentReadTextSize, formatAgentHistoryMessageLine, formatAgentMessageLine, MESSAGE_FRAMES_CAPABILITY, RAFT_CLIENT_CAPABILITIES_HEADER, RESOLVE_BODY_PAGES_CAPABILITY, type AgentMessageLike } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { messages, users } from "../db/schema";
import { openTestApp } from "../test/integration/app";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { createChannel, addAgent, addHuman } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { mintAgentCredential } from "../services/agentCredentialService";
import {
  pendingDeferredReadAdvanceCount,
  runPendingDeferredReadAdvanceForTests,
  scheduleDeferredReadAdvance,
  setReadPositionSettleMsForTests,
  settledReadThroughSeq,
  type DeferredReadAdvanceOutcome,
} from "../services/readPositionSettle";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

/**
 * `raft message read --target X --unread` (#wg-ax:b365e91f): one conversation's
 * unread, starting right after the agent's read position, and moving it. The
 * point is that the agent never needs a seq: the same command, run again,
 * continues where the last one stopped — including unread that sits below an
 * earlier `--after` window, which does not move the read position.
 */

async function seedFixture() {
  const suffix = randomUUID();
  const [owner] = await getDb().insert(users).values({
    email: `ax-unread-${suffix}@slock.test`,
    name: `ax-unread-${suffix}`,
    displayName: "Unread Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Unread Test", `ax-unread-${suffix.slice(0, 8)}`, owner.id);
  const agent = await createAgent(server.id, "UnreadBot", { runtime: "claude", model: "sonnet" });
  const channel = await createChannel(server.id, "ax-unread");
  await addHuman(channel.id, owner.id);
  await addAgent(channel.id, agent.id);
  const credential = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read"],
    name: "ax-unread",
    issuedVia: "computer",
    createdByUserId: null,
  });
  // Messages are posted already settled (older than the settle window) unless
  // a test asks for a fresh one: only settled rows may move the read position.
  // `fresh` posts it a few seconds in the future, so it stays unsettled however
  // slow the test database is; a deferred check does not look at createdAt.
  // `own` posts as the reading agent itself. createMessage does not move the
  // agent's read position, as a send with others' unread below it does not.
  const post = async (content: string, opts: { fresh?: boolean; own?: boolean } = {}) => {
    const message = opts.own
      ? await createMessage(channel.id, "agent", agent.id, content, "chat")
      : await createMessage(channel.id, "user", owner.id, content, "chat");
    await getDb().update(messages)
      .set({ createdAt: new Date(Date.now() + (opts.fresh ? 5_000 : -120_000)) })
      .where(eq(messages.id, message.id));
    return message;
  };
  return { apiKey: credential.apiKey, post, channelId: channel.id, ownerId: owner.id, serverId: server.id, agentId: agent.id };
}

/**
 * A client that reads a long body to its end (the current CLI and SDK). The
 * reads below send it unless a test is about a client that does not
 * (`legacy`: every CLI before it).
 */
function capable(apiKey: string, frames = false): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, [RAFT_CLIENT_CAPABILITIES_HEADER]: frames ? `${RESOLVE_BODY_PAGES_CAPABILITY},${MESSAGE_FRAMES_CAPABILITY}` : RESOLVE_BODY_PAGES_CAPABILITY };
}

/** `frames`: a client that also declares the frames writing (MESSAGE_FRAMES_CAPABILITY); without it, a CLI or SDK from before it. */
async function read(baseUrl: string, apiKey: string, query: string, opts: { legacy?: boolean; frames?: boolean } = {}) {
  const res = await fetch(`${baseUrl}/internal/agent-api/history?channel=${encodeURIComponent("#ax-unread")}&${query}`, {
    headers: opts.legacy ? { Authorization: `Bearer ${apiKey}` } : capable(apiKey, opts.frames),
  });
  const body = await res.json() as Record<string, unknown>;
  const contents = Array.isArray(body.messages)
    ? (body.messages as Array<{ content: string }>).map((m) => m.content)
    : [];
  return { status: res.status, body, contents };
}

test("--unread reads from the read position and moves it, without a seq from the caller", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  const unread = () => read(app.baseUrl, fx.apiKey, "unread=true");

  await fx.post("one");
  const two = await fx.post("two");

  const first = await unread();
  assert.equal(first.status, 200);
  assert.deepEqual(first.contents, ["one", "two"]);
  assert.equal(first.body.unread_after_seq, 0, "never read: starts from the beginning");
  assert.equal(first.body.model_seen_up_to_seq, Number(two.seq));

  // Nothing new: empty, and it says where the read position is.
  const empty = await unread();
  assert.deepEqual(empty.contents, []);
  assert.equal(empty.body.unread_after_seq, Number(two.seq));
  // Every page names the conversation by id, an empty one and a `consume=false`
  // one too (the Computer's first-touch check), so the Computer can file what
  // its model saw by id, whatever spelling the agent typed.
  assert.equal(first.body.conversation_id, fx.channelId);
  assert.equal(empty.body.conversation_id, fx.channelId);
  const peek = await read(app.baseUrl, fx.apiKey, "limit=3&consume=false");
  assert.equal(peek.body.conversation_id, fx.channelId);

  // Two new messages. An `--after` read of only the newest does not move the
  // read position (it would skip "three"), so `--unread` must still return both.
  const three = await fx.post("three");
  await fx.post("four");
  const afterOnly = await read(app.baseUrl, fx.apiKey, `after=${Number(three.seq)}`);
  assert.deepEqual(afterOnly.contents, ["four"]);
  const second = await unread();
  assert.deepEqual(second.contents, ["three", "four"], "unread below an --after window must not be lost");
  assert.equal(second.body.unread_after_seq, Number(two.seq));

  const drained = await unread();
  assert.deepEqual(drained.contents, []);
});

test("--unread pages: the same command continues where the last page stopped", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  for (const content of ["a", "b", "c"]) await fx.post(content);

  const page1 = await read(app.baseUrl, fx.apiKey, "unread=true&limit=2");
  assert.deepEqual(page1.contents, ["a", "b"]);
  assert.equal(page1.body.has_newer, true);
  const page2 = await read(app.baseUrl, fx.apiKey, "unread=true&limit=2");
  assert.deepEqual(page2.contents, ["c"]);
  assert.equal(page2.body.has_newer, false);
});

// Cindy 10-30: a `--before` window always said "No newer", although the
// anchor is a message the agent stepped back from.
test("a --before window says whether messages exist at or after its anchor", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  await fx.post("a");
  await fx.post("b");
  const c = await fx.post("c");
  const d = await fx.post("d");

  const back = await read(app.baseUrl, fx.apiKey, `before=${Number(c.seq)}&limit=1`);
  assert.deepEqual(back.contents, ["b"]);
  assert.equal(back.body.has_older, true);
  assert.equal(back.body.has_newer, true, "c and d are at or after the anchor");

  const pastTheEnd = await read(app.baseUrl, fx.apiKey, `before=${Number(d.seq) + 1000}&limit=10`);
  assert.deepEqual(pastTheEnd.contents, ["a", "b", "c", "d"]);
  assert.equal(pastTheEnd.body.has_newer, false, "nothing at or after an anchor past the last message");
});

test("--unread refuses an anchor, and plain reads do not echo unread_after_seq", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  await fx.post("hello");

  const combined = await read(app.baseUrl, fx.apiKey, "unread=true&after=1");
  assert.equal(combined.status, 400);
  assert.equal(combined.body.errorCode, "INVALID_ARG");
  assert.equal(combined.body.suggestedNextAction, 'raft message read --target "#ax-unread" --unread');

  const plain = await read(app.baseUrl, fx.apiKey, "limit=5");
  assert.equal(plain.status, 200);
  assert.equal("unread_after_seq" in plain.body, false, "old CLIs and plain reads see no new field");
});

test("--unread leaves out the agent's own messages, as the inbox count does, and reads past them", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  await fx.post("question");
  await fx.post("my answer", { own: true });
  await fx.post("follow-up");
  const secondAnswer = await fx.post("my second answer", { own: true });

  const first = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.deepEqual(first.contents, ["question", "follow-up"], "only others' messages are printed");
  assert.equal(first.body.read_through_seq, Number(secondAnswer.seq), "the read position moves over the own messages too");

  // A window holding only own messages prints nothing and still moves.
  const ownOnly = await fx.post("my third answer", { own: true });
  const second = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.deepEqual(second.contents, []);
  assert.equal(second.body.unread_after_seq, Number(secondAnswer.seq));
  assert.equal(second.body.read_through_seq, Number(ownOnly.seq));
  const third = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.equal(third.body.unread_after_seq, Number(ownOnly.seq), "the next --unread does not scan them again");

  // A plain read is history, not unread: it still shows everything.
  const plain = await read(app.baseUrl, fx.apiKey, "limit=10");
  assert.deepEqual(plain.contents, ["question", "my answer", "follow-up", "my second answer", "my third answer"]);
});

test("--unread: a full page followed only by own messages has no more unread", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  await fx.post("a");
  await fx.post("b");
  await fx.post("mine", { own: true });

  const page = await read(app.baseUrl, fx.apiKey, "unread=true&limit=2");
  assert.deepEqual(page.contents, ["a", "b"]);
  assert.equal(page.body.has_newer, false, "only an own message is left: no \"more unread\" hint");

  await fx.post("c");
  const next = await read(app.baseUrl, fx.apiKey, "unread=true&limit=2");
  assert.deepEqual(next.contents, ["c"]);
});

test("the deferred check moves over an own message the read did not print", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  // The check runs when the test runs it, not on a timer it would race.
  onTestFinished(setReadPositionSettleMsForTests(60_000));
  const fx = await seedFixture();
  await fx.post("settled");
  await fx.post("my reply", { own: true, fresh: true });
  const fresh = await fx.post("just committed", { fresh: true });

  const first = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.deepEqual(first.contents, ["settled", "just committed"]);

  assert.equal(await runPendingDeferredReadAdvanceForTests(fx.agentId, fx.channelId), true, "the read scheduled a deferred check");
  const after = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.deepEqual(after.contents, [], "the hidden own message counts as returned, not as a late commit");
  assert.equal(after.body.unread_after_seq, Number(fresh.seq));
});

test("a message too recent to settle is returned but does not move the read position (seq order is not commit order)", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  // A long window: the deferred check does not fire during this test.
  onTestFinished(setReadPositionSettleMsForTests(60_000));
  const fx = await seedFixture();
  const settled = await fx.post("settled");
  await fx.post("just committed", { fresh: true });

  const first = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.deepEqual(first.contents, ["settled", "just committed"]);
  assert.equal(first.body.read_through_seq, Number(settled.seq), "stops before the unsettled row");

  // A lower seq committing late would land here; the fresh row is still unread.
  const second = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.deepEqual(second.contents, ["just committed"]);
});

test("settledReadThroughSeq stops at the first row that is too new, in seq order", () => {
  const old = new Date(0);
  const fresh = new Date(10_000);
  assert.equal(settledReadThroughSeq([{ seq: 3, createdAt: old }, { seq: 1, createdAt: old }, { seq: 2, createdAt: old }], 5_000), 3);
  assert.equal(settledReadThroughSeq([{ seq: 1, createdAt: old }, { seq: 2, createdAt: fresh }, { seq: 3, createdAt: old }], 5_000), 1);
  assert.equal(settledReadThroughSeq([{ seq: 1, createdAt: fresh }], 5_000), null);
});

test("once the window passes, a deferred check moves the read position over what the read returned", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  // The check runs when the test runs it, not on a timer it would race.
  onTestFinished(setReadPositionSettleMsForTests(60_000));
  const fx = await seedFixture();
  await fx.post("settled");
  const fresh = await fx.post("just committed", { fresh: true });

  const first = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.deepEqual(first.contents, ["settled", "just committed"]);
  assert.notEqual(first.body.read_through_seq, Number(fresh.seq), "not settled yet");

  assert.equal(await runPendingDeferredReadAdvanceForTests(fx.agentId, fx.channelId), true, "the read scheduled a deferred check");
  const after = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.deepEqual(after.contents, [], "the deferred check marked it read; the agent is not stuck on it");
  assert.equal(after.body.unread_after_seq, Number(fresh.seq));
});

function scheduleProbe(present: number[], returnedSeqs: number[], fromSeq = 10) {
  const outcomes: Array<{ outcome: DeferredReadAdvanceOutcome; attrs: Record<string, number | undefined> }> = [];
  const advanced: number[] = [];
  scheduleDeferredReadAdvance({
    agentId: "agent-1",
    channelId: "channel-1",
    fromSeq,
    returnedSeqs,
    listSeqs: async () => present,
    advance: async (seq) => { advanced.push(seq); },
    record: (outcome, attrs) => outcomes.push({ outcome, attrs }),
  });
  return { outcomes, advanced };
}

test("deferred check: stops before a seq the read never returned (a late commit)", async ({ onTestFinished }) => {
  onTestFinished(setReadPositionSettleMsForTests(10));
  // The read returned 11, 13, 14; 12 committed late and was never shown.
  const probe = scheduleProbe([11, 12, 13, 14], [11, 13, 14]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(probe.advanced, [11]);
  assert.deepEqual(probe.outcomes, [{ outcome: "gap_found", attrs: { from_seq: 10, to_seq: 11, gap_seq: 12 } }]);
});

test("deferred check: one per agent and conversation; a newer read replaces the older check", async ({ onTestFinished }) => {
  onTestFinished(setReadPositionSettleMsForTests(50));
  const before = pendingDeferredReadAdvanceCount();
  const older = scheduleProbe([11], [11]);
  const newer = scheduleProbe([11, 12], [11, 12]);
  assert.equal(pendingDeferredReadAdvanceCount(), before + 1);
  assert.deepEqual(older.outcomes.map((o) => o.outcome), ["skipped_newer_read"]);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(older.advanced, [], "the replaced check never runs");
  assert.deepEqual(newer.advanced, [12]);
  assert.deepEqual(newer.outcomes, [{ outcome: "advanced", attrs: { from_seq: 10, to_seq: 12 } }]);
  assert.equal(pendingDeferredReadAdvanceCount(), before);
});

// The read page budget (AGENT_READ_PAGE_MAX_BYTES, agentReadPage.ts): a page
// is cut to what the agent's runtime shows whole, before anything is marked
// read, so the rows returned are the rows marked read.

const PAGE_BYTES = 16_000;
/** The page's printed size, as the Server measures it (the CLI's row form). */
function printedBytes(body: Record<string, unknown>): number {
  return (body.messages as Array<{ content: string }>).reduce((sum, m) => sum + Buffer.byteLength(m.content, "utf8"), 0);
}

test("page budget: --unread keeps the oldest rows, says cut_for_size=newer, and marks only those read", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  const rows = [];
  for (const letter of ["a", "b", "c"]) rows.push(await fx.post(letter.repeat(7_000)));

  const first = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.equal(first.status, 200);
  assert.deepEqual(first.contents.map((c) => c[0]), ["a", "b"], "two 7,000-byte rows fit 16 KB, a third would not");
  assert.equal(first.body.cut_for_size, "newer");
  assert.equal(first.body.has_newer, true);
  assert.equal(first.body.read_through_seq, Number(rows[1]!.seq), "the read position moves over the returned rows only");
  assert.ok(printedBytes(first.body) < PAGE_BYTES);

  const second = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.deepEqual(second.contents.map((c) => c[0]), ["c"]);
  assert.equal(second.body.cut_for_size, undefined, "nothing cut: no field");
});

test("page budget: a latest or --before page keeps its newest rows; --around keeps the anchor and trims both sides", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  const rows = [];
  for (const letter of ["a", "b", "c", "d", "e"]) rows.push(await fx.post(letter.repeat(5_000)));

  const latest = await read(app.baseUrl, fx.apiKey, "limit=50");
  assert.deepEqual(latest.contents.map((c) => c[0]), ["c", "d", "e"]);
  assert.equal(latest.body.cut_for_size, "older");
  assert.equal(latest.body.has_older, true);
  assert.equal(latest.body.model_seen_up_to_seq, null, "a gapped page books no high-water mark");

  const before = await read(app.baseUrl, fx.apiKey, `before=${Number(rows[4]!.seq)}`);
  assert.deepEqual(before.contents.map((c) => c[0]), ["b", "c", "d"]);
  assert.equal(before.body.cut_for_size, "older");

  const around = await read(app.baseUrl, fx.apiKey, `around=${Number(rows[2]!.seq)}`);
  assert.deepEqual(around.contents.map((c) => c[0]), ["b", "c", "d"]);
  assert.equal(around.body.cut_for_size, "both");
  assert.equal(around.body.has_older, true);
  assert.equal(around.body.has_newer, true);
});

test("page budget: one message over the page alone comes back with its body cut, body_cut, and stays unread until it is read whole", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  const big = await fx.post("中".repeat(20_000));
  const next = await fx.post("after the big one");

  const first = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.equal(first.status, 200);
  const [row] = first.body.messages as Array<{ content: string; body_cut?: boolean; body_next?: number; seq: number }>;
  assert.equal(row!.body_cut, true);
  assert.ok(Buffer.byteLength(row!.content, "utf8") < PAGE_BYTES);
  assert.match(row!.content, new RegExp(`\\n\\[Message cut at 16 KB: [\\d,]+ of 60,000 bytes shown\\. Read the rest to mark it read: raft message resolve ${big.id} --from ${row!.body_next}\\]$`));
  assert.equal(typeof row!.body_next, "number");
  assert.equal(first.body.model_seen_up_to_seq, null, "nothing seen");
  assert.equal(first.body.read_through_seq, 0, "the read position stays before it");

  // It blocks --unread: the same cut message again.
  const again = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.equal(again.body.unread_after_seq, 0, "still unread");
  assert.equal((again.body.messages as Array<{ seq: number }>)[0]!.seq, Number(big.seq));

  // Read whole (resolve, a page at a time): only the page that reaches the end moves the read position through it.
  type Resolved = { message: { content: string }; body_page?: { from: number; next: number | null; total_bytes: number } };
  const resolve = async (id: string, query = ""): Promise<Resolved> => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/messages/${id}/resolve${query}`, { headers: capable(fx.apiKey) });
    assert.equal(res.status, 200);
    return await res.json() as Resolved;
  };
  // Without a from, a paging client gets the first page; it is not the message, so nothing is read.
  const firstPage = await resolve(big.id);
  assert.ok(Buffer.byteLength(firstPage.message.content, "utf8") < PAGE_BYTES);
  assert.equal(firstPage.body_page?.from, 0);
  assert.equal(typeof firstPage.body_page?.next, "number");
  assert.equal((await read(app.baseUrl, fx.apiKey, "unread=true&consume=false")).body.unread_after_seq, 0, "a first page is not the message");
  // The cut note goes on where the cut stopped: from there to the end is the rest of the body.
  const cutNext = row!.body_next as number;
  const fromCut = await resolve(big.id, `?from=${cutNext}`);
  assert.ok(row!.content.startsWith("中".repeat(cutNext / 3)));
  assert.equal(fromCut.message.content.length > 0, true);
  assert.equal((await read(app.baseUrl, fx.apiKey, "unread=true&consume=false")).body.unread_after_seq, 0, "not to the end yet");
  // A from inside a character is refused, in words that say which offsets work.
  const bad = await fetch(`${app.baseUrl}/internal/agent-api/messages/${big.id}/resolve?from=1`, { headers: capable(fx.apiKey) });
  assert.equal(bad.status, 400);
  assert.match(JSON.stringify(await bad.json()), /from=1 is not where a character of this message's body starts: use 0, or the number a resolve of it or its cut note printed\./);
  // Paging from 0: the pages join into the whole body.
  const pages: string[] = [];
  let from: number | null = 0;
  while (from !== null) {
    const page = await resolve(big.id, `?from=${from}`);
    assert.ok(Buffer.byteLength(page.message.content, "utf8") < PAGE_BYTES);
    assert.equal(page.body_page?.from, from);
    pages.push(page.message.content);
    if (page.body_page?.next !== null) {
      assert.equal((await read(app.baseUrl, fx.apiKey, "unread=true&consume=false")).body.unread_after_seq, 0, "not read before its last page");
    }
    from = page.body_page?.next ?? null;
  }
  assert.ok(pages.length >= 4);
  assert.equal(pages.join(""), "中".repeat(20_000));
  const afterResolve = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.equal(afterResolve.body.unread_after_seq, Number(big.seq), "read through the resolved message");
  assert.deepEqual(afterResolve.contents, ["after the big one"]);
  assert.equal(Number(next.seq) > Number(big.seq), true);
});

test("resolve books a message read only when nothing unread from others is before it", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  await fx.post("one");
  const own = await fx.post("mine", { own: true });
  const three = await fx.post("three");
  const resolve = (id: string) => fetch(`${app.baseUrl}/internal/agent-api/messages/${id}/resolve`, { headers: capable(fx.apiKey) });
  const position = async () => (await read(app.baseUrl, fx.apiKey, "unread=true&consume=false")).body.unread_after_seq;

  // "one" is unread before "three": resolving "three" leaves the position.
  assert.equal((await resolve(three.id)).status, 200);
  assert.equal(await position(), 0);
  // Resolving the agent's own message never moves it.
  assert.equal((await resolve(own.id)).status, 200);
  assert.equal(await position(), 0);
});

test("resolve of a message too recent to have settled moves the read position once it settles", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  // A long window: the deferred check runs only when the test runs it, so
  // "not moved yet" holds however slow the runner is.
  onTestFinished(setReadPositionSettleMsForTests(60_000));
  const fx = await seedFixture();
  const fresh = await fx.post("just now", { fresh: true });
  const res = await fetch(`${app.baseUrl}/internal/agent-api/messages/${fresh.id}/resolve?from=0`, { headers: capable(fx.apiKey) });
  assert.equal(res.status, 200);
  const position = async () => (await read(app.baseUrl, fx.apiKey, "unread=true&consume=false")).body.unread_after_seq;
  assert.equal(await position(), 0, "not settled yet: not moved at once");
  assert.equal(await runPendingDeferredReadAdvanceForTests(fx.agentId, fx.channelId), true, "resolve scheduled a deferred check");
  assert.equal(await position(), Number(fresh.seq), "the deferred check moved it");
});

test("page budget: the 600-line limit cuts a page of few bytes", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  const lines = Array.from({ length: 250 }, () => "x").join("\n");
  for (let i = 0; i < 3; i += 1) await fx.post(lines);
  const page = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.equal(page.contents.length, 2, "2 rows of 250 lines fit 600, a third would not");
  assert.equal(page.body.cut_for_size, "newer");
  assert.ok(printedBytes(page.body) < 4_000, "far under 16 KB: the lines cut it");
});

test("page budget: --unread with the agent's own messages before and after a cut row moves only through the ones before it, until it is read whole", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  const ownBefore = await fx.post("mine before", { own: true });
  const big = await fx.post("w".repeat(40_000));
  await fx.post("mine after", { own: true });
  await fx.post("from someone else after");

  const first = await read(app.baseUrl, fx.apiKey, "unread=true");
  const rows = first.body.messages as Array<{ seq: number; body_cut?: boolean }>;
  assert.deepEqual(rows.map((row) => [row.seq, row.body_cut ?? false]), [[Number(big.seq), true]], "own rows are not printed");
  assert.equal(first.body.read_through_seq, Number(ownBefore.seq), "through the own row before it, not the cut row or past it");
  assert.equal(first.body.has_newer, true);

  const again = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.equal((again.body.messages as Array<{ seq: number }>)[0]!.seq, Number(big.seq));

  let from: number | null = 0;
  while (from !== null) {
    const res: Response = await fetch(`${app.baseUrl}/internal/agent-api/messages/${big.id}/resolve?from=${from}`, { headers: capable(fx.apiKey) });
    from = ((await res.json()) as { body_page?: { next: number | null } }).body_page?.next ?? null;
  }
  const after = await read(app.baseUrl, fx.apiKey, "unread=true");
  assert.equal(after.body.unread_after_seq, Number(big.seq));
  assert.deepEqual(after.contents, ["from someone else after"]);
});

test("resolve --forwarded reads one forwarded message and books nothing", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  const source = await fx.post("a forwarded body");
  const forward = await createMessage(fx.channelId, "user", fx.ownerId, "Forwarded 1 message", "chat", undefined, {
    actionMetadata: {
      kind: "forwarded-bundle",
      version: 1,
      forwardedItems: [{
        index: 0,
        sourceServerId: fx.serverId,
        sourceTargetId: fx.channelId,
        sourceMessageId: source.id,
        sourceMessageSeq: source.seq,
        sourceTargetSnapshot: { id: fx.channelId, type: "channel", label: "#ax-unread", labelVisibility: "public" },
        sourceAuthorSnapshot: { type: "user", id: fx.ownerId, name: "owner", uniqueName: "owner" },
        sourceCreatedAt: new Date().toISOString(),
        contentSnapshot: "a forwarded body",
        attachmentSnapshots: [],
        attachmentPolicy: "excluded",
        provenanceState: "available",
      }],
    },
  });
  await getDb().update(messages).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(messages.id, forward.id));
  // Read through the source, so the forward is the next unread message.
  await read(app.baseUrl, fx.apiKey, "unread=true&limit=1");
  const position = async () => (await read(app.baseUrl, fx.apiKey, "unread=true&consume=false")).body.unread_after_seq;
  assert.equal(await position(), Number(source.seq));

  const one = await fetch(`${app.baseUrl}/internal/agent-api/messages/${forward.id}/resolve?forwarded=1`, { headers: capable(fx.apiKey) });
  assert.equal(one.status, 200, await one.clone().text());
  assert.equal(((await one.json()) as { forwarded?: { number: number } }).forwarded?.number, 1);
  assert.equal(await position(), Number(source.seq), "one forwarded message is not the message");
  // The forward itself, read whole: now it is read.
  assert.equal((await fetch(`${app.baseUrl}/internal/agent-api/messages/${forward.id}/resolve?from=0`, { headers: capable(fx.apiKey) })).status, 200);
  assert.equal(await position(), Number(forward.seq));
  // forwarded and from together are refused.
  assert.equal((await fetch(`${app.baseUrl}/internal/agent-api/messages/${forward.id}/resolve?forwarded=1&from=0`, { headers: capable(fx.apiKey) })).status, 400);
});

// Every CLI before RESOLVE_BODY_PAGES_CAPABILITY sends no from and declares
// nothing: it gets a message over a whole page whole and marked read, as
// before, or nothing could ever read it to the end (#proj-runtime:#62).

test("a client without the body-pages capability: --unread returns a message over 16 KB whole and moves the read position past it", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  const big = await fx.post("中".repeat(20_000));
  await fx.post("after it");
  const page = await read(app.baseUrl, fx.apiKey, "unread=true", { legacy: true });
  const rows = page.body.messages as Array<{ seq: number; content: string; body_cut?: boolean; body_next?: number }>;
  assert.equal(rows[0]!.seq, Number(big.seq));
  assert.equal(rows[0]!.content, "中".repeat(20_000), "whole");
  assert.equal(rows[0]!.body_cut, undefined);
  assert.equal(rows[0]!.body_next, undefined);
  // The page is still cut between rows: the next row waits for the next read.
  assert.equal(page.body.cut_for_size, "newer");
  assert.equal(page.body.read_through_seq, Number(big.seq), "read");
  const next = await read(app.baseUrl, fx.apiKey, "unread=true", { legacy: true });
  assert.deepEqual(next.contents, ["after it"]);
});

test("a client without the body-pages capability: resolve without from returns the whole body and books it", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  const big = await fx.post("中".repeat(20_000));
  const res = await fetch(`${app.baseUrl}/internal/agent-api/messages/${big.id}/resolve`, { headers: { Authorization: `Bearer ${fx.apiKey}` } });
  assert.equal(res.status, 200);
  const body = await res.json() as { message: { content: string }; body_page?: unknown };
  assert.equal(body.message.content, "中".repeat(20_000));
  assert.equal(body.body_page, undefined);
  assert.equal((await read(app.baseUrl, fx.apiKey, "unread=true&consume=false", { legacy: true })).body.unread_after_seq, Number(big.seq));
});

// The writing a page is measured in is the reader's (MESSAGE_FRAMES_CAPABILITY
// on the request), and the response names it (`measured_writing`), so the
// page the reader prints is the page that was measured, whichever of the
// Server and the reader was released first.

/** The page as its reader prints it, in the given writing: bytes and lines, counted as the Server counts them. */
function printedPage(body: Record<string, unknown>, frames: boolean): { bytes: number; lines: number } {
  const rows = body.messages as Array<Record<string, unknown>>;
  return rows
    .map((row, index) => agentReadTextSize(formatAgentHistoryMessageLine("#ax-unread", row as never, index, rows.length, { frames })))
    .reduce((sum, size) => ({ bytes: sum.bytes + size.bytes, lines: sum.lines + size.lines }), { bytes: 0, lines: 0 });
}

test("page fit follows the reader's writing: a request that declares message-frames is measured in frames and told so; one that does not is measured in the writing from before and gets no field", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  // A sender with a description: the writing from before prints it on the
  // row's header line, the frames writing on two lines under the row. Three
  // rows of 199 lines are 597 lines in the first and 603 in the second.
  const describer = await createAgent(fx.serverId, "Describer", { runtime: "claude", model: "sonnet", description: "Writes long lists" });
  await addAgent(fx.channelId, describer.id);
  const body = Array.from({ length: 199 }, () => "x").join("\n");
  for (let i = 0; i < 3; i += 1) {
    const message = await createMessage(fx.channelId, "agent", describer.id, body, "chat");
    await getDb().update(messages).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(messages.id, message.id));
  }

  // An older CLI or SDK (and a newer one behind a Computer that proxies its request unchanged): no capability, the writing from before, no field.
  const before = await read(app.baseUrl, fx.apiKey, "unread=true&consume=false");
  assert.equal(before.status, 200);
  assert.equal(before.body.measured_writing, undefined, "no capability: nothing names a writing");
  assert.equal(before.contents.length, 3, "597 lines fit 600 in the writing from before");
  assert.equal(before.body.cut_for_size, undefined);
  assert.deepEqual(printedPage(before.body, false).lines, 597);
  assert.ok(printedPage(before.body, false).lines <= AGENT_READ_PAGE_BUDGET.maxLines);
  // What the field prevents: the same rows printed in the frames writing would be over the budget.
  assert.equal(printedPage(before.body, true).lines, 603);

  // A reader that declares the frames writing: measured in it, and told so.
  const frames = await read(app.baseUrl, fx.apiKey, "unread=true&consume=false", { frames: true });
  assert.equal(frames.status, 200);
  assert.equal(frames.body.measured_writing, "frames");
  assert.equal(frames.contents.length, 2, "603 lines do not fit: the page is cut to two rows");
  assert.equal(frames.body.cut_for_size, "newer");
  const printed = printedPage(frames.body, true);
  assert.equal(printed.lines, 402);
  assert.ok(printed.lines <= AGENT_READ_PAGE_BUDGET.maxLines && printed.bytes <= AGENT_READ_PAGE_BUDGET.maxBytes);
});

test("resolve follows the reader's writing: the body page is measured in the writing the request declares, and the response names frames only for a request that declared it", async ({ onTestFinished }) => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  onTestFinished(() => app.close());
  const fx = await seedFixture();
  const big = await fx.post("中".repeat(20_000));
  type Resolved = { message: Record<string, unknown> & { content: string }; body_page?: { next: number | null }; measured_writing?: string };
  const resolve = async (frames: boolean): Promise<Resolved> => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/messages/${big.id}/resolve?from=0`, { headers: capable(fx.apiKey, frames) });
    assert.equal(res.status, 200);
    return await res.json() as Resolved;
  };
  for (const frames of [false, true]) {
    const page = await resolve(frames);
    assert.equal(page.measured_writing, frames ? "frames" : undefined);
    assert.equal(typeof page.body_page?.next, "number", "a first page");
    // Printed in the writing the response names, the page is within the budget.
    const printed = agentReadTextSize(formatAgentMessageLine(page.message as AgentMessageLike, "cli", { frames }));
    assert.ok(printed.bytes <= AGENT_READ_PAGE_BUDGET.maxBytes && printed.lines <= AGENT_READ_PAGE_BUDGET.maxLines, `${frames}: ${printed.bytes} bytes`);
  }
  // A client that declares nothing at all (every CLI before body pages): whole body, no field.
  const legacy = await fetch(`${app.baseUrl}/internal/agent-api/messages/${big.id}/resolve`, { headers: { Authorization: `Bearer ${fx.apiKey}` } });
  assert.equal(((await legacy.json()) as Resolved).measured_writing, undefined);
});
