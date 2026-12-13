// DaemonCore's encrypted migration flows (#wg-agent-migration:#35 §4.2, §5, §6.2, §8.2):
// the source waits for the target's key before it stops the agent, seals every
// chunk and retries a PUT with the same ciphertext; the target posts its key,
// places the workspace through the opener and deletes the key; the phase-2
// switch refuses plaintext whatever the lease says about the other Computer;
// no key material reaches logs, traces or failure reports.
import assert from "node:assert/strict";
import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { ServerToMachineMessage } from "@botiverse/raft-shared";
import {
  agentMigrationIdentityHash,
  createAgentMigrationBundleSealer,
  generateAgentMigrationTargetKeyPair,
  type AgentMigrationTargetKeyPair,
} from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import type { WebSocketLike } from "./connection";
import { DaemonCore } from "./core";
import { subscribeDaemonLogs, type DaemonLogEvent } from "./logger";
import {
  agentMigrationGenerationRootPath,
  streamAgentMigrationResumableBundle,
  validateAgentMigrationControlManifest,
  type AgentMigrationControlManifest,
} from "./agentMigrationResumableBundle";
import { AGENT_MIGRATION_TRANSPORT_KEY_FILE } from "./agentMigrationTransportKey";
import { makeDeterministicTracer } from "./testing/deterministicTracer";

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  readonly sent: unknown[] = [];
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; this.emit("close", 1000, Buffer.from("")); }
  terminate(): void { this.readyState = 3; this.emit("close", 1006, Buffer.from("")); }
  emitOpen(): void {
    this.readyState = 1;
    this.emit("open");
    this.emitServerMessage({ type: "machine:context", machineId: "machine-test", serverId: "server-test" } as ServerToMachineMessage);
  }
  emitServerMessage(message: ServerToMachineMessage): void { this.emit("message", Buffer.from(JSON.stringify(message))); }
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(predicate(), `timed out waiting for ${label}`);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function withHttpServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) {
  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      res.statusCode = 500;
      res.end(err instanceof Error ? err.message : String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())),
  };
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
};

interface Scenario {
  name: string;
  role: "source" | "target";
  lease?: Partial<Extract<ServerToMachineMessage, { type: "machine:migration_transport:lease" }>>;
  requireEncryption?: boolean;
  /** Status the Server answers the transport-lost report with (default 200). */
  transportLostStatus?: number;
}

function leaseFor(scenario: Scenario, base: string) {
  const id = scenario.name;
  return {
    type: "machine:migration_transport:lease" as const,
    agentId: `agent-${id}`,
    migrationId: `migration-${id}`,
    migrationRef: `mig_${id.toUpperCase().replace(/[^A-Z]/g, "").padEnd(22, "A").slice(0, 22)}`,
    migrationGeneration: `agent_migration:migration-${id}:3`,
    sessionId: `session-${id}`,
    provider: "object_store" as const,
    leaseSource: "server" as const,
    role: scenario.role,
    transferKind: scenario.role === "source" ? "upload" as const : "download" as const,
    bearerToken: `token-${id}`,
    expiresAt: "2999-07-09T13:00:00.000Z",
    maxBytes: 104857600,
    controlUrl: base,
    leaseId: `lease-${id}`,
    transportGeneration: `transport-${id}`,
    sourceMachineId: `source-${id}`,
    targetMachineId: `target-${id}`,
    expectedMigrationRevision: 3,
    bundleEncryption: { scheme: "agent-migration-aead/v1" as const },
    peerAcceptsBundleEncryption: true,
    ...scenario.lease,
  };
}

