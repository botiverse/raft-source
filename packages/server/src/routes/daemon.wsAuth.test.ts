import { dbTest as test } from "../test/integration/dbTest";
import { openTestDatabase, closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";
import { serverMachineContextCapabilities } from "../runtimeOutcomeOutboxIngest";
import { RAFT_SERVER_CAPABILITIES_HEADER, SERVER_CAPABILITY_RUNTIME_DETECTION_ASYNC_V1 } from "@botiverse/raft-shared";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

import { and, eq } from "drizzle-orm";
import { WebSocket } from "ws";

import { getDb } from "../db/index";
import { computers, featureFlags, machines, serverMembers, servers, users } from "../db/schema";
import { COMPUTER_VERSION_STOP_REFUSED_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { register } from "../metrics";
import { setupMachineWebSocket } from "./daemon";
import { createServer as createRaftServer, addMember } from "../services/serverService";
import { extractApiKeyFingerprint, registerMachine } from "../services/machineService";
import {
  computerApiKeyFingerprint,
  generateComputerApiKeyMaterial,
  extractComputerApiKeyPrefix,
} from "../services/computerCredentialService";
import argon2 from "argon2";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import {
  MACHINE_CONNECT_FAILURES_PER_ADDRESS_MAX,
  MACHINE_CONNECT_RATE_LIMIT_MAX,
  MACHINE_CONNECT_VERSION_REFUSAL_TTL_SECONDS,
  __resetMachineConnectRateLimitForTests,
  cachedMachineConnectRejection,
  rememberMachineConnectVersionRefusal,
} from "../services/machineConnectRateLimit";
import { __resetDrainStateForTests, markDraining } from "../services/drainState";
import {
  __resetReconnectAdmissionForTests,
  type AdmissionRefusal,
  configureReconnectAdmission,
  daemonAdmissionGate,
  setAdmissionRefusalSink,
} from "../services/reconnectAdmission";


// task #88 (#wg-raft-computer 2026-06-05): pins the /daemon/connect auth
// observability seam — every accept AND reject branch must (a) return the
// closed-set Slock-Reason, (b) emit a single span that is ended with the
// outcome/reason, and (c) NEVER leak the raw key / sk_computer_* prefix /
// query string into the span or the response.

type CapturedSpan = {
  name: string;
  startAttrs: Record<string, unknown>;
  events: { name: string; attrs?: Record<string, unknown> }[];
  ended: boolean;
  endStatus: string | undefined;
  endAttrs: Record<string, unknown> | undefined;
};

let httpServer: Server;
let port = 0;
const spans: CapturedSpan[] = [];
const registeredPrincipalKinds: string[] = [];
/** registerMachine's computerKeyFingerprint argument, per registration. */
const registeredKeyFingerprints: unknown[] = [];

const capturingTracer = {
  startSpan(name: string, options: { attrs?: Record<string, unknown> }) {
    const span: CapturedSpan = {
      name,
      startAttrs: options.attrs ?? {},
      events: [],
      ended: false,
      endStatus: undefined,
      endAttrs: undefined,
    };
    spans.push(span);
    return {
      context: { traceId: "test-trace", spanId: "test-span" },
      addEvent(eventName: string, attrs?: Record<string, unknown>) {
        span.events.push({ name: eventName, attrs });
      },
      end(status?: string, opts?: { attrs?: Record<string, unknown> }) {
        span.ended = true;
        span.endStatus = status;
        span.endAttrs = opts?.attrs;
      },
    };
  },
};

const noopOrchestrator = {
  registerMachine: async (...args: unknown[]) => {
    registeredPrincipalKinds.push(String(args[4] ?? "unknown"));
    registeredKeyFingerprints.push(args[7]);
  },
  handleMachineMessage: async () => {},
  handleMachineDisconnect: async () => {},
  isParkedRefusedSocket: () => false,
} as unknown as AgentOrchestrator;

async function seedUser(): Promise<string> {
  const db = getDb();
  const [u] = await db
    .insert(users)
    .values({
      email: `ws-${randomUUID()}@slock.test`,
      name: `ws-${randomUUID()}`,
      displayName: "WS Tester",
      passwordHash: await argon2.hash("password123"),
      emailVerified: true,
    })
    .returning();
  return u.id;
}

// Computer keys are looked up by a 16-character prefix: only 4 hex digits
// after "sk_computer_", 65,536 values. Earlier cases in this file leave
// Computer rows behind (13 by the argon2 case), so a fresh random key can share
// a prefix with one of them. The lookup then finds that row as an extra
// candidate: a key meant to match nothing gets computer_key_hash_mismatch, and a
// seeded key costs a second argon2 verify (#triage:#846, staging 12-14).
// Every case here draws its keys until the prefix matches no row.
async function freshComputerKeyMaterial(): ReturnType<typeof generateComputerApiKeyMaterial> {
  for (;;) {
    const material = await generateComputerApiKeyMaterial();
    const taken = await getDb()
      .select({ id: computers.id })
      .from(computers)
      .where(eq(computers.apiKeyPrefix, material.apiKeyPrefix))
      .limit(1);
    if (taken.length === 0) return material;
  }
}

type ConnectResult = { status?: number; reason?: string; refusalCode?: string; open?: boolean; firstMessage?: unknown; upgradeHeaders?: Record<string, string | string[] | undefined> };

function attemptConnect(
  key: string | null,
  options: { host?: string; authMode?: "header" | "query"; captureFirstMessage?: boolean; headers?: Record<string, string> } | "header" | "query" = {},
): Promise<ConnectResult> {
  return new Promise((resolve, reject) => {
    const host = typeof options === "string" ? undefined : options.host;
    const authMode = typeof options === "string" ? options : options.authMode ?? "header";
    const captureFirstMessage = typeof options === "string" ? false : options.captureFirstMessage ?? false;
    const query = key === null || authMode !== "query" ? "" : `?key=${encodeURIComponent(key)}`;
    const headers = {
      ...(typeof options === "string" ? {} : options.headers ?? {}),
      ...(host ? { host } : {}),
      ...(key !== null && authMode === "header" ? { Authorization: `Bearer ${key}` } : {}),
    };
    const ws = new WebSocket(`ws://127.0.0.1:${port}/daemon/connect${query}`, { headers });
    let settled = false;
    const finish = (value: ConnectResult) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        ws.terminate();
        reject(new Error("ws connect timeout"));
      }
    }, 4000);
    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      const raw = res.headers["slock-reason"];
      const code = res.headers["slock-refusal-code"];
      res.resume();
      ws.terminate();
      finish({ status: res.statusCode, reason: Array.isArray(raw) ? raw[0] : raw, ...(code ? { refusalCode: Array.isArray(code) ? code[0] : code } : {}) });
    });
    // task #1268: the 101 response pre-reads the server capabilities for the daemon.
    let upgradeHeaders: Record<string, string | string[] | undefined> = {};
    ws.on("upgrade", (res) => { upgradeHeaders = res.headers; });
    ws.on("open", () => {
      if (!captureFirstMessage) {
        clearTimeout(timer);
        ws.close();
        finish({ open: true, upgradeHeaders });
      }
    });
    ws.on("message", (data) => {
      if (!captureFirstMessage) return;
      clearTimeout(timer);
      ws.close();
      finish({ open: true, upgradeHeaders, firstMessage: JSON.parse(data.toString()) });
    });
    ws.on("error", () => {
      // For a 401 the ws client fires `unexpected-response` then `error`;
      // we already settled there. Only surface errors before settling.
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({});
      }
    });
  });
}

