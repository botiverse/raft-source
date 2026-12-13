import assert from "node:assert/strict";
import test from "node:test";

import { signTicket, startRaftContent } from "./raftContentHarness";

/**
 * The authorize bound end to end for a session opened via `door → open` handoff (Tenny's review):
 * Porthole keeps a session's authorize answer for AUTHORIZE_TTL_SECONDS (30 s) from when it got it,
 * and `openTicket` may reuse `openDoor`'s live answer up to DOOR_HANDOFF_TTL_SECONDS (10 s) later.
 * Stacked, a session opened 6 s after its door would keep the answer 36 s; `sweepReaderAuthorizedBounds`
 * drops Porthole's copy of the subject at `doorAskedAt + 30 s`, so revocation reaches the session
 * within 30 s of Raft's decision.
 *
 * Waits ~31 s in real time (workerd has no fake clock): a file of its own, as
 * raft-content-embed-bound.test.ts.
 */

const HTML = `<!doctype html><html><head><title>t</title><link rel="stylesheet" href="style.css"></head><body><h1>Raft page</h1></body></html>`;
const frameHeaders = { "sec-fetch-dest": "iframe" };
const sleepUntil = (at: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, at - Date.now())));

test("a session opened from a late door handoff is refused within 30 s of the door's authorize: caches never stack", async (t) => {
  const app = await startRaftContent();
  t.after(() => app.close());
  const published = await app.publish({ "index.html": HTML, "style.css": "h1{color:red}" });

  // t0: door asks Raft live and gets allow.
  const t0 = Date.now();
  const door = await app.contentFetch(app.doorUrl(published, signTicket(app.claimsFor(published, { door: true }))));
  assert.equal(door.status, 200, await door.text());
  assert.equal(app.raft.authorizeCalls.length, 1);

  // Raft immediately revokes access.
  app.raft.authorize = { status: 200, body: { allow: false, code: "revoked" } };

  // t0 + 6 s (inside DOOR_HANDOFF_TTL_SECONDS = 10 s): /_raft/open consumes the door handoff without asking Raft.
  await sleepUntil(t0 + 6_000);
  const opened = await app.contentFetch(app.openUrl(published, signTicket(app.claimsFor(published))), { headers: frameHeaders });
  const body = await opened.text();
  assert.equal(opened.status, 200, body.slice(0, 200));
  assert.equal(app.raft.authorizeCalls.length, 1, "handoff answered");
  const base = new RegExp(`${app.originOf(published).replaceAll(".", "\\.")}/__porthole/f/[A-Za-z0-9_-]+/`).exec(body)?.[0];
  assert.ok(base, "sealed files base");
  assert.equal((await app.contentFetch(`${base}style.css`)).status, 200, "inside the 30 s bound");

  // Past t0 + 30 s (the door's authorize bound), even though Porthole's session copy is only ~24.5 s old: refused!
  await sleepUntil(t0 + 30_500);
  const refused = await app.contentFetch(`${base}style.css`);
  assert.equal(refused.status, 403, "refused at t0 + 30 s, not stacked to t0 + 36 s");
  assert.ok((await refused.text()).includes("revoked"));
  assert.ok(Date.now() - t0 < 32_000);
  assert.equal(app.raft.authorizeCalls.length, 2, "Raft asked again once at the bound");
});