/** Starts a DaemonCore against `handler`, sends the lease, and hands back what it logged and traced. */
async function runDaemon(
  scenario: Scenario,
  setup: (ctx: { dataDir: string; base: string; byId: string; lease: ReturnType<typeof leaseFor>; serverUrl: () => string }) => Promise<{
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>;
    done: () => boolean;
    prepare?: () => Promise<void>;
  }>,
) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), `raft-daemon-enc-${scenario.name}-`));
  const migrationId = `migration-${scenario.name}`;
  const base = `/internal/computer/agent-migrations/by-id/${migrationId}/resumable`;
  const byId = `/internal/computer/agent-migrations/by-id/${migrationId}`;
  const lease = leaseFor(scenario, base);
  const transportLost: Array<Record<string, unknown>> = [];
  let serverUrl = "";
  const harness = await setup({ dataDir, base, byId, lease, serverUrl: () => serverUrl });
  const server = await withHttpServer(async (req, res) => {
    if (req.method === "POST" && req.url === `${byId}/transport-lost`) {
      transportLost.push(JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>);
      json(res, scenario.transportLostStatus ?? 200, { ok: true });
      return;
    }
    if (await harness.handler(req, res)) return;
    res.statusCode = 404;
    res.end("not found");
  });
  serverUrl = server.baseUrl;
  const logs: DaemonLogEvent[] = [];
  const unsubscribe = subscribeDaemonLogs((event) => logs.push(event));
  const { sink, tracer } = makeDeterministicTracer();
  const sockets: FakeWebSocket[] = [];
  const core = new DaemonCore({
    tracer,
    serverUrl: server.baseUrl,
    apiKey: "sk_machine_test",
    dataDir,
    slockHome: dataDir,
    runtimeDetector: () => ({ ids: [], versions: {} }),
    ...(scenario.requireEncryption !== undefined ? { requireMigrationBundleEncryption: scenario.requireEncryption } : {}),
    connectionOptions: { wsFactory: () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket; } },
  });
  try {
    await harness.prepare?.();
    core.start();
    sockets[0]!.emitOpen();
    sockets[0]!.emitServerMessage(lease as ServerToMachineMessage);
    await waitFor(() => harness.done() || transportLost.length > 0, `${scenario.name} finishes`);
    // Let the run's last events land.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    await core.stop();
    unsubscribe();
    await server.close();
  }
  return {
    dataDir,
    lease,
    transportLost,
    logText: logs.map((event) => JSON.stringify(event)).join("\n"),
    traceText: JSON.stringify(sink),
    cleanup: () => rm(dataDir, { recursive: true, force: true }),
  };
}

