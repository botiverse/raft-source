import assert from "node:assert/strict";
import { AGENT_SCREEN_MAX_BYTES, agentScreenByteLength, type AgentScreenWire } from "@botiverse/raft-shared";

import { AgentOrchestrator } from "./agentOrchestrator";

// docs/contracts/agent-screen.md, the server's ingest of `agent:screen`: kept
// (a Redis key; Redis down: dropped, traced `unavailable`) only from the
// current connection of an attached Computer, for an agent on
// that Computer, strictly parsed within the byte cap, while
// agent_runtime_oar_bottega is on for the agent's server. The trace carries
// the size, whether it was cut and the duration: never the text.

type Proto = Record<string, (...args: unknown[]) => unknown>;
const proto = AgentOrchestrator.prototype as unknown as Proto;

function harness(options: { principalKind?: string; attachedBy?: string | null; agentMachineId?: string; on?: boolean; runtime?: string; redisDown?: boolean; agentSessionId?: string | null } = {}) {
  const conn = { principalKind: options.principalKind ?? "computer", serverId: "server-1" };
  const writes: Array<{ agentId: string; serverId: string; machineId: string; sessionId: string | null; screen: AgentScreenWire }> = [];
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const self = {
    machineConnections: new Map<string, unknown>([["machine-1", conn]]),
    loadRuntimeAccountUsageAttacher: async () => (options.attachedBy === undefined ? "user-1" : options.attachedBy),
    isRuntimeAccountUsageDataBoundaryAuthorized: proto.isRuntimeAccountUsageDataBoundaryAuthorized,
    recordEvent: (name: string, attrs: Record<string, unknown>) => { events.push({ name, attrs }); },
    getCachedAgent: async (agentId: string) => (agentId === "agent-1" ? { id: "agent-1", serverId: "server-1", machineId: options.agentMachineId ?? "machine-1", runtime: options.runtime ?? "bottega", sessionId: options.agentSessionId === undefined ? "session-1" : options.agentSessionId } : null),
    validateMachineAgentMessage: proto.validateMachineAgentMessage,
    validateMachineAgentMessageWithReason: proto.validateMachineAgentMessageWithReason,
    agentScreenOn: async () => options.on ?? true,
    writeAgentScreen: async (input: never) => {
      if (options.redisDown) return "unavailable";
      writes.push(input);
      return "stored";
    },
  };
  const ingest = (value: unknown, connection: unknown = conn) => proto.ingestAgentScreen!.call(self, "machine-1", connection, value) as Promise<boolean>;
  return { conn, self, writes, events, ingest };
}

const SECRET_LOOKING = "the agent's screen text, never traced";
const win = (lines: string[], extra: Record<string, unknown> = {}) => ({ id: "w1", app: "notes", title: "Plan", holding: "", onScreen: true, focused: true, changedAt: 3, tokens: 12, lines, ...extra });
const frame = (screen: Record<string, unknown> = {}, agentId = "agent-1", sessionId: string | null = "session-1") => ({
  type: "agent:screen",
  agentId,
  ...(sessionId === null ? {} : { sessionId }),
  screen: { step: 3, budget: 64_000, promptTokens: 9_000, windows: [win([SECRET_LOOKING])], capturedAt: "2026-11-30T10:00:00.000Z", ...screen },
});
const bytesOf = (value: ReturnType<typeof frame>) => agentScreenByteLength(value.screen as AgentScreenWire);

test("a screen from the current connection of an attached Computer, for its agent, with the flag on, replaces the agent's screen; the trace has its size only", async () => {
  const h = harness();
  assert.equal(await h.ingest(frame()), true);
  assert.deepEqual(h.writes.map((write) => [write.agentId, write.serverId, write.machineId, write.sessionId, write.screen.windows[0]!.lines[0]]), [["agent-1", "server-1", "machine-1", "session-1", SECRET_LOOKING]], "tagged with its session, the agent's current one");
  const stored = h.events.find((event) => event.name === "server.agent.screen");
  assert.equal(stored?.attrs.outcome, "stored");
  assert.equal(stored?.attrs.bytes, bytesOf(frame()));
  assert.equal(stored?.attrs.windows, 1);
  assert.equal(stored?.attrs.truncated, false);
  assert.equal(typeof stored?.attrs.duration_ms, "number");
  assert.doesNotMatch(JSON.stringify(h.events), /never traced/, "the text is in no trace");
});

