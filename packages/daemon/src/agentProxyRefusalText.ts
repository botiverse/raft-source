// The sentences the agent credential proxy answers a `raft` command with from
// its own state (an inbox source that is sealed, an ack the Server did not
// take, a send whose freshness check was rate limited). The CLI prints each
// after `Error: ` as it comes, so every value in them is folded here
// (#wg-ax:#81): a source's id and a seal's owner and condition are stored as
// the caller gave them, a target is the caller's, and the Server's words are
// the Server's. A text file of refusalSentenceValues.structure.test.ts: the
// result of every function here is read.
import { workerOneLine as one, type AgentInboxSourceRef } from "@botiverse/raft-shared";

/** `reminder cccccccc-… revision 1`: the item as its source names it, for agent-facing errors. */
export function describeAppInboxItemForAgent(item: { sourceRef: AgentInboxSourceRef }): string {
  const { kind, id, revision } = item.sourceRef;
  return revision === undefined ? `${one(kind)} ${one(id)}` : `${one(kind)} ${one(id)} revision ${one(revision)}`;
}

/** An ack of a source a seal protects (`raft inbox seal`): who sealed it and until what, as they were given. */
export function inboxSourceSealedText(sourceId: string, seal: { owner: string; until: string }): string {
  return `Inbox source ${one(sourceId)} is sealed by ${one(seal.owner)} until ${one(seal.until)}; unseal it explicitly before acknowledging`;
}

/** An ack the Server did not take. `reason`: Raft's words, with the Server's own inside them. */
export function appSourceNotAcknowledgedText(reason: string, item: { sourceRef: AgentInboxSourceRef }): string {
  return `${one(reason)}; ${describeAppInboxItemForAgent(item)} is still not acknowledged.`;
}

/** `raft inbox read --target worker:<name>` of a Worker with no item. */
export function noInboxItemText(target: string): string {
  return `No inbox item ${one(target)}.`;
}

/** A send refused because the look for what is new was rate limited. `waitSeconds`: the Server's wait, when it gave one. */
export function freshnessCheckRateLimitedText(target: string, waitSeconds: number | undefined): string {
  const again = waitSeconds === undefined ? "shortly" : `in ${Number(waitSeconds)} second${waitSeconds === 1 ? "" : "s"}`;
  return `Couldn't check ${one(target)} for new messages before sending, because this agent is reading message history too often; nothing was sent. Try again ${again}.`;
}
