import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../db";
import { oauthClientInstalls, serverMembers } from "../db/schema";
import type { servers, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { seedBoundGuest } from "../test/guestFixture";
import { createOAuthClient } from "../services/oauthService";

// A person's phone-and-tablet list of places on each server (#proj-mobile:#329;
// services/railPlacesService.ts), beside the desktop list on GET/PATCH
// /api/servers/:id/sidebar-order: `mobilePlaces` / `mobilePlacesVersion`, read always complete
// (stored order, then the mobile built-ins it lacks, then the usable Apps by name), its own
// version, 409 and `mobile_places:updated` push, Search a place on it, never copied from or
// written with the desktop list.
const test = createApiTest();
type Human = typeof users.$inferSelect;
type Server = typeof servers.$inferSelect;
type Place = { kind: "built_in"; key: string } | { kind: "app"; key: string; app: { clientId: string; name: string; iconUrl: string | null; homepageUrl: string } };
type Body = {
  places: Place[]; placesVersion: number; desktopPlaces: Place[];
  mobilePlaces: Place[]; mobilePlacesVersion: number; placeableApps: Array<{ clientId: string }>;
  code?: string; error?: string;
};
type EmittedEvent = { room: string; event: string; payload: unknown };

const MOBILE_DEFAULT = ["chat", "activity", "tasks", "search", "artifacts", "members", "computers", "apps"];

function installFakeIo(app: { set: (key: string, value: unknown) => void }): EmittedEvent[] {
  const events: EmittedEvent[] = [];
  app.set("io", { to: (room: string) => ({ emit: (event: string, payload: unknown) => events.push({ room, event, payload }) }) });
  return events;
}

function client(baseUrl: string, human: Human, server: Server) {
  const url = `${baseUrl}/api/servers/${server.id}/sidebar-order`;
  const headers = async () => ({ "Content-Type": "application/json", Authorization: `Bearer ${await tokenForHuman(human.email)}`, "X-Server-Id": server.id });
  return {
    async get(): Promise<Body> {
      const res = await fetch(url, { headers: await headers() });
      assert.equal(res.status, 200, await res.clone().text());
      return res.json() as Promise<Body>;
    },
    async patch(body: unknown): Promise<{ status: number; body: Body }> {
      const res = await fetch(url, { method: "PATCH", headers: await headers(), body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as Body };
    },
  };
}

const mobileKeys = (body: Pick<Body, "mobilePlaces">) => body.mobilePlaces.map((place) => place.key);
const keys = (body: Body) => body.places.map((place) => place.key);

async function installedApp(db: Database, owner: Human, publisher: Server, installOn: Server, name: string, homepageUrl: string | null) {
  const app = await createOAuthClient({
    serverId: publisher.id, createdByUserId: owner.id, clientId: `mobile-${randomUUID().slice(0, 8)}`, name, appType: "third_party_global",
    allowedScopes: ["openid", "profile"], homepageUrl, returnUrl: null,
  });
  await db.insert(oauthClientInstalls).values({ clientId: app.client.id, serverId: installOn.id, installedByUserId: owner.id });
  return app.client.id;
}

async function stored(db: Database, server: Server, human: Human) {
  const [row] = await db.select({
    places: serverMembers.railPlaces, version: serverMembers.railPlacesVersion,
    mobilePlaces: serverMembers.mobileRailPlaces, mobileVersion: serverMembers.mobileRailPlacesVersion,
  }).from(serverMembers).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, human.id)));
  return row;
}

test("never saved: the mobile default order, then the usable Apps by name; nothing written, nothing taken from the desktop list", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const person = await seed.human({ railTabOrder: ["computers", "tasks"] });
  const publisher = await seed.server({ owner });
  const server = await seed.server({ owner, members: [person] });
  const suffix = randomUUID().slice(0, 8);
  const zeta = await installedApp(db, owner, publisher, server, "Zeta", `https://zeta-${suffix}.example.test/`);
  const alpha = await installedApp(db, owner, publisher, server, "Alpha", `https://alpha-${suffix}.example.test/`);
  await installedApp(db, owner, publisher, server, "No Homepage", null);
  const api = client(app.baseUrl, person, server);

  const read = await api.get();
  assert.deepEqual(mobileKeys(read), [...MOBILE_DEFAULT, `app:${alpha}`, `app:${zeta}`]);
  assert.deepEqual(read.mobilePlaces.find((place) => place.key === "search"), { kind: "built_in", key: "search" });
  assert.equal(read.mobilePlacesVersion, 0);
  assert.deepEqual(read.placeableApps.map((one) => one.clientId), [alpha, zeta], "the same Apps, the same order");
  assert.deepEqual(await stored(db, server, person), { places: null, version: 0, mobilePlaces: null, mobileVersion: 0 }, "derived at read time, not stored");

  // A saved desktop list is not copied into the mobile one.
  assert.equal((await api.patch({ places: ["members"], placesVersion: 0 })).status, 200);
  assert.deepEqual(mobileKeys(await api.get()), [...MOBILE_DEFAULT, `app:${alpha}`, `app:${zeta}`]);
});

