import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../db";
import { oauthAppLinkPreviews, oauthClientInstalls, oauthClients, serverMembers, users } from "../db/schema";
import type { servers } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { seedBoundGuest } from "../test/guestFixture";
import { createOAuthClient } from "../services/oauthService";
import { mergeKeptRailPlaces } from "../services/railPlacesService";

// A person's places on each server (task #415; services/railPlacesService.ts), through
// GET/PATCH /api/servers/:id/sidebar-order: derived from the account's rail order until saved
// here, a versioned whole-list write, the rail_places:updated push, App places only while
// the App is installed, enabled and has a web entry (a homepage on an origin it proved:
// serverAppOrigins), for a non-guest, and Chat and Activity on
// every list (`desktopPlaces`), moved but never removed, left out of `places` for older clients.
const test = createApiTest();
type Human = typeof users.$inferSelect;
type Server = typeof servers.$inferSelect;
type Place = { kind: "built_in"; key: string } | { kind: "app"; key: string; app: { clientId: string; name: string; iconUrl: string | null; homepageUrl: string } };
type PlaceApp = { clientId: string; name: string; iconUrl: string | null; homepageUrl: string };
type PlacesBody = { places: Place[]; desktopPlaces: Place[]; placesVersion: number; placeableApps: PlaceApp[]; code?: string; error?: string };
type EmittedEvent = { room: string; event: string; payload: unknown };

const DEFAULT_PLACES = ["tasks", "artifacts", "members", "computers", "apps"];

function installFakeIo(app: { set: (key: string, value: unknown) => void }): EmittedEvent[] {
  const events: EmittedEvent[] = [];
  app.set("io", { to: (room: string) => ({ emit: (event: string, payload: unknown) => events.push({ room, event, payload }) }) });
  return events;
}

function client(baseUrl: string, human: Human, server: Server) {
  const url = `${baseUrl}/api/servers/${server.id}/sidebar-order`;
  const headers = async () => ({ "Content-Type": "application/json", Authorization: `Bearer ${await tokenForHuman(human.email)}`, "X-Server-Id": server.id });
  return {
    async get(): Promise<PlacesBody> {
      const res = await fetch(url, { headers: await headers() });
      assert.equal(res.status, 200, await res.clone().text());
      return res.json() as Promise<PlacesBody>;
    },
    async patch(body: unknown): Promise<{ status: number; body: PlacesBody }> {
      const res = await fetch(url, { method: "PATCH", headers: await headers(), body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as PlacesBody };
    },
  };
}

const keys = (body: PlacesBody) => body.places.map((place) => place.key);
const desktopKeys = (body: PlacesBody) => body.desktopPlaces.map((place) => place.key);

/** Its homepage proven by default: its Log in with Raft returns to the homepage's (https) origin. */
async function installedApp(db: Database, owner: Human, publisher: Server, installOn: Server, homepageUrl: string | null, proof: "sign-in" | "none" = "sign-in") {
  const app = await createOAuthClient({
    serverId: publisher.id, createdByUserId: owner.id, clientId: `places-${randomUUID().slice(0, 8)}`, name: "Places App", appType: "third_party_global",
    allowedScopes: ["openid", "profile"], homepageUrl,
    returnUrl: proof === "sign-in" && homepageUrl?.startsWith("https://") ? new URL("/login/raft/callback", homepageUrl).toString() : null,
  });
  await db.insert(oauthClientInstalls).values({ clientId: app.client.id, serverId: installOn.id, installedByUserId: owner.id });
  return app.client.id;
}

async function storedPlaces(db: Database, server: Server, human: Human) {
  const [row] = await db.select({ places: serverMembers.railPlaces, version: serverMembers.railPlacesVersion }).from(serverMembers)
    .where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, human.id)));
  return row;
}

