// An SDK built with the frames writing off declares no message-frames: the
// token is derived from the writers' switch (messageFramesClientCapabilities).
// The switch-on case is index.test.ts.
import assert from "node:assert/strict";
import { test, vi } from "vitest";

vi.mock("../../shared/src/agentText/attachedFrames", async (original) => ({
  ...(await original() as Record<string, unknown>),
  RAFT_MESSAGE_FRAMES_WRITING: false,
}));

import { sdkRequestHeaders } from "./client";

test("with the frames writing off, the SDK declares no message-frames and keeps its other tokens", () => {
  assert.equal(sdkRequestHeaders()["x-raft-client-capabilities"], "manual-context-v1,message-resolve-body-pages@1");
});
