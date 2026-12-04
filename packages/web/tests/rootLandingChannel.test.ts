import assert from "node:assert/strict";
import { rootLandingChannelId } from "../src/store/rootConversation";

// Task #643: a new device has no remembered conversation, so the root redirects
// to the list's first channel. The list includes archived channels, and an
// existing member's oldest one is the onboarding channel once it is archived.
test("the root skips an archived onboarding channel and lands on the next channel", () => {
  const channels = [
    { id: "onboarding-artea", archivedAt: "2026-10-20T08:00:00.000Z" },
    { id: "old-archived", archivedAt: "2026-10-21T08:00:00.000Z" },
    { id: "general", archivedAt: null },
    { id: "dev" },
  ];
  assert.equal(rootLandingChannelId(channels), "general");
});

test("a new member's active onboarding channel still opens first", () => {
  const channels = [
    { id: "onboarding-new", archivedAt: null },
    { id: "general", archivedAt: null },
  ];
  assert.equal(rootLandingChannelId(channels), "onboarding-new");
});

test("a list of only archived channels lands nowhere", () => {
  assert.equal(rootLandingChannelId([{ id: "a", archivedAt: "2026-10-20T08:00:00.000Z" }]), null);
  assert.equal(rootLandingChannelId([]), null);
});
