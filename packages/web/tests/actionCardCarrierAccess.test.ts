/**
 * The membership half of an action card's pre-check (useActionCardAccess): a
 * card whose carrier channel the viewer is outside of reads "Join #{channel}
 * to run this." (`actionCard.blocked.notMember`) instead of offering its
 * action. An agent's Lounge has no members among people and nothing to join:
 * the card never says so there.
 */
import assert from "node:assert/strict";
import { isOutsideActionCardCarrier } from "../src/components/actions/actionCardCarrierAccess";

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
