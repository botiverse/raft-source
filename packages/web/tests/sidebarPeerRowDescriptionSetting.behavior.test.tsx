import "./helpers/domSetup";

import assert from "node:assert/strict";
import { act, cleanup } from "@testing-library/react";
import { renderWithIntl } from "./helpers/intl";
import { AgentDmRow } from "../src/features/sidebar/rows/AgentDmRow";
import { DmRow } from "../src/features/sidebar/rows/DmRow";
import type { Agent } from "../src/store/agentStore";
import { useAppearanceStore } from "../src/store/appearanceStore";
import type { Channel } from "../src/store/channelStore";

// Settings › Appearance › Show member descriptions (#621) covers the sidebar's
// DM rows too: off, neither a person's nor an agent's row shows the
// description after the name; on, both do.

const noop = () => {};
const longPress = () => ({}) as never;

const personDm = {
  id: "dm-person",
  name: "dm-person",
  type: "dm",
  peerType: "human",
  peerId: "u2",
  peerDisplayName: "Ada",
  peerDescription: "Ships the web client",
} as unknown as Channel;

const agent = {
  id: "a1",
  name: "scout",
  displayName: "Scout",
  description: "Triages incoming bugs",
  avatarUrl: null,
  runtime: "claude",
} as unknown as Agent;

function renderRows() {
  return renderWithIntl(
    <>
      <DmRow
        dm={personDm}
        isAgent={false}
        peerId="u2"
        displayName="Ada"
        description="Ships the web client"
        selected={false}
        menuOpen={false}
        ctxType="dm"
        ctxId="dm-person"
        onSelect={noop}
        onContextMenu={noop}
        makeLongPress={longPress}
      />
      <AgentDmRow
        agent={agent}
        dmId="dm-agent"
        selected={false}
        menuOpen={false}
        onSelect={noop}
        onContextMenu={noop}
        makeLongPress={longPress}
      />
    </>,
  );
}

function descriptions(container: HTMLElement) {
  return [...container.querySelectorAll("[data-sidebar-row-description]")].map((el) => el.textContent);
}

const initial = useAppearanceStore.getState().showSenderDescription;

afterEach(() => {
  cleanup();
  useAppearanceStore.setState({ showSenderDescription: initial });
});

test("on: a person's and an agent's DM row show the description after the name", () => {
  useAppearanceStore.setState({ showSenderDescription: true });
  const { container } = renderRows();
  assert.deepEqual(descriptions(container), ["Ships the web client", "Triages incoming bugs"]);
});

test("off: neither a person's nor an agent's DM row shows a description, and turning it back on restores them", () => {
  useAppearanceStore.setState({ showSenderDescription: false });
  const { container, getByText } = renderRows();
  assert.deepEqual(descriptions(container), []);
  assert.ok(getByText("Ada"));
  assert.ok(getByText("Scout"));
  act(() => useAppearanceStore.setState({ showSenderDescription: true }));
  assert.deepEqual(descriptions(container), ["Ships the web client", "Triages incoming bugs"]);
});
