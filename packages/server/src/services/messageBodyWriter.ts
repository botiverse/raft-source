import { isDeepStrictEqual } from "node:util";
import { and, type SQL, eq, getTableColumns, sql } from "drizzle-orm";
import { messageOwnerSql, resolveShadowOwner, isShadowFallback, recordLegacyRows, ShadowFailure, StaleMessageEnvelope, type MatchEnvelope, type PreparedMessageEnvelope } from "./messageShadowWrite";
import { holdShadowForRole, messageShadowRole } from "./messageShadowRole";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { stripLeadingBom, stripLeadingBomIfString } from "@botiverse/raft-shared";
import type { DatabaseExecutor } from "../db/index";
import { messages } from "../db/schema";

// Keep the caller's transaction, conflict policy, predicate and RETURNING
// projection. Only this module constructs a production message body write.
//
// Every body written here loses a leading U+FEFF (stripLeadingBom): Windows
// agents piping text in send one, and no message is meant to start with it.
// The send routes strip it before their checks too; this is where a stored
// body is guaranteed not to start with one (sends, edits, every other writer).
export function insertMessageBody(executor: DatabaseExecutor, row: typeof messages.$inferInsert) {
  return executor.insert(messages).values({
    ...row,
    content: stripLeadingBom(row.content),
    searchText: stripLeadingBomIfString(row.searchText),
  });
}

export function updateMessageBody(
  executor: DatabaseExecutor,
  fields: PgUpdateSetSource<typeof messages> & { content: string },
) {
  return executor.update(messages).set({
    ...fields,
    content: stripLeadingBom(fields.content),
    ...("searchText" in fields ? { searchText: stripLeadingBomIfString(fields.searchText) } : {}),
  });
}

