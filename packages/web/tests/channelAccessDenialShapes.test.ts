import assert from "node:assert/strict";
import { AxiosError, AxiosHeaders } from "axios";
import { isChannelAccessDenial } from "../src/store/channelAccessLoss";

// A channel access denial in both shapes (#wg-ax:#13 P3 slice B1): today's
// codeless bodies, and the code the server slice will give them. Any other
// 403/404 (not a member of the server, an unknown server, another code) is
// not a channel loss.

function refusal(status: number, data: unknown): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError("refused", String(status), config, undefined, { status, statusText: "", headers: {}, config, data });
}

test("old shape: the codeless 403 and 404 sentences are a channel denial", () => {
  assert.equal(isChannelAccessDenial(refusal(403, { error: "Access denied" })), true);
  assert.equal(isChannelAccessDenial(refusal(403, { error: "You do not have access to this channel" })), true);
  assert.equal(isChannelAccessDenial(refusal(404, { error: "Channel not found or not visible" })), true);
  assert.equal(isChannelAccessDenial(refusal(404, { error: "Channel not found" })), true);
});

test("old shape: another codeless sentence, or a sentence at the other status, is not", () => {
  assert.equal(isChannelAccessDenial(refusal(403, { error: "Not a member of this server" })), false);
  assert.equal(isChannelAccessDenial(refusal(404, { error: "Access denied" })), false);
  assert.equal(isChannelAccessDenial(refusal(500, { error: "Channel not found" })), false);
});

test("new shape: the listed code at its status is a denial, whatever the sentence", () => {
  assert.equal(isChannelAccessDenial(refusal(403, { code: "channel_access_lost", errorCode: "channel_access_lost", error: "You're no longer in this channel." })), true);
  assert.equal(isChannelAccessDenial(refusal(404, { code: "channel_not_found", errorCode: "channel_not_found", error: "Channel not found or not visible" })), true);
});

test("new shape: any other code, or a code at the other status, is not a denial (even with a denial's sentence)", () => {
  assert.equal(isChannelAccessDenial(refusal(403, { code: "email_verification_required", error: "Access denied" })), false);
  assert.equal(isChannelAccessDenial(refusal(404, { code: "server_not_found", error: "Channel not found" })), false);
  assert.equal(isChannelAccessDenial(refusal(404, { code: "channel_access_lost", error: "Access denied" })), false);
  assert.equal(isChannelAccessDenial(refusal(403, { code: "channel_not_found", error: "Channel not found" })), false);
});

test("errorCode without code reads as codeless: only the sentence decides", () => {
  assert.equal(isChannelAccessDenial(refusal(403, { errorCode: "channel_access_lost", error: "Access denied" })), true);
  assert.equal(isChannelAccessDenial(refusal(403, { errorCode: "channel_access_lost", error: "You're no longer in this channel." })), false);
});

test("not an HTTP answer: no denial", () => {
  assert.equal(isChannelAccessDenial(new Error("Network Error")), false);
  assert.equal(isChannelAccessDenial(null), false);
});
