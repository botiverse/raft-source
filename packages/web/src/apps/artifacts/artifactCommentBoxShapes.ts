import type { RefObject } from "react";
import type { IntlShape } from "react-intl";
import type { ToastCommands } from "@botiverse/raft-ui";
import { ARTIFACT_DRAFT_MAX_PER_ARTIFACT } from "@botiverse/raft-shared";
import type { ArtifactActor, ArtifactComment, ArtifactCommentDraftId, ArtifactCommentImage, ArtifactCommentPart, ArtifactCommentPlace, ObjectFileId } from "@botiverse/raft-shared";

import type { MentionCandidate } from "../../components/mention";
import { artifactErrorCode, artifactErrorDetails, artifactErrorSentence, refusedMentionActors } from "./artifactApi";
import { actorKey } from "./artifactComments";
import type { ArtifactCommentTarget, SentFrom } from "./ArtifactCommentsContext";
import { readArtifactLocalDraft } from "./artifactLocalDrafts";
import type { ArtifactLocalDraftPlace, ArtifactLocalDraftScope } from "./artifactLocalDrafts";
import { formatNameList } from "./artifactNameList";
import { POLITE_ERROR } from "./artifactToasts";

// The comment box's shapes (ArtifactCommentBox re-exports the public ones), and its own.

export type ArtifactCommentBoxMode =
  | { kind: "new"; target: ArtifactCommentTarget; replyTo: ArtifactComment | null }
  | { kind: "edit"; comment: ArtifactComment };

/**
 * The box editing a draft (ArtifactReviewContext) instead of posting: its one action is `label`
 * (Save), a text button, never the pink send.
 */
export interface ArtifactCommentBoxBatch {
  label: string;
  /** The body with each mention's picked actor (named, for the draft list). */
  onSubmit: (body: ArtifactCommentPart[]) => Promise<void>;
  /** The draft's body, to edit it. Read on mount. */
  initial?: readonly ArtifactCommentPart[];
  /** The draft edited (with `initial`): its unsent words here are kept under its id (artifactLocalDrafts). */
  draftId?: ArtifactCommentDraftId;
  /** Off for now, saying nothing (a review is being submitted): the words wait in the box. */
  busy?: boolean;
  /** The draft's images: shown, kept as they are (an edit is its text), and enough without text. */
  images?: readonly ArtifactCommentImage[];
}

/**
 * A new comment's box that also keeps it as a draft (#proj-workspace:#148): beside Send (posted at
 * once, notifying), Save Draft (only the writer sees it, until the drafts are sent together). Enter
 * does one, Cmd/Ctrl+Enter the other.
 */
export interface ArtifactCommentBoxDraftOption {
  /** The body with each mention's picked actor (named, for the drafts), and the box's uploaded images' ids, in order. */
  onSave: (body: ArtifactCommentPart[], images: ObjectFileId[]) => Promise<void>;
  /** Enter saves a draft (the person already has drafts here) rather than sending. */
  enterSaves: boolean;
  /** Save Draft off, saying why (the 50-draft cap); Send stays. */
  blocked?: string | null;
  /** Save Draft off for now, saying nothing (the drafts are being sent). */
  busy?: boolean;
}

/**
 * What came of keeping a closing card's words as a draft (`keepRef`): `kept` (local draft flushed
 * and background server save started); `busy` (a send or an upload is already out); `unavailable`
 * (no server draft can be saved now: the cap, a review being sent, words the person may not act on
 * yet), so the card closes immediately with its words kept on this device.
 */
export type ArtifactCommentBoxKeep = "kept" | "busy" | "unavailable";

