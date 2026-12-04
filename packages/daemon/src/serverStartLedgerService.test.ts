// The server starts every agent host shares (serverStartLedgerService.ts):
// RFC 071 accepted launches that owe one final result, task #1103 parked
// server wakes, the task #365 connection epoch, and the failed start each
// agent keeps showing. The host is faked: the legacy host's wiring is
// agentProcessManager.serverStartLedger.test.ts, the end-to-end wake
// agentProcessManager.serverWake.test.ts.
//
// RED proof: drop the admission bound and the 33rd launch is accepted; send a
// result without the bound daemon instance id and the no-instance case sends;
// settle a launch twice and two outcomes go out; stamp a wake on Date.now
// instead of the bound clock and `requested_at_ms` differs; send while the
// bound connection is down and the offline wake goes out at once; compare a
// claim with no current epoch and an unknown connection refuses every claimed
// start; skip the status in a failure report and only the activity goes out;
// forget nothing on `forgetStartFailure` and the resend after it still sends.

import assert from "node:assert/strict";
import type { AgentInboxAppItem, MachineToServerMessage } from "@botiverse/raft-shared";
import { ServerStartLedgerService, type ServerStartLedgerHost } from "./serverStartLedgerService";
import { startFailureActivity, type SpawnFailureClassification } from "./spawnFailureClassification";

const NOW = 1_000_000_000;

function bound(service: ServerStartLedgerService, overrides: Partial<ServerStartLedgerHost> = {}) {
  const sent: MachineToServerMessage[] = [];
  const events: Array<[string, Record<string, unknown>, string | undefined]> = [];
  const statuses: Array<[string, string | null]> = [];
  let seq = 0;
  service.bindHost({
    send: (msg) => { sent.push(msg); },
    daemonInstanceId: () => "daemon-1",
    nextClientSeq: () => ++seq,
    now: () => NOW,
    serverConnected: () => true,
    recordEvent: (name, attrs, status) => { events.push([name, attrs, status]); },
    sendInactiveStatus: (agentId, launchId) => { statuses.push([agentId, launchId]); },
    ...overrides,
  });
  return { sent, events, statuses };
}

function outcomes(sent: MachineToServerMessage[]) {
  return sent
    .filter((msg): msg is Extract<MachineToServerMessage, { type: "agent:start:outcome" }> => msg.type === "agent:start:outcome")
    .map((msg) => [msg.launchId, msg.result, msg.clientSeq, msg.daemonInstanceId]);
}

function item(itemId: string): AgentInboxAppItem {
  return {
    itemId,
    appId: "system.reminder",
    sourceRef: { kind: "reminder", id: "r-1", revision: "7" },
  } as AgentInboxAppItem;
}

test("an accepted launch owes one result: settled once, then left alone", () => {
  const service = new ServerStartLedgerService();
  const { sent } = bound(service);

  assert.equal(service.noteServerStartAccepted("a", "l1"), true);
  assert.equal(service.noteServerStartAccepted("a", "l1"), true, "the same launch again is already accepted");
  assert.equal(service.noteServerStartAccepted("a", undefined), true, "a start without a launch owes nothing");
  service.settleServerStartNotSpawned("a", "l1", "start_rejected");
  service.settleServerStartNotSpawned("a", "l1", "start_rejected");
  service.settleServerStartRebound("a", "l1", "p-1");

  assert.deepEqual(outcomes(sent), [["l1", { kind: "not_spawned", reason: "start_rejected" }, 1, "daemon-1"]]);
  assert.deepEqual(service.takeAcceptedLaunches("a"), []);
});

test("a spawn takes every waiting launch in acceptance order; an own-launch take leaves the others", () => {
  const service = new ServerStartLedgerService();
  const { sent } = bound(service);
  for (const launchId of ["l1", "l2", "l3"]) service.noteServerStartAccepted("a", launchId);

  assert.equal(service.takeAcceptedLaunch("a", "l2"), true);
  assert.equal(service.takeAcceptedLaunch("a", "l2"), false, "already taken");
  assert.equal(service.takeAcceptedLaunch("a", null), false);
  assert.deepEqual(service.takeAcceptedLaunches("a"), ["l1", "l3"]);
  assert.deepEqual(service.takeAcceptedLaunches("a"), []);
  assert.deepEqual(sent, [], "taking sends nothing: the spawning host's process_spawned names them");
});

