/**
 * #proj-runtime:#108: the owner notices for daemon-side waits (`waitNotice`
 * on `agent:activity`): their text, and one notice per agent and key, kept
 * apart from the repeated-wake stop notice.
 */
import assert from "node:assert/strict";
import { agentPageOf } from "../test/agentPageToken";
import { agentConfigWaitingNoticeText, agentWakeLoopParkedNoticeText } from "./agentActionRequiredNoticeService";
import { WAKE_LOOP_PARKED_AGENT_NOTICE_WINDOW_MS, claimAgentWaitNotice, claimRepeatedWakeNotice, claimWakeLoopParkedAgentNotice, releaseAgentWaitNotice, releaseWakeLoopParkedAgentNotice, resetRepeatedWakeStoreForTests } from "./agentRepeatedWakeStore";

afterEach(() => {
  resetRepeatedWakeStoreForTests();
});

test("the parked-message notice names the message, says it stays unread, ends by itself, and gives no count", () => {
  const text = agentWakeLoopParkedNoticeText({ agentName: "cursor-bot", messageRef: "#general msg=abcd1234", agentPage: agentPageOf("https://app.example/s/x/agent/1") }).content;
  assert.match(text, /^Raft paused waking @cursor-bot for one message: it was woken by it again and again and did nothing with it, and a retry later changed nothing\./);
  assert.match(text, /That message \(#general msg=abcd1234\) stays unread\. Raft offers it again by itself later, waiting longer each time \(at most a day\)/);
  assert.match(text, /New messages still wake it as usual\./);
  assert.match(text, /Agent page: https:\/\/app\.example\/s\/x\/agent\/1$/);
  assert.doesNotMatch(text, /\d+ times/);
  assert.match(agentWakeLoopParkedNoticeText({ agentName: "a", messageRef: null, agentPage: null }).content, /\nThat message stays unread\. /);
});

test("the config-waiting notice says how long the change has waited for the running turn and how to apply it now", () => {
  const text = agentConfigWaitingNoticeText({ agentName: "claude-bot", heldMs: 2 * 60 * 60_000 + 5 * 60_000, agentPage: null }).content;
  assert.equal(text, [
    "@claude-bot's changed settings are not in use yet: they have waited 2 hours for its current turn to end, and Raft applies them when it does.",
    "To apply them now, stop and start the agent from its page (the running turn is ended).",
  ].join("\n"));
});

test("a wait is claimed once per agent and key; a released claim can be taken again", async () => {
  assert.equal(await claimAgentWaitNotice("wake_loop_parked", "agent-1", "m-1"), true);
  assert.equal(await claimAgentWaitNotice("wake_loop_parked", "agent-1", "m-1"), false);
  assert.equal(await claimAgentWaitNotice("wake_loop_parked", "agent-1", "m-2"), true, "another message");
  assert.equal(await claimAgentWaitNotice("wake_loop_parked", "agent-2", "m-1"), true, "another agent");
  assert.equal(await claimAgentWaitNotice("config_waiting", "agent-1", "m-1"), true, "another kind");
  await releaseAgentWaitNotice("wake_loop_parked", "agent-1", "m-1");
  assert.equal(await claimAgentWaitNotice("wake_loop_parked", "agent-1", "m-1"), true, "a failed post gives it back");
});

test("parked-message notices: at most one per agent a day (Tenny, #108)", async () => {
  const t0 = 1_000_000;
  assert.equal(await claimWakeLoopParkedAgentNotice("agent-1", t0), true);
  assert.equal(await claimWakeLoopParkedAgentNotice("agent-1", t0 + 60_000), false, "another message the same day");
  assert.equal(await claimWakeLoopParkedAgentNotice("agent-2", t0 + 60_000), true, "another agent");
  assert.equal(await claimWakeLoopParkedAgentNotice("agent-1", t0 + WAKE_LOOP_PARKED_AGENT_NOTICE_WINDOW_MS), true, "a day later");
  await releaseWakeLoopParkedAgentNotice("agent-2");
  assert.equal(await claimWakeLoopParkedAgentNotice("agent-2", t0 + 120_000), true, "a failed post gives it back");
});

test("a told pause never silences the later notice that the process was stopped (Tenny, #108)", async () => {
  assert.equal(await claimAgentWaitNotice("wake_loop_parked", "agent-1", "m-1"), true);
  assert.equal(await claimRepeatedWakeNotice("agent-1", "m-1"), true);
});

// The orchestrator's handling, on a bare `this`: only the notice post is stubbed.
const posted: Array<{ agentId: string; notice: unknown }> = [];
let postResult = true;
vi.mock("./agentActionRequiredNoticeService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agentActionRequiredNoticeService")>()),
  postAgentActionRequiredNotice: async (_io: unknown, _orchestrator: unknown, input: { agentId: string; notice: unknown }) => {
    posted.push(input);
    return postResult;
  },
}));