function lastSpan(): CapturedSpan {
  const authSpans = spans.filter((span) => span.name === "server.daemon.connect.auth");
  return authSpans[authSpans.length - 1];
}

// Every reject must end the span with the closed-set outcome/reason/auth_stage
// on the ROOT (end) attrs — ScopeDB aggregates 401s on root attrs, so a stage
// that lives only in an event payload is not enough (o11y contract, Leiysky).
function assertRejectSpanContract(reason: string, stage: string): void {
  const span = lastSpan();
  assert.equal(span.name, "server.daemon.connect.auth");
  assert.equal(span.ended, true);
  assert.equal(span.endStatus, "ok");
  assert.equal(span.endAttrs?.outcome, "rejected");
  assert.equal(span.endAttrs?.reason, reason);
  assert.equal(span.endAttrs?.auth_stage, stage);
}

function assertConnectHostContract(span: CapturedSpan, requestHostClass: string, requestHostPresent: boolean): void {
  assert.equal(span.startAttrs.request_host_class, requestHostClass);
  assert.equal(span.startAttrs.request_host_present, requestHostPresent);
  assert.equal(span.startAttrs.cohort, "unknown");
  assert.equal(span.endAttrs?.request_host_class, requestHostClass);
  assert.equal(span.endAttrs?.request_host_present, requestHostPresent);
  assert.equal(span.endAttrs?.cohort, "unknown");
}

beforeAll(async () => {
  await openTestDatabase("pglite://");
  httpServer = createServer((_req, res) => res.end());
  setupMachineWebSocket(httpServer, noopOrchestrator, capturingTracer as never);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = httpServer.address();
  port = typeof addr === "object" && addr ? addr.port : 0;
});

// Every test starts with fresh connect budgets (they are per key and per address).
beforeEach(() => {
  __resetMachineConnectRateLimitForTests();
});

afterAll(async () => {
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  // The exception test below deliberately closes the DB to force a query
  // failure; tolerate a double-close here.
  await closeTestDatabase().catch(() => {});
});

test("missing key → 401 missing_key; span ended rejected", async () => {
  const res = await attemptConnect(null);
  assert.equal(res.status, 401);
  assert.equal(res.reason, "missing_key");
  assertRejectSpanContract("missing_key", "format");
  assertConnectHostContract(lastSpan(), "direct", true);
});

test("unrecognized key format → 401 invalid_key_format", async () => {
  const res = await attemptConnect("not-a-real-key");
  assert.equal(res.status, 401);
  assert.equal(res.reason, "invalid_key_format");
  assertRejectSpanContract("invalid_key_format", "format");
});

test("computer key with no matching row → 401 computer_not_found", async () => {
  const { apiKey } = await freshComputerKeyMaterial();
  const res = await attemptConnect(apiKey);
  assert.equal(res.status, 401);
  assert.equal(res.reason, "computer_not_found");
  assertRejectSpanContract("computer_not_found", "computer_lookup");
  assert.equal(lastSpan().startAttrs.api_key_fingerprint !== undefined, true);
  // #triage:#602 B2: a key that matched no Computer carries no ids (never guessed).
  for (const attr of ["computer_id", "machine_id", "server_id", "revoked_at"]) assert.equal(lastSpan().endAttrs?.[attr], undefined, attr);
});

test("revoked computer attachment → 401 computer_revoked", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Revoked Co", `ws-rev-${randomUUID()}`, userId);
  const { machine } = await registerMachine(server.id, userId, "m");
  const mat = await freshComputerKeyMaterial();
  const revokedAt = new Date("2026-11-20T03:06:37.355Z");
  const [row] = await getDb().insert(computers).values({
    serverId: server.id,
    name: "revoked-box",
    apiKeyHash: mat.apiKeyHash,
    apiKeyPrefix: mat.apiKeyPrefix,
    attachedByUserId: userId,
    machineId: machine.id,
    revokedAt,
  }).returning({ id: computers.id });
  const res = await attemptConnect(mat.apiKey);
  assert.equal(res.status, 401);
  assert.equal(res.reason, "computer_revoked");
  assert.equal(res.refusalCode, undefined, "no listed code beside a reason that is one");
  assertRejectSpanContract("computer_revoked", "computer_lookup");
  // #triage:#602 B2: the refused key names the Computer it proved to be, so a machine still retrying with a
  // revoked key is visible. Ids and the revoke time only: nothing derived from the key on the end attrs.
  const end = lastSpan().endAttrs ?? {};
  assert.equal(end.computer_id, row!.id);
  assert.equal(end.machine_id, machine.id);
  assert.equal(end.server_id, server.id);
  assert.equal(end.revoked_at, revokedAt.toISOString());
  for (const value of Object.values(end)) assert.ok(!String(value).includes(mat.apiKey.slice(0, 12)), "no key material on the span end");
});

