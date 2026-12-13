import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";

import { FAMILY_ID, SERVER_ID, signTicket, startRaftContent, type Published, type RaftContentApp } from "./raftContentHarness";

const HTML = `<!doctype html><html><head><title>t</title><link rel="stylesheet" href="style.css"></head><body><h1>Raft page</h1></body></html>`;
const frameHeaders = { "sec-fetch-dest": "iframe" };

async function setup(t: test.TestContext) {
  const app = await startRaftContent();
  t.after(() => app.close());
  return app;
}

async function openDoor(app: RaftContentApp, published: Published, overrides: Record<string, unknown> = {}) {
  const claims = app.claimsFor(published, { door: true, ...overrides });
  const ticket = signTicket(claims);
  const response = await app.contentFetch(app.doorUrl(published, ticket));
  const body = await response.text();
  return { claims, ticket, response, body };
}

async function openContent(app: RaftContentApp, published: Published, overrides: Record<string, unknown> = {}) {
  const claims = app.claimsFor(published, overrides);
  const ticket = signTicket(claims);
  const response = await app.contentFetch(app.openUrl(published, ticket), { headers: frameHeaders });
  const body = await response.text();
  const base = new RegExp(`${app.originOf(published).replaceAll(".", "\\.")}/__porthole/f/[A-Za-z0-9_-]+/`).exec(body)?.[0] ?? null;
  return { claims, ticket, response, body, base };
}

test("door → open reuses authorize once, caches manifest and R2 in a named cache behind authorize, and logs timings without exposing Server-Timing headers", async (t) => {
  const app = await setup(t);
  const published = await app.publish({ "index.html": HTML, "style.css": "h1{color:red}" });

  const parseTimingLogs = () =>
    app.logs
      .filter((line) => line.includes("raft-content.timing"))
      .map((line) => JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>);

  // First open: door asks Raft live for authorize and manifest, never reads R2.
  const door1 = await openDoor(app, published);
  assert.equal(door1.response.status, 200, door1.body.slice(0, 200));
  assert.equal(door1.response.headers.get("server-timing"), null, "never expose Server-Timing header to sandboxed pages");
  assert.equal(app.raft.authorizeCalls.length, 1);
  assert.equal(app.raft.manifestCalls.length, 1);
  assert.equal(app.r2.requests.length, 0);

  // Immediately following /_raft/open consumes door1's single-use authorize handoff and isolate manifest; reads R2 once.
  const open1 = await openContent(app, published);
  assert.equal(open1.response.status, 200, open1.body.slice(0, 200));
  assert.ok(open1.body.includes("Raft page"));
  assert.equal(open1.response.headers.get("cache-control"), "no-store", "never external public cache");
  assert.equal(open1.response.headers.get("server-timing"), null, "never expose Server-Timing header to sandboxed pages");
  assert.equal(app.raft.authorizeCalls.length, 1, "door handoff saved duplicate Raft authorize call");
  assert.equal(app.raft.manifestCalls.length, 1, "manifest reused from isolate cache");
  assert.equal(app.r2.requests.length, 1, "entry read from R2 on first open");

  // Second open of the same Artifact: door2 ALWAYS asks Raft authorize live, open2 consumes door2's handoff AND hits named edge R2 cache.
  const door2 = await openDoor(app, published);
  assert.equal(door2.response.status, 200);
  assert.equal(door2.response.headers.get("server-timing"), null);
  assert.equal(app.raft.authorizeCalls.length, 2, "every new door asks Raft live");

  const open2 = await openContent(app, published);
  assert.equal(open2.response.status, 200);
  assert.ok(open2.body.includes("Raft page"));
  assert.equal(open2.response.headers.get("cache-control"), "no-store");
  assert.equal(open2.response.headers.get("server-timing"), null);
  assert.equal(app.raft.authorizeCalls.length, 2, "open2 consumed door2's handoff");
  assert.equal(app.raft.manifestCalls.length, 1, "manifest still cached");
  assert.equal(app.r2.requests.length, 1, "entry served from named internal edge cache, zero second R2 read");

  // Timing logs record each stage and source without IDs, subjects, tickets, or nonces.
  const timingEntries = parseTimingLogs();
  assert.equal(timingEntries.length, 4);
  assert.deepEqual(
    timingEntries.map((e) => ({ route: e.route, authSrc: e.authSrc, manifestSrc: e.manifestSrc, r2Src: e.r2Src })),
    [
      { route: "door", authSrc: "live", manifestSrc: "raft", r2Src: undefined },
      { route: "open", authSrc: "door-handoff", manifestSrc: "isolate", r2Src: "r2" },
      { route: "door", authSrc: "live", manifestSrc: "isolate", r2Src: undefined },
      { route: "open", authSrc: "door-handoff", manifestSrc: "isolate", r2Src: "edge" },
    ],
  );
  const rawTimingLogs = app.logs.filter((line) => line.includes("raft-content.timing"));
  for (const line of rawTimingLogs) {
    assert.ok(!line.includes(published.artifact), "no artifact id in timing log");
    assert.ok(!line.includes(published.version), "no version id in timing log");
    assert.ok(!line.includes(door1.claims.subject), "no subject in timing log");
    assert.ok(!line.includes(door1.claims.nonce), "no nonce in timing log");
    assert.ok(!line.includes(open1.ticket), "no ticket in timing log");
  }
});

