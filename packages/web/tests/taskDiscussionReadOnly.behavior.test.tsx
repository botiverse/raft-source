import assert from "node:assert/strict";
import { cleanup, render, screen } from "@testing-library/react";

import { TaskConversationEmptyState, TaskReadOnlyDiscussionNotice } from "../src/components/task/TaskConversationReadOnly";
import { TestIntlProvider } from "./helpers/intl";

// The task dialog of a read-only task (a historical joint task on a
// participant server) shows this notice in the composer's place, never the
// "Message this task" input, and an empty state that invites no writing; when
// the open found nothing to read on this server, it says where the
// discussion is.

afterEach(() => {
  cleanup();
});

test("the read-only notice says why nobody writes into the discussion from here", () => {
  render(<TestIntlProvider><TaskReadOnlyDiscussionNotice /></TestIntlProvider>);
  const text = screen.getByTestId("task-conversation-read-only").textContent ?? "";
  assert.match(text, /read-only here/);
  assert.ok(screen.queryByPlaceholderText("Message this task") === null, "no message input");
});

test("the empty state: a read-only task invites no writing; one with nothing to read here says where its discussion is", () => {
  const pre = { hostMessageId: "host-message" };
  const { rerender } = render(<TestIntlProvider><TaskConversationEmptyState task={pre} access="writable" /></TestIntlProvider>);
  assert.match(screen.getByTestId("task-conversation-empty").textContent ?? "", /Write here/);
  rerender(<TestIntlProvider><TaskConversationEmptyState task={pre} access="readOnly" /></TestIntlProvider>);
  const readOnly = screen.getByTestId("task-conversation-empty").textContent ?? "";
  assert.match(readOnly, /No discussion in this task yet/);
  assert.doesNotMatch(readOnly, /Write here/);
  rerender(<TestIntlProvider><TaskConversationEmptyState task={pre} access="elsewhere" /></TestIntlProvider>);
  assert.ok(screen.queryByTestId("task-conversation-empty") === null, "not the ordinary empty state");
  assert.match(screen.getByTestId("task-conversation-elsewhere").textContent ?? "", /stays on the host server/);
});
