// #proj-raft-computer:#185: the daemon holds every frame off this server's
// pre-ready list until its `ready` has gone out (daemon connection.ts send).
// It keeps its own copy of the list (the daemon ships without this package):
// the two must name the same frame types, or the daemon either sends a frame
// this server drops or holds back one it would have handled.
import assert from "node:assert/strict";
import { test } from "vitest";

import { DAEMON_PRE_READY_ALLOWED_FRAME_TYPES, PRE_READY_CARRIED_FRAME_TYPES } from "../../../daemon/src/preReadyFrames";
import { PRE_READY_ALLOWED_FRAME_CLASS } from "./readyAdmission";

test("the daemon's pre-ready list is exactly this server's PRE_READY_ALLOWED_FRAME_CLASS", () => {
  assert.deepEqual([...DAEMON_PRE_READY_ALLOWED_FRAME_TYPES].sort(), [...PRE_READY_ALLOWED_FRAME_CLASS.keys()].sort());
});

test("a frame the daemon carries to the next socket is one this server drops before ready", () => {
  for (const type of PRE_READY_CARRIED_FRAME_TYPES) assert.equal(PRE_READY_ALLOWED_FRAME_CLASS.has(type), false, type);
});
