// #wg-ax:#47 `raft message forward` through the daemon proxy: each target's
// model-seen boundary is lifted into `seenByTarget` (never answered locally),
// a sent forward records one committed message per target it reached, and a
// hold for unread messages books each held window as seen.
import assert from "node:assert/strict";
import http from "node:http";

import { test } from "vitest";

import {
  MESSAGE_FORWARD_PATH,
  registerAgentCredentialProxy,
  type AgentProxyInboxCoordinator,
} from "./agentCredentialProxy";

async function forwardThroughProxy(
  requestBody: Record<string, unknown>,
  upstreamResponse: Record<string, unknown>,
  coordinator: AgentProxyInboxCoordinator,
): Promise<{ forwarded: Record<string, unknown>; answer: Record<string, unknown> }> {
  let forwarded: Record<string, unknown> | undefined;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (req.url === MESSAGE_FORWARD_PATH) forwarded = JSON.parse(raw) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(upstreamResponse));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const handle = await registerAgentCredentialProxy({
      agentId: "agent-1",
      launchId: "launch-1",
      serverUrl: `http://127.0.0.1:${address.port}`,
      apiKey: "sk_agent_server_side",
      activeCapabilities: "send,read",
      inboxCoordinator: coordinator,
    });
    const res = await fetch(`${handle.proxyUrl}${MESSAGE_FORWARD_PATH}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${handle.proxyToken}`, "content-type": "application/json" },
      body: JSON.stringify(requestBody),
    });
    assert.equal(res.status, 200);
    const answer = await res.json() as Record<string, unknown>;
    assert.ok(forwarded, "the forward reaches the Server");
    return { forwarded, answer };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
}

const SOURCE = { channelId: "11111111-1111-4111-8111-111111111111", target: "#leads", channelType: "private", visibility: "private", itemCount: 1 };
const NARROW = { outsideSourceHumanCount: 0, outsideSourceAgentCount: 0, crossServer: false, expandsAudience: false };

function coordinatorStub(seen: Record<string, { boundary?: number; exact?: number[] }>) {
  const consumed: Array<{ target?: string; source?: string; ids: string[]; boundarySeq?: number }> = [];
  const committed: string[] = [];
  const outcomes: unknown[] = [];
  const learned: Array<{ conversationId: string; targets: string[] }> = [];
  const coordinator: AgentProxyInboxCoordinator = {
    getBoundary: (target) => seen[target]?.boundary,
    getPendingMessages: () => [],
    getExactSeenSeqs: (target) => seen[target]?.exact ?? [],
    consumeVisibleMessages: (input) => {
      consumed.push({
        target: input.target,
        source: input.source,
        ids: (input.messages ?? []).map((message) => String((message as { message_id?: unknown; id?: unknown }).message_id ?? (message as { id?: unknown }).id)),
        boundarySeq: input.boundarySeq,
      });
    },
    recordMessageCommitted: ({ messageId }) => { committed.push(messageId); },
    recordSendOutcome: (outcome) => { outcomes.push(outcome); },
    learnConversationId: ({ conversationId, targets }) => { learned.push({ conversationId, targets: [...targets].sort() }); },
  };
  return { coordinator, consumed, committed, outcomes, learned };
}

test("each target's boundary is the higher of the CLI's and the daemon's, with the daemon's exact seqs above it", async () => {
  const { coordinator } = coordinatorStub({ "#release": { boundary: 40, exact: [38, 45, 47] }, "#ops": { boundary: 5 } });
  const { forwarded } = await forwardThroughProxy({
    messages: ["aaaaaaaa"],
    targets: ["#release", "#ops", "#eng:#7"],
    requestId: "22222222-2222-4222-8222-222222222222",
    seenByTarget: { "#ops": { seenUpToSeq: 9 } },
  }, { ok: true, state: "sent", source: SOURCE, results: [] }, coordinator);
  assert.deepEqual(forwarded.seenByTarget, {
    "#release": { seenUpToSeq: 40, seenExactSeqs: [45, 47] },
    "#ops": { seenUpToSeq: 9 },
  });
});

test("a sent forward records one committed message per target it reached, as the agent's own", async () => {
  const { coordinator, consumed, committed, outcomes } = coordinatorStub({});
  const { answer } = await forwardThroughProxy(
    { messages: ["aaaaaaaa"], targets: ["#release", "#ops"], requestId: "22222222-2222-4222-8222-222222222222" },
    {
      ok: true,
      state: "sent",
      source: SOURCE,
      results: [
        { target: "#release", canonicalTarget: "#release", channelId: SOURCE.channelId, status: "sent", messageId: "fwd-1", messageSeq: 50, audience: NARROW },
        { target: "#ops", status: "failed", error: "This channel is archived." },
      ],
    },
    coordinator,
  );
  assert.equal(answer.state, "sent", "the answer reaches the CLI unchanged");
  assert.deepEqual(committed, ["fwd-1"]);
  assert.deepEqual(
    outcomes,
    [{ state: "sent", messageId: "fwd-1", conversationId: SOURCE.channelId, target: "#release" }],
    "one sent outcome per target reached, as a send records, with the conversation it reached",
  );
  assert.deepEqual(consumed.map(({ target, source, ids }) => ({ target, source, ids })), [
    { target: "#release", source: "agent_api_send_commit", ids: ["fwd-1"] },
  ]);
});

test("a hold for unread messages books each held window as seen, under the thread the Server resolved, and learns its conversation id", async () => {
  const { coordinator, consumed, committed, outcomes, learned } = coordinatorStub({});
  const THREAD_ID = "33333333-3333-4333-8333-333333333333";
  await forwardThroughProxy(
    { messages: ["aaaaaaaa"], targets: ["#release:46a146e8"], requestId: "22222222-2222-4222-8222-222222222222" },
    {
      ok: true,
      state: "held",
      holdReason: "unread_messages",
      source: SOURCE,
      unreadTargets: [{
        target: "#release:46a146e8",
        canonicalTarget: "#release:3ae9bd99",
        conversationId: THREAD_ID,
        hold: {
          ok: true,
          state: "held",
          newMessageCount: 1,
          seenUpToSeq: 42,
          heldMessages: [{ message_id: "held-42", seq: 42, channel_type: "thread", channel_name: "thread-3ae9bd99", parent_channel_name: "release", sender_name: "richard", timestamp: "2026-11-20T09:00:00.000Z", content: "short" }],
        },
      }],
    },
    coordinator,
  );
  assert.deepEqual(committed, [], "a hold wrote nothing");
  assert.deepEqual(outcomes, [{ state: "held" }]);
  assert.equal(learned.length, 1);
  assert.equal(learned[0]!.conversationId, THREAD_ID);
  assert.ok(learned[0]!.targets.includes("#release:46a146e8") && learned[0]!.targets.includes("#release:3ae9bd99"), JSON.stringify(learned));
  assert.deepEqual(consumed.map(({ target, source, ids, boundarySeq }) => ({ target, source, ids, boundarySeq })), [
    { target: "#release:3ae9bd99", source: "server_held_context", ids: ["held-42"], boundarySeq: 42 },
  ]);
});
