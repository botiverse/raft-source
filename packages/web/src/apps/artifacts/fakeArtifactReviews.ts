import {
  ARTIFACT_DRAFT_MAX_PER_ARTIFACT,
  ARTIFACT_DRAFT_TTL_DAYS,
  ARTIFACT_REVIEW_DRAFT_SUMMARIES_MAX,
  asArtifactCommentDraftId,
  asArtifactReviewId,
  currentTimeMs,
} from "@botiverse/raft-shared";
import type {
  ArtifactComment,
  ArtifactCommentDraft,
  ArtifactCommentDraftId,
  ArtifactCommentId,
  ArtifactCommentPart,
  ArtifactId,
  ArtifactReviewDraftSent,
  ArtifactReviewDraftSummary,
  ArtifactReviewId,
  ArtifactReviewRejected,
  ArtifactWebCommentInput,
  ArtifactWebCommentsPage,
  ArtifactWebErrorDetails,
} from "@botiverse/raft-shared";

import type { ArtifactApiError, ArtifactSource } from "./artifactApi";
import { ME } from "./fakeArtifactActors";
import { claimFakeCommentImages, releaseFakeCommentImages } from "./fakeArtifactCommentImages";
import { reopenFakeThreadOf } from "./fakeArtifactResolutions";

const DAY_MS = 24 * 60 * 60 * 1000;
const drafts = new Map<ArtifactId, ArtifactCommentDraft[]>();
/** Reviews posted under a clientKey: the same key answers them again (200), as the server's do. */
const reviewsByKey = new Map<string, { digest: string; comments: ArtifactComment[] }>();
/** Posted reviews, as the server keeps them: whose Artifact, its summary (a comment of its own), who and when. */
const reviews = new Map<ArtifactReviewId, { artifact: ArtifactId; summary: ArtifactCommentId | null; createdAt: string }>();
let nextReviewNumber = 1;
let nextDraftNumber = 1;

function draftUuid(): ArtifactCommentDraftId {
  return asArtifactCommentDraftId(`00000000-0000-4000-8000-${String(nextDraftNumber++).padStart(12, "0")}`);
}

/** The person's live drafts on the Artifact (an expired one is gone, as on the server). */
function draftsOf(id: ArtifactId): ArtifactCommentDraft[] {
  const now = currentTimeMs();
  const live = (drafts.get(id) ?? []).filter((d) => Date.parse(d.expiresAt) > now);
  drafts.set(id, live);
  return live;
}

const draftNotFound = (): ArtifactApiError => ({ status: 404, code: "DRAFT_NOT_FOUND" });
const draftInput = (draft: ArtifactCommentDraft): ArtifactWebCommentInput => ({
  body: draft.body.map((part) => (part.type === "text" ? part : { type: "mention", actor: { type: part.actor.type, id: part.actor.id } })),
  version: draft.version,
  target: draft.target,
  replyTo: draft.replyTo,
});
const stamped = (at: number) => ({ updatedAt: new Date(at).toISOString(), expiresAt: new Date(at + ARTIFACT_DRAFT_TTL_DAYS * DAY_MS).toISOString() });

const REJECTED_CODES: ReadonlySet<string> = new Set<ArtifactReviewRejected["code"]>([
  "MENTION_NOT_VISIBLE", "FILE_NOT_FOUND", "VERSION_NOT_FOUND", "FIELD_TOO_LONG", "TOO_MANY_MENTIONS", "INVALID_REQUEST", "INVALID_PATH", "COMMENT_NOT_FOUND",
]);

function apiError<C extends keyof ArtifactWebErrorDetails>(status: number, code: C, details: ArtifactWebErrorDetails[C]): ArtifactApiError {
  return { status, code, details };
}

/** One review's page (`?review=`) as the server answers it: its comments without the summary, which is `review.body`. */
export function fakeReviewPage(id: ArtifactId, review: ArtifactReviewId, list: ArtifactComment[]): Pick<ArtifactWebCommentsPage, "comments" | "review"> {
  const kept = reviews.get(review);
  if (!kept || kept.artifact !== id) return { comments: [], review: null };
  const summary = kept.summary ? list.find((c) => c.id === kept.summary && !c.deletedAt) : undefined;
  return {
    comments: list.filter((c) => c.reviewId === review && c.id !== kept.summary),
    review: { id: review, author: ME, body: summary ? summary.body : null, createdAt: kept.createdAt },
  };
}

