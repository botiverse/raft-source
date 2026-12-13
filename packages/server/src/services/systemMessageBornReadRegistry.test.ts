import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { ACTIVITY_UNCOUNTED_SYSTEM_SUBTYPES, AGENT_ONLY_SYSTEM_SUBTYPES as SHARED_AGENT_ONLY_SYSTEM_SUBTYPES } from "@botiverse/raft-shared";

import {
  AGENT_ONLY_SYSTEM_SUBTYPES,
  PEOPLE_QUIET_SYSTEM_SUBTYPES,
  SYSTEM_MESSAGE_AUDIENCE,
  SYSTEM_MESSAGE_PEOPLE_DISPLAY,
  systemMessageQuietForPeople,
  SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION,
  isAgentOnlySystemSubtype,
  systemMessageCountsUnread,
  type ProductionSystemMessageProducer,
  type SystemMessageBornReadClassification,
} from "./systemMessageBornReadRegistry";

const VALID_CLASSIFICATIONS: readonly SystemMessageBornReadClassification[] = [
  "born-read",
  "history-only",
  "skip",
  "notify-exclude",
  "real-sender",
];

test("Computer-local Reminder cutover leaves no Server execution compatibility facade files", () => {
  for (const retiredPath of ["./reminderService.ts", "./reminderScheduler.ts"]) {
    assert.equal(
      fs.existsSync(fileURLToPath(new URL(retiredPath, import.meta.url))),
      false,
      `${retiredPath} must not return as a compatibility facade`,
    );
  }
});

test("every registry classification is a known value", () => {
  for (const [producer, classification] of Object.entries(SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION)) {
    assert.ok(
      VALID_CLASSIFICATIONS.includes(classification as SystemMessageBornReadClassification),
      `producer "${producer}" has invalid classification "${classification}"`,
    );
  }
});

test("critical producers keep their intended born-read policy", () => {
  const expectations: Record<string, SystemMessageBornReadClassification> = {
    // Admin notices (notifications noise cut, step 1a): history only where the
    // flag is on, born-read for the actor where it is off.
    "agent.join_channel": "history-only",
    "channel.agent_membership": "history-only",
    "channel.agent_admin_role": "history-only",
    "channel.human_membership": "history-only",
    "channel.announcement": "history-only",
    "channel.archive": "history-only",
    "channel.joint_disconnect": "history-only",
    "channel.joint_connect": "history-only",
    // A Feishu pairing change: the channel learns, the owner or admin who made it reads it.
    "im_bridge.feishu_pairing": "history-only",
    "channel.unarchive": "history-only",
    "assistant.delegated_receipt": "history-only",
    // Step 1b: an agent using the old name is told the new one (channelNameHistory).
    "channel.rename": "history-only",
    "task.created_summary": "born-read",
    "task.assignment_receipt": "born-read",
    "task.converted_summary": "born-read",
    // #9: task status transitions are a collaboration signal — born-read for the actor.
    "task.lifecycle_thread": "born-read",
    "onboarding.hosted_recap_wake": "born-read",
    // Zero-audience / lifecycle churn records no fact.
    "channel.self_unfollow_thread": "skip",
    "task.deleted_summary": "skip",
    // Onboarding notices must stay unread for the joiner (negative control).
    "onboarding.owner_instruction": "notify-exclude",
    "onboarding.owner_opener_v2_ledger": "notify-exclude",
    "onboarding.member_instruction": "notify-exclude",
    "onboarding.all_channel_unlock": "notify-exclude",
    "onboarding.cross_channel_hint": "notify-exclude",
    // Real-sender carriers never route through the system born-read gate.
    "action_card.carrier": "real-sender",
    "task.body": "real-sender",
    "external_projection.inbound": "real-sender",
  };

  for (const [producer, expected] of Object.entries(expectations)) {
    assert.equal(
      SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION[producer as ProductionSystemMessageProducer],
      expected,
      `producer "${producer}" changed born-read policy; confirm this is intentional and update call sites + tests`,
    );
  }
});

test("the shared noise pair is exactly the registry's skip producers", () => {
  // One literal pair (shared ACTIVITY_UNCOUNTED_SYSTEM_SUBTYPES) for every
  // Postgres read and web; it must keep naming the skip producers.
  const skip = Object.entries(SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION)
    .filter(([, classification]) => classification === "skip")
    .map(([producer]) => producer)
    .sort();
  assert.deepEqual([...ACTIVITY_UNCOUNTED_SYSTEM_SUBTYPES].sort(), skip);
});

