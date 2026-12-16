// computer_connect_progress (Nova, 2026-11-28, #raft-botiverse-user-analytics:#38):
// one row per stage of a `computer_attach` device-login grant (requested →
// request_viewed → sign_in_completed | denied → attached), each at most once
// per grant, through the product-analytics gate like every server event.
// `request_viewed` (Nova, 2026-12-08): describe showed the request to a
// signed-in person.
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import argon2 from "argon2";
import { eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { servers, userAnalyticsIds, users } from "../db/schema";
import { openTestApp } from "../test/integration/app";
import { signInForTest } from "../test/integration/credentials";
import { createServer } from "../services/serverService";
import { PRODUCT_EVENT_SINK_APP_KEY } from "../services/productEventIngest";
import type { ProductEventRow, ProductEventSink } from "../services/productEventScopeDbWriter";
import { computerConnectElapsedBucket, computerConnectVia } from "../services/computerConnectProgressEvents";
import { __setGrantlessDeviceLoginRefusedForTests } from "../services/deviceLoginGrantRequired";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const EVENT = "computer_connect_progress";
const PEPPER = "device-code-test-pepper-0123456789abcdef";
const ATTACH = { kind: "computer_attach", machineName: "Maria's laptop", hostname: "maria-mbp", os: "macOS" };

type TestApp = Awaited<ReturnType<typeof openTestApp>>;

async function withApp<T>(fn: (app: TestApp) => Promise<T>): Promise<T> {
  const oldGate = process.env.SLOCK_DEVICE_LOGIN_ENABLED;
  const oldPepper = process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER;
  delete process.env.SLOCK_DEVICE_LOGIN_ENABLED;
  process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER = PEPPER;
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    return await fn(app);
  } finally {
    await app.close();
    if (oldGate === undefined) delete process.env.SLOCK_DEVICE_LOGIN_ENABLED;
    else process.env.SLOCK_DEVICE_LOGIN_ENABLED = oldGate;
    if (oldPepper === undefined) delete process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER;
    else process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER = oldPepper;
  }
}

type Row = { stage: unknown; via: unknown; since: unknown; server: string | null; who: string | null; keys: string[] };

/** The event's rows, in order (routes record without awaiting, so `next` waits for them to land). */
function capture(app: TestApp) {
  const all: ProductEventRow[] = [];
  const sink: ProductEventSink = { enqueue: (batch) => { all.push(...batch); }, flush: async () => {} };
  app.app.set(PRODUCT_EVENT_SINK_APP_KEY, sink);
  const rows = (): Row[] => all.filter((row) => row.event === EVENT).map((row) => ({
    stage: row.properties.stage,
    via: row.properties.via,
    since: row.properties.since_requested,
    server: row.server_id,
    who: row.analytics_id,
    keys: Object.keys(row.properties).sort(),
  }));
  let seen = 0;
  return {
    all,
    /** The rows recorded since the last call: exactly `count` of them. */
    async next(count: number, label: string): Promise<Row[]> {
      const until = Date.now() + 2000;
      while (rows().length < seen + count && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 150));
      const fresh = rows().slice(seen);
      assert.equal(fresh.length, count, `${label}: ${JSON.stringify(fresh)}`);
      seen += count;
      return fresh;
    },
  };
}

async function seedUser(options: { shares?: boolean } = {}): Promise<{ id: string; bearer: string; analyticsId: string }> {
  const suffix = randomUUID();
  const [u] = await getDb().insert(users).values({
    email: `connect-${suffix}@slock.test`,
    name: `connect-${suffix}`,
    displayName: "Connect Tester",
    passwordHash: await argon2.hash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
    ...(options.shares === false ? { shareUsageData: false } : {}),
  }).returning();
  await getDb().insert(userAnalyticsIds).values({ userId: u!.id, analyticsId: randomUUID() }).onConflictDoNothing();
  const [mapping] = await getDb().select({ id: userAnalyticsIds.analyticsId }).from(userAnalyticsIds).where(eq(userAnalyticsIds.userId, u!.id));
  const web = await signInForTest(u!.id);
  return { id: u!.id, bearer: web.token, analyticsId: mapping!.id };
}