test("door handoff is strictly single-use, scoped to (artifact, version, viewer, subject), and invalidated by a denied door", async (t) => {
  const app = await setup(t);
  const v1 = await app.publish({ "index.html": HTML, "style.css": "h1{color:red}" });
  const v2 = await app.publish({ "index.html": "<h1>v2</h1>" }, { artifact: v1.artifact });

  // Door for v1 does NOT grant a handoff to v2 or another user.
  assert.equal((await openDoor(app, v1)).response.status, 200);
  assert.equal(app.raft.authorizeCalls.length, 1);

  const otherUser = "33333333-3333-4333-8333-333333333333";
  const otherOpen = await openContent(app, v1, {
    viewer: `user:${otherUser}`,
    subject: `v1:${SERVER_ID}:${otherUser}:${FAMILY_ID}`,
  });
  assert.equal(otherOpen.response.status, 200);
  assert.equal(app.raft.authorizeCalls.length, 2, "different user asked Raft live");

  const v2Open = await openContent(app, v2);
  assert.equal(v2Open.response.status, 200);
  assert.equal(app.raft.authorizeCalls.length, 3, "different version asked Raft live");

  // Original reader consumes v1's single-use credit once...
  assert.equal((await openContent(app, v1)).response.status, 200);
  assert.equal(app.raft.authorizeCalls.length, 3, "v1 handoff consumed once");

  // ...then access is revoked: a second open without a new door asks Raft live and is refused 403 immediately (no Server-Timing).
  app.raft.authorize = { status: 200, body: { allow: false, code: "revoked" } };
  const secondOpen = await openContent(app, v1);
  assert.equal(secondOpen.response.status, 403);
  assert.ok(!secondOpen.body.includes("Raft page"), "cached bytes stay behind authorize");
  assert.equal(secondOpen.response.headers.get("server-timing"), null, "no Server-Timing on 403");
  assert.equal(app.raft.authorizeCalls.length, 4, "no credit left; Raft asked live");

  // Re-allow, open a door (creates credit), then deny on a fresh door: the denied door deletes the prior credit!
  app.raft.authorize = { status: 200, body: { allow: true } };
  assert.equal((await openDoor(app, v1)).response.status, 200);
  assert.equal(app.raft.authorizeCalls.length, 5);

  app.raft.authorize = { status: 200, body: { allow: false, code: "revoked" } };
  const deniedDoor = await openDoor(app, v1);
  assert.equal(deniedDoor.response.status, 403);
  assert.equal(deniedDoor.response.headers.get("server-timing"), null, "no Server-Timing on denied door");
  assert.equal(app.raft.authorizeCalls.length, 6);

  const openAfterDeniedDoor = await openContent(app, v1);
  assert.equal(openAfterDeniedDoor.response.status, 403, "denied door cleared the prior handoff credit");
  assert.ok(!openAfterDeniedDoor.body.includes("Raft page"));
  assert.equal(app.raft.authorizeCalls.length, 7);

  // Refused (401) ticket never emits Server-Timing.
  const bad = await app.contentFetch(app.openUrl(v1, "not-a-ticket"), { headers: frameHeaders });
  await bad.arrayBuffer();
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get("server-timing"), null);
});

