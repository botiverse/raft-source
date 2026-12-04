import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render, screen } from "@testing-library/react";
import { formatAgentExternalSenderName, formatAgentMessageLine, parseRaftDelivery, toAgentExternalSender } from "@botiverse/raft-shared";

import { AgentContextViewRaftDelivery } from "../src/components/agentContextView/AgentContextViewRaftNotice";
import { TestIntlProvider } from "./helpers/intl";

// #triage:#675: since #17276 a bridged author is parsed into `externalSender` with no handle; the notice row
// names it by its display name and source, never as an empty or `@` handle.

afterEach(cleanup);

const base = { channel_id: "c1", channel_type: "channel", channel_name: "general", message_id: "aaaa1111-0000-4000-8000-000000000000", seq: 3, timestamp: "2026-11-27T00:00:00.000Z", content: "hello" };

function row(line: string): string {
  const delivery = parseRaftDelivery(line);
  assert.ok(delivery);
  render(
    <TestIntlProvider>
      <AgentContextViewRaftDelivery text={line} delivery={delivery} isOpen={() => false} onToggle={() => {}} search={null} />
    </TestIntlProvider>,
  );
  return screen.getByTestId("agent-context-view-notice").textContent ?? "";
}

test("a Slack-bridged author reads as its name and Slack, not as a handle", () => {
  const slack = toAgentExternalSender("slack", "Cindy Z");
  const text = row(formatAgentMessageLine({ ...base, sender_type: "third_party_app", sender_name: formatAgentExternalSenderName(slack), external_sender: slack }));
  assert.match(text, /Cindy Z \(Slack\) in #general/);
  assert.doesNotMatch(text, /@/);
});

test("an author from another external source reads as its name and External", () => {
  const other = toAgentExternalSender("discourse", "Pat");
  const text = row(formatAgentMessageLine({ ...base, sender_type: "third_party_app", sender_name: formatAgentExternalSenderName(other), external_sender: other }));
  assert.match(text, /Pat \(External\) in #general/);
});

test("a Raft member still reads as their handle", () => {
  assert.match(row(formatAgentMessageLine({ ...base, sender_type: "human", sender_name: "cindyz" })), /@cindyz in #general/);
});