test("unsaved places read as Chat, Activity, then the account's rail order without search; reading writes nothing", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const person = await seed.human({ railTabOrder: ["chat", "computers", "search", "apps", "tasks", "activity"] });
  const server = await seed.server({ owner, members: [person] });

  const read = await client(app.baseUrl, person, server).get();
  // The account order completed (normalizeRailTabOrder: missing tabs in their default place), fixed tabs dropped.
  assert.deepEqual(keys(read), ["computers", "apps", "tasks", "artifacts", "members"]);
  // Chat and Activity first, wherever the account order had them: what the rail showed before.
  assert.deepEqual(desktopKeys(read), ["chat", "activity", "computers", "apps", "tasks", "artifacts", "members"]);
  assert.ok(read.places.every((place) => place.kind === "built_in"));
  assert.equal(read.placesVersion, 0);
  assert.deepEqual(await storedPlaces(db, server, person), { places: null, version: 0 }, "derived at read time, not stored");

  // No account order: the default order.
  assert.deepEqual(keys(await client(app.baseUrl, owner, server).get()), DEFAULT_PLACES);

  // Until saved here, the account order (an older client's drag) still shows; a retired tab (the personal assistant's) drops.
  await db.update(users).set({ railTabOrder: ["assistant", "members", "tasks"] }).where(eq(users.id, person.id));
  assert.deepEqual(keys(await client(app.baseUrl, person, server).get()), ["members", "tasks", "artifacts", "computers", "apps"]);
});

