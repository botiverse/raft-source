/**
 * The membership half of an action card's pre-check (useActionCardAccess): a
 * card whose carrier channel the viewer is outside of reads "Join {channel}
 * to run this." (`actionCard.blocked.notMember`; `{channel}` is the carrier's
 * channelDisplayName label, "Join #general to run this.") instead of offering its
 * action. An agent's Lounge has no members among people and nothing to join:
 * the card never says so there.
 */
import assert from "node:assert/strict";
import { isActionCardOperableFromPeerServer, isOutsideActionCardCarrier } from "../src/components/actions/actionCardCarrierAccess";

const channel = { type: "channel" as const, joined: true, loungeAgentId: null };
const lounge = { type: "channel" as const, joined: false, loungeAgentId: "agent-1" };

test("in an agent's Lounge nobody is asked to join, member of it or not", () => {
  assert.equal(isOutsideActionCardCarrier(lounge, "member"), false, "not a member: people are not members of a Lounge");
  assert.equal(isOutsideActionCardCarrier({ ...lounge, joined: true }, "member"), false, "an older server's member");
  assert.equal(isOutsideActionCardCarrier({ ...lounge, joined: undefined }, "member"), false);
});

test("any other channel is as before: joined, a DM, or a server owner or admin", () => {
  assert.equal(isOutsideActionCardCarrier(channel, "member"), false);
  assert.equal(isOutsideActionCardCarrier({ ...channel, joined: false }, "member"), true);
  assert.equal(isOutsideActionCardCarrier({ ...channel, joined: undefined }, "member"), true, "membership not known yet");
  assert.equal(isOutsideActionCardCarrier({ ...channel, type: "private", joined: false }, "member"), true);
  assert.equal(isOutsideActionCardCarrier({ ...channel, joined: false }, "owner"), false);
  assert.equal(isOutsideActionCardCarrier({ ...channel, joined: false }, "admin"), false);
  assert.equal(isOutsideActionCardCarrier({ ...channel, type: "dm", joined: undefined }, "member"), false);
  assert.equal(isOutsideActionCardCarrier(undefined, "owner"), true, "a channel the store does not know");
});

// A card from another server, viewed through a joint channel (useActionCardAccess): operable there only for the
// types sent through the card's own routes (a question card), by a non-guest member of the target server, on a joint
// carrier the target server is an active side of.
const PEER_VIEW_TARGET = "server-peer";
const peerViewJointServers = [
  { serverId: "server-host", serverName: "Acme", serverSlug: "acme", role: "host", status: "active" },
  { serverId: PEER_VIEW_TARGET, serverName: "Peer Co", serverSlug: "peer", role: "participant", status: "active" },
];

test("isActionCardOperableFromPeerServer: question cards only, a non-guest member of the target, on a joint carrier it is an active side of", () => {
  const carrierChannel = { type: "joint" as const, jointServers: peerViewJointServers as never };
  const base = { actionType: "question:ask", targetServerId: PEER_VIEW_TARGET, targetServerRole: "member", carrierChannel };
  assert.equal(isActionCardOperableFromPeerServer(base), true);
  assert.equal(isActionCardOperableFromPeerServer({ ...base, targetServerRole: null }), false, "not a member there");
  assert.equal(isActionCardOperableFromPeerServer({ ...base, targetServerRole: "guest" }), false, "a Guest there");
  assert.equal(isActionCardOperableFromPeerServer({ ...base, targetServerId: null }), false, "no target server");
  for (const actionType of ["channel:create", "agent:create", "agent:migrate", "channel:invite_external", "seats:add", "plan:upgrade", "feedback:submit", "request:prepare", "assistant:owner_action"]) {
    assert.equal(isActionCardOperableFromPeerServer({ ...base, actionType }), false, actionType);
  }
  assert.equal(isActionCardOperableFromPeerServer({ ...base, carrierChannel: { type: "joint", jointServers: [{ ...peerViewJointServers[1], status: "pending" }] as never } }), false, "a pending side");
  assert.equal(isActionCardOperableFromPeerServer({ ...base, carrierChannel: { type: "joint", jointPeerServerId: PEER_VIEW_TARGET, jointPeerStatus: "active" } }), true, "the older peer fields");
  assert.equal(isActionCardOperableFromPeerServer({ ...base, carrierChannel: undefined }), false, "a carrier unknown to the store");
});
