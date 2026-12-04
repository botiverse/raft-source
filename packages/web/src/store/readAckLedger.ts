/**
 * The newest read of each conversation the server acknowledged to this tab
 * (`/read`, or `/read-all` from Mark as Read / a sidebar click), with the read
 * state version it answered. Opening a conversation reaches the read cursor
 * sync from several places (the first page landing, the scroll reaching the
 * bottom, the gap read after sync:resume, focus catch-up), mostly with the same
 * newest seq; once one read of it is acknowledged the others are no-ops on the
 * server (row_read never moves the read point back), so they are not sent.
 */
import { getAcceptedReadState } from "./readStateSync";

const ackedReads = new Map<string, { maxReadSeq: number; readStateVersion: number }>();

/** Mark as Unread is going out for `channelId`: its acknowledged reads no longer stand. */
export function forgetAckedRead(channelId: string): void {
  ackedReads.delete(channelId);
}

/** A server reset or another person signed in: nothing acknowledged before says anything now. */
export function clearAckedReads(): void {
  ackedReads.clear();
}

/**
 * Records an acknowledged read. `sentAs` is the identity (server epoch and
 * user) the read was sent as and `currentIdentity` the one now: an ack that
 * lands after a server or user change is not remembered. An answer without a
 * version (an older server) never counts as acknowledged.
 */
export function rememberAckedRead(channelId: string, maxReadSeq: unknown, readStateVersion: unknown, sentAs: string, currentIdentity: string): void {
  if (sentAs !== currentIdentity) return;
  const seq = Number(maxReadSeq);
  const version = Number(readStateVersion);
  if (!Number.isSafeInteger(seq) || seq <= 0 || !Number.isSafeInteger(version) || version <= 0) return;
  const previous = ackedReads.get(channelId);
  if (previous && previous.readStateVersion > version) return;
  ackedReads.set(channelId, { maxReadSeq: seq, readStateVersion: version });
}

/**
 * Whether the server already acknowledged a read of `channelId` through `seq`
 * that nothing since has undone. A newer accepted read state that puts the
 * read point before `seq`, or any mark as unread (here or on another device),
 * means the read must be sent again.
 */
export function readAlreadyAcked(serverId: string | null | undefined, channelId: string, seq: number): { maxReadSeq: number } | null {
  const ack = ackedReads.get(channelId);
  if (!ack || ack.maxReadSeq < seq) return null;
  const accepted = getAcceptedReadState(serverId, channelId);
  if (accepted && (accepted.markedUnread || (accepted.readStateVersion > ack.readStateVersion && accepted.maxReadSeq < seq))) return null;
  return ack;
}