test("internal edge cache stays strictly behind authorize and publish checks never populate it", async (t) => {
  const app = await setup(t);
  const published = await app.publish({ "index.html": HTML, "style.css": "h1{color:red}" });

  // Publish check opens and reads R2, but does NOT populate the edge cache.
  const checkClaims = app.claimsFor(published, {
    viewer: "system:check",
    subject: `v1:check:${published.artifact}:${published.version}`,
  });
  const checkRes = await app.contentFetch(app.openUrl(published, signTicket(checkClaims)), { headers: frameHeaders });
  assert.equal(checkRes.status, 200);
  await checkRes.arrayBuffer();
  assert.equal(app.r2.requests.length, 1);

  // First real reader open still reads R2 once (check didn't populate edge cache), then caches it for the next reader.
  const reader1 = await openContent(app, published);
  assert.equal(reader1.response.status, 200);
  assert.equal(app.r2.requests.length, 2, "check did not populate edge cache");
  const reader2 = await openContent(app, published);
  assert.equal(reader2.response.status, 200);
  assert.equal(app.r2.requests.length, 2, "reader1 populated edge cache for reader2");

  // Revocation blocks access even with warm manifest and R2 edge cache.
  app.raft.authorize = { status: 200, body: { allow: false, code: "deleted" } };
  const blocked = await openContent(app, published);
  assert.equal(blocked.response.status, 403);
  assert.ok(!blocked.body.includes("Raft page"));
});

test("concurrent door + open coalesce in-flight authorize without caching results (P125 parallel-mount)", async (t) => {
  const app = await setup(t);
  const published = await app.publish({ "index.html": HTML, "style.css": "h1{color:red}" });

  // Hold the first Raft /authorize call until both door and open are concurrently in-flight.
  let releaseAuth!: () => void;
  let authStarted!: () => void;
  let startedPromise = new Promise<void>((resolve) => {
    authStarted = resolve;
  });
  let releasePromise = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  app.raft.onAuthorize = async () => {
    authStarted();
    await releasePromise;
  };

  // Start door and open in parallel for the same (artifact, version, viewer, subject).
  const doorPromise = openDoor(app, published);
  await startedPromise;
  const openPromise = openContent(app, published);
  // Give the Worker a brief turn to reach raftAuthorize and join the in-flight promise.
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(app.raft.authorizeCalls.length, 1, "concurrent door + open share one in-flight authorize call");

  // Release allow verdict: both succeed, and no leftover door-handoff credit remains.
  releaseAuth();
  const [door1, open1] = await Promise.all([doorPromise, openPromise]);
  assert.equal(door1.response.status, 200);
  assert.equal(open1.response.status, 200);
  assert.ok(open1.body.includes("Raft page"));
  assert.equal(app.raft.authorizeCalls.length, 1);

  // Immediately after completion, nothing is cached: a subsequent open without a door asks Raft live.
  app.raft.onAuthorize = undefined;
  const afterComplete = await openContent(app, published);
  assert.equal(afterComplete.response.status, 200);
  assert.equal(app.raft.authorizeCalls.length, 2, "in-flight coalescing never caches completed verdicts or leaves unused handoff credit");

  // Deny verdict under concurrent door + open: BOTH receive 403 and open never leaks content.
  app.raft.authorize = { status: 200, body: { allow: false, code: "revoked" } };
  startedPromise = new Promise<void>((resolve) => {
    authStarted = resolve;
  });
  releasePromise = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  app.raft.onAuthorize = async () => {
    authStarted();
    await releasePromise;
  };
  const deniedDoorPromise = openDoor(app, published);
  await startedPromise;
  const deniedOpenPromise = openContent(app, published);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(app.raft.authorizeCalls.length, 3, "concurrent denied door + open still coalesce into one upstream call");
  releaseAuth();
  const [deniedDoor, deniedOpen] = await Promise.all([deniedDoorPromise, deniedOpenPromise]);
  assert.equal(deniedDoor.response.status, 403);
  assert.equal(deniedOpen.response.status, 403);
  assert.ok(!deniedOpen.body.includes("Raft page"), "denied open never serves cached bytes");
  assert.equal(app.raft.authorizeCalls.length, 3);
});