export interface ArtifactCommentBoxProps {
  mode: ArtifactCommentBoxMode;
  /**
   * Done (sent, saved). An edit's saved after the server answered: `wanted`, watched from the save (watchFocusIntent),
   * says whether a focus move is still wanted then (focus plan rule 3); ask it, so it stops watching.
   */
  onDone?: (wanted?: () => boolean) => void;
  /**
   * Leave the box (its words dropped): a reply by the × of its "Replying to" line; an edit or a
   * draft edited by Cancel at the start of its toolbar (Kirby). A reply's, an edit's and a draft's
   * by Esc too, while it holds no typed words. A new comment's card passes none: its own × is its
   * Cancel (ArtifactComposeCard).
   */
  onCancel?: () => void;
  /** Focus the box whenever this changes (a comment started from the page). */
  autoFocusKey?: string | number | null;
  /** The page's button opened this box (P108): with the text it starts with (null: empty). Read on mount. */
  pageOpen?: { draft: string | null; key: number } | null;
  /** A draft being edited: the box saves it (ArtifactCommentBoxBatch). */
  batch?: ArtifactCommentBoxBatch | null;
  /** A new comment or reply that may also be kept as a draft: Send and Save Draft (ArtifactCommentBoxDraftOption). */
  draftOption?: ArtifactCommentBoxDraftOption | null;
  /**
   * Whether the person's words here keep a page's button from opening its box (true): false for
   * the box at the comment list's foot, a place of its own the page's box never takes.
   */
  guardsPagePlace?: boolean;
  /** Whether the box holds the person's own words, as they change (comment mode's A Comment box). */
  onOwnText?: (own: boolean) => void;
  /**
   * Once posted, the new comment shows where it landed, marked Sent (ArtifactCommentsContext
   * `revealSent`), for a box that closes or clears when it sends, where it would otherwise seem
   * to vanish. A card at a place (`SentFrom`: a selection's Comment; a new comment's card, which
   * leaves closing itself to `revealSent`, no `onDone`) becomes the comment's thread card there
   * when the place gets a marker; `"list"` (the list's foot, under the list) marks it in the list.
   * Shown from what is open when the answer comes (ArtifactCommentsContext reads it then), not
   * what was open when this box last rendered: a marker pressed meanwhile keeps its card.
   * Not a reply in a thread's card or the list: it shows there already.
   */
  revealSent?: "list" | SentFrom | null;
  /** The list's foot box, always there: only focus or words make it count as the person writing (`boxEngaged`). */
  standing?: boolean;
  /**
   * A new comment's box whose card keeps its words as a draft when it closes with them
   * (SelectionBox / ArtifactPhoneTalkComposer, #proj-workspace:#229, #479 A4): flushes the local
   * draft immediately and starts saving the server review draft in the background so the card
   * closes at once on Escape or outside press (with a failure toast + Try again on error).
   */
  keepRef?: RefObject<(() => ArtifactCommentBoxKeep) | null>;
  /** A new comment's card, whose × is this box's Cancel (ArtifactComposeCard): set to what drops its words. */
  discardRef?: RefObject<(() => void) | null>;
  /** In the open thread's card: while it holds words or focus, the card stays when its passage is gone. */
  inCard?: boolean;
  /**
   * The list's foot: another box's kept words it takes (an unsent comment whose place can't be
   * shown after a reload, useUnsentCommentOffer), by their key, after its own. Read on mount; once
   * kept here, gone from there.
   */
  adoptKey?: string | null;
  /** Words to put in the box once per `key`, after any it holds (a new comment's box); none: just focus it. */
  insert?: { key: number; text: string } | null;
  /**
   * Where in the page the reader was (Porthole P155), read when a new comment is posted: a selection's
   * (`selected.place`), the list foot's (`annotations.place()` as it opened). Null or none: no place. A
   * reply has its thread's (the server's).
   */
  pagePlace?: () => ArtifactCommentPlace | null;
  /** Touch one-line reply bar (#423, #366): close button before the field, Send after it; closing keeps words as a draft. */
  barClose?: () => void;
  /** Optional placeholder override (e.g. phone talk bar naming the author agent). */
  placeholder?: string;
  /** Called once a new comment is posted. */
  onPosted?: (comment: ArtifactComment) => void;
}

/** What a box's press does: post the comment, or keep it as a draft. */
export type BoxAction = "post" | "draft";

export type BoxError =
  | { kind: "draftLimit"; limit: number }
  | { kind: "tooLong"; limit: number | null }
  | { kind: "mentionNotVisible"; actors: Array<{ type: string; id: string }> }
  | { kind: "said"; text: string }
  | { kind: "failed"; draft: boolean };

/** A picked candidate as the Artifact actor its mention names (the audience offers only people and agents). */
export function actorOf(candidate: MentionCandidate): ArtifactActor {
  return {
    type: candidate.type === "agent" ? "agent" : "user",
    id: candidate.id,
    name: candidate.name,
    displayName: candidate.displayName ?? candidate.name,
    avatarUrl: candidate.avatarUrl,
  };
}

