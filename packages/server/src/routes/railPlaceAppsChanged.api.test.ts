import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { RAIL_PLACE_APPS_CHANGED_EVENT, type ListChangedEvent } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { oauthClientInstalls, oauthClients } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { setListChangedRealtimeIO } from "../services/listChangedRealtime";
import {
  createOAuthClient,
  installMarketplaceOAuthClient,
  uninstallMarketplaceOAuthClient,
  updateOAuthClient,
} from "../services/oauthService";
import { currentAppPermissions } from "../test/integration/appPermissions";

// rail_places:apps_changed (shared listChangedEvents.ts; #proj-mobile:#456): the Apps a member may put in their
// places on a server (railPlacesService.ts railPlaceApps) may have changed. `{ serverId }` only, to the server's room,
// once per server and transaction, after the commit. Every permission-updates:changed brings it along (installs,
// uninstalls, deletion, marketplace decisions); an App's homepage, return URL, name or icon and a new server-local App
// announce it themselves (its place opens its web entry: its homepage, on an origin it proved, serverAppOrigins). A client re-reads GET /servers/:id/sidebar-order on it.
const test = createApiTest();
const BASE = ["openid", "profile"];

/** The rail_places:apps_changed frames sent since the last take, as `room payload` lines, sorted. */
function captureAppsChanged(app: { app: { get(key: string): unknown } }) {
  const frames: string[] = [];
  setListChangedRealtimeIO({ to: (room: string) => ({ emit: (event: string, payload: ListChangedEvent) => {
    if (event === RAIL_PLACE_APPS_CHANGED_EVENT) frames.push(`${room} ${JSON.stringify(payload)}`);
    return true;
  } }) } as never);
  return {
    take: () => frames.splice(0).sort(),
    restore: () => setListChangedRealtimeIO(app.app.get("io") as never),
  };
}
const ping = (serverId: string) => `server:${serverId} ${JSON.stringify({ serverId })}`;

test("rail_places:apps_changed: an install, an uninstall, a new server-local App and an App's homepage, return URL or name ping the servers it stands on; other edits and a rollback don't", async ({ app, seed }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const publisher = await seed.server({ owner });
  const server = await seed.server({ owner, members: [member] });
  const elsewhere = await seed.server({ owner });
  const suffix = randomUUID().slice(0, 8);
  const [market] = await getDb().insert(oauthClients).values({
    serverId: publisher.id,
    createdByUserId: owner.id,
    clientId: `apps-changed-${suffix}`,
    clientSecretHash: createHash("sha256").update(randomUUID()).digest("hex"),
    appType: "third_party_global",
    publishStatus: "published",
    humanMarketplaceVisible: true,
    name: "Pinged",
    homepageUrl: `https://pinged-${suffix}.example.test/`,
    returnUrl: `https://pinged-${suffix}.example.test/callback`,
    allowedScopes: BASE,
  }).returning();
  const install = async () => installMarketplaceOAuthClient({
    serverId: server.id, clientId: market!.id, installedByUserId: owner.id, expected: { scopes: BASE, groups: [], textRevisionId: (await currentAppPermissions(market!.id)).textRevisionId },
  });
  const pings = captureAppsChanged(app);
  try {
    await assert.rejects(getDb().transaction(async () => {
      assert.ok(await install());
      assert.deepEqual(pings.take(), [], "nothing while the transaction is open");
      throw new Error("roll back");
    }), /roll back/);
    assert.deepEqual(pings.take(), [], "a rolled-back install pings nothing");

    assert.ok(await install());
    assert.deepEqual(pings.take(), [ping(server.id)], "an install: that server, with its id only");
    await getDb().insert(oauthClientInstalls).values({ serverId: elsewhere.id, clientId: market!.id, installedByUserId: owner.id, approvedScopes: BASE });

    // What its place shows or opens: every server it is installed on, and its own.
    const everywhere = [ping(publisher.id), ping(server.id), ping(elsewhere.id)].sort();
    assert.ok(await updateOAuthClient({ serverId: publisher.id, clientId: market!.id, homepageUrl: `https://moved-${suffix}.example.test/` }));
    assert.deepEqual(pings.take(), everywhere, "a homepage changed");
    // A published App's name waits for marketplace review (prompt text); one outside review (a private share) changes at once.
    await getDb().update(oauthClients).set({ publishStatus: "private" }).where(eq(oauthClients.id, market!.id));
    assert.ok(await updateOAuthClient({ serverId: publisher.id, clientId: market!.id, name: "Pinged Again" }));
    await getDb().update(oauthClients).set({ publishStatus: "published" }).where(eq(oauthClients.id, market!.id));
    assert.deepEqual(pings.take(), everywhere, "a name changed");
    // Not its place's (and not prompt text, whose change pings permission updates, which bring this along).
    assert.ok(await updateOAuthClient({ serverId: publisher.id, clientId: market!.id, name: "Pinged Again", privacyPolicyUrl: `https://privacy-${suffix}.example.test/` }));
    assert.deepEqual(pings.take(), [], "neither changed: no ping");

    // The member's places read it at once. A homepage alone proves nothing: off what they may place until the
    // return URL proves its origin; the homepage cleared takes it off again.
    const read = async () => {
      const res = await fetch(`${app.baseUrl}/api/servers/${server.id}/sidebar-order`, {
        headers: { Authorization: `Bearer ${await tokenForHuman(member.email)}`, "X-Server-Id": server.id },
      });
      assert.equal(res.status, 200);
      return (await res.json() as { placeableApps: Array<{ clientId: string; name: string }> }).placeableApps;
    };
    assert.deepEqual(await read(), [], "the moved homepage's origin is not one it proved");
    assert.ok(await updateOAuthClient({ serverId: publisher.id, clientId: market!.id, returnUrl: `https://moved-${suffix}.example.test/callback` }));
    assert.deepEqual(pings.take(), everywhere, "a return URL changed");
    assert.deepEqual((await read()).map((one) => [one.clientId, one.name]), [[market!.id, "Pinged Again"]]);
    assert.ok(await updateOAuthClient({ serverId: publisher.id, clientId: market!.id, homepageUrl: null }));
    assert.deepEqual(pings.take(), everywhere, "a homepage cleared");
    assert.deepEqual(await read(), []);

    assert.ok(await uninstallMarketplaceOAuthClient({ serverId: server.id, clientId: market!.id, revokedByUserId: owner.id }));
    assert.deepEqual(pings.take(), [ping(server.id)], "an uninstall: that server");

    // A server-local App stands in its server's places from its creation, when it has a homepage.
    await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, name: "Own", homepageUrl: `https://own-${suffix}.example.test/` });
    assert.deepEqual(pings.take(), [ping(server.id)], "a server-local App with a homepage: its server");
    await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, name: "Own Bot" });
    assert.deepEqual(pings.take(), [], "without one it can't stand in anyone's places");
  } finally {
    pings.restore();
  }
});