test("a revoked key's rejection is remembered: the next attempt gets the same 401 without verifying; an unlinked one is not remembered", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Cache Co", `ws-cache-${randomUUID()}`, userId);
  const { machine } = await registerMachine(server.id, userId, "m");
  const revoked = await freshComputerKeyMaterial();
  await getDb().insert(computers).values({
    serverId: server.id, name: "cached-revoked", apiKeyHash: revoked.apiKeyHash, apiKeyPrefix: revoked.apiKeyPrefix,
    attachedByUserId: userId, machineId: machine.id, revokedAt: new Date(),
  });
  const first = await attemptConnect(revoked.apiKey);
  assert.equal(first.reason, "computer_revoked");
  assert.equal(lastSpan().endAttrs?.rejection_cached, undefined);
  assert.equal(lastSpan().endAttrs?.argon2_verify_count, 1, "the first rejection verifies");
  const second = await attemptConnect(revoked.apiKey);
  assert.equal(second.status, 401);
  assert.equal(second.reason, "computer_revoked", "the daemon sees the same answer");
  assertRejectSpanContract("computer_revoked", "computer_lookup");
  assert.equal(lastSpan().endAttrs?.rejection_cached, true);
  assert.equal(lastSpan().endAttrs?.argon2_verify_count, 0, "no verify for a remembered rejection");
  assert.equal(lastSpan().endAttrs?.machine_id, machine.id, "a remembered rejection still names the machine (B2)");

  const unlinked = await freshComputerKeyMaterial();
  await getDb().insert(computers).values({
    serverId: server.id, name: "cached-unlinked", apiKeyHash: unlinked.apiKeyHash, apiKeyPrefix: unlinked.apiKeyPrefix,
    attachedByUserId: userId, machineId: null,
  });
  assert.equal((await attemptConnect(unlinked.apiKey)).reason, "computer_machine_unlinked");
  assert.equal((await attemptConnect(unlinked.apiKey)).reason, "computer_machine_unlinked");
  assert.equal(lastSpan().endAttrs?.rejection_cached, undefined, "a machine can be linked again, so it is verified every time");
});

test("same prefix but non-verifying key → 401 computer_key_hash_mismatch", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Mismatch Co", `ws-mm-${randomUUID()}`, userId);
  const present = await freshComputerKeyMaterial();
  const other = await freshComputerKeyMaterial();
  // Row carries the PRESENTED key's prefix but a DIFFERENT key's hash → the
  // prefix candidate is found but argon2 verify fails.
  await getDb().insert(computers).values({
    serverId: server.id,
    name: "mismatch-box",
    apiKeyHash: other.apiKeyHash,
    apiKeyPrefix: extractComputerApiKeyPrefix(present.apiKey),
    attachedByUserId: userId,
    machineId: null,
  });
  const res = await attemptConnect(present.apiKey);
  assert.equal(res.status, 401);
  assert.equal(res.reason, "computer_key_hash_mismatch");
  assertRejectSpanContract("computer_key_hash_mismatch", "computer_lookup");
  // The failed verify still costs a pool thread, so it is counted.
  assert.equal(lastSpan().endAttrs?.argon2_verify_count, 1);
});

test("computer attachment with null machineId → 401 computer_machine_unlinked", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Unlinked Co", `ws-ul-${randomUUID()}`, userId);
  const mat = await freshComputerKeyMaterial();
  await getDb().insert(computers).values({
    serverId: server.id,
    name: "unlinked-box",
    apiKeyHash: mat.apiKeyHash,
    apiKeyPrefix: mat.apiKeyPrefix,
    attachedByUserId: userId,
    machineId: null,
  });
  const res = await attemptConnect(mat.apiKey);
  assert.equal(res.status, 401);
  assert.equal(res.reason, "computer_machine_unlinked");
  assertRejectSpanContract("computer_machine_unlinked", "machine_lookup");
});

// `computers.machineId` FKs `daemons.id` with `onDelete: set null`, so a
// DELETED machine NULLS the link rather than leaving it dangling — meaning a
// deleted machine surfaces as `computer_machine_unlinked`, NOT
// `machine_not_found`. (`machine_not_found` stays in the code as a defensive
// branch for a read/delete race; it is not DB-constructible here, which is why
// there is no positive test for it.) This pins the REAL reachable behaviour —
// directly relevant to the task #88 RCA: "machine 81e8abd0 deleted" would show
// up as computer_machine_unlinked in the new trace.
test("deleting the linked machine nulls machineId (FK) → 401 computer_machine_unlinked", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("DeleteMachine Co", `ws-dm-${randomUUID()}`, userId);
  const { machine } = await registerMachine(server.id, userId, "doomed-m");
  const mat = await freshComputerKeyMaterial();
  await getDb().insert(computers).values({
    serverId: server.id,
    name: "fk-box",
    apiKeyHash: mat.apiKeyHash,
    apiKeyPrefix: mat.apiKeyPrefix,
    attachedByUserId: userId,
    machineId: machine.id,
  });
  await getDb().delete(machines).where(eq(machines.id, machine.id));
  const res = await attemptConnect(mat.apiKey);
  assert.equal(res.status, 401);
  assert.equal(res.reason, "computer_machine_unlinked");
  assertRejectSpanContract("computer_machine_unlinked", "machine_lookup");
});

test("legacy sk_machine_* key that is migrated → 401 legacy_machine_key_migrated", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Legacy Co", `ws-lg-${randomUUID()}`, userId);
  const { machine, apiKey } = await registerMachine(server.id, userId, "legacy-m");
  await getDb()
    .update(machines)
    .set({ legacyKeyMigratedAt: new Date() })
    .where(eq(machines.id, machine.id));
  const res = await attemptConnect(apiKey);
  assert.equal(res.status, 401);
  assert.equal(res.reason, "legacy_machine_key_migrated");
  assertRejectSpanContract("legacy_machine_key_migrated", "legacy_migration");
});

test("#wg-rbac:#78: a legacy key whose registrant is no longer a member → 401 machine_key_invalid; it connects again once they are back", async () => {
  const ownerId = await seedUser();
  const adminId = await seedUser();
  const server = await createRaftServer("Departed Co", `ws-dp-${randomUUID()}`, ownerId);
  await addMember(server.id, adminId, "admin");
  const { apiKey } = await registerMachine(server.id, adminId, "departed-m");
  assert.equal((await attemptConnect(apiKey)).open, true, "connects while its registrant is a member");

  // A departure from before removals revoked these keys: the member row is simply gone.
  await getDb().delete(serverMembers).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, adminId)));
  __resetMachineConnectRateLimitForTests();
  const departed = await attemptConnect(apiKey);
  assert.equal(departed.status, 401);
  assert.equal(departed.reason, "machine_key_invalid");
  assertRejectSpanContract("machine_key_invalid", "registrant_membership");

  await addMember(server.id, adminId, "member");
  __resetMachineConnectRateLimitForTests();
  assert.equal((await attemptConnect(apiKey)).open, true, "a returning member's unrevoked key connects again");
});

