/**
 * Where a channel thread ref in a message opens for this reader (#triage:#799):
 * another server's ref to one of the reader's joint channels opens in the
 * reader's own copy; one naming no joint channel of theirs stays on the
 * author's server; a same-server ref is as named. The drawn chips are covered
 * in loungeRefs.behavior.test.tsx.
 */
import assert from "node:assert/strict";
import type { Channel } from "../src/store/channelStore";
import { threadRefRouteForReader } from "../src/utils/refTarget";

const JOINT = {
  id: "joint-nut-a",
  name: "anton-x-raft-local",
  type: "joint",
  jointServers: [
    { serverId: "server-raft", serverName: "Raft", serverSlug: "raft", role: "host", status: "active", channelName: "Anton-X-Raft" },
    { serverId: "server-nut-a", serverName: "NUT.A", serverSlug: "nut-a", role: "participant", status: "active", isCurrentServer: true, channelName: "anton-x-raft-local" },
  ],
} as Channel;

test("threadRefRouteForReader: joint → reader's server, no joint → author's server, same server → as named", () => {
  assert.deepEqual(
    threadRefRouteForReader({ refAuthorityServerSlug: "raft", currentServerSlug: "nut-a", channels: [JOINT], parentChannelName: "anton-x-raft" }),
    { serverSlug: "nut-a", parentChannelName: JOINT.name, parentChannelId: JOINT.id },
  );
  assert.deepEqual(
    threadRefRouteForReader({ refAuthorityServerSlug: "other", currentServerSlug: "nut-a", channels: [JOINT], parentChannelName: "Anton-X-Raft" }),
    { serverSlug: "other", parentChannelName: "Anton-X-Raft", parentChannelId: null },
  );
  assert.deepEqual(
    threadRefRouteForReader({ refAuthorityServerSlug: "nut-a", currentServerSlug: "nut-a", channels: [JOINT], parentChannelName: "general", localParentChannelId: "general-id" }),
    { serverSlug: "nut-a", parentChannelName: "general", parentChannelId: "general-id" },
  );
  assert.equal(threadRefRouteForReader({ channels: [JOINT], parentChannelName: "x" }), null);
});
