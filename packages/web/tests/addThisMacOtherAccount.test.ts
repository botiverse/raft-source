// #214: "Add this Mac" waited forever at its last step ("Waiting for <server>
// to list this Mac…") when the Mac was already attached to that server under
// another Raft account.
//
// What happens there: Raft Computer never replaces an attachment, so the
// attach of account B's flow resumes account A's (attachGrant.ts, tested in
// packages/computer "attach with token (Desktop): an existing attachment for
// that server is resumed"). `status --json` keeps naming A's machine id, and
// B's machine list carries that machine with computerAttachedByCurrentUser
// false. So this machine is never B's row (correlateSelfMachine: null), and a
// view that waits for a row of B's waits forever. These fixtures are the
// production case's shape: status row, B's list, the setup's phases.
import assert from "node:assert/strict";
import type { DesktopComputerHostState, DesktopComputerStatus } from "@botiverse/raft-shared";
import { attachedHereByOtherAccount, correlateSelfMachine, deriveAttachmentHere } from "../src/components/machine/localComputer/localComputerLogic";
import type { MachineLike } from "../src/components/machine/localComputer/localComputerLogic";
import { deriveThisDeviceState } from "../src/components/machine/localComputer/thisDeviceLogic";
import { startAddThisComputer, thisDeviceSetupView, useAddThisComputerStore } from "../src/components/machine/localComputer/addThisComputerStore";
import type { LocalComputerHost } from "../src/components/machine/localComputer/useLocalComputerHost";

const SERVER_ID = "6f1c2a52-4d1e-4b8a-9a43-1d1f5e0b7c11";
const SERVER_SLUG = "acme";
const A_MACHINE = "233947ea-1b7e-4c4f-9c0e-7a3e2b9d5f01";

const HOST: DesktopComputerHostState = {
  installed: true, version: "1.67.0", capabilities: ["attach-token-stdin", "approval-request", "active-turns", "doctor-json", "upgrade-yes"], installSupported: true,
  startsWith: "login-item", stoppedByUser: false, updating: false, migration: { state: "none" },
};

/** `status --json` through the bridge after B's flow: A's attachment, resumed, still names A's machine. */
const STATUS: DesktopComputerStatus = {
  servers: [{ serverId: SERVER_ID, serverSlug: SERVER_SLUG, machineId: A_MACHINE }],
  service: { running: true, version: { version: "1.67.0" } },
};

/** B (the server's owner) lists every member's machines; A's is not B's. */
const B_MACHINES: MachineLike[] = [
  { id: A_MACHINE, hostname: "Yuki-MacBook-Pro.local", computerVersion: "1.67.0", computerAttachedByCurrentUser: false },
  { id: "c0ffee00-0000-4000-8000-000000000002", hostname: "build-box", computerAttachedByCurrentUser: true },
];

/** What useLocalComputerHost derives, from the same pure pieces. */
function thisMacForB(status: DesktopComputerStatus, machines: readonly MachineLike[]) {
  const machineIds = (status.servers ?? []).map((row) => row.machineId).filter((id): id is string => !!id);
  const machineId = correlateSelfMachine(machines, { machineIds, hostname: "Yuki-MacBook-Pro.local" })?.id ?? null;
  const otherAccountHere = attachedHereByOtherAccount(status.servers, SERVER_SLUG, machines);
  const here = deriveAttachmentHere({ servers: status.servers, serverSlug: SERVER_SLUG, otherAccountHere, machineId, machinesLoaded: true });
  const state = deriveThisDeviceState({
    ready: true, host: HOST, status, enabling: false, running: true,
    attachedHere: here.attachedHere, awaitingListing: here.awaitingListing, otherAccountHere,
  });
  return { machineId, otherAccountHere, here, state };
}

test("#214 repro: attached under another account, Add's last step says so instead of waiting forever", () => {
  const { machineId, otherAccountHere, here, state } = thisMacForB(STATUS, B_MACHINES);
  assert.equal(machineId, null, "A's machine is never B's This device");
  assert.equal(otherAccountHere, true);
  assert.equal(here.awaitingListing, false, "not waiting: the server lists it, as A's");
  assert.equal(state.flags.notAttachedHere, true, "not connected here for B");
  assert.equal(state.flags.otherAccountHere, true);
  // The attach + start of B's flow finished (resumed A's attachment): phase ready.
  assert.equal(thisDeviceSetupView("ready", { machineId, state }), "other-account", "DEFECT was \"listing\": Waiting for <server> to list this Mac… forever");
});