test("live attachment whose server is soft-deleted → 401 server_not_found", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Soon-Deleted Co", `ws-sd-${randomUUID()}`, userId);
  const { machine } = await registerMachine(server.id, userId, "sd-m");
  const mat = await freshComputerKeyMaterial();
  await getDb().insert(computers).values({
    serverId: server.id,
    name: "sd-box",
    apiKeyHash: mat.apiKeyHash,
    apiKeyPrefix: mat.apiKeyPrefix,
    attachedByUserId: userId,
    machineId: machine.id,
  });
  await getDb().update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, server.id));
  const res = await attemptConnect(mat.apiKey);
  assert.equal(res.status, 401);
  assert.equal(res.reason, "server_not_found");
  assert.equal(res.refusalCode, "server_deleted", "the listed code beside the reason older runners read");
  assertRejectSpanContract("server_not_found", "computer_lookup");
  // Answered again from the rejection cache: the same reason and code.
  const again = await attemptConnect(mat.apiKey);
  assert.deepEqual([again.status, again.reason, again.refusalCode], [401, "server_not_found", "server_deleted"]);
});

// server_deleted only for a key that authenticated for its server (Tenny/Warden, wg-ax task 66).
async function deletedServerComputer(label: string, extra: { revokedAt?: Date; wrongHash?: boolean } = {}) {
  const userId = await seedUser();
  const server = await createRaftServer(`${label} Co`, `ws-${label}-${randomUUID()}`, userId);
  const { machine } = await registerMachine(server.id, userId, `${label}-m`);
  const present = await freshComputerKeyMaterial();
  const other = await freshComputerKeyMaterial();
  await getDb().insert(computers).values({
    serverId: server.id,
    name: `${label}-box`,
    apiKeyHash: extra.wrongHash ? other.apiKeyHash : present.apiKeyHash,
    apiKeyPrefix: extractComputerApiKeyPrefix(present.apiKey),
    attachedByUserId: userId,
    machineId: machine.id,
    ...(extra.revokedAt ? { revokedAt: extra.revokedAt } : {}),
  });
  await getDb().update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, server.id));
  return present.apiKey;
}

test("a deleted server: a key that doesn't verify gets today's computer_key_hash_mismatch, a revoked one computer_revoked, neither with Slock-Refusal-Code", async () => {
  const mismatch = await attemptConnect(await deletedServerComputer("del-mm", { wrongHash: true }));
  assert.deepEqual([mismatch.status, mismatch.reason, mismatch.refusalCode], [401, "computer_key_hash_mismatch", undefined]);
  const revoked = await attemptConnect(await deletedServerComputer("del-rev", { revokedAt: new Date() }));
  assert.deepEqual([revoked.status, revoked.reason, revoked.refusalCode], [401, "computer_revoked", undefined]);
});

test("valid computer attachment → 101 accepted; span carries ids, never the key", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Live Co", `ws-live-${randomUUID()}`, userId);
  await addMember(server.id, userId, "owner");
  const { machine } = await registerMachine(server.id, userId, "live-m");
  const mat = await freshComputerKeyMaterial();
  const [row] = await getDb()
    .insert(computers)
    .values({
      serverId: server.id,
      name: "live-box",
      apiKeyHash: mat.apiKeyHash,
      apiKeyPrefix: mat.apiKeyPrefix,
      attachedByUserId: userId,
      machineId: machine.id,
    })
    .returning({ id: computers.id });

  const res = await attemptConnect(mat.apiKey, {
    host: "api.slock.ai",
    captureFirstMessage: true,
  });
  assert.equal(res.open, true);
  assert.deepEqual(res.firstMessage, {
    type: "machine:context",
    machineId: machine.id,
    serverId: server.id,
    // task #1268: the server always advertises ready-before-detection.
    capabilities: serverMachineContextCapabilities(),
  });
  const span = lastSpan();
  assert.equal(span.ended, true);
  assert.equal(span.endAttrs?.outcome, "accepted");
  assert.equal(span.endAttrs?.machine_id, machine.id);
  assert.equal(span.endAttrs?.server_id, server.id);
  // One argon2 verify for the one prefix candidate; its wall time is on the root.
  assert.equal(span.endAttrs?.argon2_verify_count, 1);
  assert.equal(typeof span.endAttrs?.argon2_verify_ms_total, "number");
  assert.equal(span.endAttrs?.argon2_verify_ms_max, span.endAttrs?.argon2_verify_ms_total);
  assertConnectHostContract(span, "api_slock_ai", true);
  const acceptEvent = span.events.find((e) => e.name === "auth.accepted");
  assert.ok(acceptEvent);
  assert.equal(acceptEvent?.attrs?.machine_id, machine.id);
  assert.equal(acceptEvent?.attrs?.server_id, server.id);
  assert.equal(acceptEvent?.attrs?.computer_id, row.id);
  assert.equal(registeredPrincipalKinds.at(-1), "computer");
  // Which key opened it, for an in-place rotation to close it (computer_key_rotated).
  assert.equal(registeredKeyFingerprints.at(-1), computerApiKeyFingerprint(mat.apiKey));

  // No-secret-leak: the entire captured span must not contain the raw key,
  // the sk_computer_ prefix, or the ?key= query string.
  const dump = JSON.stringify(span);
  assert.equal(dump.includes(mat.apiKey), false);
  assert.equal(dump.includes("sk_computer_"), false);
  assert.equal(dump.includes("?key="), false);
  // The correlation handle is the irreversible fingerprint, present + non-key.
  assert.equal(typeof span.startAttrs.api_key_fingerprint, "string");
});

