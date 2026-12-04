import assert from "node:assert/strict";
import { test } from "vitest";
import {
  chatPanelSearchParamsFor,
  getUrlConversation,
  resolveChatPanelQueryFocusMessageId,
  urlNamesAnotherConversation,
} from "../src/features/channel/chatPanelHelpers";

// #triage:#555: a ChatPanel reads the URL's `msg` only when the URL is its own conversation's.

const focusFor = (pathname: string, search: string, channelId: string | null) =>
  resolveChatPanelQueryFocusMessageId(chatPanelSearchParamsFor(pathname, new URLSearchParams(search), channelId));

const shown = (pathname: string, search = "") => getUrlConversation(pathname, new URLSearchParams(search))?.id;

test("what the URL shows: a content route's open= slot, else the channel or DM page", () => {
  assert.equal(shown("/s/acme/activity", "open=channel:c2&msg=m"), "c2");
  assert.equal(shown("/s/acme/search", "q=x&open=dm:d1"), "d1");
  assert.equal(shown("/s/acme/tasks", "open=channel:c3"), "c3");
  assert.equal(shown("/s/acme/channel/c1", "msg=m"), "c1");
  assert.equal(shown("/s/acme/dm/d1/search"), "d1");
  assert.equal(shown("/s/channel/channel/c1"), "c1", "a server slugged `channel`");
  // A slot that is no conversation (a thread, a profile, a task): something else, not nothing.
  assert.equal(shown("/s/acme/search", "open=thread:t1&msg=m"), null);
  assert.equal(shown("/s/acme/activity", "open=agent:a1"), null);
  // Nothing shown: the assistant's page (of a server slugged `channel` or `dm` too), an agent page, a content route with no slot.
  assert.equal(shown("/s/acme/assistant", "msg=m"), undefined);
  assert.equal(shown("/s/channel/assistant", "msg=m"), undefined);
  assert.equal(shown("/s/dm/assistant", "msg=m"), undefined);
  assert.equal(shown("/s/dm/agent/a1"), undefined);
  assert.equal(shown("/s/acme/activity", "filter=mentions"), undefined);
});

test("open= counts only on a content route: a channel page with a stray open= is still its channel's", () => {
  assert.equal(shown("/s/acme/channel/b", "open=channel:a&msg=m"), "b");
  assert.equal(urlNamesAnotherConversation("/s/acme/channel/b", new URLSearchParams("open=channel:a"), "b"), false);
  assert.equal(focusFor("/s/acme/channel/b", "open=channel:a&msg=m", "b"), "m");
});

test("switching from a thread, profile or task slot to a channel slot waits for the URL too", () => {
  assert.equal(urlNamesAnotherConversation("/s/acme/activity", new URLSearchParams("open=thread:t1&msg=r"), "c2"), true);
  assert.equal(urlNamesAnotherConversation("/s/acme/search", new URLSearchParams("open=human:u1"), "c2"), true);
  assert.equal(urlNamesAnotherConversation("/s/acme/activity", new URLSearchParams("open=channel:c2"), "c2"), false);
  assert.equal(urlNamesAnotherConversation("/s/acme/assistant", new URLSearchParams("msg=m"), "c2"), false);
});

test("a slot showing the next row before the router commits its URL ignores the previous row's msg", () => {
  // Activity: row C1@X was open; the store already shows C2, the URL still names C1@X.
  assert.equal(focusFor("/s/acme/activity", "open=channel:c1&msg=x", "c2"), null);
  // Once the URL lands, C2's own message is the focus.
  assert.equal(focusFor("/s/acme/activity", "open=channel:c2&msg=y", "c2"), "y");
  // The route page during a channel switch, likewise.
  assert.equal(focusFor("/s/acme/channel/c1", "msg=x", "c2"), null);
  assert.equal(focusFor("/s/acme/channel/c2", "msg=x", "c2"), "x");
});

test("a URL that names no conversation keeps its msg, and the thread rule still applies", () => {
  assert.equal(focusFor("/s/acme/assistant", "msg=x", "c9"), "x");
  assert.equal(focusFor("/s/channel/assistant", "msg=x", "c9"), "x");
  assert.equal(focusFor("/s/acme/channel/c1", "msg=reply&thread=c1:parent", "c1"), null);
  assert.equal(focusFor("/s/acme/channel/c1", "msg=parent&thread=c1:parent", "c1"), "parent");
  assert.equal(focusFor("/s/acme/channel/c1", "msg=task-msg&task=c1:task:t7", "c1"), null, "task conversation deep links focus inside the task dialog, never the parent channel");
  const untouched = new URLSearchParams("thread=c1:parent");
  assert.equal(chatPanelSearchParamsFor("/s/acme/channel/c2", untouched, "c1"), untouched, "no msg: the same params");
});