/** The spec's unwrap, by hand (§4.2), so a test can know the data key and look for it. */
function unwrapDataKey(control: AgentMigrationControlManifest, target: AgentMigrationTargetKeyPair): Buffer {
  const block = control.encryption!;
  const identityHash = agentMigrationIdentityHash(control.identity);
  const shared = diffieHellman({
    privateKey: target.privateKey,
    publicKey: createPublicKey({ key: { kty: "OKP", crv: "X25519", x: block.ephemeralPublicKey }, format: "jwk" }),
  });
  const kek = Buffer.from(hkdfSync(
    "sha256",
    shared,
    Buffer.concat([Buffer.from(block.ephemeralPublicKey, "base64url"), Buffer.from(block.recipientPublicKey, "base64url")]),
    Buffer.concat([Buffer.from("raft/agent-migration/key-wrap/v1"), identityHash]),
    32,
  ));
  const wrapped = Buffer.from(block.wrappedKey, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", kek, Buffer.from(block.wrapNonce, "base64url"));
  decipher.setAAD(identityHash);
  decipher.setAuthTag(wrapped.subarray(32));
  return Buffer.concat([decipher.update(wrapped.subarray(0, 32)), decipher.final()]);
}

function assertNoSecret(texts: string[], secrets: Array<[string, Buffer]>) {
  for (const [label, secret] of secrets) {
    for (const form of [secret.toString("base64url"), secret.toString("base64"), secret.toString("hex")]) {
      for (const text of texts) assert.ok(!text.includes(form), `${label} appears in logs, traces or reports`);
    }
  }
}

/** A source fake: target key (from `targetKey`), chunk plan, object PUTs (`failFirstPut`), receipts, control, complete. */
function sourceHandler(ctx: { base: string; lease: ReturnType<typeof leaseFor>; serverUrl: () => string }, options: {
  targetKey: (attempt: number) => { status: number; body: unknown };
  failFirstPut?: boolean;
}) {
  const events: string[] = [];
  const puts = new Map<number, Buffer[]>();
  let control: AgentMigrationControlManifest | null = null;
  let keyAttempts = 0;
  let completed = false;
  const handler = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> => {
    const { base } = ctx;
    if (req.method === "GET" && req.url === `${base}/target-key?role=source`) {
      keyAttempts += 1;
      events.push("target-key");
      const answer = options.targetKey(keyAttempts);
      json(res, answer.status, answer.body);
      return true;
    }
    if (req.method === "POST" && (req.url === `${base}/source-quiesced` || req.url === `${base}/source-progress`)) {
      await readBody(req);
      if (req.url.endsWith("quiesced")) events.push("quiesced");
      json(res, 200, { ok: true });
      return true;
    }
    const stream = req.url?.match(new RegExp(`^${base}/stream-chunks/(\\d+)$`));
    if (req.method === "POST" && stream) {
      await readBody(req);
      json(res, 200, { ok: true, uploaded: false, url: `${ctx.serverUrl()}/object-store/chunk-${stream[1]}` });
      return true;
    }
    const put = req.url?.match(/^\/object-store\/chunk-(\d+)$/);
    if (req.method === "PUT" && put) {
      const index = Number(put[1]);
      const list = puts.get(index) ?? [];
      list.push(await readBody(req));
      puts.set(index, list);
      if (options.failFirstPut && index === 0 && list.length === 1) {
        res.statusCode = 503;
        res.end();
        return true;
      }
      res.statusCode = 200;
      res.setHeader("ETag", `"etag-${index}"`);
      res.end();
      return true;
    }
    if (req.method === "POST" && req.url?.match(new RegExp(`^${base}/chunks/\\d+/receipt$`))) {
      await readBody(req);
      json(res, 200, { ok: true, outcome: "recorded" });
      return true;
    }
    if (req.method === "POST" && req.url === `${base}/control`) {
      control = (JSON.parse((await readBody(req)).toString("utf8")) as { control: AgentMigrationControlManifest }).control;
      json(res, 200, { controlSha256: validateAgentMigrationControlManifest(control).sha256 });
      return true;
    }
    if (req.method === "GET" && req.url?.startsWith(`${base}/chunks?`)) {
      json(res, 200, { complete: true, migrationGeneration: ctx.lease.transportGeneration, leaseId: ctx.lease.leaseId, chunks: [] });
      return true;
    }
    if (req.method === "POST" && req.url === `${base}/upload-complete`) {
      await readBody(req);
      completed = true;
      json(res, 200, { ok: true, state: "ready" });
      return true;
    }
    return false;
  };
  return { handler, events, puts, control: () => control, completed: () => completed };
}

async function writeSourceWorkspace(dataDir: string, agentId: string) {
  await mkdir(path.join(dataDir, agentId), { recursive: true });
  await writeFile(path.join(dataDir, agentId, "MEMORY.md"), "secret source memory\n");
  await writeFile(path.join(dataDir, agentId, "payload.bin"), randomBytes(300_000));
}

test("source: waits for the target key before the stop (409 meanwhile), seals every chunk, retries a PUT with the same ciphertext, leaks no key", async () => {
  const target = generateAgentMigrationTargetKeyPair();
  let source!: ReturnType<typeof sourceHandler>;
  const run = await runDaemon({ name: "srcok", role: "source" }, async (ctx) => {
    source = sourceHandler(ctx, {
      targetKey: (attempt) => attempt < 3
        ? { status: 409, body: { code: "MIGRATION_TARGET_KEY_PENDING" } }
        : { status: 200, body: { publicKey: target.publicKey, migrationGeneration: ctx.lease.transportGeneration } },
      failFirstPut: true,
    });
    return { handler: source.handler, done: () => source.completed(), prepare: () => writeSourceWorkspace(ctx.dataDir, ctx.lease.agentId) };
  });
  try {
    assert.deepEqual(run.transportLost, []);
    assert.deepEqual(source.events.slice(0, 4), ["target-key", "target-key", "target-key", "quiesced"], "no quiesce before the key");
    const control = source.control()!;
    assert.equal(control.encryption?.recipientPublicKey, target.publicKey);
    const attempts = source.puts.get(0)!;
    assert.equal(attempts.length, 2, "the first PUT failed and was retried");
    assert.ok(attempts[0]!.equals(attempts[1]!), "the retry sent the same ciphertext bytes");
    assert.notDeepEqual([attempts[0]![0], attempts[0]![1]], [0x1f, 0x8b], "not gzip on the wire");
    assert.equal(createHash("sha256").update(attempts[1]!).digest("hex"), control.bundle.chunks[0]!.sha256);
    assertNoSecret([run.logText, run.traceText, JSON.stringify(run.transportLost)], [
      ["DK", unwrapDataKey(control, target)],
      ["wrappedKey", Buffer.from(control.encryption!.wrappedKey, "base64url")],
    ]);
    assert.match(run.traceText, /"bundle_encryption":"aead-v1"/);
  } finally {
    await run.cleanup();
  }
});

test("source: a target key that never comes fails MIGRATION_TARGET_KEY_WAIT_TIMEOUT with the agent never stopped", async () => {
  let source!: ReturnType<typeof sourceHandler>;
  const run = await runDaemon({
    name: "srctimeout",
    role: "source",
    lease: { expiresAt: new Date(Date.now() + 1_500).toISOString() },
  }, async (ctx) => {
    source = sourceHandler(ctx, { targetKey: () => ({ status: 409, body: { code: "migration_target_key_pending" } }) });
    return { handler: source.handler, done: () => false, prepare: () => writeSourceWorkspace(ctx.dataDir, ctx.lease.agentId) };
  });
  try {
    assert.equal(run.transportLost[0]?.code, "MIGRATION_TARGET_KEY_WAIT_TIMEOUT");
    assert.ok(source.events.length > 0 && source.events.every((event) => event === "target-key"), "never quiesced");
  } finally {
    await run.cleanup();
  }
});

// RED proof: poll on every 409 (as before) and the 409 case waits for the
// lease's end, reporting MIGRATION_TARGET_KEY_WAIT_TIMEOUT instead. The
// not-offered case is a 422, as the Server sends it (internalComputer.ts).
for (const refusal of [
  { name: "srcnotoffered", status: 422, code: "migration_bundle_encryption_not_offered", error: "This migration moves its workspace unencrypted" },
  { name: "srcnotactive", status: 409, code: "migration_not_active", error: "Migration is not active" },
]) {
  test(`source: a ${refusal.status} ${refusal.code} on the key read (not 'key pending') fails at once with its code, the agent never stopped`, async () => {
    let source!: ReturnType<typeof sourceHandler>;
    const run = await runDaemon({ name: refusal.name, role: "source" }, async (ctx) => {
      source = sourceHandler(ctx, { targetKey: () => ({ status: refusal.status, body: { code: refusal.code, error: refusal.error } }) });
      return { handler: source.handler, done: () => false, prepare: () => writeSourceWorkspace(ctx.dataDir, ctx.lease.agentId) };
    });
    try {
      assert.notEqual(run.transportLost[0]?.code, "MIGRATION_TARGET_KEY_WAIT_TIMEOUT");
      assert.equal(source.events.filter((event) => event === "target-key").length, 1, "asked once");
      assert.ok(!source.events.includes("quiesced"), "never quiesced");
    } finally {
      await run.cleanup();
    }
  });
}

test("source: an all-zero or short target key fails MIGRATION_BUNDLE_KEY_WRAP_FAILED before the stop", async () => {
  for (const [name, publicKey] of [["srczero", Buffer.alloc(32).toString("base64url")], ["srcshort", randomBytes(31).toString("base64url")]] as const) {
    let source!: ReturnType<typeof sourceHandler>;
    const run = await runDaemon({ name, role: "source" }, async (ctx) => {
      source = sourceHandler(ctx, { targetKey: () => ({ status: 200, body: { publicKey, migrationGeneration: ctx.lease.transportGeneration } }) });
      return { handler: source.handler, done: () => false, prepare: () => writeSourceWorkspace(ctx.dataDir, ctx.lease.agentId) };
    });
    try {
      assert.equal(run.transportLost[0]?.code, "MIGRATION_BUNDLE_KEY_WRAP_FAILED", name);
      assert.ok(!source.events.includes("quiesced"), `${name}: never quiesced`);
    } finally {
      await run.cleanup();
    }
  }
});

test("phase 2 on: plaintext leases are refused on both roles whatever the lease says about the other Computer (hosted target included); off: they run as before", async () => {
  const cases: Array<{ name: string; role: "source" | "target"; peer?: boolean; targetMachineId?: string }> = [
    { name: "reqsrcpeerno", role: "source", peer: false },
    { name: "reqsrcpeeryes", role: "source", peer: true },
    { name: "reqsrcpeerabsent", role: "source" },
    { name: "reqsrchosted", role: "source", targetMachineId: "hosted" },
    { name: "reqtgtpeerno", role: "target", peer: false },
    { name: "reqtgtpeeryes", role: "target", peer: true },
  ];
  for (const entry of cases) {
    const requests: string[] = [];
    const run = await runDaemon({
      name: entry.name,
      role: entry.role,
      requireEncryption: true,
      lease: {
        bundleEncryption: undefined,
        peerAcceptsBundleEncryption: entry.peer,
        ...(entry.targetMachineId ? { targetMachineId: entry.targetMachineId } : {}),
      },
    }, async (ctx) => ({
      handler: async (req) => {
        requests.push(`${req.method} ${req.url}`);
        return false;
      },
      done: () => false,
      prepare: () => writeSourceWorkspace(ctx.dataDir, ctx.lease.agentId),
    }));
    try {
      assert.equal(run.transportLost[0]?.code, "MIGRATION_BUNDLE_ENCRYPTION_REQUIRED", entry.name);
      assert.deepEqual(requests, [], `${entry.name}: nothing else was asked (no quiesce, no control, no key)`);
      if (entry.peer === false) assert.match(run.logText, /needs a Raft update/);
    } finally {
      await run.cleanup();
    }
  }

  // Switch off (the default): a plaintext source lease goes on to quiesce as before.
  let source!: ReturnType<typeof sourceHandler>;
  const off = await runDaemon({ name: "reqoff", role: "source", lease: { bundleEncryption: undefined } }, async (ctx) => {
    source = sourceHandler(ctx, { targetKey: () => ({ status: 500, body: {} }) });
    return { handler: source.handler, done: () => source.completed(), prepare: () => writeSourceWorkspace(ctx.dataDir, ctx.lease.agentId) };
  });
  try {
    assert.deepEqual(off.transportLost, []);
    assert.ok(!source.events.includes("target-key"));
    assert.equal(source.control()?.encryption, undefined);
  } finally {
    await off.cleanup();
  }
});

/** A target fake: records the posted key, serves an encrypted bundle sealed to it (or `plaintextControl`), and the import steps. */
function targetHandler(ctx: { base: string; byId: string; lease: ReturnType<typeof leaseFor>; serverUrl: () => string; dataDir: string }, options: {
  keyConflict?: boolean;
  plaintext?: boolean;
  /** The source never finishes: /control stays 409. */
  holdControl?: boolean;
}) {
  const posted: string[] = [];
  const steps: string[] = [];
  let privateKeyD: string | null = null;
  let bundle: { control: AgentMigrationControlManifest; controlSha256: string; chunks: Map<number, Buffer> } | null = null;
  const receipted = new Set<number>();
  const sourceWorkspace = path.join(ctx.dataDir, "source-workspace");
  const view = (state: string) => ({
    migrationId: ctx.lease.migrationId,
    migrationRef: ctx.lease.migrationRef,
    migrationGeneration: ctx.lease.migrationGeneration,
    state,
    sourceMachineId: ctx.lease.sourceMachineId,
    targetMachineId: ctx.lease.targetMachineId,
    agentId: ctx.lease.agentId,
    manifestPath: null,
    manifestSha256: null,
    canDriveTargetImport: true,
  });
  const build = async (publicKey: string | null) => {
    const chunks = new Map<number, Buffer>();
    const identity = {
      agentId: ctx.lease.agentId,
      migrationId: ctx.lease.migrationId,
      migrationGeneration: ctx.lease.transportGeneration,
      leaseId: ctx.lease.leaseId,
      sourceMachineId: ctx.lease.sourceMachineId,
      targetMachineId: ctx.lease.targetMachineId,
    };
    const sealer = publicKey ? createAgentMigrationBundleSealer({ identity, recipientPublicKey: publicKey }) : null;
    const built = await streamAgentMigrationResumableBundle({
      ...identity,
      workspacePath: sourceWorkspace,
      maxBytes: 104857600,
      ...(sealer ? { encryption: sealer } : {}),
      async uploadChunk(chunk, bytes) {
        chunks.set(chunk.index, Buffer.from(bytes));
      },
    });
    return { control: built.control, controlSha256: built.controlSha256, chunks };
  };
  const handler = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> => {
    const { base, byId } = ctx;
    if (req.method === "POST" && req.url === `${base}/target-key`) {
      const body = JSON.parse((await readBody(req)).toString("utf8")) as { publicKey: string; migrationGeneration: string; leaseId: string };
      assert.equal(body.migrationGeneration, ctx.lease.transportGeneration);
      assert.equal(body.leaseId, ctx.lease.leaseId);
      posted.push(body.publicKey);
      // The key file is on disk before the public key is posted.
      const keyPath = path.join(agentMigrationGenerationRootPath(ctx.dataDir, ctx.lease.migrationId, ctx.lease.transportGeneration), AGENT_MIGRATION_TRANSPORT_KEY_FILE);
      privateKeyD = (JSON.parse(await readFile(keyPath, "utf8")) as { privateKey: { d: string } }).privateKey.d;
      if (options.keyConflict) {
        json(res, 409, { code: "MIGRATION_TARGET_KEY_CONFLICT" });
        return true;
      }
      json(res, 200, { ok: true });
      return true;
    }
    if (req.method === "GET" && req.url?.startsWith(`${base}/control?`)) {
      if (options.holdControl) {
        json(res, 409, { code: "MIGRATION_CONTROL_NOT_READY" });
        return true;
      }
      if (!bundle) bundle = await build(options.plaintext ? null : posted[0] ?? null);
      json(res, 200, { control: bundle.control, controlSha256: bundle.controlSha256, uploadComplete: true });
      return true;
    }
    if (req.method === "GET" && req.url?.startsWith(`${base}/chunks?`)) {
      const missing = bundle!.control.bundle.chunks.filter((chunk) => !receipted.has(chunk.index));
      json(res, 200, {
        complete: missing.length === 0,
        migrationGeneration: ctx.lease.transportGeneration,
        leaseId: ctx.lease.leaseId,
        chunks: missing.map((chunk) => ({ index: chunk.index, sizeBytes: chunk.sizeBytes, sha256: chunk.sha256, method: "GET", url: `${ctx.serverUrl()}/object-store/chunk-${chunk.index}` })),
      });
      return true;
    }
    const objectGet = req.url?.match(/^\/object-store\/chunk-(\d+)$/);
    if (req.method === "GET" && objectGet) {
      res.statusCode = 200;
      res.end(bundle!.chunks.get(Number(objectGet[1])));
      return true;
    }
    const receipt = req.url?.match(new RegExp(`^${base}/chunks/(\\d+)/receipt$`));
    if (req.method === "POST" && receipt) {
      await readBody(req);
      receipted.add(Number(receipt[1]));
      json(res, 200, { ok: true, outcome: "recorded" });
      return true;
    }
    if (req.method === "GET" && req.url === byId) {
      json(res, 200, { migration: view("ready") });
      return true;
    }
    const stepStates: Record<string, string> = { "start-transfer": "in_transit", "flip-machine": "in_transit", arrived: "arrived" };
    const step = req.url?.startsWith(`${byId}/`) ? req.url.slice(byId.length + 1) : null;
    if (req.method === "POST" && step && step in stepStates) {
      await readBody(req);
      steps.push(step);
      json(res, 200, { migration: view(stepStates[step]!) });
      return true;
    }
    return false;
  };
  return {
    handler,
    posted,
    steps,
    bundle: () => bundle,
    privateKeyD: () => privateKeyD,
    prepare: async () => {
      await mkdir(sourceWorkspace, { recursive: true });
      await writeFile(path.join(sourceWorkspace, "MEMORY.md"), "arrived encrypted\n");
      await writeFile(path.join(sourceWorkspace, "payload.bin"), randomBytes(200_000));
    },
  };
}

test("target: posts a key from its 0600 file, places the workspace through the opener, then deletes the key; nothing secret is logged", async () => {
  let target!: ReturnType<typeof targetHandler>;
  const run = await runDaemon({ name: "tgtok", role: "target" }, async (ctx) => {
    target = targetHandler({ ...ctx }, {});
    return { handler: target.handler, done: () => target.steps.includes("arrived"), prepare: target.prepare };
  });
  try {
    assert.deepEqual(run.transportLost, []);
    assert.equal(target.posted.length, 1);
    assert.deepEqual(target.steps, ["start-transfer", "flip-machine", "arrived"]);
    assert.equal(await readFile(path.join(run.dataDir, run.lease.agentId, "MEMORY.md"), "utf8"), "arrived encrypted\n");
    const keyPath = path.join(agentMigrationGenerationRootPath(run.dataDir, run.lease.migrationId, run.lease.transportGeneration), AGENT_MIGRATION_TRANSPORT_KEY_FILE);
    assert.equal(existsSync(keyPath), false, "the key is gone once the workspace is placed");
    const control = target.bundle()!.control;
    const d = target.privateKeyD()!;
    const keyPair: AgentMigrationTargetKeyPair = {
      publicKey: target.posted[0]!,
      privateKey: createPrivateKey({ key: { kty: "OKP", crv: "X25519", x: target.posted[0]!, d }, format: "jwk" }),
    };
    assertNoSecret([run.logText, run.traceText, JSON.stringify(run.transportLost)], [
      ["private key", Buffer.from(d, "base64url")],
      ["DK", unwrapDataKey(control, keyPair)],
      ["wrappedKey", Buffer.from(control.encryption!.wrappedKey, "base64url")],
    ]);
    assert.ok(!run.traceText.includes(target.posted[0]!), "not even the public key is traced");
    assert.match(run.traceText, /"outcome":"committed"[^}]*"bundle_encryption":"aead-v1"|"bundle_encryption":"aead-v1"[^}]*"outcome":"committed"/);
  } finally {
    await run.cleanup();
  }
});

