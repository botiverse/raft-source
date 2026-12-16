// Server features refresh (serverFeaturesRefresh.ts): one delayed request per
// burst of triggers, only the answer to the latest request on the
// connection's own server applied, and the notice an agent reads at its next
// start. The delay keeps a flag change from making every Computer ask at once;
// the reply checks keep a late or foreign answer from overwriting newer values.
import assert from "node:assert/strict";
import type { ServerFeaturesMessage } from "@botiverse/raft-shared";
import {
  SERVER_FEATURES_REFRESH_MAX_DELAY_MS,
  ServerFeaturesRefresh,
  changedAgentServerFeatureKeys,
  describeAgentServerFeatureChanges,
  serverFeatureChangeNeedsRestart,
  formatServerFeaturesNotice,
  readAgentServerFeatures,
} from "./serverFeaturesRefresh";

function harness(random = () => 0.5) {
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
  const sent: string[] = [];
  let ids = 0;
  let nowMs = 1_000;
  const refresh = new ServerFeaturesRefresh({
    send: (requestId) => sent.push(requestId),
    now: () => nowMs,
    random,
    setTimeout: (callback, ms) => {
      const timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (handle) => { (handle as { cleared: boolean }).cleared = true; },
    newRequestId: () => `req-${++ids}`,
  });
  const fireNext = () => {
    const timer = timers.find((candidate) => !candidate.cleared && candidate.callback);
    assert.ok(timer, "a timer is pending");
    timer.cleared = true;
    timer.callback();
  };
  return { refresh, timers, sent, fireNext, advance: (ms: number) => { nowMs += ms; } };
}

const reply = (requestId: string, serverId = "server-1", features: unknown = { enabledApps: ["artifacts"] }): ServerFeaturesMessage =>
  ({ type: "server:features", requestId, serverId, features } as ServerFeaturesMessage);

test("triggers while a delay runs join it: one request", () => {
  const { refresh, timers, sent, fireNext } = harness();
  refresh.schedule();
  refresh.schedule();
  refresh.schedule();
  assert.equal(timers.length, 1);
  assert.deepEqual(sent, [], "nothing is sent before the delay ends");
  fireNext();
  assert.deepEqual(sent, ["req-1"]);
  assert.equal(refresh.outstandingRequest?.requestId, "req-1");
});

test("the delay is uniform in 0..30 s", () => {
  for (const [random, expected] of [[0, 0], [0.5, 15_000], [0.999_999, 29_999], [1, SERVER_FEATURES_REFRESH_MAX_DELAY_MS]] as const) {
    const { refresh, timers } = harness(() => random);
    refresh.schedule();
    assert.equal(timers[0]!.ms, expected, `random ${random}`);
    assert.ok(timers[0]!.ms >= 0 && timers[0]!.ms <= SERVER_FEATURES_REFRESH_MAX_DELAY_MS);
  }
});

test("only the answer to the latest request, naming the connection's server, is accepted, once", () => {
  const { refresh, fireNext, advance } = harness();
  refresh.schedule();
  fireNext();
  advance(250);
  assert.equal(refresh.outstandingRequest?.sentAtMs, 1_000);
  assert.equal(refresh.acceptReply(reply("req-0"), "server-1"), null, "an unknown request id");
  assert.equal(refresh.acceptReply(reply("req-1", "server-2"), "server-1"), null, "another server's values");
  assert.equal(refresh.acceptReply(reply("req-1"), null), null, "no bound server");
  assert.equal(refresh.acceptReply(reply("req-1", "server-1", "not an object"), "server-1"), null, "a malformed body");
  assert.deepEqual(refresh.acceptReply(reply("req-1"), "server-1"), { enabledApps: ["artifacts"] });
  assert.equal(refresh.acceptReply(reply("req-1"), "server-1"), null, "the same answer again");
  assert.equal(refresh.outstandingRequest, null);
});

test("a trigger after a request went out sends a newer one, and the older answer is then ignored", () => {
  const { refresh, timers, sent, fireNext } = harness();
  refresh.schedule();
  fireNext();
  refresh.schedule();
  assert.equal(timers.length, 2, "a new delay starts while req-1 is outstanding");
  fireNext();
  assert.deepEqual(sent, ["req-1", "req-2"]);
  assert.equal(refresh.acceptReply(reply("req-1"), "server-1"), null);
  assert.deepEqual(refresh.acceptReply(reply("req-2", "server-1", { vaultApp: true }), "server-1"), { vaultApp: true });
});

test("reset (disconnect) cancels the delay and forgets the outstanding request", () => {
  const { refresh, timers, sent, fireNext } = harness();
  refresh.schedule();
  refresh.reset();
  assert.equal(timers[0]!.cleared, true);
  assert.deepEqual(sent, []);
  refresh.schedule();
  assert.equal(timers.length, 2, "a later trigger starts a new delay");
  fireNext();
  refresh.reset();
  assert.equal(refresh.acceptReply(reply("req-1"), "server-1"), null, "no answer is applied across a reconnect");
});

test("a wire body keeps only the known features, in their shape", () => {
  assert.deepEqual(
    readAgentServerFeatures({ passiveAx: true, vaultApp: "yes", reminderApp: false, enabledApps: ["artifacts", 7], runtimeHost: "oar" }),
    { passiveAx: true, enabledApps: ["artifacts"] },
  );
  assert.equal(readAgentServerFeatures(null), null);
  assert.equal(readAgentServerFeatures(["artifacts"]), null);
});

test("a wire body keeps inboxItemsLaunchAt only as a string beside inboxItems: true (RFC 081)", () => {
  const at = "2026-01-01T00:00:00.000Z";
  assert.deepEqual(readAgentServerFeatures({ inboxItems: true, inboxItemsLaunchAt: at }), { inboxItems: true, inboxItemsLaunchAt: at });
  assert.deepEqual(readAgentServerFeatures({ inboxItemsLaunchAt: at }), {});
  assert.deepEqual(readAgentServerFeatures({ inboxItems: true, inboxItemsLaunchAt: 7 }), { inboxItems: true });
});

test("changed keys compare the normalized values", () => {
  assert.deepEqual(changedAgentServerFeatureKeys({ enabledApps: ["b", "a"] }, { enabledApps: ["a", "b", "b"] }), []);
  assert.deepEqual(changedAgentServerFeatureKeys({ passiveAx: true }, { enabledApps: ["artifacts"] }), ["passiveAx", "enabledApps"]);
});

// The notice the agent reads at its next start.
test("notice: an app turned on names its command", () => {
  expect(formatServerFeaturesNotice({ enabledApps: [] }, { enabledApps: ["artifacts"] })).toMatchInlineSnapshot(`
    "Raft notice: this server's features changed: Artifacts turned on (\`raft artifact\`). Your standing instructions now describe what is available here; where your notes (MEMORY.md and the rest) say otherwise, follow the instructions and update the notes. No reply is needed.

    "
  `);
});

test("notice: an app turned off says its command no longer works", () => {
  expect(formatServerFeaturesNotice({ enabledApps: ["artifacts"] }, {})).toMatchInlineSnapshot(`
    "Raft notice: this server's features changed: Artifacts turned off (\`raft artifact\` no longer works here). Your standing instructions now describe what is available here; where your notes (MEMORY.md and the rest) say otherwise, follow the instructions and update the notes. No reply is needed.

    "
  `);
});

test("notice: several changes in one sentence, apps first", () => {
  expect(formatServerFeaturesNotice(
    { vaultApp: true, enabledApps: [] },
    { reminderApp: true, enabledApps: ["artifacts"] },
  )).toMatchInlineSnapshot(`
    "Raft notice: this server's features changed: Artifacts turned on (\`raft artifact\`); reminders moved to the Reminder app (\`raft reminder\` commands now work with it); your instructions no longer cover the Vault app. Your standing instructions now describe what is available here; where your notes (MEMORY.md and the rest) say otherwise, follow the instructions and update the notes. No reply is needed.

    "
  `);
  expect(formatServerFeaturesNotice(
    { reminderApp: true, enabledApps: [] },
    { vaultApp: true, enabledApps: [] },
  )).toMatchInlineSnapshot(`
    "Raft notice: this server's features changed: new reminders use \`raft reminder schedule\` again (the ones made in the Reminder app stay there); your instructions now cover asking for credentials through the Vault app. Your standing instructions now describe what is available here; where your notes (MEMORY.md and the rest) say otherwise, follow the instructions and update the notes. No reply is needed.

    "
  `);
});

test("notice: instruction-only changes are named as such; the retired subagentDelegation field is never named", () => {
  expect(formatServerFeaturesNotice({ enabledApps: [] }, { vaultApp: true, subagentDelegation: true, enabledApps: [] })).toMatchInlineSnapshot(`
    "Raft notice: this server's features changed: your instructions now cover asking for credentials through the Vault app. Your standing instructions now describe what is available here; where your notes (MEMORY.md and the rest) say otherwise, follow the instructions and update the notes. No reply is needed.

    "
  `);
  expect(describeAgentServerFeatureChanges({ vaultApp: true, subagentDelegation: true }, {})).toEqual([
    "your instructions no longer cover the Vault app",
  ]);
});

// `dm_reply_placement_prompt` (#triage:#540): instructions only, for every runtime.
test("notice: the DM reply placement rule is named as an instruction-only change, both ways", () => {
  expect(describeAgentServerFeatureChanges({}, { dmReplyPlacement: true })).toEqual([
    "your instructions now cover where to confirm and report work asked for in a DM with one person",
  ]);
  expect(describeAgentServerFeatureChanges({ dmReplyPlacement: true }, {})).toEqual([
    "your instructions no longer cover where to confirm and report work asked for in a DM with one person",
  ]);
  assert.equal(formatServerFeaturesNotice({ dmReplyPlacement: true, enabledApps: [] }, { dmReplyPlacement: true, enabledApps: [] }), null);
});

// `message_gen_ui_v0` (#proj-chat:#74): the Inline views entry of the command list. Instructions only, so a change
// restarts an idle agent's session onto the new prompt, and the notice names it.
test("notice and restart: views in a message are named as an instruction change, both ways, and restart the session", () => {
  expect(describeAgentServerFeatureChanges({}, { genUi: true })).toEqual([
    "your instructions now cover attaching an interactive view to a message (`raft message send --ui`)",
  ]);
  expect(describeAgentServerFeatureChanges({ genUi: true }, {})).toEqual([
    "your instructions no longer cover attaching an interactive view to a message (`raft message send --ui` is refused)",
  ]);
  assert.match(formatServerFeaturesNotice({ enabledApps: [] }, { genUi: true, enabledApps: [] }) ?? "", /your instructions now cover attaching an interactive view to a message/u);
  assert.match(formatServerFeaturesNotice({ genUi: true, enabledApps: [] }, { enabledApps: [] }) ?? "", /`raft message send --ui` is refused/u);
  assert.equal(formatServerFeaturesNotice({ genUi: true, enabledApps: [] }, { genUi: true, enabledApps: [] }), null);
  assert.equal(serverFeatureChangeNeedsRestart(["genUi"]), true);
  assert.deepEqual(readAgentServerFeatures({ genUi: true }), { genUi: true });
});

test("notice: nothing an agent would notice gives none", () => {
  assert.equal(formatServerFeaturesNotice({ subagentDelegation: true, passiveAx: true, piSessionRotation: true }, {}), null);
  assert.equal(formatServerFeaturesNotice({ enabledApps: ["artifacts", "future-app"] }, { enabledApps: ["artifacts"] }), null, "an app this build has no entry for");
  assert.equal(formatServerFeaturesNotice({ enabledApps: [] }, {}), null);
});

test("notice: an app entry without a name is not named; one without a command is named alone", () => {
  const table = [
    { appId: "alpha", commands: "**Alpha (test)** — `raft alpha list`.", commandsVersion: 1 },
    { appId: "beta", name: "Beta", commands: "**Beta (test)** — `raft beta list`.", commandsVersion: 1 },
    { appId: "gamma", name: "Gamma", command: "raft gamma", commands: "**Gamma (test)** — `raft gamma list`.", commandsVersion: 1 },
  ];
  assert.deepEqual(
    describeAgentServerFeatureChanges({ enabledApps: ["gamma"] }, { enabledApps: ["alpha", "beta"] }, { table }),
    ["Beta turned on", "Gamma turned off (`raft gamma` no longer works here)"],
  );
});

test("restart: a key restarts only when it changes something for the live session", () => {
  for (const key of ["enabledApps", "dmReplyPlacement", "reminderApp", "vaultApp", "passiveAx"] as const) {
    assert.equal(serverFeatureChangeNeedsRestart([key]), true, key);
  }
  // Always true from current Servers and read by nothing (retired flags, kept
  // for older Computers).
  for (const key of ["taskConversations", "subagentDelegation", "piSessionRotation", "wakeRecycleOar", "wakeRecycleTierGate"] as const) {
    assert.equal(serverFeatureChangeNeedsRestart([key]), false, key);
  }
  assert.equal(serverFeatureChangeNeedsRestart(["piSessionRotation", "subagentDelegation"]), false);
  assert.equal(serverFeatureChangeNeedsRestart(["piSessionRotation", "enabledApps"]), true, "any key that matters is enough");
  // #proj-runtime:#54: remaining wake recycle flag is read at turn end and the next start, never by a running session.
  // #triage:#657: the recycle row flag is read when a recycled start is applied.
  for (const key of ["wakeRecycleWarm", "wakeRecycleActivityEntry"] as const) {
    assert.equal(serverFeatureChangeNeedsRestart([key]), false, key);
  }
  assert.equal(serverFeatureChangeNeedsRestart([]), false);
  // The answer tool is fixed for a launch when it registers its managed MCP endpoint: a change waits for the next start.
  assert.equal(serverFeatureChangeNeedsRestart(["continuationTool"]), false);
  assert.equal(describeAgentServerFeatureChanges({}, { continuationTool: true }).length, 0);
  // Focus is read when a delivery is shown: turning it on or off restarts no agent.
  assert.equal(serverFeatureChangeNeedsRestart(["agentFocus"]), false);
  // The wake-up notice's rows ask is decided by the daemon at each notice: a flip never restarts a session.
  assert.equal(serverFeatureChangeNeedsRestart(["inboxNoticeServerRows"]), false);
  assert.equal(describeAgentServerFeatureChanges({}, { inboxNoticeServerRows: true }).length, 0);
  assert.deepEqual(readAgentServerFeatures({ inboxNoticeServerRows: true, inboxItems: true }), { inboxNoticeServerRows: true, inboxItems: true });
  // Read at each held response: a flip never restarts a session.
  assert.equal(serverFeatureChangeNeedsRestart(["heldCutPreviewUnseen"]), false);
  assert.deepEqual(readAgentServerFeatures({ heldCutPreviewUnseen: true }), { heldCutPreviewUnseen: true });
  // OAR host task-write unread checks (#proj-raft-computer:#206): read per proxy request, never restarts a session.
  assert.equal(serverFeatureChangeNeedsRestart(["oarTaskWriteFreshness"]), false);
  assert.equal(describeAgentServerFeatureChanges({}, { oarTaskWriteFreshness: true }).length, 0);
  assert.deepEqual(readAgentServerFeatures({ oarTaskWriteFreshness: true }), { oarTaskWriteFreshness: true });
  // The Antigravity list timeout trial (#proj-raft-computer:#151): read at each open, never restarts a session.
  assert.equal(serverFeatureChangeNeedsRestart(["oarAntigravityListTimeoutTrial"]), false);
  assert.equal(describeAgentServerFeatureChanges({}, { oarAntigravityListTimeoutTrial: true }).length, 0);
  assert.deepEqual(readAgentServerFeatures({ oarAntigravityListTimeoutTrial: true }), { oarAntigravityListTimeoutTrial: true });
  // Worker v1 is read when a Worker starts: a flip never restarts the agent's own session, nor is announced to it.
  assert.equal(serverFeatureChangeNeedsRestart(["openToolCap"]), false);
  assert.deepEqual(readAgentServerFeatures({ openToolCap: true }), { openToolCap: true });
  assert.equal(serverFeatureChangeNeedsRestart(["workerV1"]), false);
  assert.equal(describeAgentServerFeatureChanges({}, { workerV1: true }).length, 0);
  assert.deepEqual(readAgentServerFeatures({ workerV1: true }), { workerV1: true });
  // Transient failure auto-rewake is read at turn end / re-wake timer fire: a flip never restarts a session, nor is announced.
  assert.equal(serverFeatureChangeNeedsRestart(["transientFailureAutoRewake"]), false);
  assert.equal(describeAgentServerFeatureChanges({}, { transientFailureAutoRewake: true }).length, 0);
  assert.deepEqual(readAgentServerFeatures({ transientFailureAutoRewake: true }), { transientFailureAutoRewake: true });
  // Failed turn notice is read at turn end: a flip never restarts a session, nor is announced.
  assert.equal(serverFeatureChangeNeedsRestart(["failedTurnNotice"]), false);
  assert.equal(describeAgentServerFeatureChanges({}, { failedTurnNotice: true }).length, 0);
  assert.deepEqual(readAgentServerFeatures({ failedTurnNotice: true }), { failedTurnNotice: true });
});


test("turning View Context on or off never restarts a session and is not announced to the agent", () => {
  expect(serverFeatureChangeNeedsRestart(["agentContextView"])).toBe(false);
  expect(changedAgentServerFeatureKeys({}, { agentContextView: true })).toEqual(["agentContextView"]);
  expect(describeAgentServerFeatureChanges({}, { agentContextView: true })).toEqual([]);
});

test("workerRuntimes (Worker v1 step 2): read in its shape or dropped, compared as a value, and a change never restarts a session or is announced", () => {
  const workerRuntimes = { serverAllows: ["codex", "claude"], ownerTurnedOn: ["codex"], owner: null };
  assert.deepEqual(readAgentServerFeatures({ workerV1: true, workerRuntimes }), { workerV1: true, workerRuntimes: { serverAllows: ["claude", "codex"], ownerTurnedOn: ["codex"], owner: null } });
  assert.deepEqual(readAgentServerFeatures({ workerV1: true, workerRuntimes: { serverAllows: ["codex"] } }), { workerV1: true }, "a bad shape is dropped: only the parent's runtime");
  assert.deepEqual(readAgentServerFeatures({ workerRuntimes: true }), {});
  const turnedOff = { workerRuntimes: { serverAllows: ["claude", "codex"], ownerTurnedOn: [], owner: null } };
  assert.deepEqual(changedAgentServerFeatureKeys({ workerRuntimes }, turnedOff), ["workerRuntimes"]);
  assert.deepEqual(changedAgentServerFeatureKeys({ workerRuntimes }, { workerRuntimes: { serverAllows: ["claude", "codex", "codex"], ownerTurnedOn: ["codex"], owner: null } }), [], "order and duplicates are no change");
  assert.equal(serverFeatureChangeNeedsRestart(["workerRuntimes"]), false, "the owner turning a runtime on or off must not restart the Computer's agents");
  assert.deepEqual(describeAgentServerFeatureChanges({ workerRuntimes, enabledApps: [] }, { ...turnedOff, enabledApps: [] }), [], "the legacy host's restart notice does not name it");
});

test("#86: a Server that still sends imMemberAtMentions changes nothing for an agent", () => {
  assert.deepEqual(readAgentServerFeatures({ imMemberAtMentions: true }), {});
  assert.deepEqual(changedAgentServerFeatureKeys({}, readAgentServerFeatures({ imMemberAtMentions: true })!), []);
});
