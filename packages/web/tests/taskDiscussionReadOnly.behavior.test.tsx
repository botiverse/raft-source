import assert from "node:assert/strict";
import { cleanup, render, screen } from "@testing-library/react";

import { TaskConversationEmptyState, TaskReadOnlyDiscussionNotice } from "../src/components/task/TaskConversationReadOnly";
import { TaskCreatedBy } from "../src/components/task/TaskCreatedBy";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import { renderWithIntl, TestIntlProvider } from "./helpers/intl";

// The task dialog of a read-only task (a historical joint task on a
// participant server) shows this notice in the composer's place, never the
// "Message this task" input, and an empty state that invites no writing; when
// the open found nothing to read on this server, it says where the
// discussion is.
//
// The task dialog's "Created by": a task an App's Bot created reads as the
// App's: the creator's name, then the App badge, as on the Bot's messages
// (Kirby, Apps design, #raft-feature-flag:#50). Any other creator: the name alone.

function agent(id: string, name: string, app: string | null): Agent {
  return {
    id, name, displayName: name, avatarUrl: null, description: null, status: "active", model: "m", runtime: "claude",
    serverRole: "member", reasoningEffort: null, executionMode: "byoc", envVars: null, machineId: null,
    creatorType: "user", creatorId: "u-1", creator: null, createdAgents: [], deletedAt: null, createdAt: "2026-01-01T00:00:00Z",
    managedByAppInstallId: app ? "install-1" : null,
    managedByApp: app ? { clientId: "slock-feature-flag-admin", name: app, logoUrl: null, description: null, botStatusText: null } : null,
  };
}

const BOT_TASK = { createdByType: "agent", createdById: "bot-1" } as const;
const AGENT_TASK = { createdByType: "agent", createdById: "agent-1" } as const;
const PERSON_TASK = { createdByType: "user", createdById: "agent-1" } as const;

afterEach(() => {
  cleanup();
  useAgentStore.setState({ agents: [] });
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

test("Created by an App's Bot: the name, then the App badge naming the App", () => {
  useAgentStore.setState({ agents: [agent("bot-1", "ffa-patrol", "Feature Flag Admin")] });
  renderWithIntl(<TaskCreatedBy task={BOT_TASK} name="ffa-patrol" createdAt="2026-12-01T01:37:00.000Z" />);
  const row = screen.getByTestId("task-created-by");
  const badge = screen.getByTestId("app-bot-badge");
  assert.equal(badge.textContent, "App · Feature Flag Admin", "the Bot's name differs from its App's: the badge names the App");
  assert.equal(row.firstElementChild?.textContent?.startsWith("ffa-patrol"), true, "the name comes first");
  assert.equal(row.lastElementChild?.contains(badge), true, "the badge comes after it");
  assert.ok(screen.getByTestId("task-modal-created-at"), "the created time keeps its tooltip target");
});

test("Created by an agent that is not an App's Bot, or a person: no badge", () => {
  useAgentStore.setState({ agents: [agent("agent-1", "plain", null)] });
  renderWithIntl(<TaskCreatedBy task={AGENT_TASK} name="Plain" />);
  assert.ok(screen.queryByTestId("app-bot-badge") === null, "no App badge");
  cleanup();
  renderWithIntl(<TaskCreatedBy task={PERSON_TASK} name="Someone" />);
  assert.ok(screen.queryByTestId("app-bot-badge") === null, "no App badge");
  assert.ok(screen.queryByTestId("task-created-by") === null, "the plain name, unwrapped");
});
