// openObject (#proj-workspace:#479): the one entry dispatches a ref to the
// opener registered for its kind, and to no other; prevents the trigger's
// default only when the app took the open; says so loudly, in development
// only, when no opener is registered. isWorkspaceTabsOn reads
// workspace_tabs_v0 for the active server.
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

const flags = vi.hoisted(() => ({ read: vi.fn(() => false), serverId: "server-1" as string | undefined }));
vi.mock("../src/store/serverFeatureFlags", () => ({
  WORKSPACE_TABS_FLAG_KEY: "workspace_tabs_v0",
  readServerFeatureFlag: flags.read,
}));
vi.mock("../src/store/serverStore", () => ({
  useServerStore: { getState: () => ({ current: flags.serverId ? { id: flags.serverId } : null }) },
}));

import { openObject, registerLegacyOpener } from "../src/workspace/openObject";
import type { OpenOptions, PaneObjectKind, PaneObjectRef } from "../src/workspace/openObject";
import { asTabId } from "../src/workspace/tabId";
import { isWorkspaceTabsOn } from "../src/workspace/workspaceTabsFlag";

const REFS: PaneObjectRef[] = [
  { kind: "task", taskId: "task-1", channelId: "ch-1", focusedMessageId: "m-1" },
  { kind: "artifact", artifactId: "art-1", version: 2, commentId: "c-1", openComments: true },
  { kind: "file", fileId: "file-1", file: { filename: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 } },
  { kind: "page", app: { clientId: "calendar" } },
  { kind: "thread", parentMessageId: "m-2", channelId: "ch-1", threadChannelId: "th-1" },
  { kind: "panel", panel: "memberDetails", channelId: "ch-1", memberId: "u-1", memberType: "human" },
];

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function registerAll(answer: boolean) {
  const openers = Object.fromEntries(
    REFS.map((ref) => [ref.kind, vi.fn(() => answer)]),
  ) as Record<PaneObjectKind, ReturnType<typeof vi.fn>>;
  for (const kind of Object.keys(openers) as PaneObjectKind[]) {
    cleanups.push(registerLegacyOpener(kind, openers[kind] as never));
  }
  return openers;
}

function fakeClick() {
  return { preventDefault: vi.fn() } as unknown as MouseEvent & { preventDefault: ReturnType<typeof vi.fn> };
}

test("each ref goes to its own kind's opener, with the ref and options as given, and to no other", () => {
  const openers = registerAll(true);
  for (const ref of REFS) {
    const opts: OpenOptions = { from: "list", list: "search", conversationId: undefined, analyticsSource: "activity" };
    for (const fn of Object.values(openers)) fn.mockClear();
    assert.equal(openObject(ref, opts), true);
    for (const [kind, fn] of Object.entries(openers)) {
      if (kind === ref.kind) assert.deepEqual(fn.mock.calls, [[ref, opts]]);
      else assert.equal(fn.mock.calls.length, 0, `${kind} opener called for a ${ref.kind} ref`);
    }
  }
});

test("the trigger's default is prevented only when the opener took the open", () => {
  registerAll(true);
  const taken = fakeClick();
  assert.equal(openObject(REFS[0]!, { from: "conversation", trigger: taken }), true);
  assert.equal(taken.preventDefault.mock.calls.length, 1);

  while (cleanups.length > 0) cleanups.pop()?.();
  registerAll(false);
  // A standalone page: the app did not take it, so the native link navigates.
  const declined = fakeClick();
  assert.equal(openObject(REFS[0]!, { from: "page", openerTab: asTabId("tab-1"), pageAction: "link", trigger: declined }), false);
  assert.equal(declined.preventDefault.mock.calls.length, 0);
});

test("no opener for the kind: an error in development, nothing opened, false, and the default left alone", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const click = fakeClick();
  assert.equal(openObject(REFS[1]!, { from: "conversation", trigger: click }), false);
  assert.equal(error.mock.calls.length, 1);
  assert.match(String(error.mock.calls[0]?.[0]), /no opener registered for kind "artifact"/);
  assert.equal(click.preventDefault.mock.calls.length, 0);
});

test("no opener in production: quiet, and false", () => {
  vi.stubEnv("DEV", false);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  assert.equal(openObject(REFS[1]!, { from: "conversation" }), false);
  assert.equal(error.mock.calls.length, 0);
});

test("a later registration replaces the earlier one; the earlier one's unregister leaves it in place", () => {
  const first = vi.fn(() => true);
  const second = vi.fn(() => true);
  const unregisterFirst = registerLegacyOpener("file", first);
  cleanups.push(registerLegacyOpener("file", second));
  unregisterFirst();
  openObject(REFS[2]!, { from: "panel" });
  assert.equal(first.mock.calls.length, 0);
  assert.equal(second.mock.calls.length, 1);
});

test("isWorkspaceTabsOn reads workspace_tabs_v0 for the active server", () => {
  flags.read.mockReturnValueOnce(true);
  assert.equal(isWorkspaceTabsOn(), true);
  assert.deepEqual(flags.read.mock.calls.at(-1), ["server-1", "workspace_tabs_v0"]);
  assert.equal(isWorkspaceTabsOn(), false);
});
