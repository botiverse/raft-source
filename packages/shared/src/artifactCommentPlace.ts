// Where in the page the reader was when they wrote an Artifact comment
// (Porthole 0.18.0, P155 `PagePlace`, without its scroll): the page of the
// Artifact's files the frame showed and the address's fragment where it names
// an element of it. The web sends Porthole's own (`page` "./report.html",
// percent-encoded; `hash` "#pricing", keepArtifactCommentPlace); the server
// keeps the page only as the path of a file of the comment's version
// (`page` "report.html", artifactCommentPagePath, then the version's files),
// and every reader reads that (readArtifactCommentPlace). The page's word,
// shown as text only: never fetched, followed or made a link. One set of rules
// for every side that takes it: the web API (server webComments.ts), the
// readers (agentText, the web's anchor line).

import { isWellFormedArtifactFilePath } from "./artifactFilePath";
import type { ArtifactCommentPlace } from "./workspaceArtifacts";

/**
 * The longest `page` and `hash` Raft keeps: Porthole's ANNOTATION_LIMITS `page`
 * and `hash` (@botiverse/porthole 0.18.0, P155). Mirrored here because this
 * package (the CLI's and the agent API contract's) doesn't depend on Porthole;
 * the server, which does, checks that they stay equal (web.api.test.ts).
 */
export const ARTIFACT_COMMENT_PLACE_LIMITS = { page: 2_048, hash: 256 } as const;

// Porthole's PLACE_PAGE and PLACE_HASH (dist/annotate/validate.js, 0.18.0),
// character for character: printable ASCII, a page under `./` with no `?`, `#`,
// double quote, angle bracket or backtick; a hash `#` and at least one more,
// with no double quote, angle bracket or backtick. Neither holds a space.
const PAGE = /^\.\/[!$-;=@-_a-~]*$/u;
const HASH = /^#[!#-;=?-_a-~]+$/u;

const pageOf = (value: unknown): string | undefined =>
  (typeof value === "string" && value.length <= ARTIFACT_COMMENT_PLACE_LIMITS.page && PAGE.test(value) ? value : undefined);
const hashOf = (value: unknown): string | undefined =>
  (typeof value === "string" && value.length <= ARTIFACT_COMMENT_PLACE_LIMITS.hash && HASH.test(value) ? value : undefined);

/**
 * A place as the web sends it: its `page` and its `hash`, each only where it is
 * in Porthole's shape and within its limit (as Porthole's `parsePlace` checks
 * them), anything else (a scroll among it) left out; null when neither is left.
 * Never a refusal: a comment is kept without a place it can't keep.
 */
export function keepArtifactCommentPlace(value: unknown): ArtifactCommentPlace | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const sent = value as { page?: unknown; hash?: unknown };
  const page = pageOf(sent.page);
  const hash = hashOf(sent.hash);
  if (page === undefined && hash === undefined) return null;
  return { ...(page === undefined ? {} : { page }), ...(hash === undefined ? {} : { hash }) };
}

/** A sent `hash` in Porthole's shape and within its limit, else undefined. */
export const artifactCommentPlaceHash = (hash: unknown): string | undefined => hashOf(hash);

/**
 * A sent `page` as the path of the file it names: Porthole's `./` address (in
 * its shape) without the `./`, percent-decoded once, `""` for `./` alone (the
 * version's entry); or a file path as Raft keeps one (a draft's, checked
 * again). Null for anything else, and for what decodes to no well-formed file
 * path (shared artifactFilePath.ts: no `%` is left after one decoding). Whether
 * the version has that file is the server's to check: only then is it kept.
 */
export function artifactCommentPagePath(page: unknown): string | null {
  if (typeof page !== "string" || page.length > ARTIFACT_COMMENT_PLACE_LIMITS.page) return null;
  if (!page.startsWith("./")) return isWellFormedArtifactFilePath(page) ? page : null;
  if (!PAGE.test(page)) return null;
  const rest = page.slice(2);
  if (rest === "") return "";
  let path: string;
  try {
    path = decodeURIComponent(rest);
  } catch {
    return null;
  }
  return isWellFormedArtifactFilePath(path) ? path : null;
}

/**
 * A place as Raft keeps it (comments.place, comment_drafts.place) and every
 * reader reads it: `page` a file path (a file of the comment's version when it
 * was written), `hash` in Porthole's shape, each within its limit; anything
 * else left out, null when neither is left (so a stored one Raft wouldn't keep
 * reads as none).
 */
export function readArtifactCommentPlace(value: unknown): ArtifactCommentPlace | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const kept = value as { page?: unknown; hash?: unknown };
  const page = typeof kept.page === "string" && kept.page.length <= ARTIFACT_COMMENT_PLACE_LIMITS.page && isWellFormedArtifactFilePath(kept.page) ? kept.page : undefined;
  const hash = hashOf(kept.hash);
  if (page === undefined && hash === undefined) return null;
  return { ...(page === undefined ? {} : { page }), ...(hash === undefined ? {} : { hash }) };
}

/**
 * A kept place as a reader is shown it, plain text: the file, then the hash
 * (`report.html#pricing`). `onPath`, the file the comment is on: a page that is
 * that file isn't named again (`#pricing`, or nothing). Null for nothing to
 * show (no place, or nothing Raft would keep). Not cut: a reader caps it.
 */
export function artifactCommentPlaceText(value: unknown, onPath: string | null = null): string | null {
  const place = readArtifactCommentPlace(value);
  if (place === null) return null;
  const page = place.page === undefined || place.page === onPath ? "" : place.page;
  const text = `${page}${place.hash ?? ""}`;
  return text === "" ? null : text;
}
