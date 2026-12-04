// Comment mode's drafts (batch review, design v8: deliverables/artifact-comments-interaction
// states.md), with workspace_artifacts_v0 (no flag of its own): a person's comments on one Artifact, kept on
// the server and seen only by them (S8, shared workspaceArtifacts.ts `ArtifactCommentDraft`),
// written one by one in comment mode and posted together as one review. The routes are the
// Artifact source's (`reviewDrafts`, `createReviewDraft`, …, `submitReview`); what is here is
// the web's reading of their answers.
import type { IntlShape } from "react-intl";
import { ARTIFACT_DRAFT_TTL_DAYS, ARTIFACT_DRAFT_WARN_AFTER_DAYS, currentTimeMs, showableRefusalSentence } from "@botiverse/raft-shared";
import type { ArtifactCommentDraft, ArtifactCommentDraftInput, ArtifactCommentPart, ArtifactReviewRejected } from "@botiverse/raft-shared";

import { actorKey } from "./artifactComments";
import { formatNameList } from "./artifactNameList";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The code of a submit's refusal (ArtifactReviewRejected): the one a comment would have got. */
export type ArtifactReviewRejectCode = ArtifactReviewRejected["code"];

/**
 * Why the server refused this draft (on a batch submit or a single-draft send), as a person reads
 * it: the code, with its typed details (ArtifactReviewRejected). A mention refused names who, by
 * the names the draft shows (never ids), as the single-comment box says it.
 */
export function draftReason(rejection: ArtifactReviewRejected, draft: ArtifactCommentDraft, intl: IntlShape): string {
  const { formatMessage } = intl;
  // A refused mention names who, from the data (details.actors), by the names the draft shows.
  if (rejection.code !== "MENTION_NOT_VISIBLE") {
    // The server's sentence (these codes only picked wording, #wg-ax:#13 P3).
    const sentence = showableRefusalSentence(rejection.error);
    if (sentence) return sentence;
  }
  // refusal-ok: the local lines below are the fallback for a rejection without a sentence.
  switch (rejection.code) {
    case "MENTION_NOT_VISIBLE": {
      const refused = new Set(rejection.details.actors.map(actorKey));
      const names = [...new Set(draft.body.flatMap((part) => (part.type === "mention" && refused.has(actorKey(part.actor)) ? [part.actor.displayName] : [])))];
      return names.length > 0
        ? formatMessage({ id: "artifacts.comments.errorMentionNotVisible" }, { names: formatNameList(intl, names), count: names.length })
        : formatMessage({ id: "artifacts.review.rejected.mentionNotVisible" });
    }
    case "FIELD_TOO_LONG":
      return rejection.details.field === "body"
        ? formatMessage({ id: "artifacts.review.rejected.tooLong" }, { limit: rejection.details.limit })
        : formatMessage({ id: "artifacts.review.rejected.invalid" });
    case "TOO_MANY_MENTIONS":
      return formatMessage({ id: "artifacts.review.rejected.tooManyMentions" }, { limit: rejection.details.limit });
    case "FILE_NOT_FOUND":
      return formatMessage({ id: "artifacts.review.rejected.fileNotFound" });
    case "VERSION_NOT_FOUND":
      return formatMessage({ id: "artifacts.review.rejected.versionNotFound" });
    case "COMMENT_NOT_FOUND":
      return formatMessage({ id: "artifacts.review.rejected.replyParentGone" });
    case "INVALID_PATH":
    case "INVALID_REQUEST":
      // What the draft keeps no longer passes as a comment (the rules tightened since it was saved).
      return formatMessage({ id: "artifacts.review.rejected.invalid" });
  }
}

/** Days until a draft is gone, rounded up (1 on its last day, 0 once it is due), from its `expiresAt`. */
export function draftDaysLeft(draft: Pick<ArtifactCommentDraft, "expiresAt">, now = currentTimeMs()): number {
  return Math.max(0, Math.ceil((Date.parse(draft.expiresAt) - now) / DAY_MS));
}

/** From ARTIFACT_DRAFT_WARN_AFTER_DAYS after its last change (`expiresAt` less the days left then), the review says when it goes. */
export function draftExpiresSoon(draft: Pick<ArtifactCommentDraft, "expiresAt">, now = currentTimeMs()): boolean {
  return Date.parse(draft.expiresAt) - now <= (ARTIFACT_DRAFT_TTL_DAYS - ARTIFACT_DRAFT_WARN_AFTER_DAYS) * DAY_MS;
}

/** A body as the draft and submit routes take it: mentions by type and id only. */
export const draftInputBody = (body: readonly ArtifactCommentPart[]): ArtifactCommentDraftInput["body"] =>
  body.map((part) => (part.type === "text" ? part : { type: "mention", actor: { type: part.actor.type, id: part.actor.id } }));

/** A submit attempt's key: a uuid, 36 of the contract's 1–64 `A-Z a-z 0-9 _ -`. */
export function newReviewClientKey(): string {
  return crypto.randomUUID();
}