// Deployment thread 3f292dc3: a daemon accepted in the seconds after a drain
// starts (the ALB still routes here) is outside the going-away snapshot and
// was hard-cut at deregistration expiry. A draining task answers 503 before
// any budget, credential or argon2 work.
test("draining → 503 server_draining before any auth work, even for a valid key", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Draining Co", `ws-drain-${randomUUID()}`, userId);
  await addMember(server.id, userId, "owner");
  const { machine } = await registerMachine(server.id, userId, "drain-m");
  const mat = await freshComputerKeyMaterial();
  await getDb().insert(computers).values({
    serverId: server.id,
    name: "drain-box",
    apiKeyHash: mat.apiKeyHash,
    apiKeyPrefix: mat.apiKeyPrefix,
    attachedByUserId: userId,
    machineId: machine.id,
  });
  const verify = vi.spyOn(argon2, "verify");
  const registeredBefore = registeredPrincipalKinds.length;
  markDraining();
  try {
    const res = await attemptConnect(mat.apiKey);
    assert.equal(res.status, 503);
    assert.equal(res.reason, "server_draining");
    assert.equal(verify.mock.calls.length, 0, "no argon2 verify on a draining task");
    assert.equal(registeredPrincipalKinds.length, registeredBefore, "nothing registered");
    const span = lastSpan();
    assert.equal(span.ended, true);
    assert.equal(span.endAttrs?.outcome, "refused");
    assert.equal(span.endAttrs?.reason, "server_draining");
    assert.equal(span.endAttrs?.argon2_verify_count, undefined);
  } finally {
    __resetDrainStateForTests();
    verify.mockRestore();
  }
  // The same key connects once the process is not draining (a fresh task).
  assert.equal((await attemptConnect(mat.apiKey)).open, true);
});

// Reconnect admission (#raft-botiverse-deployment:#304): while every ready
// reconcile slot of this task is taken, /daemon/connect refuses before any
// credential work and before the upgrade, so the daemon's socket never opens
// (an open would reset its backoff).
test("computer slots full → 429 server_busy (not a 5xx) before any auth work; a freed slot lets the same key connect", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Busy Co", `ws-busy-${randomUUID()}`, userId);
  await addMember(server.id, userId, "owner");
  const { machine } = await registerMachine(server.id, userId, "busy-m");
  const mat = await freshComputerKeyMaterial();
  await getDb().insert(computers).values({
    serverId: server.id,
    name: "busy-box",
    apiKeyHash: mat.apiKeyHash,
    apiKeyPrefix: mat.apiKeyPrefix,
    attachedByUserId: userId,
    machineId: machine.id,
  });
  const verify = vi.spyOn(argon2, "verify");
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const refusals: AdmissionRefusal[] = [];
  setAdmissionRefusalSink((refusal) => { refusals.push(refusal); });
  const held = daemonAdmissionGate().tryAcquire()!;
  const registeredBefore = registeredPrincipalKinds.length;
  try {
    const res = await attemptConnect(mat.apiKey);
    assert.equal(res.status, 429, "a refusal is not a 5xx: deploy alarms count target 5xx");
    assert.equal(res.reason, "server_busy");
    assert.equal(verify.mock.calls.length, 0, "no argon2 verify while busy");
    assert.equal(registeredPrincipalKinds.length, registeredBefore, "nothing registered");
    const span = lastSpan();
    assert.equal(span.endAttrs?.outcome, "refused");
    assert.equal(span.endAttrs?.reason, "server_busy");
    assert.equal(span.endAttrs?.["slock.reason"], "server_busy");
    assert.deepEqual(refusals, [{ reason: "server_busy", source: "computer", cause: "slots_full", slotsInUse: 1, slots: 1 }]);
    assert.equal(daemonAdmissionGate().snapshot().refused, 1);

    held.release("recovered");
    assert.equal((await attemptConnect(mat.apiKey)).open, true, "a free slot admits the connect");
  } finally {
    verify.mockRestore();
    __resetReconnectAdmissionForTests();
  }
});

// A Computer refused on `ready` for its version: for a minute its key is
// answered at the handshake, before any verification, with a refusal that
// never opens a socket (an open resets the daemon's backoff; a refused
// handshake lets it grow). After that, the same key connects again (a
// reinstalled Computer reuses it).
test("a key refused for its Computer version is short-circuited at the handshake for a minute, then verified again", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Version Refused Co", `ws-vr-${randomUUID()}`, userId);
  await addMember(server.id, userId, "owner");
  const { machine } = await registerMachine(server.id, userId, "vr-m");
  const mat = await freshComputerKeyMaterial();
  await getDb().insert(computers).values({
    serverId: server.id,
    name: "vr-box",
    apiKeyHash: mat.apiKeyHash,
    apiKeyPrefix: mat.apiKeyPrefix,
    attachedByUserId: userId,
    machineId: machine.id,
  });
  const fingerprint = extractApiKeyFingerprint(mat.apiKey);
  await rememberMachineConnectVersionRefusal(fingerprint);
  const verify = vi.spyOn(argon2, "verify");
  const registeredBefore = registeredPrincipalKinds.length;
  try {
    const res = await attemptConnect(mat.apiKey);
    assert.equal(res.status, 409);
    assert.equal(res.reason, "computer_version_unsupported");
    assert.notEqual(res.open, true, "the socket never opens");
    assert.equal(verify.mock.calls.length, 0, "no key verification");
    assert.equal(registeredPrincipalKinds.length, registeredBefore, "nothing registered");
    assert.equal(lastSpan().endAttrs?.reason, "computer_version_unsupported");
  } finally {
    verify.mockRestore();
  }

  // Past the window (remembered longer ago than the TTL): verified and accepted.
  __resetMachineConnectRateLimitForTests();
  await rememberMachineConnectVersionRefusal(fingerprint, Date.now() - (MACHINE_CONNECT_VERSION_REFUSAL_TTL_SECONDS + 1) * 1000);
  assert.equal((await attemptConnect(mat.apiKey)).open, true);
});

test("argon2 cost on the auth span: 0 when no candidate, 1 on a legacy key's first connect, 0 from the auth cache", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Argon2 Cost Co", `ws-a2-${randomUUID()}`, userId);
  await addMember(server.id, userId, "owner");

  const miss = await attemptConnect((await freshComputerKeyMaterial()).apiKey);
  assert.equal(miss.reason, "computer_not_found");
  assert.equal(lastSpan().endAttrs?.argon2_verify_count, 0);
  assert.equal(lastSpan().endAttrs?.argon2_verify_ms_total, 0);

  const { apiKey } = await registerMachine(server.id, userId, "argon2-cost-m");
  assert.equal((await attemptConnect(apiKey)).open, true);
  assert.equal(lastSpan().endAttrs?.outcome, "accepted");
  assert.equal(lastSpan().endAttrs?.argon2_verify_count, 1);
  assert.equal((await attemptConnect(apiKey)).open, true);
  assert.equal(lastSpan().endAttrs?.argon2_verify_count, 0);
});

