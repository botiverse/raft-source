import assert from "node:assert/strict";
import type { Channel } from "../src/store/channelStore";
import { channelKindIconProps } from "../src/components/channel/channelKind";
import {
  filterSidebarChannelsByMembership,
  isExternalMembersChannel,
  isSidebarExternalSectionChannel,
  sidebarChannelHomeSectionKey,
  readSidebarJoinedChannelsOnly,
  sidebarJoinedChannelsOnlyStorageKey,
  shouldShowSidebarChannelEmptyState,
  writeSidebarJoinedChannelsOnly,
} from "../src/components/layout/sidebarChannelVisibility";

function channel(id: string, joined?: boolean): Channel {
  return {
    id,
    name: id,
    serverId: "server-1",
    type: "public",
    createdAt: "2026-07-12T00:00:00.000Z",
    archivedAt: null,
    joined,
  };
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

test("joined-only sidebar visibility defaults to the all-channel overview", () => {
  const storage = memoryStorage();

  assert.equal(readSidebarJoinedChannelsOnly("server-1", storage), false);
  assert.deepEqual(
    filterSidebarChannelsByMembership(
      [channel("joined", true), channel("not-joined", false), channel("legacy")],
      false,
    ).map((item) => item.id),
    ["joined", "not-joined", "legacy"],
  );
});

test("joined-only sidebar visibility is strict and persisted per server", () => {
  const storage = memoryStorage();
  writeSidebarJoinedChannelsOnly("server-1", true, storage);

  assert.equal(storage.getItem(sidebarJoinedChannelsOnlyStorageKey("server-1")), "true");
  assert.equal(readSidebarJoinedChannelsOnly("server-1", storage), true);
  assert.equal(readSidebarJoinedChannelsOnly("server-2", storage), false);
  assert.deepEqual(
    filterSidebarChannelsByMembership(
      [channel("joined", true), channel("not-joined", false), channel("legacy")],
      true,
    ).map((item) => item.id),
    ["joined"],
  );
});

test("sidebar visibility persistence tolerates unavailable storage and server identity", () => {
  const throwingStorage = {
    getItem: () => {
      throw new Error("unavailable");
    },
    setItem: () => {
      throw new Error("unavailable");
    },
  };

  assert.equal(readSidebarJoinedChannelsOnly("server-1", throwingStorage), false);
  assert.doesNotThrow(() => writeSidebarJoinedChannelsOnly("server-1", true, throwingStorage));
  assert.equal(readSidebarJoinedChannelsOnly(undefined, throwingStorage), false);
});

test("sidebar empty state appears only after the active view has no channels", () => {
  assert.equal(shouldShowSidebarChannelEmptyState([]), true);
  assert.equal(shouldShowSidebarChannelEmptyState([channel("joined", true)]), false);
});

test("a Slack channel sits in External and its icon carries the Slack mark, not the external arrow", () => {
  const bridge = { provider: "slack", providerConversationId: "C1", state: "active" } as const;
  const slackPublic = { type: "channel", bridge } as const;
  const slackPrivate = { type: "private", bridge } as const;
  const plain = { type: "private" } as const;

  // stdrc, #proj-raft-ui:5609bab0: people outside the server read it, so External.
  assert.equal(isSidebarExternalSectionChannel(slackPublic), true);
  assert.equal(isSidebarExternalSectionChannel(slackPrivate), true);
  assert.equal(isSidebarExternalSectionChannel(plain), false);
  assert.equal(sidebarChannelHomeSectionKey(slackPrivate), "system:joint");
  assert.equal(sidebarChannelHomeSectionKey(plain), "system:channels");

  // Its details don't tag it External: nobody from outside is a member.
  assert.equal(isExternalMembersChannel(slackPrivate), false);

  assert.deepEqual(channelKindIconProps(slackPublic, false), { type: "channel", onPublicPage: false, external: false, slack: true, feishu: false });
  assert.deepEqual(channelKindIconProps(slackPrivate, false), { type: "private", onPublicPage: false, external: false, slack: true, feishu: false });
  assert.deepEqual(channelKindIconProps(plain, false), { type: "private", onPublicPage: false, external: false, slack: false, feishu: false });
});