async function post(app: TestApp, path: string, body: unknown, token?: string) {
  const res = await fetch(`${app.baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> };
}

/** A device login started by `clientName`: with the attach grant, or with no grant (`null`, a device session). */
async function startGrant(app: TestApp, clientName: string, grant: unknown = ATTACH) {
  const res = await post(app, "/api/auth/device/authorize", { clientName, ...(grant === null ? {} : { grant }) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body as { deviceCode: string; userCode: string };
}

async function ticketFor(app: TestApp, bearer: string, userCode: string): Promise<string> {
  const described = await post(app, "/api/auth/device/describe", { userCode }, bearer);
  assert.equal(described.status, 200, JSON.stringify(described.body));
  return described.body.approvalTicket as string;
}

async function resolve(app: TestApp, bearer: string, userCode: string, approve: boolean, pick: { serverId?: string } = {}, ticket?: string) {
  const approvalTicket = ticket ?? await ticketFor(app, bearer, userCode);
  return post(app, "/api/auth/device/approve", { userCode, approvalTicket, ...(approve ? {} : { approve: false }), ...pick }, bearer);
}

test("computer_connect_progress: the CLI's grant records requested, request_viewed, sign_in_completed and attached once each; a second describe, a reused code or token records nothing more", async () => {
  await withApp(async (app) => {
    const events = capture(app);
    const person = await seedUser();
    const server = await createServer("Alpha Co", `alpha-${randomUUID()}`, person.id);

    const login = await startGrant(app, "raft-computer");
    const [requested] = await events.next(1, "authorize");
    // Nobody has signed in yet: a count, no person, no server.
    assert.deepEqual(requested, { stage: "requested", via: "cli", since: undefined, server: null, who: null, keys: ["stage", "via"] });

    const ticket = await ticketFor(app, person.bearer, login.userCode);
    const [viewed] = await events.next(1, "describe");
    // The person who was shown the request; no server is picked yet.
    assert.deepEqual(viewed, { stage: "request_viewed", via: "cli", since: "under_30s", server: null, who: person.analyticsId, keys: ["since_requested", "stage", "via"] });
    // A reload, a retyped code or a second tab describes again: still one row per grant.
    await ticketFor(app, person.bearer, login.userCode);
    const other = await seedUser();
    await ticketFor(app, other.bearer, login.userCode);
    await events.next(0, "a second describe");
    assert.equal((await resolve(app, person.bearer, login.userCode, true, { serverId: server.id }, ticket)).status, 200);
    const [signedIn] = await events.next(1, "approve");
    assert.deepEqual(signedIn, { stage: "sign_in_completed", via: "cli", since: "under_30s", server: server.id, who: person.analyticsId, keys: ["since_requested", "stage", "via"] });
    // Approving the same code again is refused, and is not another sign-in.
    assert.equal((await resolve(app, person.bearer, login.userCode, true, { serverId: server.id }, ticket)).status, 409);

    const token = await post(app, "/api/auth/device/token", { deviceCode: login.deviceCode });
    assert.equal(token.status, 200, JSON.stringify(token.body));
    const attachToken = token.body.attachToken as string;
    const attached = await post(app, "/api/computer/attach", {}, attachToken);
    assert.equal(attached.status, 201, JSON.stringify(attached.body));
    const [attachedRow] = await events.next(1, "attach");
    assert.deepEqual(attachedRow, { stage: "attached", via: "cli", since: "under_30s", server: server.id, who: person.analyticsId, keys: ["since_requested", "stage", "via"] });

    // The token is single use: a second attach is refused and records nothing.
    assert.equal((await post(app, "/api/computer/attach", {}, attachToken)).status, 410);
    await events.next(0, "a refused reuse");

    // Nothing on any row names the machine, the person, the code or the token.
    const serialized = JSON.stringify(events.all);
    for (const secret of ["Maria", "maria-mbp", person.id, login.userCode, login.deviceCode, attachToken, attached.body.serverMachineId]) {
      assert.equal(serialized.includes(secret), false, `no row carries ${secret}`);
    }
  });
});

test("computer_connect_progress: Raft Desktop is via desktop; a denial records denied with the person and no server", async () => {
  await withApp(async (app) => {
    const events = capture(app);
    const person = await seedUser();
    await createServer("Alpha Co", `alpha-${randomUUID()}`, person.id);

    const login = await startGrant(app, "Raft Desktop");
    assert.equal((await events.next(1, "authorize"))[0]!.via, "desktop");
    assert.equal((await resolve(app, person.bearer, login.userCode, false)).status, 200);
    const [viewed, denied] = await events.next(2, "describe, deny");
    assert.deepEqual(viewed, { stage: "request_viewed", via: "desktop", since: "under_30s", server: null, who: person.analyticsId, keys: ["since_requested", "stage", "via"] });
    assert.deepEqual(denied, { stage: "denied", via: "desktop", since: "under_30s", server: null, who: person.analyticsId, keys: ["since_requested", "stage", "via"] });

    // Any other client name is `unknown`.
    await startGrant(app, "something else");
    assert.equal((await events.next(1, "authorize"))[0]!.via, "unknown");
  });
});

test("computer_connect_progress: a loopback request (the browser opened for the person) is requested too", async () => {
  await withApp(async (app) => {
    const events = capture(app);
    const verifier = randomBytes(32).toString("base64url");
    const res = await post(app, "/api/auth/device/authorize", {
      clientName: "raft-computer",
      grant: ATTACH,
      loopback: { returnUri: "http://127.0.0.1:53682/callback?state=st_0123456789abcdefghij", codeChallenge: createHash("sha256").update(verifier).digest("base64url"), codeChallengeMethod: "S256" },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(await events.next(1, "loopback authorize"), [{ stage: "requested", via: "cli", since: undefined, server: null, who: null, keys: ["stage", "via"] }]);
  });
});

test("computer_connect_progress: only computer_attach grants; a plain device login or a computer_migrate grant records nothing", async () => {
  await withApp(async (app) => {
    const events = capture(app);
    const migrate = await startGrant(app, "raft-computer", { kind: "computer_migrate", machineName: "Maria's laptop", hostname: "maria-mbp", os: "macOS" });
    await events.next(0, "a computer_migrate request");
    const person = await seedUser();
    await ticketFor(app, person.bearer, migrate.userCode);
    await events.next(0, "a computer_migrate request described");
    // The legacy grantless login, as the rollout switch can turn it back on.
    __setGrantlessDeviceLoginRefusedForTests(false);
    try {
      const login = await startGrant(app, "raft-computer", null);
      const approved = await resolve(app, person.bearer, login.userCode, true);
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.equal((await post(app, "/api/auth/device/token", { deviceCode: login.deviceCode })).status, 200);
    } finally {
      __setGrantlessDeviceLoginRefusedForTests(null);
    }
    await events.next(0, "a device session login");
  });
});

test("computer_connect_progress: the gate applies: no analytics id for a person who does not share, nothing for a workspace with product analytics off", async () => {
  await withApp(async (app) => {
    const events = capture(app);
    const private_ = await seedUser({ shares: false });
    const server = await createServer("Alpha Co", `alpha-${randomUUID()}`, private_.id);
    const login = await startGrant(app, "raft-computer");
    await events.next(1, "authorize");
    assert.equal((await resolve(app, private_.bearer, login.userCode, true, { serverId: server.id })).status, 200);
    const [viewedPrivately, signedIn] = await events.next(2, "describe, approve");
    assert.equal(viewedPrivately!.stage, "request_viewed");
    assert.equal(viewedPrivately!.who, null, "a count, no person");
    assert.equal(signedIn!.who, null, "counted toward the workspace only");
    assert.equal(signedIn!.server, server.id);

    const person = await seedUser();
    const off = await createServer("Off Co", `off-${randomUUID()}`, person.id);
    await getDb().update(servers).set({ productAnalyticsEnabled: false }).where(eq(servers.id, off.id));
    const second = await startGrant(app, "raft-computer");
    await events.next(1, "authorize");
    assert.equal((await resolve(app, person.bearer, second.userCode, true, { serverId: off.id })).status, 200);
    // request_viewed comes before any server is picked, so only the person's choice applies (as for requested).
    const [viewedBeforePick] = await events.next(1, "describe");
    assert.deepEqual([viewedBeforePick!.stage, viewedBeforePick!.server, viewedBeforePick!.who], ["request_viewed", null, person.analyticsId]);
    const token = await post(app, "/api/auth/device/token", { deviceCode: second.deviceCode });
    assert.equal((await post(app, "/api/computer/attach", {}, token.body.attachToken as string)).status, 201);
    await events.next(0, "a workspace with product analytics off");
  });
});

test("computer_connect_progress: via and since_requested buckets", () => {
  assert.equal(computerConnectVia("raft-computer"), "cli");
  assert.equal(computerConnectVia("Raft Desktop"), "desktop");
  assert.equal(computerConnectVia(null), "unknown");
  assert.equal(computerConnectVia("raft-computer 1.2"), "unknown");
  const cases: Array<[number, string]> = [
    [0, "under_30s"], [29_999, "under_30s"], [30_000, "30s_2m"], [119_999, "30s_2m"], [120_000, "2m_5m"],
    [299_999, "2m_5m"], [300_000, "5m_10m"], [599_999, "5m_10m"], [600_000, "over_10m"], [3_600_000, "over_10m"],
  ];
  for (const [ms, bucket] of cases) assert.equal(computerConnectElapsedBucket(ms), bucket, String(ms));
});
