// The one place a message row's edit and delete times become the fields an
// agent reads (`edited=<UTC>` / `deleted=<UTC>` in the message header;
// packages/shared agentMessageChangeHeaderSlots prints them).
//
// - Edit time: `message_mutation_states.edited_at`, written only by an
//   author's edit through message edit (messageBodyWriter editPlainAuthorBody).
//   A card's replacement (`message_card.updated_at`, printed `updated=`) and a
//   mirrored Slack edit do not write it, so neither is ever marked edited here.
// - Delete time: `messages.deleted_at` (an author's deletion, or an owner's
//   retraction of a message their assistant sent). The row's content is then
//   the placeholder sentence the deletion stored: no text of the message is
//   left in the row to send.
//
// Every mapper that builds a message an agent reads spreads this function's
// result; agentMessageChangeFields.readPaths.contract.test.ts fails when one
// does not.

import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { messageMutationStates } from "../db/schema";

/** What the fields are read from: an enriched message row (`editedAt` from its mutation state) or a bare `messages` row (no `editedAt`). */
export type AgentMessageChangeRow = { editedAt?: Date | string | null; deletedAt?: Date | string | null };

function isoTime(value: Date | string | null | undefined): string | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  return typeof value === "string" && value ? value : undefined;
}

/**
 * `edited_at` / `deleted_at` (or `editedAt` / `deletedAt` where the envelope's
 * other fields are camelCase): ISO times, each present only when set. Reads
 * only the row, with no query.
 */
export function agentMessageChangeFields(row: AgentMessageChangeRow, shape: "snake"): { edited_at?: string; deleted_at?: string };
export function agentMessageChangeFields(row: AgentMessageChangeRow, shape: "camel"): { editedAt?: string; deletedAt?: string };
export function agentMessageChangeFields(row: AgentMessageChangeRow, shape: "snake" | "camel") {
  const editedAt = isoTime(row.editedAt);
  const deletedAt = isoTime(row.deletedAt);
  return shape === "snake"
    ? { ...(editedAt && { edited_at: editedAt }), ...(deletedAt && { deleted_at: deletedAt }) }
    : { ...(editedAt && { editedAt }), ...(deletedAt && { deletedAt }) };
}

/** A bare `messages` row with its edit time read from its mutation state: for the one late delivery that does not enrich its row. */
export async function withMessageEditedAt<T extends { id: string }>(row: T): Promise<T & { editedAt: Date | null }> {
  const [state] = await getDb().select({ editedAt: messageMutationStates.editedAt }).from(messageMutationStates)
    .where(eq(messageMutationStates.messageId, row.id)).limit(1);
  return { ...row, editedAt: state?.editedAt ?? null };
}