/** Tests: a draft as if last changed `daysAgo` days ago (its expiry follows). */
export function backdateFakeReviewDraftForTests(id: ArtifactId, draftId: ArtifactCommentDraftId, daysAgo: number): void {
  const at = currentTimeMs() - daysAgo * DAY_MS;
  drafts.set(id, (drafts.get(id) ?? []).map((d) => (d.id === draftId ? { ...d, createdAt: new Date(at).toISOString(), ...stamped(at) } : d)));
}

export function resetFakeArtifactReviews(): void {
  drafts.clear();
  reviewsByKey.clear();
  reviews.clear();
  nextReviewNumber = 1;
  nextDraftNumber = 1;
}

export function createFakeReviewRoutes(deps: {
  ensureVisible: (id: ArtifactId) => void;
  titleOf: (id: ArtifactId) => string | null;
  commentsOf: (id: ArtifactId) => ArtifactComment[];
  checkedComment: (id: ArtifactId, input: ArtifactWebCommentInput) => ArtifactCommentPart[];
  nextCommentId: () => ArtifactCommentId;
}): Pick<
  ArtifactSource,
  "reviewDraftSummaries" | "reviewDrafts" | "createReviewDraft" | "editReviewDraft" | "deleteReviewDraft" | "sendReviewDraft" | "discardReviewDrafts" | "submitReview"
