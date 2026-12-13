// The closed-server purge's `count` reads on the read replica as
// raft_server_search_ro (services/closedServerPurge.ts). Its grant on
// app_artifacts (migration search_ro_artifacts_purge_count) is column-level:
// exactly what purgeArtifactsOfServer's `count` reads, no content column
// (Tenny, #proj-raft-computer:#55). The production migration chain on a fresh
// PGlite where the role exists, then the count as that role.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { test } from "vitest";
import { asServerId } from "@botiverse/raft-shared";
import type { Database } from "../../db/index";
import { migratePglite } from "../../db/pgliteMigrations";
import * as schema from "../../db/schema";
import { servers, users } from "../../db/schema";
import { purgeArtifactsOfServer } from "./purge";
import { artifactBlobs, artifactComments, artifactItems, artifactVersions } from "./schema";

const ROLE = "raft_server_search_ro";

/** What the role may read in app_artifacts: the count's columns, nothing else. */
const GRANTED = [
  "blobs.server_id",
  "blobs.size_bytes",
  "comments.item_id",
  "items.home_channel_id",
  "items.home_kind",
  "items.id",
  "items.server_id",
  "versions.item_id",
];

test("as raft_server_search_ro, the Artifacts purge count runs; content columns and every other column are refused", async () => {
  const client = new PGlite();
  try {
    // The role exists before the migrations, as it does on staging and production.
    await client.query(`CREATE ROLE ${ROLE} NOLOGIN`);
    await migratePglite(client);
    // isClosedServer reads public.servers; the role's public read is granted outside the migrations.
    await client.query(`GRANT SELECT (id, deleted_at) ON public.servers TO ${ROLE}`);
    const db = drizzle(client, { schema }) as unknown as Database;

    const [owner] = await db.insert(users).values({ email: `${randomUUID()}@example.test`, name: "Owner", passwordHash: "x" }).returning();
    const [server] = await db.insert(servers).values({ name: "Closed", slug: `closed-${randomUUID()}`, ownerId: owner!.id, deletedAt: new Date() }).returning();
    const serverId = asServerId(server!.id);
    const itemId = `pt_${randomUUID()}`;
    await db.insert(artifactItems).values({ id: itemId, serverId, urlKey: itemId, title: "secret title", homeKind: "server", createdByType: "user", createdById: owner!.id });
    await db.insert(artifactBlobs).values({ id: `b_${randomUUID()}`, serverId, sha256: "0".repeat(64), sizeBytes: 42, r2Key: "k" });
    const [version] = await db.insert(artifactVersions).values({
      id: `v_${randomUUID()}`, itemId, number: 1, entry: "index.html", spa: false, fileCount: 1, sizeBytes: 42,
      publishDigest: "digest", status: "published", publisherType: "user", publisherId: owner!.id, position: 1,
    }).returning();
    await db.insert(artifactComments).values({ id: `c_${randomUUID()}`, itemId, versionId: version!.id, authorType: "user", authorId: owner!.id, body: "secret body", position: 2 });

    // keepChannelIds too: the purgeable predicate then reads home_kind and home_channel_id.
    for (const keepChannelIds of [[], [randomUUID()]]) {
      const answer = await db.transaction(async (executor) => {
        await executor.execute(sql.raw(`SET LOCAL ROLE ${ROLE}`));
        return purgeArtifactsOfServer(serverId, { executor, limit: 0, mode: "count", keepChannelIds });
      });
      assert.deepEqual(answer, { remaining: true, counts: { artifacts: 1, versions: 1, comments: 1, blobs: 1, blobBytes: 42 } }, `kept ${keepChannelIds.length}`);
    }

    for (const query of [
      "SELECT body FROM app_artifacts.comments",
      "SELECT title FROM app_artifacts.items",
      "SELECT r2_key FROM app_artifacts.blobs",
      "SELECT entry FROM app_artifacts.versions",
      "SELECT * FROM app_artifacts.items",
      "SELECT count(*) FROM app_artifacts.version_files",
    ]) {
      await assert.rejects(client.transaction(async (tx) => {
        await tx.query(`SET LOCAL ROLE ${ROLE}`);
        await tx.query(query);
      }), /permission denied/, query);
    }

    const { rows: columns } = await client.query<{ col: string }>(
      `SELECT table_name || '.' || column_name AS col FROM information_schema.column_privileges
       WHERE grantee = $1 AND table_schema = 'app_artifacts' ORDER BY 1`,
      [ROLE],
    );
    assert.deepEqual(columns.map((row) => row.col), GRANTED, "exactly the count's columns, SELECT only");
    const { rows: tables } = await client.query(
      "SELECT table_name, privilege_type FROM information_schema.table_privileges WHERE grantee = $1 AND table_schema = 'app_artifacts'",
      [ROLE],
    );
    assert.deepEqual(tables, [], "no table-level privilege");
  } finally {
    await client.close();
  }
});
