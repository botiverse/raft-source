// Add › Install from a share link reads the invite token out of what was pasted (features/apps/shareLinkInviteToken.ts):
// a link made by buildIntegrationInviteUrl on any Raft address, with or without its scheme; anything else is not one.
import assert from "node:assert/strict";
import { test } from "vitest";
import { buildIntegrationInviteUrl } from "@botiverse/raft-shared";
import { shareLinkInviteToken } from "../src/features/apps/shareLinkInviteToken";

test("a share link gives its token, from any Raft address, as the link builder writes it", () => {
  assert.equal(shareLinkInviteToken(buildIntegrationInviteUrl("https://raft.build", "k7Q2-9xPm")), "k7Q2-9xPm");
  assert.equal(shareLinkInviteToken(buildIntegrationInviteUrl("https://staging.example.test/", "a b/c")), "a b/c");
  assert.equal(shareLinkInviteToken("  https://raft.build/integration-invites/k7Q2-9xPm  "), "k7Q2-9xPm");
  // A trailing slash, a query or a fragment don't change the token.
  assert.equal(shareLinkInviteToken("https://raft.build/integration-invites/k7Q2-9xPm/"), "k7Q2-9xPm");
  assert.equal(shareLinkInviteToken("https://raft.build/integration-invites/k7Q2-9xPm?from=chat#x"), "k7Q2-9xPm");
  // Copied without its scheme; or over http (a local server).
  assert.equal(shareLinkInviteToken("raft.build/integration-invites/k7Q2-9xPm"), "k7Q2-9xPm");
  assert.equal(shareLinkInviteToken("http://127.0.0.1:5173/integration-invites/k7Q2"), "k7Q2");
});

test("anything that isn't a share link gives none", () => {
  for (const pasted of [
    "",
    "   ",
    "k7Q2-9xPm",
    "https://raft.build/a/retro-board/k7Q2-9xPm",
    "https://raft.build/integration-invites/",
    "https://raft.build/integration-invites/k7Q2/extra",
    "https://raft.build/s/launch/integration-invites/k7Q2",
    "ftp://raft.build/integration-invites/k7Q2",
    "javascript:alert(1)//integration-invites/k7Q2",
    "https://raft.build/integration-invites/%E0%A4%A",
  ]) {
    assert.equal(shareLinkInviteToken(pasted), null, JSON.stringify(pasted));
  }
});
