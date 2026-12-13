import assert from "node:assert/strict";

import { inboxRouteForPath, routeFamilyForPath } from "./agentCredentialProxy";

// Locks the attachment-comments classifier ordering (PR3 review finding):
// the comments-specific match must sit ABOVE the generic
// `/internal/agent-api/attachments/*` match or it is unreachable.
test("proxy routeFamilyForPath classifies attachment comments ahead of generic attachments", () => {
  assert.equal(
    routeFamilyForPath("/internal/agent-api/attachments/00000000-0000-4000-8000-000000000001/comments"),
    "agent-api/attachments/comments",
  );
  assert.equal(
    routeFamilyForPath("/internal/agent-api/attachments/00000000-0000-4000-8000-000000000001"),
    "agent-api/attachments",
  );
});

test("proxy routeFamilyForPath classifies thread list separately from thread unfollow", () => {
  assert.equal(routeFamilyForPath("/internal/agent-api/threads"), "threads");
  assert.equal(routeFamilyForPath("/internal/agent-api/threads/unfollow"), "threads/unfollow");
});

// R6-2 (#proj-deploy:#41): the proxy span names which inbox call it is, so
// `inbox check` (conversations) is counted apart from reads and the daemon's rows ask.
test("proxy inboxRouteForPath names each inbox call from a closed set", () => {
  assert.equal(inboxRouteForPath("/internal/agent-api/inbox/conversations"), "conversations");
  assert.equal(inboxRouteForPath("/internal/agent-api/inbox/read"), "read");
  assert.equal(inboxRouteForPath("/internal/agent-api/inbox/rows"), "rows");
  assert.equal(inboxRouteForPath("/internal/agent-api/inbox"), "pending");
  assert.equal(inboxRouteForPath("/internal/agent-api/inbox/app-mute"), "app-mute");
  assert.equal(inboxRouteForPath("/internal/agent-api/inbox/secret-token-abc"), "other");
  assert.equal(inboxRouteForPath("/internal/agent-api/inbox/read/extra"), "other");
});