test("a ?key= query-string key is not read: only Authorization: Bearer authenticates", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Legacy Query Co", `ws-lq-${randomUUID()}`, userId);
  await addMember(server.id, userId, "owner");
  const { apiKey } = await registerMachine(server.id, userId, "legacy-query-m");

  const res = await attemptConnect(apiKey, "query");
  assert.equal(res.status, 401);
  assert.equal(res.reason, "missing_key");
  assert.notEqual(res.open, true);
  // The same key in the header connects.
  assert.equal((await attemptConnect(apiKey)).open, true);
});

test("task #1268: the accepted 101 response carries Raft-Server-Capabilities with runtime-detection-async-v1, matching machine:context", async () => {
  const userId = await seedUser();
  const server = await createRaftServer("Live Co", `ws-caps-${randomUUID()}`, userId);
  await addMember(server.id, userId, "owner");
  const { machine } = await registerMachine(server.id, userId, "caps-m");
  const mat = await freshComputerKeyMaterial();
  await getDb()
    .insert(computers)
    .values({
      serverId: server.id,
      name: "caps-box",
      apiKeyHash: mat.apiKeyHash,
      apiKeyPrefix: mat.apiKeyPrefix,
      attachedByUserId: userId,
      machineId: machine.id,
    });

  const res = await attemptConnect(mat.apiKey, { host: "api.slock.ai", captureFirstMessage: true });
  assert.equal(res.open, true);
  const raw = res.upgradeHeaders?.[RAFT_SERVER_CAPABILITIES_HEADER];
  const headerCaps = (Array.isArray(raw) ? raw.join(" ") : raw ?? "").split(/\s+/).filter(Boolean);
  assert.ok(headerCaps.includes(SERVER_CAPABILITY_RUNTIME_DETECTION_ASYNC_V1), `header should declare the capability, got ${JSON.stringify(raw)}`);
  const context = res.firstMessage as { type: string; capabilities?: string[] };
  assert.equal(context.type, "machine:context");
  assert.deepEqual([...headerCaps].sort(), [...(context.capabilities ?? [])].sort(), "header and machine:context declare the same list");
});

async function seedLiveComputerKey(label: string): Promise<{ apiKey: string; machineId: string }> {
  const userId = await seedUser();
  const server = await createRaftServer(`Loop ${label}`, `ws-loop-${label}-${randomUUID()}`, userId);
  await addMember(server.id, userId, "owner");
  const { machine } = await registerMachine(server.id, userId, `loop-${label}`);
  const mat = await freshComputerKeyMaterial();
  await getDb().insert(computers).values({
    serverId: server.id, name: `loop-${label}`, apiKeyHash: mat.apiKeyHash, apiKeyPrefix: mat.apiKeyPrefix,
    attachedByUserId: userId, machineId: machine.id,
  });
  return { apiKey: mat.apiKey, machineId: machine.id };
}

test("2026-10-20 incident: two daemons sharing one key in a reconnect loop are capped before any credential work", async () => {
  const { apiKey } = await seedLiveComputerKey("pair");
  const argon2Before = spans.filter((span) => span.name === "server.daemon.connect.auth" && (span.endAttrs?.argon2_verify_count as number) > 0).length;
  // Two daemons on one host kick each other off and reconnect at once: 40 attempts back to back.
  const results: ConnectResult[] = [];
  for (let attempt = 0; attempt < 40; attempt += 1) results.push(await attemptConnect(apiKey));
  const opened = results.filter((result) => result.open).length;
  const limited = results.filter((result) => result.status === 429);
  assert.equal(opened, MACHINE_CONNECT_RATE_LIMIT_MAX, "only the window's budget reaches the server");
  assert.equal(limited.length, 40 - MACHINE_CONNECT_RATE_LIMIT_MAX);
  assert.ok(limited.every((result) => result.reason === "connect_rate_limited"));
  const limitedSpans = spans.filter((span) => span.name === "server.daemon.connect.auth" && span.endAttrs?.outcome === "rate_limited");
  assert.ok(limitedSpans.length >= limited.length);
  assert.ok(limitedSpans.every((span) => span.endAttrs?.argon2_verify_count === undefined), "a refused attempt never verifies the key");
  const argon2After = spans.filter((span) => span.name === "server.daemon.connect.auth" && (span.endAttrs?.argon2_verify_count as number) > 0).length;
  assert.ok(argon2After - argon2Before <= MACHINE_CONNECT_RATE_LIMIT_MAX, "argon2 runs at most once per admitted attempt");

  // Another machine's key is unaffected by this key's loop.
  const other = await seedLiveComputerKey("other");
  assert.equal((await attemptConnect(other.apiKey)).open, true);
});

