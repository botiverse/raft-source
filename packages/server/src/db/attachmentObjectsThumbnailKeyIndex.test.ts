import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { dbTest as test } from "../test/integration/dbTest";
import { getDb } from "./index";
import {
  evaluatePostMigrationIndexes,
  POST_MIGRATION_INDEXES,
  readObservedIndexes,
} from "./postMigrationIndexes";

test("idx_attachment_objects_thumbnail_key is valid and both split sibling queries use their indexes", async ({ db: _db }) => {
  const db = getDb();

  const spec = POST_MIGRATION_INDEXES.find((entry) => entry.name === "idx_attachment_objects_thumbnail_key");
  assert.ok(spec, "idx_attachment_objects_thumbnail_key must be registered in POST_MIGRATION_INDEXES");

  const query = async (text: string, params: readonly unknown[] = []) => {
    const res = await db.execute(sql.raw(text.replace(/\$(\d+)/g, (_, idx) => {
      const value = params[Number(idx) - 1];
      if (Array.isArray(value)) {
        return `ARRAY[${value.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(",")}]::text[]`;
      }
      return `'${String(value).replace(/'/g, "''")}'`;
    })));
    return { rows: res.rows as Array<Record<string, unknown>> };
  };

  const observed = await readObservedIndexes(query, [spec]);
  const [state] = evaluatePostMigrationIndexes(observed, [spec]);
  assert.equal(state?.state, "ok", JSON.stringify(state));

  // Verify PostgreSQL plans both split sibling lookups via Index Scan / Bitmap Index Scan
  // (when sequential scan is disabled on an empty test table).
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);

    const storagePlan = await tx.execute(sql`
      EXPLAIN
      SELECT id, storage_key, thumbnail_key, mime_type
        FROM attachment_objects
       WHERE lifecycle_state <> 'deleted'
         AND storage_key IN ('attachments/v2/00000000-0000-4000-8000-000000000001/server/00000000-0000-4000-8000-000000000002/a.png')
    `);
    const storagePlanText = (storagePlan.rows as Array<Record<string, string>>)
      .map((row) => Object.values(row)[0])
      .join("\n");
    assert.match(storagePlanText, /idx_attachment_objects_storage_key/, storagePlanText);

    const thumbPlan = await tx.execute(sql`
      EXPLAIN
      SELECT id, storage_key, thumbnail_key, mime_type
        FROM attachment_objects
       WHERE lifecycle_state <> 'deleted'
         AND thumbnail_key IN ('attachments/v2/thumbs/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002.webp')
    `);
    const thumbPlanText = (thumbPlan.rows as Array<Record<string, string>>)
      .map((row) => Object.values(row)[0])
      .join("\n");
    assert.match(thumbPlanText, /idx_attachment_objects_thumbnail_key/, thumbPlanText);
  });
});
