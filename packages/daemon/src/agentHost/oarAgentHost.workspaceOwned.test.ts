// #201: the Worker host takes the leftovers its start left alone at the agent's
// first launch here (`onAgentWorkspaceOwned` -> WorkerHost.parentLaunching);
// the runtime starts only once they are handled. A rejection is recorded and
// does not fail the launch. RED proof: drop the `await` in `launch` and the
// session opens while the leftovers are still pending.

import assert from "node:assert/strict";
import { harness, request, sleep, until } from "../testing/oarAgentHostHarness";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("#201: a launch waits for onAgentWorkspaceOwned before the runtime starts", async () => {
  const leftovers = deferred();
  const owned: string[] = [];
  const h = await harness({ deps: { onAgentWorkspaceOwned: (agentId: string) => { owned.push(agentId); return leftovers.promise; } } });
  try {
    const started = h.host.start(request());
    await until(() => owned.length === 1, "the leftovers asked for");
    // Well past an unheld launch's session open (the rejected case below opens at once).
    await sleep(500);
    assert.equal(h.opened.length, 0, "no session opened while the leftovers are pending");
    leftovers.resolve();
    assert.deepEqual(await started, { kind: "started" });
    assert.equal(h.opened.length, 1);
    assert.deepEqual(owned, ["agent-1"]);
  } finally {
    leftovers.resolve();
    await h.cleanup();
  }
});

test("#201: a rejected onAgentWorkspaceOwned is recorded and the launch goes on", async () => {
  const h = await harness({ deps: { onAgentWorkspaceOwned: () => Promise.reject(new Error("boom")) } });
  try {
    assert.deepEqual(await h.host.start(request()), { kind: "started" });
    assert.equal(h.opened.length, 1);
    assert.deepEqual(
      h.events.filter((event) => event.name === "daemon.worker.leftovers_launch_wait_failed").map((event) => event.attrs.agentId),
      ["agent-1"],
    );
  } finally {
    await h.cleanup();
  }
});