test("target: a plaintext manifest for an encrypted lease is a downgrade and is refused (phase 1 too); the key is deleted", async () => {
  let target!: ReturnType<typeof targetHandler>;
  const run = await runDaemon({ name: "tgtdowngrade", role: "target" }, async (ctx) => {
    target = targetHandler({ ...ctx }, { plaintext: true });
    return { handler: target.handler, done: () => false, prepare: target.prepare };
  });
  try {
    assert.equal(run.transportLost[0]?.code, "MIGRATION_BUNDLE_ENCRYPTION_REQUIRED");
    assert.deepEqual(target.steps, [], "never started the transfer");
    const keyPath = path.join(agentMigrationGenerationRootPath(run.dataDir, run.lease.migrationId, run.lease.transportGeneration), AGENT_MIGRATION_TRANSPORT_KEY_FILE);
    assert.equal(existsSync(keyPath), false, "a failed run drops its key");
  } finally {
    await run.cleanup();
  }
});

test("source: a target-key answer without migrationGeneration is not taken as this generation's key", async () => {
  let source!: ReturnType<typeof sourceHandler>;
  const run = await runDaemon({ name: "srcnogen", role: "source" }, async (ctx) => {
    source = sourceHandler(ctx, { targetKey: () => ({ status: 200, body: { publicKey: randomBytes(32).toString("base64url") } }) });
    return { handler: source.handler, done: () => false, prepare: () => writeSourceWorkspace(ctx.dataDir, ctx.lease.agentId) };
  });
  try {
    assert.equal(run.transportLost[0]?.code, "MIGRATION_GENERATION_STALE");
    assert.ok(!source.events.includes("quiesced"), "never quiesced");
  } finally {
    await run.cleanup();
  }
});

