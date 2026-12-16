// #proj-o11y:#47 on the OAR host: when the server refuses an agent's Raft
// credential and this Computer could not get it a new one, every idle status
// of the launch carries the typed hold (`raftCredentialHold`), not only the
// one notice frame.
import assert from "node:assert/strict";
import {
  AGENT_CREDENTIAL_REFUSED_RECHECK_MS,
  __resetRunnerCredentialRenewalForTest,
  fetchWithRunnerCredential,
  installRunnerCredentialRenewer,
  trackRunnerCredential,
} from "../runnerCredentialRenewal";
import { harness, message, request, until, type Harness } from "../testing/oarAgentHostHarness";

const KEY = "sk_agent_oar_hold_test";
const REVOKED_BODY = { error: "Invalid agent credential", code: "agent_credential_revoked", errorCode: "agent_credential_revoked" };

afterEach(() => {
  __resetRunnerCredentialRenewalForTest();
});

const activities = (h: Harness) => h.framesOf("agent:activity").filter((frame) => frame.agentId === "agent-1");

// Teeth: drop the `refusedRunnerCredentialHold` lookup in OarAgentHost.publish -> RED.
test("a revoked key with no new one: the notice, a later turn's idle status and a probe reply all carry the typed hold", async () => {
  let hostRef: Harness["host"] | null = null;
  const uninstall = installRunnerCredentialRenewer({
    serverUrl: "http://localhost:3001",
    computerKey: () => "sk_machine_test",
    fetch: async () => { throw new Error("no renewal expected"); },
    freshMint: async () => { throw Object.assign(new Error("HTTP 404 agent_missing"), { status: 404, retryable: false }); },
    revoke: () => {},
    isHeld: () => true,
    recordEvent: () => {},
    showRefusedNotice: (agentId, launchId, text) => hostRef?.showAgentCredentialRefusedNotice(agentId, launchId, text) ?? false,
    clearRefusedNotice: (agentId, launchId) => hostRef?.clearAgentCredentialRefusedNotice(agentId, launchId),
  });
  const h = await harness({
    deps: {
      buildSpawnConfig: async (agentId, config) => {
        const credential = { apiKey: KEY, credentialId: "cred-1", expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString() };
        trackRunnerCredential({ agentId, runtime: config.runtime, credential });
        return { ...config, agentCredentialKey: KEY, agentCredentialId: "cred-1" };
      },
    },
  });
  hostRef = h.host;
  try {
    await h.host.start(request());
    await until(() => activities(h).at(-1)?.detailKind === "idle", "idle");
    assert.equal(activities(h).at(-1)?.raftCredentialHold, undefined, "not refused yet");

    const res = await fetchWithRunnerCredential(KEY, async () => Response.json(REVOKED_BODY, { status: 401 }));
    assert.equal(res.status, 401);
    const notice = activities(h).at(-1)!;
    assert.equal(notice.detailKind, "idle");
    assert.deepEqual(notice.raftCredentialHold, { reason: "raft_credential_refused", code: "revoked" });
    assert.match(notice.detail, /Raft credential was revoked/);

    const before = activities(h).length;
    await h.host.deliverMessage("agent-1", message("m-2"));
    await until(() => activities(h).length > before + 1 && activities(h).at(-1)?.detailKind === "idle", "the next turn's idle status");
    assert.deepEqual(activities(h).at(-1)?.raftCredentialHold, { reason: "raft_credential_refused", code: "revoked" }, "not overwritten by a plain Idle");

    h.host.respondToActivityProbe("agent-1", "probe-1");
    assert.equal(activities(h).at(-1)?.probeId, "probe-1");
    assert.deepEqual(activities(h).at(-1)?.raftCredentialHold, { reason: "raft_credential_refused", code: "revoked" });

    // The key is taken again (a recheck) while the agent is idle: said again at once, plain.
    vi.setSystemTime(Date.now() + AGENT_CREDENTIAL_REFUSED_RECHECK_MS);
    const ok = await fetchWithRunnerCredential(KEY, async () => Response.json({ ok: true }, { status: 200 }));
    assert.equal(ok.status, 200);
    const cleared = activities(h).at(-1)!;
    assert.equal(cleared.detailKind, "idle");
    assert.equal(cleared.detail, "Idle");
    assert.equal(cleared.raftCredentialHold, undefined);
    h.host.respondToActivityProbe("agent-1", "probe-2");
    assert.equal(activities(h).at(-1)?.raftCredentialHold, undefined, "nor does a probe reply");
  } finally {
    vi.useRealTimers();
    await h.cleanup();
    uninstall();
  }
});
