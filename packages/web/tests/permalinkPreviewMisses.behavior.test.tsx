// #triage:#555 (InNOut's staging repro, #triage:#556): a message link to a
// message this person can't read answered 404 each time the message rendered,
// one silent request per dead link per visit. The preview now asks once; a
// later render of the same link asks nothing, and a failed request (not a 404)
// is asked again.
import assert from "node:assert/strict";
import { afterEach, beforeEach } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ParsedRaftPermalink } from "@botiverse/raft-shared";

const { default: api } = await import("../src/api/client");
const { useAuthStore } = await import("../src/store/authStore");
const { useServerStore } = await import("../src/store/serverStore");
const { default: QuotedMessagePermalinkPreview } = await import("../src/components/message/QuotedMessagePermalinkPreview");
const { __resetPermalinkPreviewMissesForTests } = await import("../src/components/message/permalinkPreviewMisses");

const originalGet = api.get;
const permalink = {
  serverSlug: "acme",
  routeKind: "channel",
  channelId: "0f8a2c4e-1b3d-4e5f-8a9b-0c1d2e3f4a5b",
  messageId: "1f8a2c4e-1b3d-4e5f-8a9b-0c1d2e3f4a5b",
  threadParentMessageId: null,
} as unknown as ParsedRaftPermalink;

let asked: string[] = [];
let configs: unknown[] = [];
let answer: () => Promise<never> = () => Promise.reject(Object.assign(new Error("Request failed with status code 404"), { response: { status: 404, data: { code: "message_not_found" } } }));

beforeEach(() => {
  asked = [];
  configs = [];
  useAuthStore.setState({ user: { id: "user-a" } } as never);
  useServerStore.setState({ current: { id: "server-a", slug: "acme" } } as never);
  api.get = (async (url: string, config?: unknown) => {
    asked.push(url);
    configs.push(config);
    return answer();
  }) as typeof api.get;
});

afterEach(() => {
  cleanup();
  api.get = originalGet;
  __resetPermalinkPreviewMissesForTests();
  answer = () => Promise.reject(Object.assign(new Error("404"), { response: { status: 404, data: { code: "message_not_found" } } }));
});

async function renderOnce(): Promise<number> {
  let unavailable = 0;
  const view = render(createElement(QuotedMessagePermalinkPreview, { permalink, onOpen: () => {}, onUnavailable: () => { unavailable += 1; } }));
  await waitFor(() => assert.equal(unavailable, 1));
  view.unmount();
  return unavailable;
}

test("a link the server answered not found for is asked once, not on every render", async () => {
  await renderOnce();
  await renderOnce();
  await renderOnce();
  assert.deepEqual(asked, [`/messages/context/${permalink.messageId}`]);
  // The preview draws the linked message alone: no surrounding window.
  assert.deepEqual(configs, [{ params: { channelId: permalink.channelId, before: 0, after: 0 } }]);
});

test("a request that failed (not a 404) is asked again", async () => {
  answer = () => Promise.reject(Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" }));
  await renderOnce();
  await renderOnce();
  assert.equal(asked.length, 2);
});

test("another person on the same browser asks for themselves", async () => {
  await renderOnce();
  useAuthStore.setState({ user: { id: "user-b" } } as never);
  await renderOnce();
  assert.equal(asked.length, 2);
});
