import assert from "node:assert/strict";
import { askOtherServers } from "../src/components/deeplinks/otherServerMessageLink";

// A link the current server can't show asks the reader's other servers for
// /messages/context. A person's message read takes its server from the
// message, not the header (server serverFromResource.ts), so the first server
// asked answers even for a message that lives in another one: the link must
// open under the server the answer names.

const A = { id: "server-a", slug: "a" };
const B = { id: "server-b", slug: "b" };
const C = { id: "server-c", slug: "c" };

function asker(answers: Record<string, { serverId?: string; channelId: string } | "refused">) {
  const asked: string[] = [];
  const ask = async (server: { id: string }) => {
    asked.push(server.id);
    const answer = answers[server.id];
    if (!answer || answer === "refused") throw new Error("404");
    return answer;
  };
  return { asked, ask };
}

test("the first server asked answers naming another of the reader's servers: that one opens, nothing more is asked", async () => {
  const { asked, ask } = asker({ [A.id]: { serverId: B.id, channelId: "b-channel" }, [B.id]: { serverId: B.id, channelId: "b-channel" } });
  const found = await askOtherServers([A, B, C], ask, () => true);
  assert.equal(found?.server, B);
  assert.equal(found?.answer.channelId, "b-channel");
  assert.deepEqual(asked, [A.id]);
});

test("an answer naming no server (an older server) opens under the server asked, as before", async () => {
  const { asked, ask } = asker({ [A.id]: "refused", [B.id]: { channelId: "b-channel" } });
  const found = await askOtherServers([A, B, C], ask, () => true);
  assert.equal(found?.server, B);
  assert.deepEqual(asked, [A.id, B.id]);
});

test("an answer naming a server that isn't one of those asked is a miss: the next is asked", async () => {
  const { asked, ask } = asker({ [A.id]: { serverId: "current-server", channelId: "x" }, [B.id]: { serverId: B.id, channelId: "b-channel" } });
  const found = await askOtherServers([A, B], ask, () => true);
  assert.equal(found?.server, B);
  assert.deepEqual(asked, [A.id, B.id]);
});

test("nothing answers, or the ask is called off: no server", async () => {
  assert.equal(await askOtherServers([A, B], asker({}).ask, () => true), null);
  const { asked, ask } = asker({ [A.id]: "refused", [B.id]: { serverId: B.id, channelId: "b" } });
  assert.equal(await askOtherServers([A, B], ask, () => false), null);
  assert.deepEqual(asked, [A.id]);
});
