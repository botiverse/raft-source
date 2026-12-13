import assert from "node:assert/strict";
import {
  NEW_CHANNEL_SIDEBAR_HOME,
  NEW_CHANNEL_SIDEBAR_PINNED,
  newChannelSidebarCustomSection,
  newChannelSidebarPlacementUpdate,
} from "../src/components/channel/newChannelSidebarSection";
import { sectionAddCandidatesFor, sidebarConversationSectionKey } from "../src/features/sidebar/sectionAddCandidates";
import type { SidebarSectionCandidate } from "../src/components/layout/SidebarSectionAddConversationsDialog";

// Task #589: a custom section's + adds to it — Create channel… places the new
// channel in the section, and Add conversations… lists what is elsewhere, saying where.

const sections = [
  { id: "mobile", name: "Mobile", emoji: null, sortMode: "manual" as const },
  { id: "design", name: "Design", emoji: null, sortMode: "manual" as const },
];
const base = {
  pinned: [{ kind: "channel" as const, id: "general" }],
  sectionPlacements: [{ kind: "channel" as const, id: "raft-ui", sectionId: "design", position: 0 }],
  customSections: sections,
};

test("a channel created from a custom section is placed last in it", () => {
  const update = newChannelSidebarPlacementUpdate(base, "new-ch", newChannelSidebarCustomSection("design"));
  assert.ok(update);
  assert.deepEqual(
    update.sectionPlacements.filter((placement) => placement.sectionId === "design").map((placement) => placement.id),
    ["raft-ui", "new-ch"],
  );
  assert.deepEqual(update.pinned, base.pinned);
});

test("Pinned pins the new channel; home and a section deleted meanwhile write nothing", () => {
  const pinned = newChannelSidebarPlacementUpdate(base, "new-ch", NEW_CHANNEL_SIDEBAR_PINNED);
  assert.deepEqual(pinned?.pinned.map((ref) => ref.id), ["general", "new-ch"]);
  assert.equal(newChannelSidebarPlacementUpdate(base, "new-ch", NEW_CHANNEL_SIDEBAR_HOME), null);
  assert.equal(newChannelSidebarPlacementUpdate(base, "new-ch", newChannelSidebarCustomSection("gone")), null);
});

test("Add conversations… leaves out what the section holds and says where the rest is", () => {
  const candidate = (id: string): SidebarSectionCandidate => ({ key: `channel:${id}`, kind: "channel", id, label: id, icon: "channel" });
  const places: Record<string, { key: string; label: string } | null> = {
    "general": { key: "system:pinned", label: "Pinned" },
    "raft-ui": { key: "design", label: "Design" },
    "random": { key: "system:channels", label: "Channels" },
    "unknown": null,
  };
  const out = sectionAddCandidatesFor(
    ["general", "raft-ui", "random", "unknown"].map(candidate),
    "design",
    (c) => places[c.id] ?? null,
  );
  assert.deepEqual(out.map((c) => [c.id, c.where]), [["general", "Pinned"], ["random", "Channels"], ["unknown", undefined]]);
});

test("the section a conversation is listed as being in is the one the sidebar shows it in", () => {
  const common = { pinnedRefs: base.pinned, sectionPlacements: base.sectionPlacements, customSections: sections, agentPeerId: null };
  // Pinned wins; a placed channel is in its section; else home.
  assert.equal(sidebarConversationSectionKey({ ...common, channelId: "general", homeKey: "system:channels", pinnedRef: { kind: "channel", id: "general" } }), "system:pinned");
  assert.equal(sidebarConversationSectionKey({ ...common, channelId: "raft-ui", homeKey: "system:channels", pinnedRef: { kind: "channel", id: "raft-ui" } }), "design");
  assert.equal(sidebarConversationSectionKey({ ...common, channelId: "ext", homeKey: "system:joint", pinnedRef: { kind: "channel", id: "ext" } }), "system:joint");
  // A placement in a deleted section is home.
  assert.equal(sidebarConversationSectionKey({ ...common, sectionPlacements: [{ kind: "channel", id: "x", sectionId: "gone", position: 0 }], channelId: "x", homeKey: "system:channels", pinnedRef: null }), "system:channels");
  // A DM is pinned by its peer, never by a legacy pin of its channel id.
  const dm = { ...common, channelId: "dm-1", homeKey: "system:dms", pinnedRef: { kind: "agent" as const, id: "agent-1" } };
  assert.equal(sidebarConversationSectionKey({ ...dm, pinnedRefs: [{ kind: "channel", id: "dm-1" }] }), "system:dms");
  assert.equal(sidebarConversationSectionKey({ ...dm, pinnedRefs: [{ kind: "agent", id: "agent-1" }] }), "system:pinned");
  // An agent DM placed as its agent is in that section.
  assert.equal(sidebarConversationSectionKey({ ...dm, agentPeerId: "agent-1", sectionPlacements: [{ kind: "agent", id: "agent-1", sectionId: "mobile", position: 0 }] }), "mobile");
});