test("a Mac attached for this account and not listed yet still waits to be listed", () => {
  const mine = B_MACHINES.map((m) => (m.id === A_MACHINE ? { ...m, computerAttachedByCurrentUser: true } : m));
  const listed = thisMacForB(STATUS, mine);
  assert.equal(listed.machineId, A_MACHINE);
  assert.equal(thisDeviceSetupView("ready", { machineId: listed.machineId, state: listed.state }), "ready");
  // Attached for B, the list not carrying it yet: the ordinary wait.
  const pending = thisMacForB(STATUS, B_MACHINES.filter((m) => m.id !== A_MACHINE));
  assert.equal(pending.here.awaitingListing, true);
  assert.equal(pending.state.flags.otherAccountHere, false);
  assert.equal(thisDeviceSetupView("ready", { machineId: pending.machineId, state: pending.state }), "listing");
});

function fakeHost(state: ReturnType<typeof thisMacForB>["state"], calls: string[], withDetach = true): LocalComputerHost {
  return {
    self: { deviceKind: "mac", machineId: null, state, servers: STATUS.servers, host: HOST },
    bridge: {},
    attach: async (slug: string) => { calls.push(`attach:${slug}`); },
    detach: withDetach ? async (serverId: string) => { calls.push(`detach:${serverId}`); } : null,
  } as unknown as LocalComputerHost;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("Add for this account never runs B's attach over A's attachment: nothing to run, the view says why", async () => {
  const calls: string[] = [];
  const { state } = thisMacForB(STATUS, B_MACHINES);
  startAddThisComputer(fakeHost(state, calls), SERVER_SLUG);
  await settle();
  assert.deepEqual(calls, [], "no attach (it would only resume A's), no detach without the person's choice");
  const setup = useAddThisComputerStore.getState();
  assert.equal(setup.phase, "other-account", "nothing ran: not a fake \"ready\"");
  assert.equal(thisDeviceSetupView(setup.phase, { machineId: null, state }), "other-account");
  // Then A's machine leaves B's list (removed on the web, or by A): never the
  // endless wait again; Try again adds it.
  const gone = thisMacForB(STATUS, B_MACHINES.filter((m) => m.id !== A_MACHINE));
  assert.equal(thisDeviceSetupView(setup.phase, { machineId: gone.machineId, state: gone.state }), "failed");
});

test("Disconnect and add for this account: A's attachment is detached first, then B attaches", async () => {
  const calls: string[] = [];
  const { state } = thisMacForB(STATUS, B_MACHINES);
  startAddThisComputer(fakeHost(state, calls), SERVER_SLUG, undefined, { disconnectOtherAccount: true });
  await settle();
  assert.deepEqual(calls, [`detach:${SERVER_ID}`, `attach:${SERVER_SLUG}`]);
  const setup = useAddThisComputerStore.getState();
  assert.equal(setup.phase, "ready");
  assert.equal(setup.disconnectedOtherAccount, true);
  // The status / list still read A's attachment for a moment: wait to be
  // listed, never offer a second Disconnect (it would remove B's new one).
  assert.equal(thisDeviceSetupView(setup.phase, { machineId: null, state }, setup.disconnectedOtherAccount), "listing");
});

test("a shell without detach: the choice cannot run, the view still says why", async () => {
  const calls: string[] = [];
  const { state } = thisMacForB(STATUS, B_MACHINES);
  startAddThisComputer(fakeHost(state, calls, false), SERVER_SLUG, undefined, { disconnectOtherAccount: true });
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(thisDeviceSetupView(useAddThisComputerStore.getState().phase, { machineId: null, state }), "other-account");
});

test("a refused disconnect: failed, nothing attached; Try again shows the notice again", async () => {
  const calls: string[] = [];
  const { state } = thisMacForB(STATUS, B_MACHINES);
  const h = fakeHost(state, calls);
  (h as { detach: unknown }).detach = async () => { calls.push("detach"); throw new Error("computer_cli:DETACH_OTHERS_AGENTS:detach: others"); };
  startAddThisComputer(h, SERVER_SLUG, undefined, { disconnectOtherAccount: true });
  await settle();
  assert.deepEqual(calls, ["detach"], "no attach after a refused detach");
  assert.equal(useAddThisComputerStore.getState().phase, "failed");
  startAddThisComputer(h, SERVER_SLUG);
  await settle();
  assert.equal(useAddThisComputerStore.getState().phase, "other-account");
});
