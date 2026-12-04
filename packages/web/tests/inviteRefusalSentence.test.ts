import assert from "node:assert/strict";
import "./helpers/domSetup";
import { approverErrorMessage, inviteeErrorMessage } from "../src/components/externalInvite/externalInviteAccept";
import {
  connectRefusalMessage,
  hostConnectRequestError,
  memberConnectRefusalRowState,
  memberConnectRequestError,
} from "../src/components/channel/memberConnect";
import { refusalSentenceOf } from "../src/utils/apiErrorResponse";

// Refusal P3 slice B3 (#wg-ax:#13): external invites and joint connects show
// the server's sentence; they act only on listed codes (free_external_limit's
// Upgrade, already_connected, channel_archived) and on the status. Both body
// shapes: the new one (a sentence beside the code) and the old one (the code
// as `error`, no sentence).

const refusal = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });
const NOT_ADMIN = "You're no longer an owner or admin of Beta, so it wasn't connected.";

test("a refusal's sentence: a 4xx's showable `error`, never a code, a 5xx's text or no answer", () => {
  assert.equal(refusalSentenceOf(refusal(409, { error: NOT_ADMIN, code: "server_admin_required" })), NOT_ADMIN);
  assert.equal(refusalSentenceOf(refusal(409, { error: "  A sentence with spaces.  " })), "A sentence with spaces.");
  assert.equal(refusalSentenceOf(refusal(409, { error: "server_admin_required" })), null, "the old shape: the code as error");
  assert.equal(refusalSentenceOf(refusal(400, { error: "Run raft channel join --target x first." })), null, "names a command");
  assert.equal(refusalSentenceOf(refusal(500, { error: "Failed to accept invite" })), null);
  assert.equal(refusalSentenceOf(new Error("Network Error")), null);
});

test("the invitee's and the approver's banners say the server's sentence, else a line by status", () => {
  const busy = "This channel is being converted. Try again in a moment.";
  assert.deepEqual(inviteeErrorMessage(refusal(409, { error: busy, code: "channel_conversion_in_progress" }), "connect", null), { text: busy, id: "externalInvite.error.generic", upgrade: false });
  assert.deepEqual(inviteeErrorMessage(refusal(409, { error: "channel_conversion_in_progress" }), "connect", null), { text: null, id: "externalInvite.error.generic", upgrade: false });
  assert.deepEqual(inviteeErrorMessage(refusal(429, {}), "guest", null), { text: null, id: "externalInvite.error.tooManyAttempts", upgrade: false });
  assert.deepEqual(approverErrorMessage(refusal(409, { error: busy, code: "channel_conversion_in_progress" }), null), { text: busy, id: "serverConnectRequest.error.generic", upgrade: false });
  assert.deepEqual(approverErrorMessage(refusal(409, { error: "channel_full" }), null), { text: null, id: "serverConnectRequest.error.generic", upgrade: false });
});

test("free_external_limit (listed) still decides Upgrade: only the connecting server's own limit, on a server the caller has", () => {
  const limit = (limitSide: string, limitServerId: string | null) => refusal(409, { error: "This server is already in a channel shared with another server or guests. Upgrade it to connect it to more.", code: "free_external_limit", limitSide, limitServerId });
  const mine = { id: "s-beta", plan: "free" };
  assert.equal(inviteeErrorMessage(limit("connecting", "s-beta"), "connect", mine).upgrade, "external_channel_free_limit");
  assert.equal(inviteeErrorMessage(limit("host", "s-host"), "connect", mine).upgrade, false, "the host's limit");
  assert.equal(inviteeErrorMessage(limit("connecting", "s-beta"), "guest", mine).upgrade, false, "a guest only meets the host's");
  assert.equal(approverErrorMessage(limit("connecting", "s-beta"), mine).upgrade, "external_channel_free_limit");
  // The old shape (the code as error, no side): the plan decides, as before.
  assert.equal(inviteeErrorMessage(refusal(409, { error: "free_external_limit" }), "connect", mine).upgrade, "external_channel_free_limit");
  assert.equal(inviteeErrorMessage(refusal(409, { error: "free_external_limit" }), "connect", { id: "s-beta", plan: "pro" }).upgrade, false);
  assert.equal(inviteeErrorMessage(limit("connecting", "s-beta"), "connect", mine).text, "This server is already in a channel shared with another server or guests. Upgrade it to connect it to more.");
});

test("a whole connect refused closes the form by status (403, 404) or channel_archived (listed), not by an unlisted code", () => {
  const guestComputer = "You have a computer attached to this channel's host server. Disconnect it there first, then connect your server.";
  assert.deepEqual(memberConnectRequestError(refusal(409, { error: guestComputer, code: "guest_has_computer" })), { text: guestComputer, id: "serverConnectRequest.error.generic", upgrade: false, closed: false });
  assert.deepEqual(memberConnectRequestError(refusal(400, { error: "channel_not_invitable" })), { text: null, id: "serverConnectRequest.error.generic", upgrade: false, closed: false });
  // A closed form says so in its own words, whatever the route's sentence.
  assert.deepEqual(memberConnectRequestError(refusal(403, { error: "Only members of this channel can connect servers to it." })), { text: null, id: "channel.memberConnect.error.notAllowed", upgrade: false, closed: true });
  assert.deepEqual(memberConnectRequestError(refusal(404, {})), { text: null, id: "channel.memberConnect.error.notAllowed", upgrade: false, closed: true });
  assert.equal(memberConnectRequestError(refusal(429, {})).id, "externalInvite.error.tooManyAttempts");
  assert.equal(hostConnectRequestError(refusal(409, { error: "This channel is archived.", code: "channel_archived" })).closed, true);
  assert.equal(hostConnectRequestError(refusal(409, { error: "channel_archived" })).closed, true, "the old shape");
  assert.equal(hostConnectRequestError(refusal(400, { error: "Only regular channels can be shared.", code: "channel_not_invitable" })).closed, false);
});

test("one server refused: its sentence; the row is connected on already_connected (listed) and can't be chosen again after a 403", () => {
  const row = (status: number, error: string, code?: string) => ({ serverId: "s-beta", state: "refused" as const, status, error, ...(code ? { code } : {}) });
  assert.equal(connectRefusalMessage(row(403, NOT_ADMIN, "server_admin_required")).text, NOT_ADMIN);
  assert.equal(connectRefusalMessage(row(403, "server_admin_required")).text, null, "the old shape: the local line");
  assert.equal(memberConnectRefusalRowState(row(409, "Beta is already connected.", "already_connected")), "connected");
  assert.equal(memberConnectRefusalRowState(row(403, NOT_ADMIN, "server_admin_required")), "notAdmin");
  assert.equal(memberConnectRefusalRowState(row(403, "server_admin_required")), "notAdmin", "by status, in both shapes");
  assert.equal(memberConnectRefusalRowState(row(409, "This channel has no room for more people outside the server.", "channel_full")), null);
});
