import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BasicTracer, MemoryTraceSink, effectiveAllowedOAuthScopes } from "@botiverse/raft-shared";
import { eq, inArray } from "drizzle-orm";
import { getDb } from "../db/index";
import { oauthAppInstallationTokens, oauthClientInstalls } from "../db/schema";
import { dbTest } from "../test/integration/dbTest";
import type { createSeed } from "../test/integration/seed";
import { setDefaultTraceTracer } from "../tracing/semanticTrace";
import {
  APP_INSTALLATION_TOKEN_RETENTION_DAYS,
  pruneExpiredAppInstallationTokens,
} from "./appInstallationTokenRetention";
import {
  createAppOutboundPermissionRevision,
  updateAppInstallationGrant,
} from "./appOutboundPermissionService";
import { ensureCurrentTextRevision } from "./appPromptTextService";
import { createOAuthClient } from "./oauthService";

const DAY_MS = 24 * 60 * 60 * 1000;
const now = new Date("2026-11-23T12:00:00Z");

async function installFixture(seed: ReturnType<typeof createSeed>) {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const { client } = await createOAuthClient({
    serverId: server.id,
    name: `InstallTokenTest-${randomUUID().slice(0, 8)}`,
    description: "Fixture app for installation token retention and revocation tests.",
    returnUrl: "https://install-token.example.test/callback",
    createdByUserId: owner.id,
    appType: "third_party_global",
  });
  const [install] = await getDb().insert(oauthClientInstalls).values({
    clientId: client.id,
    serverId: server.id,
    installedByUserId: owner.id,
    status: "active",
    approvedGroups: ["agent"],
    subscribedEvents: [],
    grantRevision: 1,
    subscriptionRevision: 1,
  }).returning();
  return { owner, server, client, install: install! };
}

/** `expiresDaysAgo`: positive is in the past; negative is in the future. */
async function insertToken(
  install: typeof oauthClientInstalls.$inferSelect,
  expiresDaysAgo: number,
  revokedDaysAgo: number | null = null,
) {
  const [row] = await getDb().insert(oauthAppInstallationTokens).values({
    installationId: install.id,
    clientId: install.clientId,
    serverId: install.serverId,
    tokenHash: `fixture-hash-${randomUUID()}`,
    grantRevision: install.grantRevision,
    effectiveGroups: install.approvedGroups,
    audience: "raft:app-installation-api",
    expiresAt: new Date(now.getTime() - expiresDaysAgo * DAY_MS),
    revokedAt: revokedDaysAgo === null ? null : new Date(now.getTime() - revokedDaysAgo * DAY_MS),
  }).returning({ id: oauthAppInstallationTokens.id });
  return row!.id;
}

async function remaining(ids: string[]): Promise<string[]> {
  const rows = await getDb()
    .select({ id: oauthAppInstallationTokens.id })
    .from(oauthAppInstallationTokens)
    .where(inArray(oauthAppInstallationTokens.id, ids));
  return rows.map((row) => row.id).sort();
}

dbTest("retention deletes only installation tokens expired past 7 days (revoked or not), in batches, and traces", async ({ seed }) => {
  const { install } = await installFixture(seed);
  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));
  try {
    const expiredOld = [
      await insertToken(install, 45, null),
      await insertToken(install, 14, 14),
      await insertToken(install, APP_INSTALLATION_TOKEN_RETENTION_DAYS + 0.001, null),
    ];
    const atCutoff = await insertToken(install, APP_INSTALLATION_TOKEN_RETENTION_DAYS, null);
    const expiredRecently = await insertToken(install, 6, null);
    const revokedRecently = await insertToken(install, 2, 2);
    const live = await insertToken(install, -1, null);
    const liveRevoked = await insertToken(install, -1, 0);
    const kept = [atCutoff, expiredRecently, revokedRecently, live, liveRevoked];

    const result = await pruneExpiredAppInstallationTokens({ now, batchSize: 2, pauseMs: 0 });

    assert.equal(result.deleted, 3);
    assert.equal(result.batches, 2);
    assert.equal(result.yielded, false);
    assert.deepEqual(await remaining([...expiredOld, ...kept]), [...kept].sort());

    const events = sink.getAllLogEvents().filter((event) => event.name === "oauth_app_installation_tokens.retention");
    assert.equal(events.length, 1);
    assert.equal(events[0]!.attrs?.deleted, 3);
    assert.equal(events[0]!.attrs?.batches, 2);
    assert.equal(events[0]!.attrs?.yielded, false);

    const again = await pruneExpiredAppInstallationTokens({ now, batchSize: 2, pauseMs: 0 });
    assert.deepEqual([again.deleted, again.batches, again.yielded], [0, 1, false]);
  } finally {
    setDefaultTraceTracer(null);
  }
});

