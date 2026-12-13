/**
 * Closed trigger enum for `GET /api/messages/sync` observability
 * (#proj-frontend:#138 / #raft-botiverse-deployment:#431).
 *
 * Clients attach `?trigger=<value>` on each gap sync request; the server
 * normalizes unknown or absent values to `"unknown"` before recording
 * `messages.sync.read` so trace cardinality stays strictly bounded.
 */
export const MESSAGE_SYNC_TRIGGERS = [
  "heartbeat",
  "recovery",
  "system_resume",
  "rooms_joined",
  "channel_joined",
  "sync_resume",
  "owed_show",
  "live_gap",
  "rerun",
] as const;

export type MessageSyncTrigger = (typeof MESSAGE_SYNC_TRIGGERS)[number];
export type RecordedMessageSyncTrigger = MessageSyncTrigger | "unknown";

const MESSAGE_SYNC_TRIGGER_SET: ReadonlySet<string> = new Set(MESSAGE_SYNC_TRIGGERS);

export function normalizeMessageSyncTrigger(raw: unknown): RecordedMessageSyncTrigger {
  return typeof raw === "string" && MESSAGE_SYNC_TRIGGER_SET.has(raw)
    ? (raw as MessageSyncTrigger)
    : "unknown";
}
