/**
 * Clipboard HTML in the shapes Google Docs and Notion put on it (Chrome's
 * `text/html` for a copy), cut to what the converter reads (#triage:#673).
 * Google Docs: everything inside `<b style="font-weight:normal"
 * id="docs-internal-guid-…">`, emphasis only as span styles, each list item's
 * text in a `<p role="presentation">`, a nested list as a sibling of its
 * parent item, `<br>` between blocks. Notion: plain semantic tags.
 */

const DOCS_SPAN = "font-size:11pt;font-family:Arial,sans-serif;color:#000000;background-color:transparent;font-variant:normal;text-decoration:none;vertical-align:baseline;white-space:pre;white-space:pre-wrap;";
const span = (text: string, style = "font-weight:400;font-style:normal;") => `<span style="${DOCS_SPAN}${style}">${text}</span>`;
const docsP = (inner: string) => `<p dir="ltr" style="line-height:1.38;margin-top:0pt;margin-bottom:0pt;">${inner}</p>`;
const docsLi = (inner: string, type: "disc" | "circle" | "decimal", level = 1) =>
  `<li dir="ltr" style="list-style-type:${type};font-size:11pt;font-family:Arial,sans-serif;color:#000000;background-color:transparent;font-weight:400;font-style:normal;font-variant:normal;text-decoration:none;vertical-align:baseline;white-space:pre;" aria-level="${level}"><p dir="ltr" style="line-height:1.38;margin-top:0pt;margin-bottom:0pt;" role="presentation">${inner}</p></li>`;
const DOCS_LIST = "margin-top:0;margin-bottom:0;padding-inline-start:48px;";

export const GOOGLE_DOCS_HTML = [
  '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-5f0c2b1e-7fff-3a41-9d2e-0c7f1e9b2a55">',
  `<h1 dir="ltr" style="line-height:1.38;margin-top:20pt;margin-bottom:6pt;"><span style="font-size:20pt;font-family:Arial,sans-serif;color:#000000;background-color:transparent;font-weight:400;font-style:normal;">Doc Title</span></h1>`,
  docsP(`${span("Bold text", "font-weight:700;font-style:normal;")}${span(" and ")}${span("italic", "font-weight:400;font-style:italic;")}${span(" and ")}${span("both", "font-weight:700;font-style:italic;")}${span(", ")}${span("gone", "font-weight:400;font-style:normal;text-decoration:line-through;")}${span(" with ")}<a href="https://example.com/a" style="text-decoration:none;">${span("a link", "font-weight:400;font-style:normal;color:#1155cc;text-decoration:underline;-webkit-text-decoration-skip:none;text-decoration-skip-ink:none;")}</a>`),
  "<br>",
  `<ul style="${DOCS_LIST}">${docsLi(span("first"), "disc")}${docsLi(`${span("second with ")}${span("bold", "font-weight:700;font-style:normal;")}`, "disc")}<ul style="${DOCS_LIST}">${docsLi(span("nested"), "circle", 2)}</ul>${docsLi(span("third"), "disc")}</ul>`,
  "<br>",
  `<ol style="${DOCS_LIST}">${docsLi(span("one"), "decimal")}${docsLi(span("two"), "decimal")}</ol>`,
  `<h2 dir="ltr" style="line-height:1.38;margin-top:18pt;margin-bottom:6pt;"><span style="font-size:16pt;font-family:Arial,sans-serif;color:#000000;background-color:transparent;font-weight:700;font-style:normal;">Bold heading</span></h2>`,
  "</b><br class=\"Apple-interchange-newline\">",
].join("");

export const GOOGLE_DOCS_MARKDOWN = [
  "# Doc Title",
  "",
  "**Bold text** and _italic_ and **_both_**, ~~gone~~ with [a link](https://example.com/a)",
  "",
  "- first",
  "- second with **bold**",
  "  - nested",
  "- third",
  "",
  "1. one",
  "2. two",
  "",
  "## Bold heading",
].join("\n");

/** One Google Docs paragraph, the whole paste: no wrapper bold leaks onto it. */
export const GOOGLE_DOCS_PLAIN_LINE_HTML = `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-0a1b2c3d-7fff-1234-5678-9abcdef01234">${span("Just a plain line")}</b>`;

export const NOTION_HTML = [
  "<meta charset=\"utf-8\">",
  "<h2>Plan</h2>",
  "<p>Ship <strong>Friday</strong>, <em>if</em> the review is <code>green</code>.</p>",
  "<ul><li>first</li><li>second<ul><li>nested</li></ul></li></ul>",
  "<ol start=\"3\"><li>three</li><li>four</li></ol>",
  "<blockquote>quoted</blockquote>",
].join("\n");

export const NOTION_MARKDOWN = [
  "## Plan",
  "",
  "Ship **Friday**, _if_ the review is `green`.",
  "",
  "- first",
  "- second",
  "  - nested",
  "",
  "3. three",
  "4. four",
  "",
  "> quoted",
].join("\n");
