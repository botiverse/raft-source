import "./helpers/domSetup";

// RFC 077: the receipt Raft posts after a message was sent for its owner
// shows where it went, and the owner can retract it (asked first) through
// DELETE /servers/:id/assistant/delegated/:messageId.
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, test, vi } from "vitest";
import { DELEGATED_RECEIPT_KIND } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { DelegatedReceiptCard } from "../src/components/message/DelegatedReceiptCard";
import type { DelegatedReceipt } from "../src/components/message/delegatedReceipt";
import { useChannelStore } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { renderWithIntl } from "./helpers/intl";

vi.mock("../src/hooks/useAppNavigate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/hooks/useAppNavigate")>()),
  useAppNavigate: () => ({}),
}));

const SERVER_ID = "srv-1";
const receipt: DelegatedReceipt = {
  messageId: "msg-sent",
  channelId: "ch-qa",
  deletedAt: null,
  retractable: true,
  conversationRef: "#qa-x",
  conversationType: "channel",
  parentChannelId: null,
  parentMessageId: null,
  preview: "first line",
};
const message = {
  id: "msg-receipt",
  channelId: "dm-assistant",
  content: 'Sent for you in #qa-x: "first line"',
  actionMetadata: { kind: DELEGATED_RECEIPT_KIND, delegatedReceipt: receipt },
};

beforeEach(() => {
  useChannelStore.setState({ channels: [], dmChannels: [] } as never);
  useServerStore.setState({ current: { id: SERVER_ID, slug: "acme", name: "Acme" } as Server });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("shows the receipt and retracts the message after confirming", async () => {
  const del = vi.spyOn(api, "delete").mockResolvedValue({ data: { deletedAt: "2026-12-03T00:00:00Z" } } as never);
  renderWithIntl(<DelegatedReceiptCard message={message as never} receipt={receipt} time="10:00" />);

  assert.match(screen.getByTestId("delegated-receipt-title").textContent ?? "", /^Sent for you in qa-x/);
  assert.equal(screen.getByTestId("delegated-receipt-preview").textContent, "first line");

  fireEvent.click(screen.getByTestId("delegated-receipt-retract"));
  assert.equal(del.mock.calls.length, 0);
  fireEvent.click(await screen.findByTestId("delegated-receipt-retract-confirm"));

  await waitFor(() => assert.equal(del.mock.calls.length, 1));
  assert.equal(del.mock.calls[0]?.[0], `/servers/${SERVER_ID}/assistant/delegated/msg-sent`);
});
