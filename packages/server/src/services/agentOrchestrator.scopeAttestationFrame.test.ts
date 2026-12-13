/**
 * #431: `machine:scope_attestation:request` on the machine WebSocket runs the
 * same signing as POST /internal/machine/scope-attestation
 * (machineScopeAttestation.ts), for the connection's own machine only, after
 * its ready only, on a Computer connection only. Real DB rows (PGlite) and
 * the real orchestrator message path (registerMachine, ready, the frame);
 * only Redis is a stand-in, as in agentOrchestrator.readyAdmission.test.ts.
 */
import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";

import { BasicTracer, MemoryTraceSink, type MachineScopeAttestationResultMessage } from "@botiverse/raft-shared";

import { eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { machines, users } from "../db/schema";
import { verifyScopeAttestation } from "../lib/scopeAttestation";
import { machinePreReadyFramesTotal } from "../metrics";
import { setMachineConnectionDropHandler } from "../replicaRouter";
import { SCOPE_ATTESTATION_REQUEST_MAX_BYTES } from "../routes/scopeAttestationRequestLimits";
import { AgentOrchestrator, type MachineConnectionPrincipalKind } from "./agentOrchestrator";
import { adoptLegacyMachineByDaemonId } from "./computerAdoptionService";
import { computerApiKeyFingerprint } from "./computerCredentialService";
import { registerMachine } from "./machineService";
import type { ReplicaStateStore } from "./replicaStateStore";
import { createServer } from "./serverService";

const SECRET_ENV = "SCOPE_ATTESTATION_SECRET";
let previousSecret: string | undefined;

beforeEach(() => {
  previousSecret = process.env[SECRET_ENV];
  process.env[SECRET_ENV] = "scope-attestation-frame-test-secret";
});

afterEach(async () => {
  if (previousSecret === undefined) delete process.env[SECRET_ENV];
  else process.env[SECRET_ENV] = previousSecret;
  await closeTestDatabase();
});

function store(): ReplicaStateStore {
  return {
    isAvailable: () => false,
    registerMachineReplica: async () => "generation-1",
    restoreMachineReplicaGeneration: async () => {},
    unregisterMachineReplica: async () => {},
    refreshMachineReplica: async () => "refreshed",
    hasMachineReplica: async () => true,
    getMachineReplicaOwner: async () => "replica-1",
    bumpMachineStatusVersion: async () => 1,
    getMachineStatusVersion: async () => 1,
    acquireWakeLock: async () => true,
    releaseWakeLock: async () => {},
    setAgentActivity: async () => {},
    getAgentActivity: async () => null,
    getWakeCrashLoopState: async () => null,
    compareAndSetWakeCrashLoopState: async () => true,
    setAgentRuntimeError: async () => {},
    getAgentRuntimeError: async () => null,
    setAgentContextViewAvailability: async () => {},
    getAgentContextViewAvailability: async () => null,
    clearAgentContextViewAvailability: async () => {},
    setMachineMeta: async () => {},
    getMachineMeta: async () => null,
    clearMachineMeta: async () => {},
  } as ReplicaStateStore;
}

function fakeWs() {
  return {
    readyState: 1,
    OPEN: 1,
    sent: [] as string[],
    send(data: string) { this.sent.push(data); },
    close() { this.readyState = 3; },
    terminate() { this.readyState = 3; },
    on() {},
    off() {},
  };
}

async function connect(label: string, principalKind: MachineConnectionPrincipalKind = "computer") {
  const [user] = await getDb()
    .insert(users)
    .values({ email: `sa-${label}@slock.test`, name: `sa-${label}`, passwordHash: "hash", emailVerified: true })
    .returning();
  const server = await createServer(`SA ${label}`, `sa-${label}`, user!.id);
  const { machine } = await registerMachine(server.id, user!.id, `sa-${label}-machine`);
  const { machine: otherMachine } = await registerMachine(server.id, user!.id, `sa-${label}-other`);
  const orchestrator = new AgentOrchestrator(store(), undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
  const ws = fakeWs();
  await orchestrator.registerMachine(machine.id, server.id, ws as never, undefined, principalKind);
  const send = (msg: Record<string, unknown>) => orchestrator.handleMachineMessage(machine.id, msg as never, ws as never);
  const ready = () => send({
    type: "ready",
    runtimes: [],
    runningAgents: [],
    daemonVersion: "1.41.0",
    computerVersion: "1.41.0",
    daemonInstanceId: "0b7f4c9e-2d1a-4f4e-9d55-3f3f6b1f3c11",
  });
  const results = () => ws.sent
    .map((data) => JSON.parse(data) as { type: string })
    .filter((msg): msg is MachineScopeAttestationResultMessage => msg.type === "machine:scope_attestation:result");
  const ask = async (requestId: string, request: unknown, extra: Record<string, unknown> = {}) => {
    await send({ type: "machine:scope_attestation:request", requestId, request, ...extra });
    return results().filter((result) => result.requestId === requestId);
  };
  return { orchestrator, server, machine, otherMachine, ws, send, ready, ask, results };
}

const traceBundleRequest = {
  scope: "daemon-trace-bundle:create",
  metadata: { bundleId: "bundle-1", bundleSha256: "a".repeat(64), bundleSizeBytes: 1234 },
};

test("signs for the socket's machine, whatever the frame names", async ({ db: _db }) => {
  const c = await connect("identity");
  try {
    await c.ready();
    const [result] = await c.ask(
      "r1",
      { ...traceBundleRequest, machineId: c.otherMachine.id, serverId: "someone-else" },
      { machineId: c.otherMachine.id, serverId: "someone-else" },
    );
    assert.ok(result && result.outcome === "signed", JSON.stringify(result));
    const { grant } = result;
    assert.equal(grant.scope, "daemon-trace-bundle:create");
    assert.equal(grant.audience, "trace-ingest-worker");
    assert.equal(grant.resource, `servers/${c.server.id}/machines/${c.machine.id}/trace-bundles`);
    // The per-upload binding the HTTP route signs: server-minted upload id and key, the bundle's hash and size.
    assert.equal(grant.metadata?.bundleSha256, "a".repeat(64));
    assert.equal(grant.metadata?.bundleSizeBytes, 1234);
    assert.match(String(grant.metadata?.objectKey), new RegExp(`^trace-bundles/${c.server.id}/${c.machine.id}/[0-9a-f-]{36}\\.jsonl\\.gz$`));
    const claims = verifyScopeAttestation(grant.attestation);
    assert.ok(claims);
    assert.equal(claims.machineId, c.machine.id);
    assert.equal(claims.serverId, c.server.id);
    assert.equal(claims.sub, `machine:${c.machine.id}`);
    assert.ok(claims.exp <= Math.floor(Date.now() / 1000) + 120, "the route's 2-minute TTL");
  } finally {
    await c.orchestrator.shutdown();
  }
});

test("answers what the HTTP route would refuse, with its status, code and sentence", async ({ db: _db }) => {
  const c = await connect("validation");
  try {
    await c.ready();
    assert.deepEqual(await c.ask("bad-scope", { scope: "nope:nope" }), [{
      type: "machine:scope_attestation:result",
      requestId: "bad-scope",
      outcome: "error",
      status: 400,
      error: "Unsupported scope: nope:nope",
      code: "scope_attestation_invalid",
    }]);
    const [audience] = await c.ask("audience", { scope: "feedback-report:create", audience: "x" });
    assert.ok(audience?.outcome === "error");
    assert.deepEqual([audience.status, audience.code, audience.error], [400, "scope_attestation_invalid", "audience is derived from scope"]);
    const [notObject] = await c.ask("not-object", "scope");
    assert.ok(notObject?.outcome === "error");
    assert.deepEqual([notObject.status, notObject.error], [400, "Request body must be a JSON object"]);
    // An agent that is not on this machine cannot be attested for.
    const [unbound] = await c.ask("unbound", {
      scope: "daemon-trace-bundle:create",
      metadata: {
        ...traceBundleRequest.metadata,
        feedbackAttachmentKind: "machine_evidence",
        feedbackReportId: "00000000-0000-4000-8000-00000000b001",
        agentId: "00000000-0000-4000-8000-00000000a001",
      },
    });
    assert.ok(unbound?.outcome === "error");
    assert.deepEqual([unbound.status, unbound.code], [403, "machine_evidence_agent_not_bound"]);
    // Over the route's body limit: its 413.
    const [oversized] = await c.ask("oversized", {
      scope: "daemon-trace-bundle:create",
      metadata: { ...traceBundleRequest.metadata, padding: "x".repeat(SCOPE_ATTESTATION_REQUEST_MAX_BYTES) },
    });
    assert.ok(oversized?.outcome === "error");
    assert.deepEqual([oversized.status, oversized.code], [413, "scope_attestation_body_too_large"]);
  } finally {
    await c.orchestrator.shutdown();
  }
});

test("before the accepted ready the frame is dropped like any frame off the pre-ready list", async ({ db: _db }) => {
  const c = await connect("pre-ready");
  try {
    const { values } = await machinePreReadyFramesTotal.get();
    const before = values
      .filter((v) => v.labels.message_type === "machine:scope_attestation:request" && v.labels.disposition === "would_drop")
      .reduce((sum, v) => sum + v.value, 0);
    assert.deepEqual(await c.ask("early", traceBundleRequest), []);
    const after = (await machinePreReadyFramesTotal.get()).values
      .filter((v) => v.labels.message_type === "machine:scope_attestation:request" && v.labels.disposition === "would_drop")
      .reduce((sum, v) => sum + v.value, 0);
    assert.equal(after - before, 1);
    await c.ready();
    const [later] = await c.ask("after-ready", traceBundleRequest);
    assert.equal(later?.outcome, "signed");
  } finally {
    await c.orchestrator.shutdown();
  }
});

test("a legacy machine-key connection is told to use HTTP; an unusable request id is not answered", async ({ db: _db }) => {
  const legacy = await connect("legacy", "legacy_machine");
  try {
    await legacy.ready();
    assert.deepEqual(await legacy.ask("l1", traceBundleRequest), [{
      type: "machine:scope_attestation:result",
      requestId: "l1",
      outcome: "use_http",
      reason: "principal_unsupported",
    }]);
  } finally {
    await legacy.orchestrator.shutdown();
  }
  const c = await connect("request-id");
  try {
    await c.ready();
    await c.ask("", traceBundleRequest);
    await c.ask("x".repeat(129), traceBundleRequest);
    await c.send({ type: "machine:scope_attestation:request", requestId: 7, request: traceBundleRequest });
    assert.deepEqual(c.results(), []);
  } finally {
    await c.orchestrator.shutdown();
  }
});

test("past 100 requests in the ingress window a machine's requests are not signed but told use_http at once", async ({ db: _db }) => {
  const c = await connect("flood");
  try {
    await c.ready();
    // An unsupported scope is refused before any database read: cheap to send 101 of.
    for (let i = 0; i < 101; i += 1) await c.send({ type: "machine:scope_attestation:request", requestId: `f${i}`, request: { scope: "nope:nope" } });
    const results = c.results();
    assert.equal(results.length, 101, "one answer per request, no more");
    assert.equal(results.filter((r) => r.outcome === "error").length, 100);
    assert.deepEqual(results.at(-1), { type: "machine:scope_attestation:result", requestId: "f100", outcome: "use_http", reason: "rate_limited" });
    // A dropped request with an id the daemon could not match is not answered.
    await c.send({ type: "machine:scope_attestation:request", requestId: "x".repeat(129), request: { scope: "nope:nope" } });
    assert.equal(c.results().length, 101);
  } finally {
    await c.orchestrator.shutdown();
  }
});

test("a socket no longer open gets no answer, and the answer never goes anywhere else", async ({ db: _db }) => {
  const c = await connect("closing");
  try {
    await c.ready();
    // Any send through the general path (which may hop to another replica) is recorded.
    const generalSends: unknown[] = [];
    (c.orchestrator as unknown as { sendToMachine: (...args: unknown[]) => Promise<boolean> }).sendToMachine = async (...args) => {
      generalSends.push(args);
      return true;
    };
    c.ws.readyState = 2;
    await c.send({ type: "machine:scope_attestation:request", requestId: "late", request: traceBundleRequest });
    assert.deepEqual(c.results(), []);
    assert.deepEqual(generalSends, [], "never through sendToMachine (its reroute is the cross-replica hop)");
  } finally {
    await c.orchestrator.shutdown();
  }
});

// Tenny on #18658: the frame trusts the connect-time auth, so a Computer key
// replaced in place by adoption must not keep its open socket. Both rotation
// paths of adoptMatchedLegacyMachine: the resume of a migrated machine, and
// the migrate path that finds a live Computer (attached the normal way, which
// leaves legacy_key_migrated_at NULL).
for (const path of ["resume", "migrate"] as const) {
  test(`a key rotated by adoption (${path}) closes the old key's socket, which signs nothing more; the new key's socket stays`, async ({ db: _db }) => {
    const [user] = await getDb()
      .insert(users)
      .values({ email: `sa-rot-${path}@slock.test`, name: `sa-rot-${path}`, passwordHash: "hash", emailVerified: true })
      .returning();
    const server = await createServer(`SA rot ${path}`, `sa-rot-${path}`, user!.id);
    const { machine } = await registerMachine(server.id, user!.id, `sa-rot-${path}-machine`);
    const adopt = () => adoptLegacyMachineByDaemonId({ userId: user!.id, serverSlug: `sa-rot-${path}`, daemonId: machine.id });
    const first = await adopt();
    assert.ok(first.ok && !first.resumed, JSON.stringify(first));

    const orchestrator = new AgentOrchestrator(store(), undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
    setMachineConnectionDropHandler((machineId, reason, options) => orchestrator.dropMachineConnectionForCredentialChange(machineId, reason, options).then(() => {}));
    const open = async (apiKey: string) => {
      const ws = fakeWs();
      await orchestrator.registerMachine(machine.id, server.id, ws as never, undefined, "computer", undefined, null, computerApiKeyFingerprint(apiKey));
      await orchestrator.handleMachineMessage(machine.id, {
        type: "ready",
        runtimes: [],
        runningAgents: [],
        daemonVersion: "1.41.0",
        computerVersion: "1.41.0",
        daemonInstanceId: "0b7f4c9e-2d1a-4f4e-9d55-3f3f6b1f3c11",
      } as never, ws as never);
      const ask = async (requestId: string) => {
        await orchestrator.handleMachineMessage(machine.id, { type: "machine:scope_attestation:request", requestId, request: traceBundleRequest } as never, ws as never);
        return ws.sent
          .map((data) => JSON.parse(data) as MachineScopeAttestationResultMessage)
          .filter((msg) => msg.type === "machine:scope_attestation:result" && msg.requestId === requestId);
      };
      return { ws, ask };
    };
    try {
      const old = await open(first.apiKey);
      assert.equal((await old.ask("before"))[0]?.outcome, "signed");

      if (path === "migrate") {
        await getDb().update(machines).set({ legacyKeyMigratedAt: null }).where(eq(machines.id, machine.id));
      }
      const second = await adopt();
      assert.ok(second.ok && second.resumed && second.computerId === first.computerId, JSON.stringify(second));

      assert.equal(old.ws.readyState, 3, "the old key's socket is closed");
      assert.equal(orchestrator.hasMachineLocally(machine.id), false);
      assert.deepEqual(await old.ask("after"), [], "the old socket gets no signed attestation");

      // The new holder connects with the new key; a drop for this rotation
      // arriving only now (another replica's broadcast) leaves it alone.
      const fresh = await open(second.apiKey);
      assert.equal(
        await orchestrator.dropMachineConnectionForCredentialChange(machine.id, "computer_key_rotated", { keepComputerKeyFingerprint: computerApiKeyFingerprint(second.apiKey) }),
        false,
      );
      assert.equal(fresh.ws.readyState, 1);
      assert.equal((await fresh.ask("new-key"))[0]?.outcome, "signed");
    } finally {
      setMachineConnectionDropHandler(null);
      await orchestrator.shutdown();
    }
  });
}
