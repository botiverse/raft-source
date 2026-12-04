// #triage:#555 (AndyLok, 11-22): a quote of a message older than the Free
// plan's history window answered 404 `history_limited` on every render of its
// row; one person sent 143 in a day for 3 links. The preview now keeps that
// answer (who sent it and when) under the server's plan: later renders draw
// the older-quote card without asking, and a plan change asks again.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { afterEach, beforeEach, test } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ParsedRaftPermalink } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import QuotedMessagePermalinkPreview from "../src/components/message/QuotedMessagePermalinkPreview";
import { __resetPermalinkPreviewMissesForTests } from "../src/components/message/permalinkPreviewMisses";
import { TestIntlProvider } from "./helpers/intl";

const originalGet = api.get;
const permalink = {
  serverSlug: "acme",
  routeKind: "channel",
  channelId: "0f8a2c4e-1b3d-4e5f-8a9b-0c1d2e3f4a5b",
  messageId: "1f8a2c4e-1b3d-4e5f-8a9b-0c1d2e3f4a5b",
  threadParentMessageId: null,
} as unknown as ParsedRaftPermalink;

const historyLimited = () => Promise.reject(Object.assign(new Error("Request failed with status code 404"), {
  response: {
    status: 404,
    data: {
      code: "history_limited",
      targetMessageId: permalink.messageId,
      hiddenTarget: {
        target: { id: permalink.messageId, seq: 7, senderType: "user", senderId: "u-old", senderName: "Old Sender", senderAvatarUrl: null, createdAt: "2026-09-01T08:00:00.000Z", preview: null },
        before: [],
        after: [],
      },
    },
  },
}));

let asked = 0;

beforeEach(() => {
  asked = 0;
  useAuthStore.setState({ user: { id: "user-a" } } as never);
  useServerStore.setState({ current: { id: "server-a", slug: "acme", plan: "free" } } as never);
  api.get = (async () => {
    asked += 1;
    return historyLimited();
  }) as typeof api.get;
});

afterEach(() => {
  cleanup();
  api.get = originalGet;
  __resetPermalinkPreviewMissesForTests();
});

async function renderOlderCard(): Promise<void> {
  const view = render(
    <MemoryRouter>
      <TestIntlProvider>
        <QuotedMessagePermalinkPreview permalink={permalink} onOpen={() => {}} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  await waitFor(() => assert.ok(screen.getByText("Old Sender")));
  view.unmount();
}

test("a quote older than the history window is asked once and then drawn from memory", async () => {
  await renderOlderCard();
  await renderOlderCard();
  await renderOlderCard();
  assert.equal(asked, 1);
});

test("a plan change asks again", async () => {
  await renderOlderCard();
  await renderOlderCard();
  assert.equal(asked, 1);
  useServerStore.setState({ current: { id: "server-a", slug: "acme", plan: "founder" } } as never);
  await renderOlderCard();
  assert.equal(asked, 2);
});

test("another person on the same browser asks for themselves", async () => {
  await renderOlderCard();
  await renderOlderCard();
  assert.equal(asked, 1);
  useAuthStore.setState({ user: { id: "user-b" } } as never);
  await renderOlderCard();
  assert.equal(asked, 2);
});

test("an answer received under a paid plan is not kept (the server was still on the old plan)", async () => {
  useServerStore.setState({ current: { id: "server-a", slug: "acme", plan: "pro" } } as never);
  await renderOlderCard();
  await renderOlderCard();
  assert.equal(asked, 2);
});
