/**
 * #200: the agents dir is shared by every server's runner on a Computer, and
 * each runner's WorkerHost takes the leftovers of a previous run at its start.
 * A runner takes only its own server's agents' (the workspace owner marker):
 * another server's delegations, Worker directories and Worker events are not
 * handed back, removed or written by it.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { agentStateFile } from "../agentStateFiles";
import { message } from "../testing/oarAgentHostHarness";
import { thread } from "../testing/workerHost.fixture";
import { readWorkspaceOwnerServerId, writeWorkspaceOwnerMarker } from "../workspaces";
import { DelegationTable, parseDelegationObject } from "./delegationTable";
import { WORKER_EVENTS_FILE, WorkerEventLog } from "./workerEventLog";
import { WorkerHost, type WorkerHostDeps } from "./workerHost";
import { parseWorkerName, workerStateDir } from "./workerIdentity";
import { WORKER_INBOX_FILE } from "./workerParentInbox";

const A = "agent-of-server-a";
const B = "agent-of-server-b";
const UNMARKED = "agent-unmarked";
const w1 = parseWorkerName("w1")!;

/** What a crashed run left for a parent: a Worker holding a thread with one unfinished message, its state dir, a waiting person. */
function leaveLeftovers(dir: string, parentAgentId: string, serverId: string | null): void {
  if (serverId) writeWorkspaceOwnerMarker(dir, parentAgentId, serverId);
  const table = new DelegationTable(dir);
  const parsed = parseDelegationObject({ target: thread(1).target });
  assert.ok(parsed.ok);
  table.add(parentAgentId, { worker: w1, object: parsed.object, launchId: `wl_${parentAgentId}`, unfinished: [message(`m-${parentAgentId}`)] });
  mkdirSync(workerStateDir(dir, parentAgentId, w1), { recursive: true });
  const events = new WorkerEventLog({ dataDir: dir, writeDelayMs: 0, sendDelayMs: 0 });
  events.waitStart({ agentId: parentAgentId, messageId: `m-${parentAgentId}`, sinceMs: Date.now(), holder: "w1", launchId: `wl_${parentAgentId}`, worker: "w1", object: thread(1).target });
  events.stop();
}

/** One server's runner: its WorkerHost owns the agents whose marker names its server (as core.ts decides). */
function runner(dir: string, serverId: string, traces: string[]): WorkerHost {
  const deps: WorkerHostDeps = {
    dataDir: dir,
    slockCliPath: process.execPath,
    daemonApiKey: "sk_machine_test",
    parent: () => null,
    platform: "linux",
    eventLog: { sendDelayMs: 0, writeDelayMs: 0 },
    workState: { budgetMs: 2_000, callTimeoutMs: 1_000 },
    recordEvent: (name, attrs) => { traces.push(`${name}:${String(attrs.agentId)}`); },
    ownsAgentState: (agentId) => readWorkspaceOwnerServerId(dir, agentId) === serverId,
  };
  return new WorkerHost(deps);
}

const fileOf = (dir: string, agentId: string, name: string) => agentStateFile(dir, agentId, name);
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);

