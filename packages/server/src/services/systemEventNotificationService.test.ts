import assert from "node:assert/strict";
import {
  SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION,
  SYSTEM_MESSAGE_NOTIFICATION_EVENT,
} from "./systemMessageBornReadRegistry";
import {
  classifySystemMessageNotification,
  systemEventRecipients,
  type SystemEventRecipientsInput,
} from "./systemEventNotificationService";

describe("classifySystemMessageNotification (D10)", () => {
  test("task and agent event producers are events", () => {
    assert.deepEqual(classifySystemMessageNotification("task.assignment_receipt"), { kind: "event", event: "task_assigned" });
    assert.deepEqual(classifySystemMessageNotification("agent.runtime_action_required"), { kind: "event", event: "agent_action_required" });
  });

  test("a retired producer persisted before its removal (agent.tool_stuck) is silent", () => {
    assert.deepEqual(classifySystemMessageNotification("agent.tool_stuck"), { kind: "silent" });
  });

  test("real-sender producers notify like an ordinary message", () => {
    assert.deepEqual(classifySystemMessageNotification("task.body"), { kind: "message" });
    assert.deepEqual(classifySystemMessageNotification("action_card.carrier"), { kind: "message" });
    assert.deepEqual(classifySystemMessageNotification("external_projection.inbound"), { kind: "message" });
  });

  test("the task status line is a state-change line: silent, like a join or a rename (#wg-task-v2:#31)", () => {
    assert.deepEqual(classifySystemMessageNotification("task.lifecycle_thread"), { kind: "silent" });
  });

  test("other system messages are silent", () => {
    for (const producer of ["channel.rename", "channel.announcement", "channel.human_membership", "onboarding.member_instruction", "task.created_summary", "app.agent_reminder", "slack_bridge.binding_paused"]) {
      assert.deepEqual(classifySystemMessageNotification(producer), { kind: "silent" }, producer);
    }
  });

  test("no producer and an unknown producer are silent", () => {
    assert.deepEqual(classifySystemMessageNotification(null), { kind: "silent" });
    assert.deepEqual(classifySystemMessageNotification(undefined), { kind: "silent" });
    assert.deepEqual(classifySystemMessageNotification(""), { kind: "silent" });
    assert.deepEqual(classifySystemMessageNotification("test.unknown_producer"), { kind: "silent" });
  });

  test("every registered producer classifies consistently with the registries", () => {
    const born = SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION as Record<string, string | undefined>;
    for (const [producer, event] of Object.entries(SYSTEM_MESSAGE_NOTIFICATION_EVENT)) {
      const expected = event !== "none"
        ? { kind: "event", event }
        : born[producer] === "real-sender" ? { kind: "message" } : { kind: "silent" };
      assert.deepEqual(classifySystemMessageNotification(producer), expected, producer);
    }
  });
});

describe("systemEventRecipients", () => {
  const base = (overrides: Partial<SystemEventRecipientsInput>): SystemEventRecipientsInput => ({
    event: "task_assigned",
    factReceiverIds: [],
    personalAttentionUserIds: [],
    ...overrides,
  });

  test("task_assigned: only the personal-attention users", () => {
    const recipients = systemEventRecipients(base({
      event: "task_assigned",
      factReceiverIds: ["assignee", "bystander"],
      personalAttentionUserIds: ["assignee", "newcomer"],
    }));
    assert.deepEqual(recipients, [
      { userId: "assignee", category: "task_assigned", personal: true, hasInboxFact: true },
      { userId: "newcomer", category: "task_assigned", personal: true, hasInboxFact: false },
    ]);
  });

  test("task_assigned: the user actor (self-assignment) is excluded", () => {
    assert.deepEqual(systemEventRecipients(base({
      event: "task_assigned",
      personalAttentionUserIds: ["me"],
      actor: { type: "user", id: "me" },
    })), []);
  });

  test("agent_action_required: the DM's humans as agent_attention, only in the agent's DM", () => {
    const event = "agent_action_required" as const;
    assert.deepEqual(systemEventRecipients(base({ event, factReceiverIds: ["owner"], agentDm: true, actor: { type: "agent", id: "agent-1" } })), [
      { userId: "owner", category: "agent_attention", personal: true, hasInboxFact: true },
    ]);
    assert.deepEqual(systemEventRecipients(base({ event, factReceiverIds: ["owner"], agentDm: false })), []);
    assert.deepEqual(systemEventRecipients(base({ event, factReceiverIds: ["owner"] })), []);
    assert.deepEqual(systemEventRecipients(base({ event, personalAttentionUserIds: ["owner"], agentDm: true })), []);
  });
});