test("settling all, a rebind and a list settle only what is still waiting", () => {
  const service = new ServerStartLedgerService();
  const { sent } = bound(service);
  for (const launchId of ["l1", "l2", "l3"]) service.noteServerStartAccepted("a", launchId);
  service.noteServerStartAccepted("b", "m1");

  service.settleServerStartRebound("a", "l2", "p-9");
  service.settleLaunches("a", ["l2", "unknown"], { kind: "not_spawned", reason: "cancelled" });
  service.settleAllAcceptedLaunches("a", "deferred");
  service.settleAllAcceptedLaunches("a", "deferred");

  assert.deepEqual(outcomes(sent).map(([launchId, result]) => [launchId, result]), [
    ["l2", { kind: "rebound", processInstanceId: "p-9" }],
    ["l1", { kind: "not_spawned", reason: "deferred" }],
    ["l3", { kind: "not_spawned", reason: "deferred" }],
  ]);
  assert.deepEqual(service.takeAcceptedLaunches("b"), ["m1"], "another agent's launch stays");
});

test("bounded admission: past 32 waiting launches a start is refused with its own admission_full result", () => {
  const service = new ServerStartLedgerService();
  const { sent } = bound(service);
  for (let i = 0; i < 32; i++) assert.equal(service.noteServerStartAccepted("a", `l${i}`), true);

  assert.equal(service.noteServerStartAccepted("a", "l32"), false);

  assert.deepEqual(outcomes(sent).map(([launchId, result]) => [launchId, result]), [["l32", { kind: "not_spawned", reason: "admission_full" }]]);
  assert.equal(service.takeAcceptedLaunches("a").length, 32, "no accepted launch is dropped");
});

test("without a daemon instance id results are settled but not sent", () => {
  const service = new ServerStartLedgerService();
  const { sent } = bound(service, { daemonInstanceId: () => null });
  service.noteServerStartAccepted("a", "l1");

  service.settleAllAcceptedLaunches("a", "cancelled");

  assert.deepEqual(sent, []);
  assert.deepEqual(service.takeAcceptedLaunches("a"), []);
});

test("a server wake is parked on the bound clock, sent once, resent per connect edge and cleared by its outcome", () => {
  const service = new ServerStartLedgerService();
  const { sent, events } = bound(service);
  const notices: string[] = [];
  const recordNotice = (outcome: string) => { notices.push(outcome); };

  assert.equal(service.requestServerWake("a", item("i-1"), 2, recordNotice), true);
  assert.equal(service.requestServerWake("a", item("i-1"), 2, recordNotice), true);
  service.resendPendingServerWakes();

  assert.deepEqual(notices, ["server_wake_requested", "server_wake_pending"]);
  const requests = sent.filter((msg) => msg.type === "agent:wake:request");
  assert.equal(requests.length, 2, "the request and one resend");
  const request = requests[0] as Extract<MachineToServerMessage, { type: "agent:wake:request" }>;
  assert.deepEqual(request.sourceRef, { kind: "reminder", id: "r-1", revision: "7" });
  assert.equal(request.pendingAppItems, 2);
  assert.match(request.wakeRequestId, /^[0-9a-f]{32}$/u);
  assert.deepEqual(events[0]?.[0], "daemon.agent.server_wake.resent");
  assert.equal(events[0]?.[1].requested_at_ms, NOW);

  service.handleServerWakeOutcome({ type: "agent:wake:outcome", agentId: "a", wakeRequestId: "other", outcome: "dispatched" });
  assert.equal(events.at(-1)?.[1].ignored, true, "a stale outcome is ignored");
  service.handleServerWakeOutcome({ type: "agent:wake:outcome", agentId: "a", wakeRequestId: request.wakeRequestId, outcome: "dispatched" });
  assert.deepEqual(events.at(-1), ["daemon.agent.server_wake.outcome", { agent_id: "a", wake_request_id: request.wakeRequestId, outcome: "dispatched", matched_pending: true }, "ok"]);
  assert.equal(service.takePendingServerWake("a"), undefined, "the outcome cleared it");
});

test("offline, a wake stays parked until the next connect; any start takes it", () => {
  let connected = false;
  const service = new ServerStartLedgerService();
  const { sent } = bound(service, { serverConnected: () => connected });
  const notices: string[] = [];

  service.requestServerWake("a", item("i-1"), 1, (outcome) => { notices.push(outcome); });
  assert.deepEqual([notices, sent], [["server_wake_queued_offline"], []]);

  connected = true;
  service.resendPendingServerWakes();
  assert.equal(sent.length, 1);

  assert.equal(service.takePendingServerWake("a")?.itemId, "i-1");
  assert.equal(service.takePendingServerWake("a"), undefined);
  service.resendPendingServerWakes();
  assert.equal(sent.length, 1, "nothing left to resend");
});