test("the two lists are independent: own versions, a write of one leaves the other, both in one request, the sync row sent again", async ({ app, db, seed }) => {
  const person = await seed.human();
  const server = await seed.server({ owner: person });
  const api = client(app.baseUrl, person, server);
  const watermark = Number((await db.execute(sql`SELECT COALESCE(max(seq), 0) AS m FROM change_log`)).rows[0]!.m);

  const mobile = await api.patch({ mobilePlaces: ["search", "chat"], mobilePlacesVersion: 0 });
  assert.equal(mobile.status, 200, JSON.stringify(mobile.body));
  assert.deepEqual([mobileKeys(mobile.body).slice(0, 2), mobile.body.mobilePlacesVersion, mobile.body.placesVersion], [["search", "chat"], 1, 0]);
  assert.deepEqual(await stored(db, server, person), { places: null, version: 0, mobilePlaces: ["search", "chat"], mobileVersion: 1 });
  const logged = (await db.execute(sql`SELECT entity, entity_id FROM change_log WHERE seq > ${watermark} AND scope_id = ${person.id}`)).rows;
  assert.deepEqual(logged, [{ entity: "sidebar_order", entity_id: server.id }], "a mobile-only write sends the sidebar_order row again");

  const desktop = await api.patch({ places: ["tasks"], placesVersion: 0 });
  assert.equal(desktop.status, 200, JSON.stringify(desktop.body));
  assert.deepEqual([keys(desktop.body), desktop.body.placesVersion, desktop.body.mobilePlacesVersion], [["tasks"], 1, 1]);
  assert.deepEqual(await stored(db, server, person), { places: ["chat", "activity", "tasks"], version: 1, mobilePlaces: ["search", "chat"], mobileVersion: 1 });

  const both = await api.patch({ places: ["members", "tasks"], placesVersion: 1, mobilePlaces: ["tasks", "search"], mobilePlacesVersion: 1 });
  assert.equal(both.status, 200, JSON.stringify(both.body));
  assert.deepEqual([keys(both.body), both.body.placesVersion, mobileKeys(both.body).slice(0, 2), both.body.mobilePlacesVersion], [["members", "tasks"], 2, ["tasks", "search"], 2]);
  assert.deepEqual(await stored(db, server, person), { places: ["chat", "activity", "members", "tasks"], version: 2, mobilePlaces: ["tasks", "search"], mobileVersion: 2 });

  // Only mobilePlaces in the body is a field (not "at least one field is required").
  assert.equal((await api.patch({ mobilePlaces: null, mobilePlacesVersion: 2 })).status, 200);
  assert.deepEqual((await api.patch({})).body.code, "sidebar_order_empty");
});

