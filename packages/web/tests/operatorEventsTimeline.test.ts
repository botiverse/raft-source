import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import type { AgentOperatorEventView } from "@botiverse/raft-shared";
import { operatorEventText } from "../src/components/agent/operatorEventsTimeline";
import { en as enMessages } from "../src/i18n/messages/en";

// The Activity overview's operator lines name who acted: a person, or no one
// for Raft's own restarts. A person the server no longer names is "someone".
const intl = createIntl({ locale: "en", messages: enMessages as Record<string, string> });

const event = (actor: AgentOperatorEventView["actor"], kind: AgentOperatorEventView["kind"] = "stop"): AgentOperatorEventView => ({ id: "e", at: 0, kind, actor });

test("a person's action names the person; a gone person reads as someone; Raft's own restart names no one", () => {
  assert.equal(operatorEventText(intl, event({ kind: "user", name: "Ada" })), "Ada stopped the agent");
  const someone = enMessages["activity.overview.operator.someone"];
  assert.equal(operatorEventText(intl, event({ kind: "user", name: null })), `${someone} stopped the agent`);
  assert.equal(operatorEventText(intl, event({ kind: "system" }, "system_restart")), enMessages["activity.overview.operator.systemRestart"]);
});