test("the flag off: nothing is stored", async () => {
  const h = harness({ on: false });
  assert.equal(await h.ingest(frame()), false);
  assert.deepEqual(h.writes, []);
  assert.equal(h.events.at(-1)?.attrs.outcome, "flag_off");
});

test("Redis down: the screen is dropped without throwing, and the trace says unavailable, with its size only", async () => {
  const h = harness({ redisDown: true });
  assert.equal(await h.ingest(frame()), false);
  assert.deepEqual(h.writes, []);
  const last = h.events.at(-1);
  assert.equal(last?.attrs.outcome, "unavailable");
  assert.equal(last?.attrs.bytes, bytesOf(frame()));
  assert.doesNotMatch(JSON.stringify(h.events), /never traced/);
});

test("an agent whose runtime is not Bottega: nothing is stored", async () => {
  const h = harness({ runtime: "claude" });
  assert.equal(await h.ingest(frame()), false);
  assert.deepEqual(h.writes, []);
  assert.equal(h.events.at(-1)?.attrs.outcome, "not_bottega");
});

test("an agent on another Computer, an unknown agent, a raw daemon, an unattached Computer, a replaced connection: nothing is stored", async () => {
  assert.equal(await harness({ agentMachineId: "machine-2" }).ingest(frame()), false);
  assert.equal(await harness().ingest(frame({}, "agent-x")), false);
  assert.equal(await harness({ principalKind: "legacy_machine" }).ingest(frame()), false);
  assert.equal(await harness({ attachedBy: null }).ingest(frame()), false);
  const replaced = harness();
  assert.equal(await replaced.ingest(frame(), { principalKind: "computer", serverId: "server-1" }), false);
  assert.deepEqual(replaced.writes, []);
});

test("a screen over the byte cap, with a field the schema does not know, or without a time is dropped whole", async () => {
  const h = harness();
  // Each line within its length, the screen over the cap in UTF-8 bytes.
  const lines = Array.from({ length: 32 }, () => "é".repeat(4_000));
  const cut = { at: 16, lines: 40 };
  const withLast = (last: string) => frame({ windows: [win([...lines, last], { cut })] });
  const fill = (room: number) => "é".repeat(Math.floor(room / 2)) + (room % 2 === 1 ? "a" : "");
  const room = AGENT_SCREEN_MAX_BYTES - bytesOf(withLast(""));
  assert.equal(await h.ingest(withLast(fill(room + 1))), false);
  assert.equal(await h.ingest(frame({ text: "the v1 shape" })), false);
  assert.equal(await h.ingest(frame({ windows: [win(["x"], { extra: 1 })] })), false);
  assert.equal(await h.ingest(frame({ windows: [win(["x"], { tokens: -1 })] })), false);
  assert.equal(await h.ingest(frame({ capturedAt: "yesterday" })), false);
  assert.deepEqual(h.writes, []);
  // Exactly at the cap is kept.
  assert.equal(bytesOf(withLast(fill(room))), AGENT_SCREEN_MAX_BYTES);
  assert.equal(await h.ingest(withLast(fill(room))), true);
  assert.equal(h.events.at(-1)?.attrs.truncated, true);
});

test("only a screen of the agent's current session is kept: none while the agent has no session, none drawn in another session, none that does not say its session", async () => {
  // After a reset, before the daemon reports the new session: the agent has none.
  const sessionless = harness({ agentSessionId: null });
  assert.equal(await sessionless.ingest(frame()), false);
  assert.deepEqual(sessionless.writes, []);
  assert.equal(sessionless.events.at(-1)?.attrs.outcome, "other_session");
  // The old session's frame arriving after the new session was reported.
  const late = harness({ agentSessionId: "session-2" });
  assert.equal(await late.ingest(frame()), false);
  assert.deepEqual(late.writes, []);
  assert.equal(late.events.at(-1)?.attrs.outcome, "other_session");
  assert.doesNotMatch(JSON.stringify(late.events), /never traced/);
  // A frame that does not say its session.
  const unsaid = harness();
  assert.equal(await unsaid.ingest(frame({}, "agent-1", null)), false);
  assert.deepEqual(unsaid.writes, []);
  assert.equal(unsaid.events.at(-1)?.attrs.outcome, "invalid");
});
