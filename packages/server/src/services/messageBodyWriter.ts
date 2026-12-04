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