test("a partial list is accepted and stored as sent; the read appends the missing built-ins in default order, then the Apps", async ({ app, db, seed }) => {
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const server = await seed.server({ owner, members: [person] });
  const appId = await installedApp(db, owner, publisher, server, "Notes", `https://notes-${randomUUID().slice(0, 8)}.example.test/`);
  const api = client(app.baseUrl, person, server);
  const sent = ["members", "chat", "search", "tasks", "activity", "artifacts"];

  const saved = await api.patch({ mobilePlaces: sent, mobilePlacesVersion: 0 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual((await stored(db, server, person))?.mobilePlaces, sent, "stored as sent: computers and apps not added");
  const expected = [...sent, "computers", "apps", `app:${appId}`];
  assert.deepEqual(mobileKeys(saved.body), expected);
  assert.deepEqual(mobileKeys(await api.get()), expected);
  assert.deepEqual((await api.patch({ mobilePlaces: [], mobilePlacesVersion: 1 })).body.mobilePlaces.map((place) => place.key), [...MOBILE_DEFAULT, `app:${appId}`], "an empty list reads as everything");
});

test("a complete list as read can always be written back: more than RAIL_PLACES_MAX (50) places where the server has 45 usable Apps (Tenny, #415)", async ({ app, db, seed }) => {
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const server = await seed.server({ owner, members: [person] });
  const suffix = randomUUID().slice(0, 8);
  for (let index = 0; index < 45; index += 1) {
    await installedApp(db, owner, publisher, server, `App ${String(index).padStart(2, "0")}`, `https://app${index}-${suffix}.example.test/`);
  }
  const api = client(app.baseUrl, person, server);
  const read = mobileKeys(await api.get());
  assert.equal(read.length, MOBILE_DEFAULT.length + 45, "every built-in and every usable App");
  assert.ok(read.length > 50);

  const reordered = [...read].reverse();
  const saved = await api.patch({ mobilePlaces: reordered, mobilePlacesVersion: 0 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(mobileKeys(saved.body), reordered);
  assert.deepEqual(mobileKeys(await api.get()), reordered);
  // The desktop list keeps its cap.
  const desktop = await api.patch({ places: read.filter((key) => key !== "search").slice(0, 51), placesVersion: 0 });
  assert.deepEqual([desktop.status, desktop.body.code], [400, "rail_places_invalid"]);
});

test("mobile keys: search accepted (still refused on desktop); code, assistant, unknown keys, repeats and a malformed list or version refused with a code", async ({ app, db, seed }) => {
  const person = await seed.human();
  const server = await seed.server({ owner: person });
  const api = client(app.baseUrl, person, server);
  const appKey = `app:${randomUUID()}`;
  const cases: Array<[unknown, string]> = [
    [{ mobilePlaces: ["code"], mobilePlacesVersion: 0 }, "rail_place_unknown"],
    [{ mobilePlaces: ["assistant"], mobilePlacesVersion: 0 }, "rail_place_unknown"],
    [{ mobilePlaces: ["tasks", "wiki"], mobilePlacesVersion: 0 }, "rail_place_unknown"],
    [{ mobilePlaces: ["app:not-a-uuid"], mobilePlacesVersion: 0 }, "rail_place_unknown"],
    [{ mobilePlaces: ["search", "search"], mobilePlacesVersion: 0 }, "rail_place_duplicate"],
    [{ mobilePlaces: [appKey, appKey.toUpperCase().replace("APP:", "app:")], mobilePlacesVersion: 0 }, "rail_place_duplicate"],
    [{ mobilePlaces: "tasks", mobilePlacesVersion: 0 }, "rail_places_invalid"],
    [{ mobilePlaces: [1], mobilePlacesVersion: 0 }, "rail_places_invalid"],
    [{ mobilePlaces: Array.from({ length: 51 }, () => "tasks"), mobilePlacesVersion: 0 }, "rail_place_duplicate"],
    [{ mobilePlaces: ["tasks"], mobilePlacesVersion: -1 }, "rail_places_invalid"],
    [{ mobilePlaces: ["tasks"], mobilePlacesVersion: "0" }, "rail_places_invalid"],
    [{ places: ["search"], placesVersion: 0 }, "rail_place_unknown"],
  ];
  for (const [body, code] of cases) {
    const res = await api.patch(body);
    assert.deepEqual([res.status, res.body.code], [400, code], JSON.stringify(body));
  }
  assert.deepEqual(await stored(db, server, person), { places: null, version: 0, mobilePlaces: null, mobileVersion: 0 }, "nothing refused is written");

  const search = await api.patch({ mobilePlaces: ["search"], mobilePlacesVersion: 0 });
  assert.equal(search.status, 200, JSON.stringify(search.body));
  assert.equal(mobileKeys(search.body)[0], "search");
  assert.ok(!keys(search.body).includes("search") && !search.body.desktopPlaces.some((place) => place.key === "search"), "never on the desktop list");
});

test("Apps on the mobile list: an unusable one refused; a hidden one keeps its spot across a write; uninstalled, dropped; reset back to the default", async ({ app, db, seed }) => {
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const server = await seed.server({ owner, members: [person] });
  const suffix = randomUUID().slice(0, 8);
  const usable = await installedApp(db, owner, publisher, server, "Places App", `https://mobile-${suffix}.example.test/`);
  const noHomepage = await installedApp(db, owner, publisher, server, "No Homepage", null);
  const appKey = `app:${usable}`;
  const api = client(app.baseUrl, person, server);
  const save = async (mobilePlaces: string[] | null, mobilePlacesVersion: number) => {
    const res = await api.patch({ mobilePlaces, mobilePlacesVersion });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return mobileKeys(res.body);
  };
  const storedMobile = async () => (await stored(db, server, person))?.mobilePlaces;

  for (const clientId of [noHomepage, randomUUID()]) {
    const refused = await api.patch({ mobilePlaces: ["tasks", `app:${clientId}`], mobilePlacesVersion: 0 });
    assert.deepEqual([refused.status, refused.body.code], [400, "rail_place_app_unavailable"], clientId);
  }

  assert.deepEqual(await save(["tasks", `app:${usable.toUpperCase()}`, "chat"], 0), ["tasks", appKey, "chat", "activity", "search", "artifacts", "members", "computers", "apps"], "canonical key");
  assert.deepEqual(await storedMobile(), ["tasks", appKey, "chat"]);

  // Paused: hidden at read, still stored; naming it is refused; a save that can't see it keeps it after tasks.
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.clientId, usable));
  assert.deepEqual(mobileKeys(await api.get()), ["tasks", "chat", "activity", "search", "artifacts", "members", "computers", "apps"]);
  const named = await api.patch({ mobilePlaces: ["chat", appKey], mobilePlacesVersion: 1 });
  assert.deepEqual([named.status, named.body.code], [400, "rail_place_app_unavailable"]);
  await save(["chat", "tasks"], 1);
  assert.deepEqual(await storedMobile(), ["chat", "tasks", appKey], "kept through the save, right after tasks");
  await db.update(oauthClientInstalls).set({ status: "active" }).where(eq(oauthClientInstalls.clientId, usable));
  assert.deepEqual(mobileKeys(await api.get()), ["chat", "tasks", appKey, "activity", "search", "artifacts", "members", "computers", "apps"], "back in place when resumed");

  // Uninstalled: no installation record, so the next save drops it; reinstalled, the read appends it at the end.
  await db.delete(oauthClientInstalls).where(and(eq(oauthClientInstalls.clientId, usable), eq(oauthClientInstalls.serverId, server.id)));
  await save(["tasks"], 2);
  assert.deepEqual(await storedMobile(), ["tasks"]);
  await db.insert(oauthClientInstalls).values({ clientId: usable, serverId: server.id, installedByUserId: owner.id });
  assert.deepEqual(mobileKeys(await api.get()), ["tasks", "chat", "activity", "search", "artifacts", "members", "computers", "apps", appKey]);

  // Reset.
  assert.deepEqual(await save(null, 3), [...MOBILE_DEFAULT, appKey]);
  assert.deepEqual(await stored(db, server, person), { places: null, version: 0, mobilePlaces: null, mobileVersion: 4 });
});

test("a stale or missing mobile version: 409 with the current mobile list, nothing of the request written", async ({ app, db, seed }) => {
  const person = await seed.human();
  const server = await seed.server({ owner: person });
  const api = client(app.baseUrl, person, server);
  assert.equal((await api.patch({ mobilePlaces: ["search", "tasks"], mobilePlacesVersion: 0 })).status, 200);
  const current = ["search", "tasks", "chat", "activity", "artifacts", "members", "computers", "apps"];

  const layout = { v: 1, columns: [{ sections: ["thread"], width: 420 }] };
  for (const body of [
    { mobilePlaces: ["chat"], mobilePlacesVersion: 0 },
    { mobilePlaces: ["chat"] },
    { mobilePlaces: ["chat"], mobilePlacesVersion: 5, places: ["members"], placesVersion: 0 },
    { mobilePlaces: ["chat"], mobilePlacesVersion: 0, channelSideLayout: layout },
  ]) {
    const stale = await api.patch(body);
    assert.equal(stale.status, 409, JSON.stringify(body));
    assert.equal(stale.body.code, "MOBILE_PLACES_VERSION_CONFLICT");
    assert.deepEqual([stale.body.mobilePlacesVersion, mobileKeys(stale.body)], [1, current]);
    assert.ok(!("places" in stale.body) && !("placesVersion" in stale.body), "the mobile 409 carries only the mobile list");
  }
  assert.deepEqual(await stored(db, server, person), { places: null, version: 0, mobilePlaces: ["search", "tasks"], mobileVersion: 1 }, "nothing written, desktop places included");
  assert.equal((await api.get() as unknown as { channelSideLayout: unknown }).channelSideLayout, null);

  // A stale desktop version with a current mobile one: the desktop 409, the mobile list not written either.
  const desktopStale = await api.patch({ places: ["members"], placesVersion: 3, mobilePlaces: ["chat"], mobilePlacesVersion: 1 });
  assert.deepEqual([desktopStale.status, desktopStale.body.code], [409, "RAIL_PLACES_VERSION_CONFLICT"]);
  assert.deepEqual((await stored(db, server, person))?.mobilePlaces, ["search", "tasks"]);
});

test("a mobile write pushes mobile_places:updated, not rail_places:updated; a desktop write the reverse; a refused one neither", async ({ app, seed }) => {
  const events = installFakeIo(app.app);
  const person = await seed.human();
  const server = await seed.server({ owner: person });
  const api = client(app.baseUrl, person, server);
  const named = (name: string, from = 0) => events.slice(from).filter((event) => event.event === name);

  assert.equal((await api.patch({ mobilePlaces: ["search", "tasks"], mobilePlacesVersion: 0 })).status, 200);
  assert.deepEqual(named("mobile_places:updated"), [{
    room: `user:${person.id}`,
    event: "mobile_places:updated",
    payload: {
      serverId: server.id,
      mobilePlaces: ["search", "tasks", "chat", "activity", "artifacts", "members", "computers", "apps"].map((key) => ({ kind: "built_in", key })),
      mobilePlacesVersion: 1,
    },
  }]);
  assert.deepEqual(named("rail_places:updated"), [], "older clients would read rail_places:updated as the desktop list");

  const afterMobile = events.length;
  assert.equal((await api.patch({ places: ["tasks"], placesVersion: 0 })).status, 200);
  assert.equal(named("rail_places:updated", afterMobile).length, 1);
  assert.deepEqual(named("mobile_places:updated", afterMobile), [], "a desktop-only write doesn't push the mobile list");

  const afterDesktop = events.length;
  assert.equal((await api.patch({ mobilePlaces: ["tasks"], mobilePlacesVersion: 0 })).status, 409);
  assert.equal((await api.patch({ mobilePlaces: ["code"], mobilePlacesVersion: 1 })).status, 400);
  assert.equal((await api.patch({ channelPanelTabOrder: ["chat", "tasks", "files"] })).status, 200);
  assert.deepEqual(events.slice(afterDesktop).filter((event) => event.event.endsWith("places:updated")), []);

  const both = await api.patch({ places: ["members"], placesVersion: 1, mobilePlaces: ["chat"], mobilePlacesVersion: 1 });
  assert.equal(both.status, 200, JSON.stringify(both.body));
  assert.deepEqual(events.slice(afterDesktop).map((event) => event.event).filter((name) => name.endsWith("places:updated")), ["rail_places:updated", "mobile_places:updated"]);
});

test("a guest's mobile list has no Apps: none read, none accepted, stored ones dropped on save", async ({ app, db, seed }) => {
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const server = await seed.server({ owner, members: [person] });
  const appId = await installedApp(db, owner, publisher, server, "Guest App", `https://guest-${randomUUID().slice(0, 8)}.example.test/`);
  const api = client(app.baseUrl, person, server);
  assert.equal((await api.patch({ mobilePlaces: [`app:${appId}`, "tasks"], mobilePlacesVersion: 0 })).status, 200);

  await seedBoundGuest({ serverId: server.id, userId: person.id });
  const read = await api.get();
  assert.deepEqual(mobileKeys(read), ["tasks", "chat", "activity", "search", "artifacts", "members", "computers", "apps"]);
  assert.ok(read.mobilePlaces.every((place) => place.kind === "built_in"));
  const refused = await api.patch({ mobilePlaces: [`app:${appId}`], mobilePlacesVersion: 1 });
  assert.deepEqual([refused.status, refused.body.code], [400, "rail_place_app_unavailable"]);
  assert.equal((await api.patch({ mobilePlaces: ["search", "tasks"], mobilePlacesVersion: 1 })).status, 200);
  assert.deepEqual((await stored(db, server, person))?.mobilePlaces, ["search", "tasks"], "a guest's save drops their Apps");
});