> {
  function liveParent(id: ArtifactId, replyTo: ArtifactCommentId): ArtifactComment {
    const parent = deps.commentsOf(id).find((c) => c.id === replyTo && !c.deletedAt);
    if (!parent) throw { status: 404, code: "COMMENT_NOT_FOUND" } satisfies ArtifactApiError;
    return parent;
  }

  return {
    async reviewDraftSummaries() {
      const summaries: ArtifactReviewDraftSummary[] = [];
      for (const [id] of drafts) {
        const title = deps.titleOf(id);
        if (title === null) continue;
        const list = draftsOf(id);
        if (list.length === 0) continue;
        let latest = list[0]!;
        for (const item of list) {
          if (Date.parse(item.updatedAt) >= Date.parse(latest.updatedAt)) latest = item;
        }
        summaries.push({
          artifactId: id,
          title,
          draftCount: list.length,
          latestBody: latest.body,
          latestHasImages: Boolean(latest.images && latest.images.length > 0),
          updatedAt: latest.updatedAt,
        });
      }
      summaries.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.artifactId.localeCompare(b.artifactId));
      const hasMore = summaries.length > ARTIFACT_REVIEW_DRAFT_SUMMARIES_MAX;
      return { drafts: hasMore ? summaries.slice(0, ARTIFACT_REVIEW_DRAFT_SUMMARIES_MAX) : summaries, hasMore };
    },
    async reviewDrafts(id) {
      deps.ensureVisible(id);
      return { drafts: [...draftsOf(id)] };
    },
    async createReviewDraft(id, input) {
      const replyTo = input.replyTo ?? null;
      if (replyTo && input.target.scope !== "artifact") throw { status: 400, code: "INVALID_REQUEST" } satisfies ArtifactApiError;
      if (replyTo) liveParent(id, replyTo);
      const body = deps.checkedComment(id, { ...input, replyTo });
      const list = draftsOf(id);
      if (list.length >= ARTIFACT_DRAFT_MAX_PER_ARTIFACT) throw apiError(409, "DRAFT_LIMIT", { limit: ARTIFACT_DRAFT_MAX_PER_ARTIFACT });
      const now = currentTimeMs();
      const draft: ArtifactCommentDraft = {
        id: draftUuid(),
        version: input.version,
        target: input.target,
        body,
        replyTo,
        ...claimFakeCommentImages(id, input.images),
        createdAt: new Date(now).toISOString(),
        ...stamped(now),
      };
      drafts.set(id, [...list, draft]);
      return { draft };
    },
    async editReviewDraft(id, draftId, body) {
      const list = draftsOf(id);
      const current = list.find((d) => d.id === draftId);
      if (!current) throw draftNotFound();
      const next: ArtifactCommentDraft = { ...current, body: deps.checkedComment(id, { ...draftInput(current), body }), ...stamped(currentTimeMs()) };
      drafts.set(id, list.map((d) => (d.id === draftId ? next : d)));
      return { draft: next };
    },
    async deleteReviewDraft(id, draftId) {
      const list = draftsOf(id);
      const gone = list.find((d) => d.id === draftId);
      if (!gone) throw draftNotFound();
      releaseFakeCommentImages([gone]);
      drafts.set(id, list.filter((d) => d.id !== draftId));
    },
    async sendReviewDraft(id, draftId): Promise<ArtifactReviewDraftSent> {
      deps.ensureVisible(id);
      const list = draftsOf(id);
      const current = list.find((d) => d.id === draftId);
      if (!current) throw draftNotFound();
      const input = draftInput(current);
      let body: ArtifactCommentPart[];
      try {
        if (input.replyTo) liveParent(id, input.replyTo);
        body = deps.checkedComment(id, input);
      } catch (error) {
        const refusal = error as ArtifactApiError;
        if (!REJECTED_CODES.has(refusal.code)) throw error;
        return { status: "rejected", draftId: current.id, code: refusal.code, error: refusal.code, ...(refusal.details ? { details: { ...refusal.details } } : {}) } as ArtifactReviewRejected;
      }
      const at = new Date(currentTimeMs()).toISOString();
      const comment: ArtifactComment = {
        id: deps.nextCommentId(),
        author: ME,
        body,
        createdAt: at,
        editedAt: null,
        deletedAt: null,
        version: input.version,
        target: input.replyTo ? liveParent(id, input.replyTo).target : input.target,
        ...(current.place ? { place: current.place } : {}),
        replyTo: input.replyTo,
        ...(current.images ? { images: current.images } : {}),
        resolvedAt: null,
        resolvedBy: null,
      };
      reopenFakeThreadOf(deps.commentsOf(id), comment.replyTo);
      deps.commentsOf(id).push(comment);
      drafts.set(id, list.filter((d) => d.id !== draftId));
      return { status: "ok", comment, notified: [] };
    },
    async discardReviewDrafts(id) {
      deps.ensureVisible(id);
      releaseFakeCommentImages(draftsOf(id));
      drafts.delete(id);
    },
    async submitReview(id, { version, summary, clientKey }) {
      deps.ensureVisible(id);
      const summaryBody = summary?.some((part) => part.type === "mention" || part.text.trim() !== "") ? summary : null;
      const digest = JSON.stringify({ version, summary: summaryBody });
      const earlier = clientKey ? reviewsByKey.get(`${id}:${clientKey}`) : undefined;
      if (earlier) {
        if (earlier.digest !== digest) throw { status: 409, code: "CLIENT_KEY_REUSED" } satisfies ArtifactApiError;
        return { status: "ok", comments: earlier.comments };
      }
      const list = draftsOf(id);
      if (list.length === 0) throw { status: 409, code: "NO_DRAFTS" } satisfies ArtifactApiError;
      const inputs: Array<{ draftId: ArtifactCommentDraftId | null; input: ArtifactWebCommentInput }> = [
        ...list.map((draft) => ({ draftId: draft.id, input: draftInput(draft) })),
        ...(summaryBody ? [{ draftId: null, input: { body: summaryBody, version, target: { scope: "artifact" as const }, replyTo: null } }] : []),
      ];
      const bodies: ArtifactCommentPart[][] = [];
      for (const { draftId, input } of inputs) {
        try {
          if (input.replyTo) liveParent(id, input.replyTo);
          bodies.push(deps.checkedComment(id, input));
        } catch (error) {
          const refusal = error as ArtifactApiError;
          if (!REJECTED_CODES.has(refusal.code)) throw error;
          return { status: "rejected", draftId, code: refusal.code, error: refusal.code, ...(refusal.details ? { details: { ...refusal.details } } : {}) } as ArtifactReviewRejected;
        }
      }
      const reviewId = asArtifactReviewId(`fake-review-${nextReviewNumber++}`);
      const at = new Date(currentTimeMs()).toISOString();
      const posted = inputs.map(({ input }, index): ArtifactComment => ({
        id: deps.nextCommentId(),
        author: ME,
        body: bodies[index]!,
        createdAt: at,
        editedAt: null,
        deletedAt: null,
        version: input.version,
        target: input.replyTo ? liveParent(id, input.replyTo).target : input.target,
        replyTo: input.replyTo,
        reviewId,
        ...(list[index]?.images ? { images: list[index]!.images } : {}),
        resolvedAt: null,
        resolvedBy: null,
      }));
      for (const comment of posted) reopenFakeThreadOf(deps.commentsOf(id), comment.replyTo);
      deps.commentsOf(id).push(...posted);
      reviews.set(reviewId, { artifact: id, summary: summaryBody ? posted.at(-1)!.id : null, createdAt: at });
      drafts.delete(id);
      if (clientKey) reviewsByKey.set(`${id}:${clientKey}`, { digest, comments: posted });
      return { status: "ok", comments: posted };
    },
  };
}