test("#116 an agent waiting for an installed runtime is woken through the server once, unless a wake is already parked", () => {
  let connected = false;
  const service = new ServerStartLedgerService();
  const { sent, events } = bound(service, { serverConnected: () => connected });

  service.requestRuntimeInstalledWake("a", "cursor", "1.4.1");
  assert.equal(sent.length, 0, "offline: parked");
  assert.equal(events.at(-1)?.[1].outcome, "queued_offline");
  connected = true;
  service.resendPendingServerWakes();
  const request = sent[0] as Extract<MachineToServerMessage, { type: "agent:wake:request" }>;
  assert.equal(request.type, "agent:wake:request");
  assert.equal(request.reason, "runtime_installed");
  assert.deepEqual(request.sourceRef, { kind: "runtime", id: "cursor", revision: "1.4.1" });
  assert.equal(request.appId, "computer.runtime_installed");
  assert.equal(request.pendingAppItems, 0);
  assert.match(request.wakeRequestId, /^[0-9a-f]{32}$/u);

  // An app-inbox wake already parked for another agent is kept; either start runs it.
  service.requestServerWake("b", item("i-1"), 1, () => {});
  service.requestRuntimeInstalledWake("b", "cursor", "1.4.1");
  const forB = sent.filter((msg) => msg.type === "agent:wake:request" && msg.agentId === "b") as Array<Extract<MachineToServerMessage, { type: "agent:wake:request" }>>;
  assert.deepEqual(forB.map((msg) => msg.reason), ["app_inbox_notice"]);

  service.handleServerWakeOutcome({ type: "agent:wake:outcome", agentId: "a", wakeRequestId: request.wakeRequestId, outcome: "dispatched" });
  assert.equal(service.takePendingServerWake("a"), undefined);
});

test("task #365: a claimed start is stale only against a different known connection epoch", () => {
  const service = new ServerStartLedgerService();
  assert.equal(service.currentConnectionEpochId, null);
  assert.equal(service.isStaleClaim("epoch-A"), false, "no machine:context yet: nothing to check against");

  service.setConnectionEpochId("epoch-B");
  assert.equal(service.currentConnectionEpochId, "epoch-B");
  assert.equal(service.isStaleClaim("epoch-A"), true);
  assert.equal(service.isStaleClaim("epoch-B"), false);
  assert.equal(service.isStaleClaim(null), false, "a start without a claim");
  assert.equal(service.isStaleClaim(undefined), false);

  service.setConnectionEpochId(null);
  assert.equal(service.isStaleClaim("epoch-A"), false, "an older server names no epoch");
});

test("a failed start reports inactive and its activity, and is kept until the agent starts or is stopped", () => {
  const service = new ServerStartLedgerService();
  const { sent, statuses } = bound(service);
  const classification: SpawnFailureClassification = {
    reason: "model_not_found",
    detail: "Model m-1 is not available",
    userMessage: "The model was renamed or removed.",
  };
  const activity = startFailureActivity(classification, "m-1");
  const activities = () => sent.filter((msg): msg is Extract<MachineToServerMessage, { type: "agent:activity" }> => msg.type === "agent:activity");

  assert.equal(service.resendStartFailure("a"), false, "nothing to show yet");
  service.reportStartFailure("a", "l1", classification, "m-1");
  assert.deepEqual(statuses, [["a", "l1"]]);
  assert.equal(activities().length, 1);
  const [first] = activities();
  assert.equal(first!.agentId, "a");
  assert.equal(first!.launchId, "l1");
  assert.equal(first!.detail, activity.detail);
  assert.equal(first!.detailKind, "runtime_unavailable");
  assert.equal(first!.isHeartbeat, false);
  assert.equal(typeof first!.observedAtMs, "number");
  assert.deepEqual(first!.spawnFailure, activity.spawnFailure);
  assert.deepEqual(service.lastStartFailure("a"), { launchId: "l1", ...activity });

  // A delivery that finds no process shows it again, as it was.
  assert.equal(service.resendStartFailure("a"), true);
  assert.deepEqual(statuses, [["a", "l1"], ["a", "l1"]]);
  assert.deepEqual(activities()[1]!.spawnFailure, first!.spawnFailure);

  // A start without a launch: status without one, activity without `launchId`.
  service.reportStartFailure("b", undefined, classification, null);
  assert.deepEqual(statuses.at(-1), ["b", null]);
  assert.equal("launchId" in activities().at(-1)!, false);

  service.forgetStartFailure("a");
  assert.equal(service.lastStartFailure("a"), undefined);
  assert.equal(service.resendStartFailure("a"), false);
  assert.equal(activities().length, 3);
});
