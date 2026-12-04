import type { ArtifactCommentId, ArtifactShownActor } from "@botiverse/raft-shared";

/**
 * Pure state model for the phone Artifact page's talk bar and solid status line
 * (#proj-mobile:#366, #proj-mobile:#376, raft-design #1435 + msg=625d00a4).
 *
 * Priority order (one sentence at a time, first match wins):
 *   1. Drafts failed to load (Retry)
 *   2. Drafts failed to send (Retry)
 *   3. Author agent is working on comments (requires server `agent_working` signal)
 *   4. Author agent published a new version (dismissed on tap or page close)
 *   5. Author agent replied to a comment (dismissed on tap or page close)
 *   6. Unsent drafts ("N drafts · Send")
 *   7. Comment sent to author agent ("Sent to {name}", stays until superseded or page close)
 *
 * Notice that unsent drafts (6) sit ABOVE "Sent to {name}" (7), while active agent states (3-5)
 * sit ABOVE unsent drafts (Kirby & Jasper, #proj-mobile msg=625d00a4).
 */
export interface PhoneStatusInput {
  author: Pick<ArtifactShownActor, "type" | "displayName"> & { id?: string };
  draftsFailed: boolean;
  draftsSendFailed: boolean;
  agentWorking: boolean;
  agentPublished: {
    version: number;
    note: string | null;
    replyCommentId: ArtifactCommentId | null;
  } | null;
  agentReplied: {
    commentId: ArtifactCommentId;
  } | null;
  draftCount: number;
  sentCommentId: ArtifactCommentId | null;
}

export type PhoneStatusLine =
  | { kind: "drafts-load-failed" }
  | { kind: "drafts-send-failed" }
  | { kind: "agent-working"; commentId: ArtifactCommentId | null }
  | { kind: "agent-published"; version: number; note: string | null; replyCommentId: ArtifactCommentId | null }
  | { kind: "agent-replied"; commentId: ArtifactCommentId }
  | { kind: "drafts"; count: number }
  | { kind: "sent"; commentId: ArtifactCommentId };

export function resolvePhoneStatusLine(input: PhoneStatusInput): PhoneStatusLine | null {
  if (input.draftsFailed) return { kind: "drafts-load-failed" };
  if (input.draftsSendFailed) return { kind: "drafts-send-failed" };
  const isAgent = input.author.type === "agent";
  if (isAgent && input.agentWorking) {
    return { kind: "agent-working", commentId: input.sentCommentId };
  }
  if (isAgent && input.agentPublished) {
    return { kind: "agent-published", ...input.agentPublished };
  }
  if (isAgent && input.agentReplied) {
    return { kind: "agent-replied", commentId: input.agentReplied.commentId };
  }
  if (input.draftCount > 0) {
    return { kind: "drafts", count: input.draftCount };
  }
  if (isAgent && input.sentCommentId !== null) {
    return { kind: "sent", commentId: input.sentCommentId };
  }
  return null;
}

/**
 * Whether the phone talk-bar layout applies (5-control head, bottom talk bar,
 * Details Linked-from row, no bottom backlinks strip, no floating drafts bar):
 * never in the App's Desktop mode (`hostDesktop`) and never in wide/split-pane
 * layouts where the App declares `hostHead` (Lagoon, Kirby, #proj-mobile:388d92ed).
 */
export function isPhoneTalkBarLayout({ phone, hostDesktop, hostHead }: {
  phone: boolean;
  hostDesktop: boolean;
  hostHead: number | null;
}): boolean {
  return phone && !hostDesktop && hostHead === null;
}
