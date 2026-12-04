// Where in the page the reader was (Porthole 0.18.0 P155 `place`): as sent, its
// page and hash checked as Porthole's parsePlace checks them (the server's
// web.api.test.ts checks them against Porthole itself), the scroll left out;
// the page then read as the file path it names (the server keeps it only where
// the version has that file); as kept, read back and shown as text.
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  ARTIFACT_COMMENT_PLACE_LIMITS,
  artifactCommentPagePath,
  artifactCommentPlaceHash,
  artifactCommentPlaceText,
  keepArtifactCommentPlace,
  readArtifactCommentPlace,
} from "./artifactCommentPlace";

test("the limits are Porthole 0.18.0's ANNOTATION_LIMITS page and hash", () => {
  assert.deepEqual(ARTIFACT_COMMENT_PLACE_LIMITS, { page: 2048, hash: 256 });
});

test("a place keeps its page and hash, the scroll and anything else left out; null when neither is left", () => {
  assert.deepEqual(keepArtifactCommentPlace({ page: "./report.html", hash: "#pricing", scroll: { x: 0, y: 840 }, extra: 1 }), { page: "./report.html", hash: "#pricing" });
  assert.deepEqual(keepArtifactCommentPlace({ page: "./" }), { page: "./" });
  assert.deepEqual(keepArtifactCommentPlace({ hash: "#a%20b" }), { hash: "#a%20b" });
  for (const value of [undefined, null, "unsupported", "./report.html", ["./report.html"], {}, { scroll: { x: 0, y: 0 } }]) {
    assert.equal(keepArtifactCommentPlace(value), null, JSON.stringify(value));
  }
});

test("each part is kept only in Porthole's shape: a page under ./, a hash after #, printable ASCII with no space, quote, angle bracket or backtick, within the limits", () => {
  const pageKept = (page: unknown) => keepArtifactCommentPlace({ page, hash: "#x" })?.page;
  const hashKept = (hash: unknown) => keepArtifactCommentPlace({ page: "./a.html", hash })?.hash;
  for (const page of ["report.html", "/report.html", "./a b.html", "./a?b", "./a#b", "./a\"b", "./a<b", "./a`b", "./报告.html", "./a\u0000b", 3]) {
    assert.equal(pageKept(page), undefined, JSON.stringify(page));
  }
  for (const hash of ["pricing", "#", "#a b", "#a\"b", "#<x>", "#`x`", "#价格", "#a\nb", null]) {
    assert.equal(hashKept(hash), undefined, JSON.stringify(hash));
  }
  // The other part stays when one is dropped.
  assert.deepEqual(keepArtifactCommentPlace({ page: "./a b.html", hash: "#pricing" }), { hash: "#pricing" });
  // At the limits, and one past them.
  const page = `./${"p".repeat(ARTIFACT_COMMENT_PLACE_LIMITS.page - 2)}`;
  assert.equal(pageKept(page), page);
  assert.equal(pageKept(`${page}p`), undefined);
  const hash = `#${"h".repeat(ARTIFACT_COMMENT_PLACE_LIMITS.hash - 1)}`;
  assert.equal(hashKept(hash), hash);
  assert.equal(hashKept(`${hash}h`), undefined);
});

test("a sent page as the file path it names: ./ dropped, decoded once, ./ alone the entry; a kept path as it is; anything else none", () => {
  assert.equal(artifactCommentPagePath("./report.html"), "report.html");
  assert.equal(artifactCommentPagePath("./docs/my%20report.html"), "docs/my report.html");
  assert.equal(artifactCommentPagePath("./%E6%8A%A5%E5%91%8A.html"), "报告.html");
  assert.equal(artifactCommentPagePath("./"), "", "the version's entry");
  // A path as Raft keeps one (a draft's, checked again): as it is.
  assert.equal(artifactCommentPagePath("docs/my report.html"), "docs/my report.html");
  for (const page of [
    "./docs/", "./a/../b.html", "./%2e%2e/secret.html", "./a%2Fb%25c.html", "./a%ZZ.html", "./.git/config", "./a b.html",
    "../secret.html", "/etc/passwd", "a%20b.html", "", 3, null,
    `./${"p".repeat(ARTIFACT_COMMENT_PLACE_LIMITS.page - 1)}`,
  ]) {
    assert.equal(artifactCommentPagePath(page), null, JSON.stringify(page));
  }
  assert.equal(artifactCommentPlaceHash("#pricing"), "#pricing");
  assert.equal(artifactCommentPlaceHash("#a b"), undefined);
});

test("a kept place read back: a well-formed file path and a hash in Porthole's shape, anything else left out", () => {
  assert.deepEqual(readArtifactCommentPlace({ page: "docs/my report.html", hash: "#pricing", extra: 1 }), { page: "docs/my report.html", hash: "#pricing" });
  assert.deepEqual(readArtifactCommentPlace({ page: "./report.html", hash: "#pricing" }), { hash: "#pricing" }, "a sent address is not a kept path");
  assert.equal(readArtifactCommentPlace({ page: "../secret.html" }), null);
  assert.equal(readArtifactCommentPlace({ page: "a\u202Eb.html" }), null);
  assert.equal(readArtifactCommentPlace("report.html"), null);
});

test("a kept place as text: the file, then the hash; the comment's own file not named again", () => {
  assert.equal(artifactCommentPlaceText({ page: "report.html", hash: "#pricing" }), "report.html#pricing");
  assert.equal(artifactCommentPlaceText({ page: "docs/report.html" }), "docs/report.html");
  assert.equal(artifactCommentPlaceText({ hash: "#pricing" }), "#pricing");
  assert.equal(artifactCommentPlaceText({ page: "report.html", hash: "#pricing" }, "report.html"), "#pricing");
  assert.equal(artifactCommentPlaceText({ page: "report.html" }, "report.html"), null);
  assert.equal(artifactCommentPlaceText({ page: "report.html" }, "index.html"), "report.html");
  assert.equal(artifactCommentPlaceText(undefined), null);
  assert.equal(artifactCommentPlaceText({ page: "../secret.html" }), null, "what Raft wouldn't keep isn't shown");
});
