import { describe, expect, it } from "vitest";
import { AGENT_WAIT_NOTICE_TOKEN_MAX_LENGTH, parseAgentWaitNoticeDiagnostic } from "./index";

// #proj-runtime:#108: the `waitNotice` carrier on `agent:activity`.
describe("parseAgentWaitNoticeDiagnostic", () => {
  it("keeps a wake-loop park with its message, park count and next trial", () => {
    expect(parseAgentWaitNoticeDiagnostic({ kind: "wake_loop_parked", messageId: "m-1", parks: 2, untilMs: 500, extra: "x" }))
      .toEqual({ kind: "wake_loop_parked", messageId: "m-1", parks: 2, untilMs: 500 });
  });

  it("keeps a config wait with its gate, reason and times", () => {
    expect(parseAgentWaitNoticeDiagnostic({ kind: "config_waiting", gate: "spec_restart", reason: "agent_busy", heldMs: 7_200_000, since: 10 }))
      .toEqual({ kind: "config_waiting", gate: "spec_restart", reason: "agent_busy", heldMs: 7_200_000, since: 10 });
  });

  it.each([
    null,
    "wake_loop_parked",
    [],
    { kind: "something_newer", messageId: "m-1" },
    { kind: "wake_loop_parked", parks: 2, untilMs: 500 },
    { kind: "wake_loop_parked", messageId: "", parks: 2, untilMs: 500 },
    { kind: "wake_loop_parked", messageId: "x".repeat(AGENT_WAIT_NOTICE_TOKEN_MAX_LENGTH + 1), parks: 2, untilMs: 500 },
    { kind: "wake_loop_parked", messageId: "m-1", parks: 1.5, untilMs: 500 },
    { kind: "wake_loop_parked", messageId: "m-1", parks: 2, untilMs: -1 },
    { kind: "config_waiting", gate: "cold_idle", reason: "agent_busy", heldMs: 1, since: 1 },
    { kind: "config_waiting", gate: "spec_restart", heldMs: 1, since: 1 },
    { kind: "config_waiting", gate: "spec_restart", reason: "agent_busy", heldMs: Number.NaN, since: 1 },
  ])("is no notice for %j", (value) => {
    expect(parseAgentWaitNoticeDiagnostic(value)).toBeNull();
  });
});
