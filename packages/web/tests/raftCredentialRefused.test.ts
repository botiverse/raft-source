// #proj-o11y:#47: the typed Raft credential hold (`raftCredentialHold`) on an
// agent's idle status: which frames carry it, and that the store keeps and
// clears it. The badge that shows it is tested in
// agentRuntimeSignInNeeded.behavior.test.tsx.
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import type { RaftCredentialHoldActivityDiagnostic } from "@botiverse/raft-shared";

import api from "../src/api/client";
import { useAgentStore } from "../src/store/agentStore";
import { useServerStore } from "../src/store/serverStore";
import { raftCredentialRefusedOf } from "../src/utils/activity";

const AGENT = "agent-refused";
const HOLD: RaftCredentialHoldActivityDiagnostic = { reason: "raft_credential_refused" }; // what the server sends clients: the reason only
const OLD_DAEMON_TEXT = "Can't reach Raft: this agent's Raft credential was revoked, and this Computer could not get it a new one. Restart the agent.";
const originalGet = api.get;

afterEach(() => {
  api.get = originalGet;
  useAgentStore.setState(useAgentStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("raftCredentialRefusedOf reads the typed idle carrier only", () => {
  const idle = { activity: "online", activityDetailKind: "idle" } as const;
  assert.equal(raftCredentialRefusedOf({ ...idle, raftCredentialHold: HOLD }), true);
  assert.equal(raftCredentialRefusedOf({ ...idle, raftCredentialHold: { reason: "raft_credential_refused" } }), true, "a code this web does not know still shows it");
  assert.equal(raftCredentialRefusedOf(idle), false, "an older daemon: none");
  assert.equal(raftCredentialRefusedOf({ activity: "working", activityDetailKind: "running_command", raftCredentialHold: HOLD }), false);
});

test("the store keeps the hold on the idle status only, drops it with the next idle frame that lacks it, and reads it from a REST snapshot", async () => {
  const push = (seq: number, activity: string, detailKind: string, raftCredentialHold?: RaftCredentialHoldActivityDiagnostic) => {
    useAgentStore.getState().updateActivity(AGENT, activity, {
      activityDetail: "x", serverSeq: seq, timestamp: 500 + seq, joinKeys: { launchId: "launch-1", clientSeq: seq }, activityKind: activity, detailKind,
      traceJoin: { clientEventId: `evt-${seq}` }, isHeartbeat: false, isRefreshOnly: false, raftCredentialHold,
    });
    return useAgentStore.getState().agentActivities[AGENT];
  };
  assert.deepEqual(push(1, "online", "idle", HOLD)?.raftCredentialHold, HOLD);
  assert.equal(push(2, "online", "idle")?.raftCredentialHold, undefined, "ended: the next idle frame without it clears it");
  assert.equal(push(3, "working", "starting", HOLD)?.raftCredentialHold, undefined, "only an idle frame carries it");

  useServerStore.setState({ current: { id: "server-1", slug: "s", name: "S", role: "owner" }, serverEpoch: 1 } as never);
  api.get = (async () => ({ data: [
    { id: "held", name: "held", runtime: "claude", status: "active", activity: "online", activityDetail: OLD_DAEMON_TEXT, activityDetailKind: "idle", raftCredentialHold: HOLD },
  ] })) as unknown as typeof api.get;
  await useAgentStore.getState().loadAgents();
  assert.deepEqual(useAgentStore.getState().agentActivities.held?.raftCredentialHold, HOLD);
  assert.equal("raftCredentialHold" in (useAgentStore.getState().agents.find((row) => row.id === "held") ?? {}), false, "not left on the agent row");
});