export const mentionOptionTestId = (candidate: MentionCandidate) => `artifact-mention-option-${candidate.id}`;

/** Human-readable inline error message for `ArtifactCommentBox` (`role="alert"`). */
export function formatCommentBoxError(
  error: BoxError,
  formatMessage: IntlShape["formatMessage"],
  invalidNames: { names: string; count: number },
): string {
  switch (error.kind) {
    case "draftLimit":
      return formatMessage({ id: "artifacts.review.draftLimit" }, { limit: error.limit });
    case "tooLong":
      return error.limit
        ? formatMessage({ id: "artifacts.comments.errorTooLong" }, { limit: error.limit })
        : formatMessage({ id: "artifacts.comments.errorTooLongNoLimit" });
    case "mentionNotVisible":
      return formatMessage({ id: "artifacts.comments.errorMentionNotVisible" }, invalidNames);
    case "said":
      return error.text;
    case "failed":
      return formatMessage({ id: error.draft ? "artifacts.review.draftFailed" : "artifacts.comments.errorFailed" });
  }
}

/**
 * Saves a closing composer's snapshotted draft in the background while the card unmounts at once
 * (#proj-workspace:#479 A4): clears the matching local draft on success, or keeps it intact on
 * failure and raises a polite error toast (with a "Try again" action for retryable failures).
 */
export function saveCommentDraftInBackground({
  saveDraftNow,
  parts,
  imageIds,
  savedText,
  localScope,
  localPlace,
  discardLocal,
  mentioned,
  intl,
  toast,
}: {
  saveDraftNow: (body: ArtifactCommentPart[], images: ObjectFileId[]) => Promise<void>;
  parts: ArtifactCommentPart[];
  imageIds: ObjectFileId[];
  savedText: string;
  localScope: ArtifactLocalDraftScope | null;
  localPlace: ArtifactLocalDraftPlace;
  discardLocal: () => void;
  mentioned: readonly ArtifactActor[];
  intl: IntlShape;
  toast: ToastCommands;
}): void {
  let inFlight = false;
  let errorToastId: string | null = null;
  const runSave = async () => {
    if (inFlight) return;
    inFlight = true;
    if (errorToastId !== null) {
      toast.dismiss(errorToastId);
      errorToastId = null;
    }
    try {
      await saveDraftNow(parts, imageIds);
      if (localScope) {
        const currentLocal = readArtifactLocalDraft(localScope, localPlace);
        if (currentLocal && currentLocal.text === savedText && (currentLocal.images?.length ?? 0) === imageIds.length) {
          discardLocal();
        }
      }
    } catch (caught) {
      const code = artifactErrorCode(caught);
      const refusedMentions = refusedMentionActors(caught);
      const retryable = code !== "DRAFT_LIMIT" && code !== "FIELD_TOO_LONG" && !refusedMentions && code !== "IMAGE_NOT_FOUND";
      const boxError: BoxError = code === "DRAFT_LIMIT"
        ? { kind: "draftLimit", limit: artifactErrorDetails(caught, "DRAFT_LIMIT")?.limit ?? ARTIFACT_DRAFT_MAX_PER_ARTIFACT }
        : code === "FIELD_TOO_LONG"
          ? { kind: "tooLong", limit: artifactErrorDetails(caught, "FIELD_TOO_LONG")?.limit ?? null }
          : refusedMentions
            ? { kind: "mentionNotVisible", actors: refusedMentions }
            : artifactErrorSentence(caught) && code !== "IMAGE_NOT_FOUND"
              ? { kind: "said", text: artifactErrorSentence(caught) ?? "" }
              : { kind: "failed", draft: true };
      const invalidNames = refusedMentions
        ? formatNameList(intl, mentioned.filter((a) => refusedMentions.some((r) => actorKey(r) === actorKey(a))).map((a) => a.displayName))
        : "";
      const title = formatCommentBoxError(boxError, intl.formatMessage, { names: invalidNames, count: refusedMentions?.length ?? 0 });
      errorToastId = toast.error(title, {
        ...POLITE_ERROR,
        ...(retryable ? {
          action: {
            label: intl.formatMessage({ id: "artifacts.review.retry" }),
            onClick: () => { void runSave(); },
          },
        } : {}),
      });
    } finally {
      inFlight = false;
    }
  };
  void runSave();
}