test("target: a failure whose report the Server never took keeps the key (a reconnect re-issues this generation)", async () => {
  let target!: ReturnType<typeof targetHandler>;
  const run = await runDaemon({ name: "tgtreportlost", role: "target", transportLostStatus: 503 }, async (ctx) => {
    target = targetHandler({ ...ctx }, { plaintext: true });
    return { handler: target.handler, done: () => false, prepare: target.prepare };
  });
  try {
    assert.equal(run.transportLost[0]?.code, "MIGRATION_BUNDLE_ENCRYPTION_REQUIRED");
    const keyPath = path.join(agentMigrationGenerationRootPath(run.dataDir, run.lease.migrationId, run.lease.transportGeneration), AGENT_MIGRATION_TRANSPORT_KEY_FILE);
    assert.equal(existsSync(keyPath), true, "the key stays until the Server has the report");
  } finally {
    await run.cleanup();
  }
});

test("target: a new key the Server refuses as a conflict means the old one was lost: MIGRATION_TARGET_KEY_LOST", async () => {
  let target!: ReturnType<typeof targetHandler>;
  const run = await runDaemon({ name: "tgtlost", role: "target" }, async (ctx) => {
    target = targetHandler({ ...ctx }, { keyConflict: true });
    return { handler: target.handler, done: () => false, prepare: target.prepare };
  });
  try {
    assert.equal(run.transportLost[0]?.code, "MIGRATION_TARGET_KEY_LOST");
  } finally {
    await run.cleanup();
  }
});

