// DOM nodes never go to node:assert as values (enforced by raft-test/no-dom-node-in-assert).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach } from "vitest";
import { asChannelId } from "@botiverse/raft-shared";
import type { ArtifactHome } from "@botiverse/raft-shared";

import { ArtifactDetailsScope } from "../src/apps/artifacts/ArtifactDetailsTitle";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const PUB_CHANNEL_HOME: ArtifactHome = { kind: "conversation", conversation: { id: asChannelId("c-pub"), name: "wa-main", type: "channel" } };
const DM_HOME: ArtifactHome = { kind: "conversation", conversation: { id: asChannelId("c-dm"), name: "Judith", type: "dm" } };

const CASES: ReadonlyArray<{ label: string; home: ArtifactHome; fromAnotherServer?: boolean; expected: string }> = [
  { label: "public channel", home: PUB_CHANNEL_HOME, expected: "wa-main" },
  { label: "private channel", home: { kind: "conversation", conversation: { id: asChannelId("c-priv"), name: "secret", type: "private" } }, expected: "secret" },
  { label: "joint channel", home: { kind: "conversation", conversation: { id: asChannelId("c-joint"), name: "acme-partners", type: "joint" } }, expected: "acme-partners" },
  { label: "unnamed joint channel", home: { kind: "conversation", conversation: { id: null, name: "", type: "joint" } }, expected: "Shared channel" },
  { label: "dm", home: DM_HOME, expected: "Judith" },
  { label: "server", home: { kind: "server" }, expected: "Everyone in Acme" },
  { label: "public", home: { kind: "public" }, expected: "Anyone with the link" },
  { label: "outsider public", home: { kind: "public" }, fromAnotherServer: true, expected: "From another server" },
];

beforeEach(() => {
  useServerStore.setState({ current: { id: "server-acme", slug: "acme", name: "Acme", role: "member" } as never });
});

afterEach(() => {
  cleanup();
  useServerStore.setState({ current: null });
});

test("ArtifactDetailsScope shows only the scope chip without repeating conversation audience text or leaking server initials", () => {
  const first = CASES[0]!;
  const view = render(
    <TestIntlProvider>
      <ArtifactDetailsScope home={first.home} fromAnotherServer={first.fromAnotherServer} />
    </TestIntlProvider>,
  );
  for (const entry of CASES) {
    view.rerender(
      <TestIntlProvider>
        <ArtifactDetailsScope home={entry.home} fromAnotherServer={entry.fromAnotherServer} />
      </TestIntlProvider>,
    );
    const body = screen.getByTestId("artifact-details-scope-body");
    assert.equal(body.textContent, entry.expected, entry.label);
    assert.equal(screen.getByTestId("artifact-scope-label").textContent, entry.expected, entry.label);
  }
});

test("ArtifactDetailsScope keeps DM popover while rendering channel chips as read-only labels", async () => {
  const view = render(
    <TestIntlProvider>
      <ArtifactDetailsScope home={DM_HOME} />
    </TestIntlProvider>,
  );
  const dmChip = screen.getByTestId("artifact-scope-label");
  assert.equal(dmChip.tagName, "BUTTON");
  fireEvent.click(dmChip);
  const whoPopover = await screen.findByTestId("artifact-scope-who");
  assert.match(whoPopover.textContent ?? "", /You and Judith/);

  view.rerender(
    <TestIntlProvider>
      <ArtifactDetailsScope home={PUB_CHANNEL_HOME} />
    </TestIntlProvider>,
  );
  const body = screen.getByTestId("artifact-details-scope-body");
  assert.equal(body.textContent, "wa-main");
  const staticChip = screen.getByTestId("artifact-scope-label");
  assert.notEqual(staticChip.tagName, "BUTTON");
});
