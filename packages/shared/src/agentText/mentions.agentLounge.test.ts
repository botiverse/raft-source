// Agent Lounge (#proj-chat:#15, #44): a person or agent mentioned in a top-level message of
// another agent's lounge is never deliverable, so the send result offers no
// recovery for it but a reply in one of the lounge's threads.
import assert from "node:assert/strict";

import { AGENT_LOUNGE_EXCLUDED_MENTION_REASON, formatAgentPendingMentionActions } from "./mentions";

test("a lounge-excluded mention says why and offers no notify", () => {
  const id = "00000000-1111-2222-3333-444444444444";
  const text = formatAgentPendingMentionActions([
    { resolutionId: id, messageId: "m-1", targetType: "agent", targetHandle: "bob", reason: AGENT_LOUNGE_EXCLUDED_MENTION_REASON, availableActions: [], expiresAt: null },
  ], { source: "send" });
  assert.ok(text.includes("- @bob — status=not_queued\n  reason: lounge_agent_excluded\n"), text);
  assert.ok(text.includes("  pending action: none; a top-level message in an agent's lounge reaches only that lounge's own agent"), text);
  assert.ok(text.includes("mention them in a reply in one of the lounge's threads"), text);
  assert.ok(!text.includes(id), "no pending action id to act on");
});
