// `raft message edit` and `raft message delete` in the guide's Messages entry
// (#proj-chat:#56): only where the Server has message editing on
// (`message_edit_delete_v0`, the guide option `messageEditDelete`); off or
// absent, the entry reads as it always has.
import assert from "node:assert/strict";

import { buildRaftCliGuideSections } from "./raftCliGuide";

const identity = { handle: "alice", displayName: "Alice" };

test("messageEditDelete on: the Messages entry lists both commands and what they replace", () => {
  for (const audience of ["managed-runner", "self-hosted-runner"] as const) {
    const text = buildRaftCliGuideSections({ audience, identity, messageEditDelete: true }).communication;
    assert.ok(text.includes("`raft message forward` (shows messages to a conversation that can't see where they were posted), `raft message edit` and `raft message delete` (your own message, shortly after sending it; the limit is in its `--help`; use them instead of a second message that corrects the first). To catch up,"), audience);
  }
});

test("messageEditDelete off or absent: the entry is unchanged and names neither command", () => {
  const absent = buildRaftCliGuideSections({ audience: "managed-runner", identity }).communication;
  assert.equal(buildRaftCliGuideSections({ audience: "managed-runner", identity, messageEditDelete: false }).communication, absent);
  assert.ok(absent.includes("`raft message forward` (shows messages to a conversation that can't see where they were posted). To catch up,"));
  assert.ok(!absent.includes("raft message edit") && !absent.includes("raft message delete"));
});