dbTest("retention stops when the time budget runs out and resumes oldest-first on the next tick", async ({ seed }) => {
  const { install } = await installFixture(seed);
  const newestOld = await insertToken(install, 10, null);
  const middleOld = await insertToken(install, 20, null);
  const oldestOld = await insertToken(install, 30, null);
  const fresh = await insertToken(install, 1, null);

  // Budget exhausted after one batch of 2: oldest two go first.
  const first = await pruneExpiredAppInstallationTokens({ now, batchSize: 2, pauseMs: 0, budgetMs: 0 });
  assert.deepEqual([first.deleted, first.batches, first.yielded], [2, 1, false]);
  assert.deepEqual(await remaining([newestOld, middleOld, oldestOld, fresh]), [newestOld, fresh].sort());

  // Next tick finishes the remaining expired row and preserves the fresh one.
  const second = await pruneExpiredAppInstallationTokens({ now, batchSize: 2, pauseMs: 0 });
  assert.deepEqual([second.deleted, second.batches, second.yielded], [1, 1, false]);
  assert.deepEqual(await remaining([newestOld, middleOld, oldestOld, fresh]), [fresh]);
});

dbTest("revokeInstallationTokens in appOutboundPermissionService only revokes unexpired tokens", async ({ seed }) => {
  const { owner, client, install } = await installFixture(seed);
  // Seed another server's installation so we test updateAppInstallationGrant separately
  // from createAppOutboundPermissionRevision (source server auto-sync + contraction).
  const otherOwner = await seed.human();
  const otherServer = await seed.server({ owner: otherOwner });
  const [otherInstall] = await getDb().insert(oauthClientInstalls).values({
    clientId: client.id,
    serverId: otherServer.id,
    installedByUserId: otherOwner.id,
    status: "active",
    approvedGroups: ["agent"],
    subscribedEvents: [],
    grantRevision: 1,
    subscriptionRevision: 1,
  }).returning();

  const insertRelative = async (
    targetInstall: typeof oauthClientInstalls.$inferSelect,
    offsetMs: number,
    revokedAt: Date | null = null,
  ) => {
    const [row] = await getDb().insert(oauthAppInstallationTokens).values({
      installationId: targetInstall.id,
      clientId: targetInstall.clientId,
      serverId: targetInstall.serverId,
      tokenHash: `fixture-hash-${randomUUID()}`,
      grantRevision: targetInstall.grantRevision,
      effectiveGroups: targetInstall.approvedGroups,
      audience: "raft:app-installation-api",
      expiresAt: new Date(Date.now() + offsetMs),
      revokedAt,
    }).returning({ id: oauthAppInstallationTokens.id });
    return row!.id;
  };

  // Path 1: createAppOutboundPermissionRevision (source install auto-sync)
  const earlierRevokedAt = new Date(Date.now() - 3_600_000);
  const srcExpired = await insertRelative(install, -60_000);
  const srcAlreadyRevoked = await insertRelative(install, 600_000, earlierRevokedAt);
  const srcLive = await insertRelative(install, 600_000);
  const rev1 = await createAppOutboundPermissionRevision({
    clientId: client.id,
    actor: { type: "human", id: owner.id },
    groups: ["agent", "server"],
    events: [],
  });
  assert.ok(rev1);

  const srcRows = await getDb().select().from(oauthAppInstallationTokens)
    .where(eq(oauthAppInstallationTokens.installationId, install.id));
  const srcRevoked = new Map(srcRows.map((row) => [row.id, row.revokedAt]));
  assert.equal(srcRevoked.get(srcExpired), null, "expired token on source install must not be touched");
  assert.equal(srcRevoked.get(srcAlreadyRevoked)?.getTime(), earlierRevokedAt.getTime(), "already-revoked live token must keep its original revokedAt");
  assert.ok(srcRevoked.get(srcLive) instanceof Date, "live token on source install must be revoked");

  // Path 2: updateAppInstallationGrant (installer server admin approves updated groups)
  const otherExpired = await insertRelative(otherInstall!, -120_000);
  const otherLive = await insertRelative(otherInstall!, 600_000);
  const text = await ensureCurrentTextRevision(getDb(), client.id);
  const updated = await updateAppInstallationGrant({
    installationId: otherInstall!.id,
    actorUserId: otherOwner.id,
    expected: {
      scopes: effectiveAllowedOAuthScopes(client.allowedScopes),
      groups: ["agent", "server"],
      textRevisionId: text.revisionId,
    },
  });
  assert.ok(updated);

  const otherRows = await getDb().select().from(oauthAppInstallationTokens)
    .where(eq(oauthAppInstallationTokens.installationId, otherInstall!.id));
  const otherRevoked = new Map(otherRows.map((row) => [row.id, row.revokedAt]));
  assert.equal(otherRevoked.get(otherExpired), null, "expired token on installer must not be touched");
  assert.ok(otherRevoked.get(otherLive) instanceof Date, "live token on installer must be revoked");

  // Path 3: createAppOutboundPermissionRevision contraction across active installs
  const contractExpired = await insertRelative(otherInstall!, -30_000);
  const contractLive = await insertRelative(otherInstall!, 600_000);
  const rev2 = await createAppOutboundPermissionRevision({
    clientId: client.id,
    actor: { type: "human", id: owner.id },
    groups: ["agent"],
    events: [],
  });
  assert.ok(rev2);

  const afterContract = await getDb().select().from(oauthAppInstallationTokens)
    .where(inArray(oauthAppInstallationTokens.id, [contractExpired, contractLive]));
  const contractMap = new Map(afterContract.map((row) => [row.id, row.revokedAt]));
  assert.equal(contractMap.get(contractExpired), null, "expired token must not be touched on group contraction");
  assert.ok(contractMap.get(contractLive) instanceof Date, "live token must be revoked on group contraction");
});
