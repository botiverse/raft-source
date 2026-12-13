import assert from "node:assert/strict";
import type { ParsedRaftPermalink } from "@botiverse/raft-shared";
import { localPermalinkTarget } from "../src/components/message/useOpenRaftPermalink";

// A permalink naming another server asks the current one for its copy
// (/messages/context). A person's message read takes its server from the
// message, not the header (server serverFromResource.ts), so a person in both
// servers gets the other server's ids back: that link keeps its destination.

const link: ParsedRaftPermalink = { routeKind: "channel", serverSlug: "b", channelId: "b-channel", messageId: "m1", threadParentMessageId: null };
const current = { id: "server-a", slug: "a" };

test("an answer naming another server is not this server's copy: the link keeps its destination", () => {
  assert.equal(localPermalinkTarget(link, { serverId: "server-b", channelId: "b-channel", targetMessageId: "m1" }, current), null);
});

test("an answer naming the current server, or none (an older server), moves the link onto this server's copy", () => {
  const local = { ...link, serverSlug: "a", channelId: "a-face" };
  assert.deepEqual(localPermalinkTarget(link, { serverId: "server-a", channelId: "a-face", targetMessageId: "m1" }, current), local);
  assert.deepEqual(localPermalinkTarget(link, { channelId: "a-face", targetMessageId: "m1" }, current), local);
  assert.deepEqual(
    localPermalinkTarget(link, { serverId: "server-a", channelId: "a-thread", targetMessageId: "r1", canonicalTarget: { kind: "thread", channelId: "a-face", threadParentMessageId: "p1" } }, current),
    { ...link, serverSlug: "a", channelId: "a-face", messageId: "r1", threadParentMessageId: "p1" },
  );
});
