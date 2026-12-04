import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createIntl, IntlProvider } from "react-intl";
import type { ArtifactCommentAnchor, ArtifactCommentPlace } from "@botiverse/raft-shared";

import { en } from "../src/i18n/messages/en";
import { AnchorMeta, AtPage, anchorMetaText, CommentPage } from "../src/apps/artifacts/ArtifactActorParts";

// The page a comment was written at (Porthole 0.18.0 P155 `place`), on a
// thread's anchor line after the place and its section, and alone for a
// comment on the whole Artifact: the page's word, plain text, never a link.
// Comments without one read as before.
const intl = createIntl({ locale: "en", messages: en });
const element: ArtifactCommentAnchor = {
  type: "annotation",
  data: { kind: "element", label: "h2#plans Plans", selectors: [{ type: "CssSelector", value: "#plans > h2" }], context: { headings: ["Pricing"] } },
};
const draw = (node: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(IntlProvider, { locale: "en", messages: en }, node));
const page = (text: string) => `<span class="font-mono" data-testid="artifact-comment-page"><bdi dir="auto" data-page-text="">${text}</bdi></span>`;

test("the anchor line as text: the section and the place, then the page (the file the server kept)", () => {
  assert.equal(anchorMetaText(element, true, intl, { page: "report.html", hash: "#pricing" }), "Pricing · h2#plans Plans · report.html#pricing");
  assert.equal(anchorMetaText(element, true, intl, { page: "report.html" }), "Pricing · h2#plans Plans · report.html");
  assert.equal(anchorMetaText(element, true, intl), "Pricing · h2#plans Plans");
  // What Raft wouldn't keep isn't shown.
  assert.equal(anchorMetaText(element, true, intl, { page: "../secret.html" }), "Pricing · h2#plans Plans");
});

test("the anchor line drawn: the page last, as text in its own isolated span; no link; none known, as before", () => {
  const html = draw(createElement(AnchorMeta, { anchor: element, found: true, place: { page: "report.html", hash: "#pricing" } }));
  assert.ok(html.endsWith(` · ${page("report.html#pricing")}`), html);
  assert.doesNotMatch(html, /<a\b|href=/);
  assert.doesNotMatch(draw(createElement(AnchorMeta, { anchor: element, found: true })), /artifact-comment-page/);
  // A place no longer found: dimmed with it, and spoken.
  const lost = draw(createElement(AnchorMeta, { anchor: element, found: false, place: { page: "report.html" } }));
  assert.equal(lost.split(page("report.html")).length, 3, lost);
});

test("a comment on the whole Artifact: its line, then the page; the page alone where the group says the rest", () => {
  const place: ArtifactCommentPlace = { page: "appendix.html", hash: "#sources" };
  assert.equal(draw(createElement(AtPage, { place }, "Whole Artifact")), `<span>Whole Artifact</span> · ${page("appendix.html#sources")}`);
  assert.equal(draw(createElement(AtPage, { place: undefined }, "Whole Artifact")), "Whole Artifact");
  assert.equal(draw(createElement(CommentPage, { place })), page("appendix.html#sources"));
  assert.equal(draw(createElement(CommentPage, { place: { page: "docs/a b.html" } })), page("docs/a b.html"));
  assert.equal(draw(createElement(CommentPage, { place: undefined })), "");
});