test("counts_unread: skip never counts, history-only only where the flag is off, the rest always", () => {
  assert.equal(systemMessageCountsUnread("task.deleted_summary", false), false);
  assert.equal(systemMessageCountsUnread("task.deleted_summary", true), false);
  assert.equal(systemMessageCountsUnread("channel.agent_membership", false), true);
  assert.equal(systemMessageCountsUnread("channel.agent_membership", true), false);
  assert.equal(systemMessageCountsUnread("channel.rename", true), false);
  assert.equal(systemMessageCountsUnread("channel.rename", false), true);
  assert.equal(systemMessageCountsUnread("onboarding.owner_instruction", true), true);
  assert.equal(systemMessageCountsUnread("test.anything", true), true);
});

test("every producer declares its audience, and the agents-only kinds are exactly these", () => {
  // tsc forces a key per producer (satisfies Record<...>); this pins the
  // values and the list human reads filter on (notifications.md, step 1c).
  assert.deepEqual(Object.keys(SYSTEM_MESSAGE_AUDIENCE).sort(), Object.keys(SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION).sort());
  for (const [producer, audience] of Object.entries(SYSTEM_MESSAGE_AUDIENCE)) {
    assert.ok(audience === "everyone" || audience === "agents", `producer "${producer}" has invalid audience "${audience}"`);
  }
  assert.deepEqual(AGENT_ONLY_SYSTEM_SUBTYPES, ["agent.server_role_hint", "channel.self_unfollow_thread"]);
  assert.equal(isAgentOnlySystemSubtype("channel.self_unfollow_thread"), true);
  assert.equal(isAgentOnlySystemSubtype("agent.server_role_changed"), false);
  assert.equal(isAgentOnlySystemSubtype(null), false);
  assert.equal(isAgentOnlySystemSubtype("test.anything"), false);
});

test("an agents-only kind is never unread for a person, even where the registry is not read", () => {
  // The shared predicate (web, server) reads its own literal copy of the list.
  assert.deepEqual([...SHARED_AGENT_ONLY_SYSTEM_SUBTYPES].sort(), [...AGENT_ONLY_SYSTEM_SUBTYPES]);
  // RisingWave does not read the audience, so the inbox policy itself must
  // keep people's unread clear: `skip` (no one), or `born-read` posted where
  // the causal actor is the only human. Each born-read one says why here.
  const singleHumanBornRead: Record<string, string> = {
    "agent.server_role_hint": "posted only in the DM between the human who changed the role (causalActor) and the agent",
  };
  for (const producer of AGENT_ONLY_SYSTEM_SUBTYPES) {
    const classification = SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION[producer as ProductionSystemMessageProducer];
    assert.ok(
      classification === "skip" || (classification === "born-read" && producer in singleHumanBornRead),
      `agents-only "${producer}" is ${classification}: make it skip, or born-read with a single-human audience listed here`,
    );
  }
});

test("step 2c: the people-quiet kinds are exactly the task lifecycle lines; never an agents-only kind; only behind the flag", () => {
  assert.deepEqual(Object.keys(SYSTEM_MESSAGE_PEOPLE_DISPLAY).sort(), Object.keys(SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION).sort());
  for (const [producer, display] of Object.entries(SYSTEM_MESSAGE_PEOPLE_DISPLAY)) {
    assert.ok(display === "default" || display === "people-quiet", `producer "${producer}" has invalid people display "${display}"`);
  }
  // Status, took / released / assigned without a mention, the 📌 line; the
  // created and converted summaries. NOT the assignment receipt: its reader
  // is the assignee.
  assert.deepEqual(PEOPLE_QUIET_SYSTEM_SUBTYPES, ["task.converted_summary", "task.created_summary", "task.lifecycle_thread"]);
  assert.equal(SYSTEM_MESSAGE_PEOPLE_DISPLAY["task.assignment_receipt"], "default");
  // The column's CHECK forbids quiet_for_people with agent_only.
  for (const producer of PEOPLE_QUIET_SYSTEM_SUBTYPES) {
    assert.equal(SYSTEM_MESSAGE_AUDIENCE[producer as ProductionSystemMessageProducer], "everyone", `${producer} is for everyone`);
    // Still counts for agents (counts_unread), whatever the flag.
    assert.equal(systemMessageCountsUnread(producer, true), true, `${producer} still counts`);
  }
  assert.equal(systemMessageQuietForPeople("system", "task.lifecycle_thread", true), true);
  assert.equal(systemMessageQuietForPeople("system", "task.lifecycle_thread", false), false, "flag off: not quiet");
  assert.equal(systemMessageQuietForPeople("chat", "task.lifecycle_thread", true), false, "a chat message is never quiet");
  assert.equal(systemMessageQuietForPeople("system", "task.assignment_receipt", true), false);
  assert.equal(systemMessageQuietForPeople("system", null, true), false);
  assert.equal(systemMessageQuietForPeople("system", "test.anything", true), false);
});