let claimThrows = false;
const released: string[] = [];
vi.mock("./agentRepeatedWakeStore", async (importOriginal) => {
  const original = await importOriginal<typeof import("./agentRepeatedWakeStore")>();
  return {
    ...original,
    claimAgentWaitNotice: async (...args: Parameters<typeof original.claimAgentWaitNotice>) => {
      if (claimThrows) throw new Error("redis down");
      return original.claimAgentWaitNotice(...args);
    },
    releaseAgentWaitNotice: async (...args: Parameters<typeof original.releaseAgentWaitNotice>) => {
      released.push(args.join(":"));
      return original.releaseAgentWaitNotice(...args);
    },
  };
});

async function orchestratorHandle() {
  const { AgentOrchestrator } = await import("./agentOrchestrator");
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const self = {
    io: {},
    agentWaitNoticeClaims: new Set<string>(),
    recordEvent: (name: string, attrs: Record<string, unknown>) => events.push({ name, attrs }),
    agentWaitNoticeMessageRef: async () => "#general msg=abcd1234",
  };
  const handle = (AgentOrchestrator.prototype as any).onAgentWaitNotice as (this: typeof self, ...args: unknown[]) => Promise<void>;
  return { events, notify: (...args: unknown[]) => handle.call(self, ...args) };
}

test("each stated wait tells the owner once, however many frames state it; a failed post is tried again", async () => {
  posted.length = 0;
  postResult = true;
  const { events, notify } = await orchestratorHandle();
  const parked = { kind: "wake_loop_parked", messageId: "m-1", parks: 2, untilMs: 500 };
  await notify("agent-1", "server-1", "launch-1", parked);
  await notify("agent-1", "server-1", "launch-1", { ...parked, parks: 3, untilMs: 900 });
  assert.deepEqual(posted, [{ agentId: "agent-1", notice: { kind: "wake_loop_parked", messageRef: "#general msg=abcd1234" } }]);

  const waiting = { kind: "config_waiting", gate: "spec_restart", reason: "agent_busy", heldMs: 7_300_000, since: 10 };
  postResult = false;
  await notify("agent-1", "server-1", "launch-1", waiting);
  postResult = true;
  await notify("agent-1", "server-1", "launch-1", { ...waiting, heldMs: 7_400_000 });
  await notify("agent-1", "server-1", "launch-1", { ...waiting, heldMs: 7_500_000 });
  assert.deepEqual(posted.slice(1), [
    { agentId: "agent-1", notice: { kind: "config_waiting", heldMs: 7_300_000 } },
    { agentId: "agent-1", notice: { kind: "config_waiting", heldMs: 7_400_000 } },
  ]);
  assert.deepEqual(events.map((event) => [event.name, event.attrs.kind, event.attrs.outcome]), [
    ["agent.wait_notice", "wake_loop_parked", "sent"],
    ["agent.wait_notice", "config_waiting", "failed"],
    ["agent.wait_notice", "config_waiting", "sent"],
  ]);
});

test("a claim that throws gives nothing back (another replica may hold it) and is tried again on a later frame", async () => {
  posted.length = 0;
  released.length = 0;
  postResult = true;
  const { events, notify } = await orchestratorHandle();
  const parked = { kind: "wake_loop_parked", messageId: "m-9", parks: 2, untilMs: 500 };
  claimThrows = true;
  await notify("agent-9", "server-1", "launch-1", parked);
  claimThrows = false;
  assert.deepEqual(released, [], "never released a claim it did not take");
  await notify("agent-9", "server-1", "launch-1", parked);
  assert.equal(posted.length, 1);
  assert.deepEqual(events.map((event) => event.attrs.outcome), ["failed", "sent"]);
});

test("an agent parking many messages tells its owner once; the rest are counted as capped, not retried", async () => {
  posted.length = 0;
  postResult = true;
  const { events, notify } = await orchestratorHandle();
  for (const messageId of ["m-a", "m-b", "m-c"]) {
    await notify("agent-c", "server-1", "launch-1", { kind: "wake_loop_parked", messageId, parks: 2, untilMs: 500 });
  }
  await notify("agent-c", "server-1", "launch-1", { kind: "wake_loop_parked", messageId: "m-b", parks: 3, untilMs: 900 });
  assert.equal(posted.length, 1);
  assert.deepEqual(events.map((event) => event.attrs.outcome), ["sent", "agent_capped", "agent_capped"]);
  // A failed post gives the agent's day back too.
  posted.length = 0;
  events.length = 0;
  postResult = false;
  await notify("agent-d", "server-1", "launch-1", { kind: "wake_loop_parked", messageId: "m-1", parks: 2, untilMs: 500 });
  postResult = true;
  await notify("agent-d", "server-1", "launch-1", { kind: "wake_loop_parked", messageId: "m-2", parks: 2, untilMs: 500 });
  assert.deepEqual(events.map((event) => event.attrs.outcome), ["failed", "sent"]);
});