test("a places write is the whole list at the version it read: saved per server, 409 on a stale version, null back to the account order", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const person = await seed.human({ railTabOrder: ["members", "tasks"] });
  const server = await seed.server({ owner, members: [person] });
  const other = await seed.server({ owner, members: [person] });
  const api = client(app.baseUrl, person, server);
  const watermark = Number((await db.execute(sql`SELECT COALESCE(max(seq), 0) AS m FROM change_log`)).rows[0]!.m);

  const saved = await api.patch({ places: ["apps", "tasks"], placesVersion: 0 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(keys(saved.body), ["apps", "tasks"], "the person picks: built-ins left out stay out");
  assert.equal(saved.body.placesVersion, 1);
  assert.deepEqual(keys(await api.get()), ["apps", "tasks"]);
  assert.deepEqual(keys(await client(app.baseUrl, person, other).get()), ["members", "tasks", "artifacts", "computers", "apps"], "another server keeps its own");
  const logged = (await db.execute(sql`SELECT entity, entity_id FROM change_log WHERE seq > ${watermark} AND scope_id = ${person.id}`)).rows;
  assert.deepEqual(logged, [{ entity: "sidebar_order", entity_id: server.id }], "the sync stream's sidebar_order row is sent again");

  // A stale version, or none: refused with what is there now, nothing written.
  for (const body of [{ places: ["tasks"], placesVersion: 0 }, { places: ["tasks"] }, { places: ["tasks"], placesVersion: 0, channelSideLayout: null }]) {
    const stale = await api.patch(body);
    assert.equal(stale.status, 409, JSON.stringify(body));
    assert.equal(stale.body.code, "RAIL_PLACES_VERSION_CONFLICT");
    assert.equal(stale.body.placesVersion, 1);
    assert.deepEqual(keys(stale.body), ["apps", "tasks"]);
  }
  assert.deepEqual(await storedPlaces(db, server, person), { places: ["chat", "activity", "apps", "tasks"], version: 1 }, "Chat and Activity stored first");

  // A stale places version stops the request's other fields too (one UPDATE).
  const layout = { v: 1, columns: [{ sections: ["thread"], width: 420 }] };
  assert.equal((await api.patch({ places: ["tasks"], placesVersion: 0, channelSideLayout: layout })).status, 409);
  assert.equal((await api.get() as unknown as { channelSideLayout: unknown }).channelSideLayout, null);

  // Other sidebar fields leave the places as they are.
  assert.equal((await api.patch({ channelPanelTabOrder: ["files", "chat", "tasks"] })).status, 200);
  assert.deepEqual(await storedPlaces(db, server, person), { places: ["chat", "activity", "apps", "tasks"], version: 1 });

  // An empty list is a list; null goes back to the account order.
  const empty = await api.patch({ places: [], placesVersion: 1 });
  assert.deepEqual([empty.status, keys(empty.body), desktopKeys(empty.body), empty.body.placesVersion], [200, [], ["chat", "activity"], 2]);
  const reset = await api.patch({ places: null, placesVersion: 2 });
  assert.deepEqual([reset.status, keys(reset.body), reset.body.placesVersion], [200, ["members", "tasks", "artifacts", "computers", "apps"], 3]);
});

test("a places write pushes rail_places:updated to the person's clients; a refused one or another field's does not", async ({ app, seed }) => {
  const events = installFakeIo(app.app);
  const person = await seed.human();
  const server = await seed.server({ owner: person });
  const api = client(app.baseUrl, person, server);

  assert.equal((await api.patch({ places: ["members", "tasks"], placesVersion: 0 })).status, 200);
  assert.deepEqual(events.filter((event) => event.event === "rail_places:updated"), [{
    room: `user:${person.id}`,
    event: "rail_places:updated",
    payload: {
      serverId: server.id,
      places: [{ kind: "built_in", key: "members" }, { kind: "built_in", key: "tasks" }],
      desktopPlaces: [{ kind: "built_in", key: "chat" }, { kind: "built_in", key: "activity" }, { kind: "built_in", key: "members" }, { kind: "built_in", key: "tasks" }],
      placesVersion: 1,
    },
  }]);

  const before = events.length;
  assert.equal((await api.patch({ places: ["tasks"], placesVersion: 0 })).status, 409);
  assert.equal((await api.patch({ places: ["search"], placesVersion: 1 })).status, 400);
  assert.equal((await api.patch({ channelPanelTabOrder: ["chat", "tasks", "files"] })).status, 200);
  assert.deepEqual(events.slice(before).filter((event) => event.event === "rail_places:updated"), []);
});

test("a places write refuses unknown keys, search, repeats and a malformed list or version with a code", async ({ app, db, seed }) => {
  const person = await seed.human();
  const server = await seed.server({ owner: person });
  const api = client(app.baseUrl, person, server);
  const appKey = `app:${randomUUID()}`;
  const cases: Array<[unknown, string]> = [
    [{ places: ["tasks", "wiki"], placesVersion: 0 }, "rail_place_unknown"],
    [{ places: ["chat", "chat"], placesVersion: 0 }, "rail_place_duplicate"],
    [{ places: ["search"], placesVersion: 0 }, "rail_place_unknown"],
    [{ places: ["app:not-a-uuid"], placesVersion: 0 }, "rail_place_unknown"],
    [{ places: ["tasks", "members", "tasks"], placesVersion: 0 }, "rail_place_duplicate"],
    [{ places: [appKey, appKey.toUpperCase().replace("APP:", "app:")], placesVersion: 0 }, "rail_place_duplicate"],
    [{ places: "tasks", placesVersion: 0 }, "rail_places_invalid"],
    [{ places: [1], placesVersion: 0 }, "rail_places_invalid"],
    [{ places: Array.from({ length: 51 }, () => "tasks"), placesVersion: 0 }, "rail_places_invalid"],
    [{ places: ["tasks"], placesVersion: -1 }, "rail_places_invalid"],
    [{ places: ["tasks"], placesVersion: "0" }, "rail_places_invalid"],
  ];
  for (const [body, code] of cases) {
    const res = await api.patch(body);
    assert.deepEqual([res.status, res.body.code], [400, code], JSON.stringify(body));
  }
  assert.deepEqual(await storedPlaces(db, server, person), { places: null, version: 0 }, "nothing refused is written");
});

test("an App's place: only while installed here, enabled and with a homepage, for a non-guest; filtered at read, back when the App is", async ({ app, db, seed }) => {
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const server = await seed.server({ owner, members: [person] });
  const elsewhere = await seed.server({ owner, members: [person] });
  const suffix = randomUUID().slice(0, 8);
  const homepage = `https://places-${suffix}.example.test/home`;
  const usable = await installedApp(db, owner, publisher, server, homepage);
  await db.update(oauthClients).set({ logoUrl: "https://cdn.example.test/logo.png" }).where(eq(oauthClients.id, usable));
  const noHomepage = await installedApp(db, owner, publisher, server, null);
  const httpHomepage = await installedApp(db, owner, publisher, server, `http://plain-${suffix}.example.test/`);
  const otherServers = await installedApp(db, owner, publisher, elsewhere, `https://elsewhere-${suffix}.example.test/`);
  const api = client(app.baseUrl, person, server);
  const usableApp = { clientId: usable, name: "Places App", iconUrl: "https://cdn.example.test/logo.png", monochromeIconUrl: null, homepageUrl: homepage };
  const placeable = async () => (await api.get()).placeableApps;

  // What a write would accept, before it is in the list: not the App without a homepage, nor the
  // plain-http one, nor the one installed on another server.
  assert.deepEqual(await placeable(), [usableApp], "placeableApps for a member");
  assert.deepEqual((await client(app.baseUrl, person, elsewhere).get()).placeableApps.map((one) => one.clientId), [otherServers]);

  for (const clientId of [noHomepage, httpHomepage, otherServers, randomUUID()]) {
    const refused = await api.patch({ places: ["tasks", `app:${clientId}`], placesVersion: 0 });
    assert.deepEqual([refused.status, refused.body.code], [400, "rail_place_app_unavailable"], clientId);
  }

  const saved = await api.patch({ places: ["tasks", `app:${usable.toUpperCase()}`, "members"], placesVersion: 0 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.places, [
    { kind: "built_in", key: "tasks" },
    { kind: "app", key: `app:${usable}`, app: usableApp },
    { kind: "built_in", key: "members" },
  ], "the key comes back canonical, with what a client draws");
  assert.deepEqual(saved.body.placeableApps, [usableApp], "still placeable once placed (a write keeps accepting it)");
  const withoutApp = ["tasks", "members"];

  const appKey = `app:${usable}` as const;
  const stored = async () => (await storedPlaces(db, server, person))?.places;
  const save = async (places: string[], placesVersion: number) => {
    const res = await api.patch({ places, placesVersion });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return keys(res.body);
  };

  // Paused (installation suspended): hidden at read, and a save of another order keeps it, right
  // after the key before it in what was stored; it comes back there when resumed.
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.clientId, usable));
  assert.deepEqual(keys(await api.get()), withoutApp, "suspended installation");
  assert.deepEqual(await placeable(), [], "a suspended installation is not placeable");
  const named = await api.patch({ places: ["members", appKey], placesVersion: 1 });
  assert.deepEqual([named.status, named.body.code], [400, "rail_place_app_unavailable"], "naming a hidden App is still refused");
  assert.deepEqual(await save(["members", "computers", "tasks"], 1), ["members", "computers", "tasks"], "the client is shown what it can see");
  assert.deepEqual(await stored(), ["chat", "activity", "members", "computers", "tasks", appKey], "kept through the save, after tasks");
  await db.update(oauthClientInstalls).set({ status: "active" }).where(eq(oauthClientInstalls.clientId, usable));
  assert.deepEqual(keys(await api.get()), ["members", "computers", "tasks", appKey], "back in place when resumed");

  // Disabled App, homepage gone or not https: kept through a save too (after Chat and Activity when nothing else before it is left).
  await save([appKey, "members", "tasks"], 2);
  await db.update(oauthClients).set({ enabled: false }).where(eq(oauthClients.id, usable));
  assert.deepEqual(keys(await api.get()), ["members", "tasks"], "disabled App");
  await save(["tasks"], 3);
  assert.deepEqual(await stored(), ["chat", "activity", appKey, "tasks"]);
  await db.update(oauthClients).set({ enabled: true, homepageUrl: null }).where(eq(oauthClients.id, usable));
  assert.deepEqual(keys(await api.get()), ["tasks"], "homepage removed");
  assert.deepEqual(await placeable(), [], "an App without a homepage is not placeable");
  await db.update(oauthClients).set({ homepageUrl: `http://plain-${suffix}.example.test/` }).where(eq(oauthClients.id, usable));
  await save(["members", "tasks"], 4);
  assert.deepEqual(await stored(), ["chat", "activity", appKey, "members", "tasks"]);
  await db.update(oauthClients).set({ homepageUrl: homepage }).where(eq(oauthClients.id, usable));
  assert.deepEqual(keys(await api.get()), [appKey, "members", "tasks"]);

  // Uninstalled: filtered at read and still stored, until the next save drops it.
  await db.delete(oauthClientInstalls).where(and(eq(oauthClientInstalls.clientId, usable), eq(oauthClientInstalls.serverId, server.id)));
  assert.deepEqual(keys(await api.get()), ["members", "tasks"], "uninstalled");
  assert.deepEqual(await stored(), ["chat", "activity", appKey, "members", "tasks"], "filtered at read, not deleted");
  await save(["tasks", "members"], 5);
  assert.deepEqual(await stored(), ["chat", "activity", "tasks", "members"], "an uninstalled App is dropped on save");
  await db.insert(oauthClientInstalls).values({ clientId: usable, serverId: server.id, installedByUserId: owner.id });
  assert.deepEqual(keys(await api.get()), ["tasks", "members"], "reinstalling doesn't bring it back");
  await save(["tasks", appKey, "members"], 6);

  // Made a guest: no App places, none may be added, and a save drops the stored ones.
  await seedBoundGuest({ serverId: server.id, userId: person.id });
  assert.deepEqual(keys(await api.get()), withoutApp, "a guest sees no App place");
  assert.deepEqual(await placeable(), [], "nothing is placeable for a guest");
  const guestApp = await api.patch({ places: [appKey], placesVersion: 7 });
  assert.deepEqual([guestApp.status, guestApp.body.code], [400, "rail_place_app_unavailable"]);
  const guestBuiltIn = await api.patch({ places: ["members"], placesVersion: 7 });
  assert.deepEqual([guestBuiltIn.status, keys(guestBuiltIn.body), guestBuiltIn.body.placeableApps], [200, ["members"], []]);
  assert.deepEqual(await stored(), ["chat", "activity", "members"], "a guest's save drops their Apps, not Chat or Activity");
});

