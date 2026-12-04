import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import { externalFreezeUpcomingAt, isExternalFreezeActive, jointConvertErrorText, jointDisconnectErrorText, jointInviteAcceptErrorMessage, orphanedJointDisconnectErrorText } from "../src/utils/jointChannelLimit";
import { en as enMessages } from "../src/i18n/messages/en";

const deadline = "2027-01-04T00:00:00.000Z";
const deadlineMs = Date.parse(deadline);

test("external channel freeze: any channel this server is frozen out of is read-only from externalFreezeAt", () => {
  const ordinary = { type: "private", externalFreezeAt: deadline };
  assert.equal(isExternalFreezeActive(ordinary, deadlineMs - 1), false);
  assert.equal(externalFreezeUpcomingAt(ordinary, deadlineMs - 1), deadline, "the notice before it");
  assert.equal(isExternalFreezeActive(ordinary, deadlineMs), true, "an ordinary channel too, not only a joint");
  assert.equal(externalFreezeUpcomingAt(ordinary, deadlineMs), null);
  assert.equal(isExternalFreezeActive({ type: "joint", externalFreezeAt: deadline }, deadlineMs), true);
  // Not over: the server sends no time, and nothing changes.
  assert.equal(isExternalFreezeActive({ type: "private", externalFreezeAt: null }, deadlineMs), false);
  assert.equal(externalFreezeUpcomingAt({ type: "private" }, deadlineMs), null);
});

// Refusal P3 slice B3 (#wg-ax:#13): the accept route's codes, the joint
// limits and the guest refusals only picked wording; the server's sentence is
// shown instead (it already keeps the host's plan from another organisation).
test("a failed joint invite accept shows the server's sentence, in both shapes", () => {
  const en = createIntl({ locale: "en", messages: enMessages as Record<string, string> });
  const refusal = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });
  const outsider = "This channel's server can't connect more servers right now. Ask the person who invited you.";
  // The new shape: a sentence beside the code, whatever the code (listed or not).
  assert.equal(jointInviteAcceptErrorMessage(refusal(409, { error: outsider, code: "joint_channel_plan_limit_reached" }), en.formatMessage), outsider);
  assert.equal(jointInviteAcceptErrorMessage(refusal(409, { error: "Joint channels are limited to 30 servers.", code: "joint_server_limit" }), en.formatMessage), "Joint channels are limited to 30 servers.");
  assert.equal(jointInviteAcceptErrorMessage(refusal(409, { error: "This server is already in a channel shared with another server or guests. Upgrade it to connect it to more.", code: "free_external_limit", limitSide: "connecting" }), en.formatMessage), "This server is already in a channel shared with another server or guests. Upgrade it to connect it to more.");
  assert.equal(jointInviteAcceptErrorMessage(refusal(404, { code: "joint_invite_not_found", error: "Joint channel invite not found" }), en.formatMessage), "Joint channel invite not found");
  // A codeless sentence (the name collision) as sent.
  assert.equal(jointInviteAcceptErrorMessage(refusal(409, { error: "Channel name \"ops\" is already taken" }), en.formatMessage), "Channel name \"ops\" is already taken");
  // The old shape (the code as `error`), a 5xx and no answer: the generic line.
  assert.equal(jointInviteAcceptErrorMessage(refusal(409, { error: "joint_invite_not_acceptable" }), en.formatMessage), enMessages["channel.joint.acceptFailed"]);
  assert.equal(jointInviteAcceptErrorMessage(refusal(500, { error: "Failed to accept joint channel invite" }), en.formatMessage), enMessages["channel.joint.acceptFailed"]);
  assert.equal(jointInviteAcceptErrorMessage(new Error("network"), en.formatMessage), enMessages["channel.joint.acceptFailed"]);
});

test("converting and disconnecting a joint channel: the server's sentence; the old shape and a 5xx get the local line", () => {
  const en = createIntl({ locale: "en", messages: enMessages as Record<string, string> });
  const refusal = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });
  const partyLimit = "#launch has too many guests for another server to connect. Remove some guests, then try again.";
  const guests = "#launch has guests, so this server can't disconnect from it. Remove the guests first, or archive the channel.";
  assert.equal(jointConvertErrorText(refusal(409, { error: partyLimit, code: "joint_party_limit" }), en.formatMessage), partyLimit);
  assert.equal(jointConvertErrorText(refusal(409, { error: "joint_party_limit" }), en.formatMessage), enMessages["channel.edit.failedConvertJoint"]);
  assert.equal(jointDisconnectErrorText(refusal(409, { error: guests, code: "guests_present" }), "Acme", en.formatMessage), guests);
  assert.equal(jointDisconnectErrorText(refusal(409, { error: "guests_present" }), "Acme", en.formatMessage), "Couldn't disconnect Acme. Try again.");
  assert.equal(jointDisconnectErrorText(refusal(500, { error: "Failed to disconnect joint channel" }), "Acme", en.formatMessage), "Couldn't disconnect Acme. Try again.");
  assert.equal(orphanedJointDisconnectErrorText(refusal(409, { error: guests, code: "guests_present" }), en.formatMessage), guests);
  assert.equal(orphanedJointDisconnectErrorText(refusal(409, { error: "guests_present" }), en.formatMessage), enMessages["settings.orphanedJointChannels.failedDisconnect"]);
  assert.equal(orphanedJointDisconnectErrorText(new Error("network"), en.formatMessage), enMessages["settings.orphanedJointChannels.failedDisconnect"]);
});
