import assert from "node:assert/strict";

import { createAgentApiClient } from "../agentApiClient";
import { formatAgentActionCardList, formatAgentActionCardView, listActionCards, viewActionCard } from "./actions";

const CARD = "1a2b3c4d-1111-4222-8333-444455556666";
const NOW = Date.parse("2026-10-30T12:00:00.000Z");

function client(respond: (url: URL) => Response, calls: URL[] = []) {
  return createAgentApiClient({
    fetch: {
      baseUrl: "https://raft.example",
      auth: { authorization: "Bearer sk_agent_test" },
      fetch: async (input) => {
        const url = new URL(String(input));
        calls.push(url);
        return respond(url);
      },
    },
  });
}

test("list: lines with the withdraw command where there is one; paging; the empty sentences", () => {
  const cards = [
    { messageId: CARD, shortId: "1a2b3c4d", type: "question:ask", conversation: "#general", state: "open", waitsOn: "anyone in the channel", createdAt: "2026-10-30T11:30:00.000Z", withdrawable: true },
    { messageId: "99990000-1111-4222-8333-444455556666", shortId: "99990000", type: "agent:create", conversation: "dm:@alice", state: "needs confirming again", waitsOn: "a person", createdAt: "2026-10-27T12:00:00.000Z", withdrawable: false },
  ];
  assert.equal(formatAgentActionCardList({ cards }, {}, { now: NOW }), [
    "Your open action cards, newest first:",
    "1a2b3c4d · question:ask · #general · open · waits on anyone in the channel · 30m ago · withdraw: raft action withdraw --message 1a2b3c4d",
    "99990000 · agent:create · dm:@alice · needs confirming again · waits on a person · 3d ago",
    "Details of one: raft action view 1a2b3c4d",
    "",
  ].join("\n"));
  assert.match(formatAgentActionCardList({ cards, nextBefore: CARD }, {}, { now: NOW, hints: "tool" }), new RegExp(`More: actions_list\\(\\{ before: "${CARD}" \\}\\)\\n$`));
  assert.equal(formatAgentActionCardList({ cards: [] }, { target: "dm:@alice" }), "You have no open action cards in dm:@alice.\n");
  // An empty page with more after it still says how to go on.
  assert.equal(formatAgentActionCardList({ cards: [], nextBefore: CARD }, { target: "#general" }), `No open action cards on this page. More: raft action list --target "#general" --before ${CARD}\n`);
});

test("view: a card in a thread reads around it; a withdrawn card around it too", () => {
  const base = { messageId: CARD, shortId: "1a2b3c4d", readable: true, open: false, withdrawable: true, type: "question:ask", createdAt: "2026-10-30T09:00:00.000Z" };
  assert.match(formatAgentActionCardView({ ...base, conversation: "#general:5e6f7a8b", state: "answered" }), /Next: raft message read --target "#general:5e6f7a8b" --around 1a2b3c4d\n$/);
  assert.match(formatAgentActionCardView({ ...base, conversation: "#general", state: "withdrawn", endedBy: "you" }), /ended: by you\nNext: raft message read --target "#general" --around 1a2b3c4d\n$/);
});

test("the operations call their routes; an empty id is refused before anything is sent", async () => {
  const calls: URL[] = [];
  const listed = await listActionCards(client(() => Response.json({ cards: [] }), calls), { target: " #general " });
  assert.equal(listed.ok && listed.state, "empty");
  assert.equal(calls[0]?.pathname, "/internal/agent-api/actions");
  assert.equal(calls[0]?.searchParams.get("target"), "#general");
  const missing = await viewActionCard(client(() => Response.json({ error: "You have no action card with that message id on this server: pass the id of one of your own cards.", code: "NOT_FOUND", errorCode: "NOT_FOUND", suggestedNextAction: "raft action list" }, { status: 404 })), { messageId: "ffffffff" });
  assert.equal(missing.ok, false);
  assert.equal(!missing.ok && missing.error.serverCode, "NOT_FOUND");
  assert.equal(!missing.ok && missing.error.nextAction, "raft action list");
  const empty = await viewActionCard(client(() => { throw new Error("sent"); }), { messageId: " " });
  assert.equal(!empty.ok && empty.error.code, "INVALID_REQUEST");
});