test("a server's own internal App is a place there with no installation row; a suspended row keeps it out; not on other servers (#proj-workspace:#427)", async ({ app, db, seed }) => {
  const owner = await seed.human(); const person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const elsewhere = await seed.server({ owner, members: [person] });
  const suffix = randomUUID().slice(0, 8);
  const homepage = `https://notes-${suffix}.example.test/`;
  const local = await createOAuthClient({
    serverId: server.id, createdByUserId: owner.id, clientId: `local-${suffix}`, name: "Local Notes", appType: "server_local",
    allowedScopes: ["openid", "profile"], homepageUrl: homepage, returnUrl: `${homepage}login/raft/callback`,
  });
  const clientId = local.client.id;
  const installs = await db.select().from(oauthClientInstalls).where(eq(oauthClientInstalls.clientId, clientId));
  assert.deepEqual(installs, [], "registering an internal App makes no installation row");
  const placeable = async (on: Server) => (await client(app.baseUrl, person, on).get()).placeableApps.map((one) => one.clientId);

  assert.deepEqual(await placeable(server), [clientId], "its own server: placeable without an installation row");
  assert.deepEqual(await placeable(elsewhere), [], "another server: no");
  const saved = await client(app.baseUrl, person, server).patch({ places: ["tasks", `app:${clientId}`], placesVersion: 0 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  // Once a row exists (made lazily for its bot, webhook or outbound permissions) its status decides.
  await db.insert(oauthClientInstalls).values({ clientId, serverId: server.id, installedByUserId: owner.id, status: "suspended" });
  assert.deepEqual(await placeable(server), [], "a suspended row: not placeable");
  await db.update(oauthClientInstalls).set({ status: "active" }).where(eq(oauthClientInstalls.clientId, clientId));
  assert.deepEqual(await placeable(server), [clientId], "an active row: placeable, listed once");
  await db.update(oauthClients).set({ enabled: false }).where(eq(oauthClients.id, clientId));
  assert.deepEqual(await placeable(server), [], "disabled: no");
});

test("a homepage alone is no web entry: an App that never proved its homepage's origin is not a place (#proj-workspace:#455)", async ({ app, db, seed }) => {
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const server = await seed.server({ owner, members: [person] });
  const suffix = randomUUID().slice(0, 8);
  const docsOnly = await installedApp(db, owner, publisher, server, "https://github.com/botiverse/raft-aliyun-federation", "none");
  const elsewhere = await installedApp(db, owner, publisher, server, `https://docs-${suffix}.example.test/`, "none");
  await db.update(oauthClients).set({ returnUrl: `https://signin-${suffix}.example.test/cb` }).where(eq(oauthClients.id, elsewhere));
  const api = client(app.baseUrl, person, server);

  assert.deepEqual((await api.get()).placeableApps, [], "neither homepage is on an origin its App proved");
  for (const clientId of [docsOnly, elsewhere]) {
    const refused = await api.patch({ places: ["tasks", `app:${clientId}`], placesVersion: 0 });
    assert.deepEqual([refused.status, refused.body.code], [400, "rail_place_app_unavailable"], clientId);
  }

  // Domain verification of the homepage's origin makes it the App's web entry.
  await db.insert(oauthAppLinkPreviews).values({ clientId: elsewhere, origin: `https://docs-${suffix}.example.test`, endpoint: `https://docs-${suffix}.example.test/preview`, paths: ["/s"] });
  assert.deepEqual((await api.get()).placeableApps.map((one) => [one.clientId, one.homepageUrl]), [[elsewhere, `https://docs-${suffix}.example.test/`]]);
});

test("Chat and Activity stand where the person puts them, and a save can't take them off: one that leaves them out keeps their spots", async ({ app, db, seed }) => {
  const events = installFakeIo(app.app);
  const person = await seed.human();
  const server = await seed.server({ owner: person });
  const api = client(app.baseUrl, person, server);

  // Moved: stored, read and pushed in that order; `places` (older clients) is the list without them.
  const moved = await api.patch({ places: ["tasks", "chat", "members", "activity"], placesVersion: 0 });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([desktopKeys(moved.body), keys(moved.body)], [["tasks", "chat", "members", "activity"], ["tasks", "members"]]);
  assert.deepEqual(await storedPlaces(db, server, person), { places: ["tasks", "chat", "members", "activity"], version: 1 });
  assert.deepEqual(desktopKeys(await api.get()), ["tasks", "chat", "members", "activity"]);
  const pushed = events.filter((event) => event.event === "rail_places:updated").at(-1)!.payload as PlacesBody;
  assert.deepEqual([desktopKeys(pushed), keys(pushed)], [["tasks", "chat", "members", "activity"], ["tasks", "members"]]);

  // An older client's save (it never sends them): each goes back right after the place it followed.
  const older = await api.patch({ places: ["members", "tasks"], placesVersion: 1 });
  assert.equal(older.status, 200, JSON.stringify(older.body));
  assert.deepEqual([desktopKeys(older.body), keys(older.body)], [["members", "activity", "tasks", "chat"], ["members", "tasks"]]);

  // Not removable: a save that leaves one out gets it back where it was, not an error.
  const without = await api.patch({ places: ["chat", "members", "tasks"], placesVersion: 2 });
  assert.equal(without.status, 200, JSON.stringify(without.body));
  assert.deepEqual(desktopKeys(without.body), ["chat", "members", "activity", "tasks"]);
  assert.deepEqual((await storedPlaces(db, server, person))?.places, ["chat", "members", "activity", "tasks"]);

  // The 409 carries the whole list too.
  const stale = await api.patch({ places: ["tasks"], placesVersion: 0 });
  assert.deepEqual([stale.status, desktopKeys(stale.body), keys(stale.body)], [409, ["chat", "members", "activity", "tasks"], ["members", "tasks"]]);

  // A list stored before they could move reads with both first; its first save stores them there.
  await db.update(serverMembers).set({ railPlaces: ["members", "tasks"] }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
  assert.deepEqual(desktopKeys(await api.get()), ["chat", "activity", "members", "tasks"]);
  const first = await api.patch({ places: ["tasks", "members"], placesVersion: 3 });
  assert.deepEqual([first.status, desktopKeys(first.body)], [200, ["chat", "activity", "tasks", "members"]]);
});

test("a kept place goes right after the nearest key before it that is still there, else first, in stored order", () => {
  const a = `app:${"a".repeat(8)}-0000-4000-8000-000000000000` as const;
  const b = `app:${"b".repeat(8)}-0000-4000-8000-000000000000` as const;
  assert.deepEqual(mergeKeptRailPlaces(["members", "tasks"], ["tasks", a, "members"], new Set([a])), ["members", "tasks", a]);
  assert.deepEqual(mergeKeptRailPlaces(["tasks"], [a, b, "members", "tasks"], new Set([a, b])), [a, b, "tasks"]);
  assert.deepEqual(mergeKeptRailPlaces(["apps"], ["members", a, b], new Set([a, b])), [a, b, "apps"], "nothing before them left: first, in order");
  assert.deepEqual(mergeKeptRailPlaces(["tasks", a], ["tasks", a], new Set([a])), ["tasks", a], "not added twice");
  assert.deepEqual(mergeKeptRailPlaces(["tasks"], ["tasks", a], new Set()), ["tasks"]);
});

test("merged-back keys don't count toward the 50-key cap: 50 sent plus 1 kept App, Chat and Activity is accepted and stored as 53", async ({ app, db, seed }) => {
  const events = installFakeIo(app.app);
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const server = await seed.server({ owner, members: [person] });
  const suffix = randomUUID().slice(0, 8);
  const usable: string[] = [];
  for (let index = 0; index < 50 - DEFAULT_PLACES.length; index += 1) {
    usable.push(await installedApp(db, owner, publisher, server, `https://cap-${index}-${suffix}.example.test/`));
  }
  const paused = await installedApp(db, owner, publisher, server, `https://cap-paused-${suffix}.example.test/`);
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.clientId, paused));
  await db.update(serverMembers).set({ railPlaces: [`app:${paused}`] }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
  const sent = [...DEFAULT_PLACES, ...usable.map((id) => `app:${id}`)];
  assert.equal(sent.length, 50);

  const res = await client(app.baseUrl, person, server).patch({ places: sent, placesVersion: 0 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(keys(res.body), sent, "the client gets back what it can see");
  const stored = await storedPlaces(db, server, person);
  assert.deepEqual(stored, { places: ["chat", "activity", `app:${paused}`, ...sent], version: 1 }, "stored as 53: the old list's Chat and Activity first, then the kept App");
  const pushed = events.filter((event) => event.event === "rail_places:updated").map((event) => (event.payload as PlacesBody).places.map((place) => place.key));
  assert.deepEqual(pushed, [sent], "the push carries only the filtered list");

  const over = await client(app.baseUrl, person, server).patch({ places: [...sent, "tasks"], placesVersion: 1 });
  assert.deepEqual([over.status, over.body.code], [400, "rail_places_invalid"], "the cap still counts what the client sends");
});

test("the merge and the write are at the same version: a change between the merge's read and the write is a 409 and writes nothing", async ({ app, db, seed }) => {
  const owner = await seed.human(); const person = await seed.human();
  const publisher = await seed.server({ owner });
  const server = await seed.server({ owner, members: [person] });
  const paused = await installedApp(db, owner, publisher, server, `https://race-${randomUUID().slice(0, 8)}.example.test/`);
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.clientId, paused));
  await db.update(serverMembers).set({ railPlaces: ["members", `app:${paused}`] }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
  const api = client(app.baseUrl, person, server);

  // A stale version is refused at the merge's own read.
  const stale = await api.patch({ places: ["tasks"], placesVersion: 3 });
  assert.deepEqual([stale.status, stale.body.code, stale.body.placesVersion, keys(stale.body)], [409, "RAIL_PLACES_VERSION_CONFLICT", 0, ["members"]], "filtered list in the 409");

  // Another client saves right after the merge read the list at version 0.
  type PgliteLike = { query: (query: string, ...rest: unknown[]) => Promise<unknown> };
  const pg = (db as unknown as { $client: PgliteLike }).$client;
  const originalQuery = pg.query.bind(pg);
  let raced = false;
  pg.query = (async (query: string, ...rest: unknown[]) => {
    const result = await originalQuery(query, ...rest);
    if (!raced && /"role"/.test(query) && /"rail_places_version"/.test(query) && !/rail_tab_order/.test(query)) {
      raced = true;
      await originalQuery(
        `UPDATE server_members SET rail_places = $1::json, rail_places_version = rail_places_version + 1 WHERE server_id = $2 AND user_id = $3`,
        [JSON.stringify(["apps", `app:${paused}`]), server.id, person.id],
      );
    }
    return result;
  }) as PgliteLike["query"];
  try {
    const res = await api.patch({ places: ["tasks"], placesVersion: 0, channelPanelTabOrder: ["files", "chat", "tasks"] });
    assert.ok(raced, "the merge read the stored list");
    assert.deepEqual([res.status, res.body.code, res.body.placesVersion, keys(res.body)], [409, "RAIL_PLACES_VERSION_CONFLICT", 1, ["apps"]]);
  } finally {
    pg.query = originalQuery;
  }
  assert.deepEqual(await storedPlaces(db, server, person), { places: ["apps", `app:${paused}`], version: 1 }, "the other client's list, nothing of this request");
  const [panel] = await db.select({ order: serverMembers.channelPanelTabOrder }).from(serverMembers)
    .where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
  assert.equal(panel?.order ?? null, null, "nor its other fields");
});