test("429 carries Retry-After; random keys from one address are capped by failed verifications", async () => {
  // Random, invalid keys: each a fresh key budget, so only the failure budget stops them.
  const statuses: number[] = [];
  let retryAfter: string | undefined;
  for (let attempt = 0; attempt < MACHINE_CONNECT_FAILURES_PER_ADDRESS_MAX + 5; attempt += 1) {
    const res = await new Promise<{ status: number; retryAfter?: string }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/daemon/connect`, { headers: { Authorization: `Bearer sk_computer_${randomUUID().replace(/-/g, "")}` } });
      ws.on("unexpected-response", (_req, response) => {
        const value = response.headers["retry-after"];
        response.resume();
        ws.terminate();
        resolve({ status: response.statusCode ?? 0, retryAfter: Array.isArray(value) ? value[0] : value });
      });
      ws.on("open", () => { ws.close(); resolve({ status: 101 }); });
      ws.on("error", () => {});
    });
    statuses.push(res.status);
    if (res.status === 429) retryAfter = res.retryAfter;
  }
  assert.equal(statuses.filter((status) => status === 401).length, MACHINE_CONNECT_FAILURES_PER_ADDRESS_MAX);
  assert.equal(statuses.filter((status) => status === 429).length, 5);
  assert.ok(Number(retryAfter) >= 1, "Retry-After names whole seconds");
});

test("a key that verified before still connects from an address whose failure budget is spent", async () => {
  const { apiKey } = await seedLiveComputerKey("verified");
  assert.equal((await attemptConnect(apiKey)).open, true, "verifies once");
  for (let attempt = 0; attempt < MACHINE_CONNECT_FAILURES_PER_ADDRESS_MAX; attempt += 1) {
    await attemptConnect(`sk_computer_${randomUUID().replace(/-/g, "")}`);
  }
  const random = await attemptConnect(`sk_computer_${randomUUID().replace(/-/g, "")}`);
  assert.equal(random.status, 429, "the address budget is spent for unknown keys");
  assert.equal(random.reason, "auth_failure_rate_limited");
  assert.equal((await attemptConnect(apiKey)).open, true, "the verified key passes it");
  const fresh = await seedLiveComputerKey("never-verified");
  assert.equal((await attemptConnect(fresh.apiKey)).status, 429, "a valid key that never verified from here waits like any other");
});

// #432: the handshake stop for machines refused below the version floor with
// no accepted connection for N days (default 7), behind
// computer_version_stop_refused_v1 (global, default off).
describe("#432 handshake stop of long-refused Computers", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  async function setStopFlag(on: boolean): Promise<void> {
    await getDb().insert(featureFlags)
      .values({ key: COMPUTER_VERSION_STOP_REFUSED_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "t432", defaultEnabled: on })
      .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on, enabled: true, killSwitch: false } });
  }

  afterEach(async () => {
    await getDb().delete(featureFlags).where(eq(featureFlags.key, COMPUTER_VERSION_STOP_REFUSED_FEATURE_FLAG_KEY));
  });

  /** A machine refused below the floor, last heartbeat `lastAcceptedDaysAgo` days ago, created 30 days ago. */
  async function seedRefused(opts: { lastAcceptedDaysAgo: number; legacy?: boolean; daemonVersion?: string | null }) {
    const userId = await seedUser();
    const server = await createRaftServer("Stop Co", `ws-stop-${randomUUID()}`, userId);
    await addMember(server.id, userId, "owner");
    const { machine, apiKey: legacyKey } = await registerMachine(server.id, userId, "stop-m");
    const now = Date.now();
    await getDb().update(machines).set({
      versionRefusedAt: new Date(now - 60_000),
      computerVersion: "1.0.40",
      daemonVersion: opts.daemonVersion === undefined ? "1.0.40" : opts.daemonVersion,
      lastHeartbeat: new Date(now - opts.lastAcceptedDaysAgo * DAY_MS),
      createdAt: new Date(now - 30 * DAY_MS),
    }).where(eq(machines.id, machine.id));
    if (opts.legacy) return { key: legacyKey, machineId: machine.id };
    const mat = await freshComputerKeyMaterial();
    await getDb().insert(computers).values({
      serverId: server.id, name: "stop-box", apiKeyHash: mat.apiKeyHash, apiKeyPrefix: mat.apiKeyPrefix,
      attachedByUserId: userId, machineId: machine.id,
    });
    return { key: mat.apiKey, machineId: machine.id };
  }

  async function counter(name: string, outcome: string, mode: "shadow" | "enforced" = "enforced"): Promise<number> {
    const metric = await register.getSingleMetric(name)?.get();
    return metric?.values.find((value) => value.labels.outcome === outcome && value.labels.mode === mode)?.value ?? 0;
  }

  test("every handshake's auth span says whether the version header came, its value, and the entry it came through", async () => {
    const { key } = await seedRefused({ lastAcceptedDaysAgo: 0 });
    assert.equal((await attemptConnect(key, { host: "api.raft.build" })).open, true);
    let start = lastSpan().startAttrs;
    assert.equal(start["handshake.computer_version_header_present"], false);
    assert.equal(start["handshake.computer_version"], undefined);
    assert.equal(start.request_host_class, "api_raft_build");
    assert.equal(start["handshake.ingress"], "direct");

    assert.equal((await attemptConnect(key, { host: "api.slock.ai", headers: { "Raft-Computer-Version": " 1.54.0 " } })).open, true);
    start = lastSpan().startAttrs;
    assert.equal(start["handshake.computer_version_header_present"], true);
    assert.equal(start["handshake.computer_version"], "1.54.0");
    assert.equal(start.request_host_class, "api_slock_ai");

    // Also on a refusal before any auth work, and capped in length.
    __resetMachineConnectRateLimitForTests();
    await rememberMachineConnectVersionRefusal(extractApiKeyFingerprint(key));
    assert.equal((await attemptConnect(key, { headers: { "Raft-Computer-Version": "9".repeat(200) } })).status, 409);
    start = lastSpan().startAttrs;
    assert.equal(start["handshake.computer_version_header_present"], true);
    assert.equal(String(start["handshake.computer_version"]).length, 64);
  });

  test("flag off (no row): a stopped machine connects as today; only counted and traced as a shadow stop, with its versions", async () => {
    const { key } = await seedRefused({ lastAcceptedDaysAgo: 10 });
    const shadowBefore = await counter("slock_computer_handshake_stops_total", "computer_key", "shadow");
    const enforcedBefore = await counter("slock_computer_handshake_stops_total", "computer_key", "enforced");
    const registeredBefore = registeredPrincipalKinds.length;
    assert.equal((await attemptConnect(key)).open, true);
    assert.equal(registeredPrincipalKinds.length, registeredBefore + 1, "registered (and so parked at ready) as today");
    assert.equal(lastSpan().endAttrs?.outcome, "accepted");
    assert.equal(await counter("slock_computer_handshake_stops_total", "computer_key", "shadow"), shadowBefore + 1);
    assert.equal(await counter("slock_computer_handshake_stops_total", "computer_key", "enforced"), enforcedBefore);
    const event = lastSpan().events.find((e) => e.name === "server.computer.version_refused");
    assert.equal(event?.attrs?.surface, "handshake_stop");
    assert.equal(event?.attrs?.mode, "shadow");
    assert.equal(event?.attrs?.slock_reason, "computer_revoked", "the 401 it would have sent");
    assert.equal(event?.attrs?.computer_version, "1.0.40");
    assert.equal(event?.attrs?.daemon_version, "1.0.40");
  });

  test("flag on, Computer key, no version header → 401 computer_revoked, counted and traced as a stop", async () => {
    const { key, machineId } = await seedRefused({ lastAcceptedDaysAgo: 10 });
    await setStopFlag(true);
    const before = await counter("slock_computer_handshake_stops_total", "computer_key");
    const registeredBefore = registeredPrincipalKinds.length;
    const res = await attemptConnect(key);
    assert.equal(res.status, 401);
    assert.equal(res.reason, "computer_revoked");
    assert.notEqual(res.open, true);
    assert.equal(registeredPrincipalKinds.length, registeredBefore, "nothing registered");
    const end = lastSpan().endAttrs ?? {};
    assert.equal(end.outcome, "refused");
    assert.equal(end.reason, "computer_version_stopped", "never counted as a revoked key");
    assert.equal(end["slock.reason"], "computer_revoked");
    assert.equal(end.handshake_stop, "computer_key");
    assert.equal(end.machine_id, machineId);
    assert.equal(await counter("slock_computer_handshake_stops_total", "computer_key"), before + 1);
    const event = lastSpan().events.find((e) => e.name === "server.computer.version_refused");
    assert.equal(event?.attrs?.surface, "handshake_stop");
    assert.equal(event?.attrs?.mode, "enforced");
    assert.equal(event?.attrs?.computer_version, "1.0.40");
    // Not remembered as a rejection: an upgraded Computer's header can still pass.
    assert.equal((await attemptConnect(key, { headers: { "Raft-Computer-Version": "1.54.0" } })).open, true);
  });

  test("flag on, legacy key of a 1.x daemon → 401 legacy_machine_key_migrated", async () => {
    const { key } = await seedRefused({ lastAcceptedDaysAgo: 10, legacy: true, daemonVersion: "1.0.17" });
    await setStopFlag(true);
    const before = await counter("slock_computer_handshake_stops_total", "legacy_daemon_1x");
    const res = await attemptConnect(key);
    assert.equal(res.status, 401);
    assert.equal(res.reason, "legacy_machine_key_migrated");
    assert.equal(lastSpan().endAttrs?.handshake_stop, "legacy_daemon_1x");
    assert.equal(await counter("slock_computer_handshake_stops_total", "legacy_daemon_1x"), before + 1);
  });

  test("flag on, legacy key of a 0.x or unknown daemon → exempt: connects as today (parked at ready), only counted", async () => {
    for (const [daemonVersion, outcome] of [["0.72.12", "exempt_daemon_0x"], [null, "exempt_daemon_unknown"]] as const) {
      const { key } = await seedRefused({ lastAcceptedDaysAgo: 10, legacy: true, daemonVersion });
      await setStopFlag(true);
      const before = await counter("slock_computer_handshake_stops_total", outcome);
      const res = await attemptConnect(key);
      assert.equal(res.open, true, String(daemonVersion));
      assert.equal(lastSpan().endAttrs?.outcome, "accepted");
      assert.equal(lastSpan().events.find((e) => e.name === "handshake_stop.exempt")?.attrs?.handshake_stop, outcome);
      assert.equal(await counter("slock_computer_handshake_stops_total", outcome), before + 1);
    }
  });

  test("flag on: a version header at or above the floor proceeds (counted as unblocked); below it still 401", async () => {
    const { key } = await seedRefused({ lastAcceptedDaysAgo: 10 });
    await setStopFlag(true);
    const before = await counter("slock_computer_handshake_stop_unblocked_total", "computer_key");
    const ok = await attemptConnect(key, { headers: { "Raft-Computer-Version": "1.54.0" } });
    assert.equal(ok.open, true);
    assert.equal(lastSpan().endAttrs?.outcome, "accepted");
    assert.equal(await counter("slock_computer_handshake_stop_unblocked_total", "computer_key"), before + 1);
    assert.equal((await attemptConnect(key, { headers: { "Raft-Computer-Version": "1.0.53" } })).open, true, "the floor itself passes");
    for (const version of ["1.0.52", "not-a-version"]) {
      __resetMachineConnectRateLimitForTests(); // the key's connect budget, not what is tested here
      const res = await attemptConnect(key, { headers: { "Raft-Computer-Version": version } });
      assert.equal(res.status, 401, version);
      assert.equal(res.reason, "computer_revoked", version);
    }
  });

  test("flag on: refused, but accepted less than N days ago → connects (parked at ready as today)", async () => {
    const { key } = await seedRefused({ lastAcceptedDaysAgo: 2 });
    await setStopFlag(true);
    assert.equal((await attemptConnect(key)).open, true);
    assert.equal(lastSpan().endAttrs?.outcome, "accepted");
  });

  test("flag on: never heartbeat but created less than N days ago → connects", async () => {
    const { key, machineId } = await seedRefused({ lastAcceptedDaysAgo: 10 });
    await getDb().update(machines).set({ lastHeartbeat: null, createdAt: new Date(Date.now() - 2 * DAY_MS) }).where(eq(machines.id, machineId));
    await setStopFlag(true);
    assert.equal((await attemptConnect(key)).open, true);
  });
});

// MUST be the last test: it closes the DB to force the auth lookup to throw,
// exercising the exception branch (500). The `afterAll` hook tolerates the
// already-closed DB.
// Closes the test database: it runs next to last, before the other test that does.
test("a deleted server whose lookup fails: a 500 without Slock-Refusal-Code, and nothing remembered", async () => {
  const apiKey = await deletedServerComputer("del-fail");
  await closeTestDatabase();
  const res = await attemptConnect(apiKey);
  assert.equal(res.status, 500);
  assert.equal(res.refusalCode, undefined);
  assert.equal(await cachedMachineConnectRejection(extractApiKeyFingerprint(apiKey)!), null);
});

test("auth resolution throws → 500; span ended outcome=error reason=exception, no leak", async () => {
  // No lookup reaches a row here (the database is closed), so any key will do.
  const { apiKey } = await generateComputerApiKeyMaterial();
  await closeTestDatabase();
  const res = await attemptConnect(apiKey);
  assert.equal(res.status, 500);
  const span = lastSpan();
  assert.equal(span.ended, true);
  assert.equal(span.endStatus, "error");
  assert.equal(span.endAttrs?.outcome, "error");
  assert.equal(span.endAttrs?.reason, "exception");
  assert.equal(span.endAttrs?.auth_stage, "exception");
  const dump = JSON.stringify(span);
  assert.equal(dump.includes(apiKey), false);
  assert.equal(dump.includes("sk_computer_"), false);
});