test("workerd: aborting the initiating door request never hangs a waiting open request on the same key", async (t) => {
  const app = await setup(t);
  const published = await app.publish({ "index.html": HTML, "style.css": "h1{color:red}" });

  let releaseAuth!: () => void;
  let authStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    authStarted = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  app.raft.onAuthorize = async () => {
    authStarted();
    await releasePromise;
  };

  // Send the door request over a real TCP connection to Miniflare's workerd HTTP server so we can
  // abort the client socket mid-flight while authorize is pending.
  const doorClaims = app.claimsFor(published, { door: true });
  const doorUrl = new URL(app.doorUrl(published, signTicket(doorClaims)));
  const workerBase = new URL(app.workerUrl);
  const doorReq = httpRequest({
    hostname: workerBase.hostname,
    port: workerBase.port,
    method: "GET",
    path: `${doorUrl.pathname}${doorUrl.search}`,
    headers: { host: doorUrl.host },
  });
  doorReq.on("error", () => {
    // Expected once we destroy the socket.
  });
  doorReq.end();

  // Wait for door to enter authorize, then join with /_raft/open on the same key.
  await startedPromise;
  const openPromise = openContent(app, published);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(app.raft.authorizeCalls.length, 1, "open joined the door's in-flight authorize");

  // Abort the initiating door request mid-flight, let workerd observe the disconnect, then release Raft.
  doorReq.destroy();
  await new Promise((r) => setTimeout(r, 60));
  releaseAuth();

  // Open must resolve with the real verdict well within timeout (either via waitUntil-kept promise or fallback).
  const openResult = await Promise.race([
    openPromise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("waiting open request hung after initiator abort")), 4_000)),
  ]);
  assert.equal(openResult.response.status, 200);
  assert.ok(openResult.body.includes("Raft page"));
});

test("workerd: a waiting open falls back to its own live authorize if the shared in-flight promise stalls", async (t) => {
  const app = await setup(t);
  const published = await app.publish({ "index.html": HTML, "style.css": "h1{color:red}" });

  let firstStarted!: () => void;
  let releaseFirst!: () => void;
  const firstStartedPromise = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const firstReleasePromise = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let callIndex = 0;
  app.raft.onAuthorize = async () => {
    callIndex += 1;
    if (callIndex === 1) {
      firstStarted();
      // Hold the first call longer than IN_FLIGHT_WAIT_TIMEOUT_MS (1500 ms).
      await firstReleasePromise;
    }
  };

  const doorPromise = openDoor(app, published);
  await firstStartedPromise;
  const openStartedAt = Date.now();
  const openPromise = openContent(app, published);

  // Open should fall back around IN_FLIGHT_WAIT_TIMEOUT_MS (1.5s) and succeed well before RAFT_TIMEOUT_MS (5s).
  const openResult = await Promise.race([
    openPromise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("waiting open did not fall back within 3.5s")), 3_500)),
  ]);
  const elapsed = Date.now() - openStartedAt;
  assert.equal(openResult.response.status, 200);
  assert.ok(openResult.body.includes("Raft page"));
  assert.equal(app.raft.authorizeCalls.length, 2, "waiter fell back to its own live authorize after short timeout");
  assert.ok(elapsed < 3_500, `fallback took ${elapsed}ms, expected < 3500ms`);

  releaseFirst();
  const doorResult = await doorPromise;
  assert.equal(doorResult.response.status, 200);
});