test("#200: two servers' runners sharing an agents dir each hand back only their own agent's leftovers, and leave the other's files alone", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "leftovers-per-server-"));
  const hosts: WorkerHost[] = [];
  try {
    leaveLeftovers(dir, A, "server-a");
    leaveLeftovers(dir, B, "server-b");
    const before = {
      delegationsB: read(fileOf(dir, B, "delegations.json")),
      eventsB: read(fileOf(dir, B, WORKER_EVENTS_FILE)),
      delegationsA: read(fileOf(dir, A, "delegations.json")),
      eventsA: read(fileOf(dir, A, WORKER_EVENTS_FILE)),
    };
    assert.ok(before.delegationsA && before.delegationsB && before.eventsA && before.eventsB, "both agents have leftovers on disk");

    // Server A's runner starts first: A's leftovers are handed back, B's are not read into anything nor removed
    // (to A's runner, B's records look the same whether B's runner crashed or runs those Workers right now).
    const tracesA: string[] = [];
    const runnerA = runner(dir, "server-a", tracesA);
    hosts.push(runnerA);
    await runnerA.leftoversHandled;
    runnerA.events.flush();
    assert.deepEqual(runnerA.parentInbox.pendingHandBack(A).map((each) => each.message.message_id), [`m-${A}`]);
    assert.ok(runnerA.parentInbox.read(A, "worker:w1")?.items.length, "A's end item");
    assert.equal(existsSync(fileOf(dir, A, "delegations.json")), false, "A's record goes once handed back");
    assert.equal(existsSync(workerStateDir(dir, A, w1)), false, "A's crashed Worker's directory goes");
    assert.deepEqual(runnerA.parentInbox.pendingHandBack(B), []);
    assert.equal(read(fileOf(dir, B, "delegations.json")), before.delegationsB, "B's delegations stay as they were");
    assert.equal(read(fileOf(dir, B, WORKER_EVENTS_FILE)), before.eventsB, "B's Worker events stay as they were");
    assert.equal(existsSync(fileOf(dir, B, WORKER_INBOX_FILE)), false, "nothing is handed back into B's inbox");
    assert.ok(existsSync(workerStateDir(dir, B, w1)), "B's Worker directory stays");
    assert.ok(!tracesA.includes(`daemon.worker.delegations_ended_at_start:${B}`));
    assert.ok(tracesA.includes(`daemon.worker.leftovers_not_owned:${B}`));

    // Server B's runner then takes B's, and finds none of A's left to take.
    const inboxA = read(fileOf(dir, A, WORKER_INBOX_FILE));
    const eventsA = read(fileOf(dir, A, WORKER_EVENTS_FILE));
    const tracesB: string[] = [];
    const runnerB = runner(dir, "server-b", tracesB);
    hosts.push(runnerB);
    await runnerB.leftoversHandled;
    assert.deepEqual(runnerB.parentInbox.pendingHandBack(B).map((each) => each.message.message_id), [`m-${B}`]);
    assert.equal(existsSync(fileOf(dir, B, "delegations.json")), false);
    assert.equal(existsSync(workerStateDir(dir, B, w1)), false);
    runnerB.events.flush();
    assert.equal(read(fileOf(dir, A, WORKER_INBOX_FILE)), inboxA, "A's inbox is not written by B's runner");
    assert.equal(read(fileOf(dir, A, WORKER_EVENTS_FILE)), eventsA, "nor A's Worker events");
    assert.ok(tracesB.includes(`daemon.worker.delegations_ended_at_start:${B}`));
    assert.ok(!tracesB.includes(`daemon.worker.delegations_ended_at_start:${A}`));
  } finally {
    for (const host of hosts) host.events.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#200: an agent not known as this server's at the start is left alone, and taken at its first launch here", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "leftovers-unmarked-"));
  const hosts: WorkerHost[] = [];
  try {
    leaveLeftovers(dir, UNMARKED, null);
    leaveLeftovers(dir, B, "server-b");
    const eventsBefore = read(fileOf(dir, UNMARKED, WORKER_EVENTS_FILE));
    const traces: string[] = [];
    const runnerA = runner(dir, "server-a", traces);
    hosts.push(runnerA);
    await runnerA.leftoversHandled;
    runnerA.events.flush();
    assert.ok(existsSync(fileOf(dir, UNMARKED, "delegations.json")), "no marker: left alone at the start");
    assert.equal(read(fileOf(dir, UNMARKED, WORKER_EVENTS_FILE)), eventsBefore, "its Worker events too");
    assert.deepEqual(runnerA.parentInbox.pendingHandBack(UNMARKED), []);
    // Its launch here (the workspace checked and marked as server A's): what the start left is taken now.
    writeWorkspaceOwnerMarker(dir, UNMARKED, "server-a");
    await runnerA.parentLaunching(UNMARKED);
    assert.deepEqual(runnerA.parentInbox.pendingHandBack(UNMARKED).map((each) => each.message.message_id), [`m-${UNMARKED}`]);
    assert.equal(existsSync(fileOf(dir, UNMARKED, "delegations.json")), false);
    assert.equal(existsSync(workerStateDir(dir, UNMARKED, w1)), false);
    assert.deepEqual(runnerA.events.waitingOf(UNMARKED).map((entry) => entry.holder), ["parent"], "the person it held waits on the parent now");
    assert.ok(traces.includes(`daemon.worker.leftovers_taken_late:${UNMARKED}`));
    // A second launch takes nothing again; the other server's agent is never launched here: its files stay.
    await runnerA.parentLaunching(UNMARKED);
    assert.equal(traces.filter((trace) => trace === `daemon.worker.leftovers_taken_late:${UNMARKED}`).length, 1);
    assert.deepEqual(runnerA.parentInbox.pendingHandBack(UNMARKED).map((each) => each.message.message_id), [`m-${UNMARKED}`]);
    assert.ok(existsSync(fileOf(dir, B, "delegations.json")));
    assert.ok(existsSync(workerStateDir(dir, B, w1)));
  } finally {
    for (const host of hosts) host.events.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#200: an agent whose only leftover is its Worker events is taken at its launch too", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "leftovers-events-only-"));
  const hosts: WorkerHost[] = [];
  try {
    leaveLeftovers(dir, UNMARKED, null);
    // A start took its delegations and directories, then crashed before its Worker events were written.
    rmSync(fileOf(dir, UNMARKED, "delegations.json"));
    rmSync(workerStateDir(dir, UNMARKED, w1), { recursive: true });
    const runnerA = runner(dir, "server-a", []);
    hosts.push(runnerA);
    await runnerA.leftoversHandled;
    writeWorkspaceOwnerMarker(dir, UNMARKED, "server-a");
    await runnerA.parentLaunching(UNMARKED);
    assert.deepEqual(runnerA.events.waitingOf(UNMARKED).map((entry) => entry.holder), ["parent"]);
  } finally {
    for (const host of hosts) host.events.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#200: a daemon whose server becomes known after its start takes its own agents' leftovers then, and no other's", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "leftovers-server-known-"));
  const hosts: WorkerHost[] = [];
  try {
    leaveLeftovers(dir, A, "server-a");
    leaveLeftovers(dir, B, "server-b");
    // A raw daemon: no server known at its start (core.ts `localServerId` is null until `machine:context`).
    let serverId: string | null = null;
    const traces: string[] = [];
    const host = new WorkerHost({
      dataDir: dir,
      slockCliPath: process.execPath,
      daemonApiKey: "sk_machine_test",
      parent: () => null,
      platform: "linux",
      eventLog: { sendDelayMs: 0, writeDelayMs: 0 },
      workState: { budgetMs: 2_000, callTimeoutMs: 1_000 },
      recordEvent: (name, attrs) => { traces.push(`${name}:${String(attrs.agentId)}`); },
      ownsAgentState: (agentId) => serverId !== null && readWorkspaceOwnerServerId(dir, agentId) === serverId,
    });
    hosts.push(host);
    await host.leftoversHandled;
    assert.ok(existsSync(fileOf(dir, A, "delegations.json")), "nothing taken while its server is not known");
    serverId = "server-a";
    await host.serverKnown();
    assert.deepEqual(host.parentInbox.pendingHandBack(A).map((each) => each.message.message_id), [`m-${A}`]);
    assert.equal(existsSync(fileOf(dir, A, "delegations.json")), false);
    assert.ok(existsSync(fileOf(dir, B, "delegations.json")), "another server's stays");
    assert.ok(existsSync(workerStateDir(dir, B, w1)));
    assert.ok(!traces.includes(`daemon.worker.leftovers_taken_late:${B}`));
  } finally {
    for (const host of hosts) host.events.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