test("target restart in the same generation: the key file is read back and the same public key posted again", async () => {
  const keyPairs: string[] = [];
  let dataDir = "";
  for (const attempt of [1, 2]) {
    let target!: ReturnType<typeof targetHandler>;
    const run = await runDaemon({ name: "tgtrestart", role: "target" }, async (ctx) => {
      if (attempt === 2) {
        // The first daemon's state, as a restart finds it.
        await rm(ctx.dataDir, { recursive: true, force: true });
        await cp(dataDir, ctx.dataDir, { recursive: true });
      }
      // Attempt 1 posts its key and waits for a source that never finishes; then the daemon "dies".
      target = targetHandler({ ...ctx }, { holdControl: attempt === 1 });
      return { handler: target.handler, done: () => attempt === 1 ? target.posted.length > 0 : target.steps.includes("arrived"), prepare: target.prepare };
    });
    keyPairs.push(...target.posted);
    if (attempt === 1) {
      dataDir = await mkdtemp(path.join(os.tmpdir(), "raft-daemon-enc-restart-keep-"));
      await cp(run.dataDir, dataDir, { recursive: true });
    } else {
      assert.deepEqual(run.transportLost, []);
      await rm(dataDir, { recursive: true, force: true });
    }
    await run.cleanup();
  }
  assert.equal(keyPairs.length >= 2, true);
  assert.equal(new Set(keyPairs).size, 1, "the same key both times");
});