test("concurrent requests coalesce in-flight manifestOf calls on a cold isolate", async (t) => {
  const app = await setup(t);
  const published = await app.publish({ "index.html": HTML, "style.css": "h1{color:red}" });

  let manifestStarted!: () => void;
  let releaseManifest!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    manifestStarted = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    releaseManifest = resolve;
  });
  app.raft.onManifest = async () => {
    manifestStarted();
    await releasePromise;
  };

  // Start door first so it reaches manifestOf, then launch two concurrent opens for different users
  // (so they do not coalesce on authorize and both enter manifestOf while the first call is pending).
  const doorPromise = openDoor(app, published);
  await startedPromise;
  const user2 = "44444444-4444-4444-8444-444444444444";
  const open1Promise = openContent(app, published);
  const open2Promise = openContent(app, published, {
    viewer: `user:${user2}`,
    subject: `v1:${SERVER_ID}:${user2}:${FAMILY_ID}`,
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(app.raft.manifestCalls.length, 1, "all concurrent cold-isolate callers share one upstream manifest fetch");

  releaseManifest();
  const [door, open1, open2] = await Promise.all([doorPromise, open1Promise, open2Promise]);
  assert.equal(door.response.status, 200);
  assert.equal(open1.response.status, 200);
  assert.equal(open2.response.status, 200);
  assert.ok(open1.body.includes("Raft page"));
  assert.ok(open2.body.includes("Raft page"));
  assert.equal(app.raft.manifestCalls.length, 1);

  // Subsequent open hits the isolate manifest cache with zero additional upstream fetches.
  app.raft.onManifest = undefined;
  const open3 = await openContent(app, published);
  assert.equal(open3.response.status, 200);
  assert.equal(app.raft.manifestCalls.length, 1);
});

test("workerd: aborting the initiating door request during manifestOf never hangs a waiting open request", async (t) => {
  const app = await setup(t);
  const published = await app.publish({ "index.html": HTML, "style.css": "h1{color:red}" });

  let manifestStarted!: () => void;
  let releaseManifest!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    manifestStarted = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    releaseManifest = resolve;
  });
  app.raft.onManifest = async () => {
    manifestStarted();
    await releasePromise;
  };

  const doorClaims = app.claimsFor(published, { door: true });
  const doorUrl = new URL(app.doorUrl(published, signTicket(doorClaims)));
  const workerBase = new URL(app.workerUrl);
  const doorReq = httpRequest({
    hostname: workerBase.hostname,
    port: workerBase.port,
    method: "GET",
    path: `${doorUrl.pathname}${doorUrl.search}`,
    headers: { host: doorUrl.host },
  });
  doorReq.on("error", () => {});
  doorReq.end();

  await startedPromise;
  const openPromise = openContent(app, published);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(app.raft.manifestCalls.length, 1, "open joined the door's in-flight manifest fetch");

  doorReq.destroy();
  await new Promise((r) => setTimeout(r, 60));
  releaseManifest();

  const openResult = await Promise.race([
    openPromise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("waiting open hung after manifest initiator abort")), 4_000)),
  ]);
  assert.equal(openResult.response.status, 200);
  assert.ok(openResult.body.includes("Raft page"));
});

test("manifestOf failure clears in-flight state so subsequent requests recover cleanly", async (t) => {
  const app = await setup(t);
  const published = await app.publish({ "index.html": HTML, "style.css": "h1{color:red}" });

  app.raft.manifestStatus = 500;
  let manifestStarted!: () => void;
  let releaseManifest!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    manifestStarted = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    releaseManifest = resolve;
  });
  let calls = 0;
  app.raft.onManifest = async () => {
    calls += 1;
    if (calls === 1) {
      manifestStarted();
      await releasePromise;
    }
  };

  const first = openDoor(app, published);
  await startedPromise;
  const second = openContent(app, published);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(app.raft.manifestCalls.length, 1);

  releaseManifest();
  const [firstRes, secondRes] = await Promise.all([first, second]);
  assert.notEqual(firstRes.response.status, 200);
  assert.notEqual(secondRes.response.status, 200);

  // Once Raft recovers, no stale rejected promise remains in IN_FLIGHT_MANIFEST.
  app.raft.manifestStatus = 0;
  app.raft.onManifest = undefined;
  const recovered = await openContent(app, published);
  assert.equal(recovered.response.status, 200);
  assert.ok(recovered.body.includes("Raft page"));
});
