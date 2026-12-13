import assert from "node:assert/strict";
import { test } from "vitest";

import { COLUMN_ZERO_CAPABILITY, MESSAGE_FRAMES_CAPABILITY, messageFramesClientCapabilities, RAFT_CLIENT_CAPABILITIES_HEADER, RAFT_MESSAGE_FRAMES_WRITING } from "@botiverse/raft-shared";

import { requestColumnZero, requestMessageFrames } from "./requestMessageFrames";

function request(capabilities?: string) {
  return { header: (name: string) => (name.toLowerCase() === RAFT_CLIENT_CAPABILITIES_HEADER.toLowerCase() ? capabilities : undefined) };
}

test("requestMessageFrames: the frames writing only for a request that declares message-frames; a missing or unreadable header is the writing from before", () => {
  assert.equal(MESSAGE_FRAMES_CAPABILITY, "message-frames@1");
  for (const declared of ["message-frames@1", "manual-context-v1,message-frames@1", "inbox-items@1, message-frames@1 ,proc@1", "message-frames@2"]) {
    assert.equal(requestMessageFrames(request(declared)), true, declared);
  }
  for (const declared of [undefined, "", "manual-context-v1", "message-frames", "message-frames@0", "message-frames@1x", "message-frames@", "xmessage-frames@1", "message-frames@1;", "MESSAGE-FRAMES@1", "frames=1"]) {
    assert.equal(requestMessageFrames(request(declared)), false, String(declared));
  }
});

test("a client declares message-frames exactly when it is built with the frames writing on", () => {
  assert.deepEqual(messageFramesClientCapabilities(), RAFT_MESSAGE_FRAMES_WRITING ? [MESSAGE_FRAMES_CAPABILITY] : []);
});

test("requestColumnZero: only for a request that declares column-zero; a missing header, another spelling or another token is not one", () => {
  assert.equal(COLUMN_ZERO_CAPABILITY, "column-zero@1");
  for (const declared of ["column-zero@1", "manual-context-v1,column-zero@1", "inbox-items@1, column-zero@1 ,proc@1", " column-zero@1 ", "column-zero@2"]) {
    assert.equal(requestColumnZero(request(declared)), true, declared);
  }
  for (const declared of [undefined, "", "manual-context-v1", "column-zero", "column-zero@0", "column-zero@1x", "column-zero@", "xcolumn-zero@1", "column-zero@1;", "COLUMN-ZERO@1", "Column-Zero@1", "column_zero@1", "message-frames@1"]) {
    assert.equal(requestColumnZero(request(declared)), false, String(declared));
  }
  // Each token is read on its own: one does not stand for the other.
  assert.equal(requestMessageFrames(request("column-zero@1")), false);
  assert.equal(requestColumnZero(request("message-frames@1")), false);
});