/** The caller holds the channel writer fence and owns the insert transaction. */
export async function insertChatBody(executor: DatabaseExecutor, row: typeof messages.$inferInsert,
  envelope: PreparedMessageEnvelope | undefined, ignoreConflict: boolean) {
  if (!envelope) {
    const query = insertMessageBody(executor, row);
    const rows = await (ignoreConflict ? query.onConflictDoNothing().returning() : query.returning());
    recordLegacyRows(rows.length);
    return rows;
  }
  const content = stripLeadingBom(row.content);
  const searchText = stripLeadingBomIfString(row.searchText) ?? null;
  if (content !== envelope.fields.content || searchText !== envelope.fields.search_text
      || (row.actionMetadata == null ? null : JSON.stringify(row.actionMetadata)) !== envelope.fields.action_metadata
      || envelope.revision !== "1") throw new ShadowFailure("mismatch");
  const values = { ...row, content, searchText, id: envelope.id };
  const columns = getTableColumns(messages);
  const names = [];
  const params = [];
  for (const [field, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const column = columns[field as keyof typeof columns];
    names.push(sql.identifier(column.name));
    params.push(sql.param(value, column));
  }
  const result = await executor.execute<{ allowed: boolean; valid: boolean; id: string | null }>(sql`
    WITH permitted AS MATERIALIZED (SELECT ${messageShadowRole} AS allowed), active_key AS MATERIALIZED (
      SELECT k.owner_server_id FROM message_keys.message_owner_keys k, permitted
      WHERE permitted.allowed AND k.owner_server_id = ${envelope.owner}::uuid
        AND k.owner_server_id = ${messageOwnerSql(row.channelId)}
        AND k.key_version = ${envelope.version}::bigint AND k.key_state = 'active' FOR SHARE OF k
    ), inserted AS (
      INSERT INTO messages (${sql.join(names, sql`, `)}, key_owner_server_id, body_revision, body_ciphertext)
      SELECT ${sql.join(params, sql`, `)}, owner_server_id, 1, ${envelope.bytes} FROM active_key
      ${ignoreConflict ? sql`ON CONFLICT DO NOTHING` : sql``} RETURNING id
    ) SELECT allowed, EXISTS (SELECT FROM active_key) AS valid, (SELECT id FROM inserted) AS id FROM permitted`);
  const status = result.rows[0];
  if (!status?.allowed) { holdShadowForRole(); throw new ShadowFailure("role"); }
  if (!status.valid) throw new StaleMessageEnvelope();
  if (!status.id) return [];
  return executor.select().from(messages).where(eq(messages.id, status.id));
}

export async function insertForwardBody(executor: DatabaseExecutor, row: typeof messages.$inferInsert,
  id: string, match: MatchEnvelope | undefined) {
  if (!match) return insertChatBody(executor, row, undefined, true);
  const owner = await resolveShadowOwner(executor, row.channelId);
  const envelope = match({ owner, id, revision: "1", fields: {
    content: stripLeadingBom(row.content), search_text: stripLeadingBomIfString(row.searchText) ?? null,
    action_metadata: row.actionMetadata == null ? null : JSON.stringify(row.actionMetadata),
  } });
  return insertChatBody(executor, row, envelope, true);
}

export async function editMessageBody(executor: DatabaseExecutor, id: string,
  fields: { content: string; searchText: string; actionMetadata?: unknown; updatedAt: Date; deletedAt?: Date },
  predicate: SQL | undefined, match: MatchEnvelope | undefined, hasEnvelopeColumns = false): Promise<{id: string}[]> {
  const where = predicate ?? sql`true`;
  if (!match && (hasEnvelopeColumns || isShadowFallback())) {
    const content = stripLeadingBom(fields.content);
    const search = stripLeadingBom(fields.searchText);
    const metadata = fields.actionMetadata == null ? null : JSON.stringify(fields.actionMetadata);
    const changed = sql`(content IS DISTINCT FROM ${content} OR search_text IS DISTINCT FROM ${search}
      ${"actionMetadata" in fields ? sql`OR action_metadata::jsonb IS DISTINCT FROM ${metadata}::jsonb` : sql``})`;
    const result = await executor.execute<{id: string}>(sql`UPDATE messages SET
      content = ${content}, search_text = ${search}, updated_at = ${fields.updatedAt.toISOString()},
      ${"actionMetadata" in fields ? sql`action_metadata = ${metadata}::json,` : sql``}
      ${fields.deletedAt ? sql`deleted_at = ${fields.deletedAt.toISOString()},` : sql``}
      body_revision = body_revision + CASE WHEN ${changed} THEN 1 ELSE 0 END,
      body_ciphertext = CASE WHEN ${changed} THEN NULL ELSE body_ciphertext END
      WHERE id = ${id}::uuid AND ${where} RETURNING id`);
    recordLegacyRows(result.rows.length);
    return result.rows;
  }
  if (!match) {
    const updated = await updateMessageBody(executor, fields).where(and(eq(messages.id, id), where)).returning({ id: messages.id });
    recordLegacyRows(updated.length);
    return updated;
  }
  const read = await executor.execute<{
    channel_id: string; owner: string | null; revision: string; content: string; search_text: string | null; action_metadata: unknown;
  }>(sql`SELECT channel_id, key_owner_server_id AS owner, body_revision::text AS revision, content, search_text, action_metadata
    FROM messages WHERE id = ${id}::uuid AND ${where} FOR UPDATE`);
  const row = read.rows[0];
  if (!row) return [];
  // Legacy rows acquire an owner on their first encrypted write.
  const owner = row.owner ?? await resolveShadowOwner(executor, row.channel_id);
  const content = stripLeadingBom(fields.content);
  const search = stripLeadingBom(fields.searchText);
  const metadata = "actionMetadata" in fields ? fields.actionMetadata : row.action_metadata;
  const changed = content !== row.content || search !== row.search_text
    || !isDeepStrictEqual(metadata, row.action_metadata);
  const revision = (BigInt(row.revision) + (changed ? 1n : 0n)).toString();
  const envelope = match({ owner, id, revision, fields: { content, search_text: search,
    action_metadata: metadata == null ? null : JSON.stringify(metadata) } });
  if (!envelope) return editMessageBody(executor, id, fields, predicate, undefined, hasEnvelopeColumns);
  const result = await executor.execute<{ allowed: boolean; id: string | null }>(sql`
    WITH permitted AS MATERIALIZED (SELECT ${messageShadowRole} AS allowed), active_key AS MATERIALIZED (
      SELECT k.owner_server_id FROM message_keys.message_owner_keys k, permitted WHERE permitted.allowed
        AND k.owner_server_id = ${owner}::uuid AND k.key_version = ${envelope.version}::bigint
        AND k.key_state = 'active' FOR SHARE OF k
    ), updated AS (
      UPDATE messages SET content = ${content}, search_text = ${search}, updated_at = ${fields.updatedAt.toISOString()},
        ${"actionMetadata" in fields ? sql`action_metadata = ${metadata == null ? null : JSON.stringify(metadata)}::json,` : sql``}
        ${fields.deletedAt ? sql`deleted_at = ${fields.deletedAt.toISOString()},` : sql``}
        body_revision = ${revision}::bigint, key_owner_server_id = active_key.owner_server_id,
        body_ciphertext = ${envelope.bytes} FROM active_key
      WHERE messages.id = ${id}::uuid AND body_revision = ${row.revision}::bigint
        AND key_owner_server_id IS NOT DISTINCT FROM ${row.owner}::uuid
        AND COALESCE(key_owner_server_id, ${messageOwnerSql(row.channel_id)}) = active_key.owner_server_id AND ${where}
      RETURNING messages.id
    ) SELECT allowed, (SELECT id FROM updated) AS id FROM permitted`);
  if (!result.rows[0]?.allowed) { holdShadowForRole(); throw new ShadowFailure("role"); }
  if (!result.rows[0].id) throw new StaleMessageEnvelope();
  return [{ id }];
}

/** v0 runs on unmodified messages tables and on databases with #44's optional columns. */
export async function hasMessageEnvelopeColumn(executor: DatabaseExecutor) {
  const schema = await executor.execute<{ ready: boolean }>(sql`SELECT EXISTS (
    SELECT FROM pg_catalog.pg_attribute WHERE attrelid = 'public.messages'::regclass
      AND attname = 'body_ciphertext' AND NOT attisdropped) AS ready`);
  return schema.rows[0]?.ready === true;
}

export async function archiveMessageRevision(
  executor: DatabaseExecutor, id: string, revision: string, content: string, editor: { type: "user" | "agent"; id: string },
  requestId: string, requestHash: string, receivedAt: Date, readAgentCount: number,
) {
  // Admission has verified plaintext under the messages row lock.
  await executor.execute(sql`
    INSERT INTO message_revisions (message_id, revision, content, editor_user_id, editor_agent_id,
      request_id, request_hash, created_at, read_agent_count)
    VALUES (${id}::uuid, ${revision}::bigint, ${content}, ${editor.type === "user" ? editor.id : null}::uuid,
      ${editor.type === "agent" ? editor.id : null}::uuid, ${requestId}, ${requestHash}, ${receivedAt.toISOString()}, ${readAgentCount})`);
}

/** The parent message row serializes the first write too, before a state row exists. */
export async function editPlainAuthorBody(executor: DatabaseExecutor, id: string, content: string, searchText: string, now: Date) {
  await editMessageBody(executor, id, { content, searchText, updatedAt: now }, undefined, undefined, await hasMessageEnvelopeColumn(executor));
  const result = await executor.execute<{revision: string}>(sql`
    INSERT INTO message_mutation_states(message_id, body_revision, edited_at)
    VALUES (${id}::uuid, 2, ${now.toISOString()})
    ON CONFLICT (message_id) DO UPDATE SET body_revision = message_mutation_states.body_revision + 1,
      edited_at = EXCLUDED.edited_at RETURNING body_revision::text AS revision`);
  return result.rows[0]!.revision;
}

export async function deleteMessageBody(executor: DatabaseExecutor, id: string, placeholder: string, now: Date,
  source: "owner" | "author", preserveMetadata = false) {
  const optionalEnvelope = await hasMessageEnvelopeColumn(executor)
    ? sql`body_revision = body_revision + CASE WHEN content IS DISTINCT FROM ${placeholder}
      OR search_text IS DISTINCT FROM '' ${preserveMetadata ? sql`` : sql`OR action_metadata IS NOT NULL`}
      THEN 1 ELSE 0 END, body_ciphertext = NULL,` : sql``;
  const result = await executor.execute<{ id: string }>(sql`
    UPDATE messages SET content = ${placeholder}, search_text = '', ${preserveMetadata ? sql`` : sql`action_metadata = NULL,`}
      ${optionalEnvelope} deleted_at = ${now.toISOString()}, updated_at = ${now.toISOString()}
    WHERE id = ${id}::uuid AND deleted_at IS NULL RETURNING id`);
  if (result.rows.length) {
    await executor.execute(sql`DELETE FROM message_revisions WHERE message_id = ${id}::uuid`);
    await executor.execute(sql`INSERT INTO message_mutation_states(message_id, body_revision, deleted_by)
      VALUES (${id}::uuid, 2, ${source})
      ON CONFLICT (message_id) DO UPDATE SET body_revision = message_mutation_states.body_revision + 1,
        deleted_by = EXCLUDED.deleted_by`);
  }
  return result.rows;
}
