import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { messages, servers } from "../db/schema";
import { addHuman, createChannel } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { traceIdentityHash } from "../tracing/traceIdentity";
import { addMember } from "../services/serverService";
import { createServer, headers, seedUser } from "./channels.api.fixtures";
import { waitForRequestSpans } from "../test/handlerTraceEvents";

const test = createApiTest();

// Bug 555: a not-found answer says, on its request span only, which message
// (as its keyed hash) and why; the client still gets the same bytes for all.
test("message not-found answers record why and which message on the span, not in the body", async ({ app }) => {
  const sink = new MemoryTraceSink();
  app.app.set("serverTracer", new BasicTracer({ sink }));

  const owner = await seedUser("not-found-trace-owner@slock.test", "not-found-trace-owner");
  const member = await seedUser("not-found-trace-member@slock.test", "not-found-trace-member");
  const server = await createServer("Not Found Trace", "not-found-trace", owner.id);
  await addMember(server.id, member.id);
  const general = await createChannel(server.id, "not-found-general");
  const other = await createChannel(server.id, "not-found-other");
  const secret = await createChannel(server.id, "not-found-secret", undefined, "private");
  for (const channel of [general, other]) {
    await addHuman(channel.id, owner.id);
    await addHuman(channel.id, member.id);
  }
  await addHuman(secret.id, owner.id);
  // Pro: no history cutoff, so only the cutoff-less lookups run (no hidden_lookup_steps).
  await getDb().update(servers).set({ plan: "pro" }).where(eq(servers.id, server.id));
  const inOther = await createMessage(other.id, "user", owner.id, "lives in another channel");
  // A retracted message opens as its tombstone where it lives (200): retraction is a fact, never a reason.
  const retracted = await createMessage(other.id, "user", owner.id, "retracted");
  await getDb().update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, retracted.id));
  const hidden = await createMessage(secret.id, "user", owner.id, "secret");
  const token = await tokenForHuman(member.email);

  async function request(path: string) {
    sink.clear();
    const res = await fetch(`${app.baseUrl}${path}`, { headers: headers(token, server.id) });
    const body = await res.json();
    const [span] = await waitForRequestSpans(() => sink.getAllSpans().filter((candidate) => candidate.name === "server.http.request"));
    assert.ok(span, `expected a request span for ${path}`);
    return { status: res.status, body, span };
  }
  async function context(messageId: string, channelId: string) {
    const answer = await request(`/api/messages/context/${messageId}?channelId=${channelId}`);
    assert.equal(answer.status, 404);
    assert.equal(answer.span.attrs?.error_code, "message_not_found");
    return { body: answer.body, event: answer.span.events.find((event) => event.name === "message_context.not_found")?.attrs };
  }
  const uuidMisses = "in_channel=miss,thread_reply=miss,thread_parent=miss";

  const missingId = "00000000-0000-4000-8000-000000000000";
  const missing = await context(missingId, general.id);
  assert.deepEqual(missing.event, {
    plan: "pro",
    history_cutoff_present: false,
    history_limited: false,
    reason: "missing",
    id_kind: "uuid",
    channel_id_present: true,
    lookup_steps: uuidMisses,
    row_found: false,
    message_id_hash: traceIdentityHash("message_id_hash", missingId),
    conversation_id_hash: traceIdentityHash("conversation_id_hash", general.id),
  });
  assert.ok(missing.event?.message_id_hash, "the test app has a trace identity key");

  // Each reason from one request: the lookups tried and, where they missed, the row's own facts.
  const cases = [
    { id: inOther.id, channelId: general.id, facts: { reason: "wrong_channel", lookup_steps: uuidMisses, row_found: true, row_deleted: false, row_conversation: "other" } },
    { id: retracted.id, channelId: general.id, facts: { reason: "wrong_channel", lookup_steps: uuidMisses, row_found: true, row_deleted: true, row_conversation: "other" } },
    { id: hidden.id, channelId: secret.id, facts: { reason: "not_visible", denied: "not_member", lookup_steps: "in_channel=hit_here" } },
    { id: inOther.id.slice(0, 8), channelId: general.id, facts: { reason: "missing", id_kind: "short", lookup_steps: "short_in_channel=miss,short_thread_reply=miss,short_thread_parent=miss" } },
  ] as const;
  for (const { id, channelId, facts } of cases) {
    const answer = await context(id, channelId);
    const picked = Object.fromEntries(Object.keys(facts).map((key) => [key, answer.event?.[key]]));
    assert.deepEqual(picked, facts, facts.reason);
    assert.equal(answer.event?.message_id_hash, traceIdentityHash("message_id_hash", id));
    assert.deepEqual(answer.body, missing.body, `${facts.reason} answers exactly like a missing message`);
  }

  // Another server's conversation, asked from this one: found there, refused as cross_server.
  const otherServer = await createServer("Not Found Trace Other", "not-found-trace-other", owner.id);
  const foreign = await createChannel(otherServer.id, "not-found-foreign");
  await addHuman(foreign.id, owner.id);
  const foreignMessage = await createMessage(foreign.id, "user", owner.id, "elsewhere");
  const crossServer = await context(foreignMessage.id, foreign.id);
  assert.deepEqual([crossServer.event?.reason, crossServer.event?.denied, crossServer.event?.lookup_steps], ["not_visible", "cross_server", "in_channel=hit_here"]);
  assert.deepEqual(crossServer.body, missing.body);

  // No channelId: one server-wide read.
  async function contextAnywhere(messageId: string) {
    const answer = await request(`/api/messages/context/${messageId}`);
    assert.equal(answer.status, 404);
    assert.deepEqual(answer.body, missing.body);
    return answer.span.events.find((event) => event.name === "message_context.not_found")?.attrs;
  }
  const anywhereMissing = await contextAnywhere(missingId);
  assert.deepEqual([anywhereMissing?.reason, anywhereMissing?.lookup_steps, anywhereMissing?.row_found, anywhereMissing?.channel_id_present], ["missing", "any_channel=miss", false, false]);
  const anywhereHidden = await contextAnywhere(hidden.id);
  assert.deepEqual([anywhereHidden?.reason, anywhereHidden?.denied, anywhereHidden?.lookup_steps], ["not_visible", "not_member", "any_channel=hit_here"]);

  // A malformed id keeps its 400 and its body; the span says id_invalid.
  const invalid = await request("/api/messages/context/not-an-id");
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.body, { error: "Invalid message id", code: "message_id_invalid", errorCode: "message_id_invalid" });
  assert.equal(invalid.span.events.find((event) => event.name === "message_context.not_found")?.attrs?.reason, "id_invalid");

  // A short id without a channelId cannot be resolved server-wide: 400, not a uuid-cast 500.
  const shortNoChannel = await request(`/api/messages/context/${hidden.id.slice(0, 8)}`);
  assert.equal(shortNoChannel.status, 400);
  assert.equal(shortNoChannel.body.code, "message_id_invalid");
  const shortEvent = shortNoChannel.span.events.find((event) => event.name === "message_context.not_found")?.attrs;
  assert.deepEqual([shortEvent?.reason, shortEvent?.id_kind], ["id_invalid", "short"]);

  // A route whose 404 had no code anywhere: still codeless, now with error_code on the span.
  const reactions = await request(`/api/messages/${missingId}/reactions/viewer`);
  assert.equal(reactions.status, 404);
  assert.deepEqual(reactions.body, { error: "Message not found" });
  assert.equal(reactions.span.attrs?.error_code, "message_not_found");
  const deliveries = await request(`/api/messages/${missingId}/mention-deliveries`);
  assert.equal(deliveries.status, 404);
  assert.deepEqual(deliveries.body, { status: "NOT_JOINABLE" });
  assert.equal(deliveries.span.attrs?.error_code, "message_not_found");

  // Readable where asked but behind a Free plan's window: out_of_history, even retracted (the paywall
  // previews its target by id), with the cutoff-less pass saying where it was found.
  await getDb().update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
  const oldRetracted = await createMessage(general.id, "user", member.id, "old and retracted");
  await getDb().update(messages)
    .set({ deletedAt: new Date(), createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) })
    .where(eq(messages.id, oldRetracted.id));
  const behind = await request(`/api/messages/context/${oldRetracted.id}?channelId=${general.id}`);
  assert.equal(behind.status, 404);
  assert.equal((behind.body as { code?: string }).code, "history_limited");
  const behindEvent = behind.span.events.find((event) => event.name === "message_context.not_found")?.attrs;
  assert.deepEqual(
    [behindEvent?.reason, behindEvent?.history_limited, behindEvent?.lookup_steps, behindEvent?.hidden_lookup_steps],
    ["out_of_history", true, "in_channel=miss,thread_reply=miss,thread_parent=miss", "in_channel=hit_deleted_here"],
  );

});
