import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import {
  measureTextareaMirrorGeometry,
  mirrorScrollTransform,
  splitProvisionalText,
} from "../voiceDictationComposingMirror";

test("splitProvisionalText isolates uncommitted words and excludes joining whitespace", () => {
  assert.equal(splitProvisionalText("Hello world", null), null);
  assert.equal(splitProvisionalText("", { start: 0, end: 0 }), null);
  assert.equal(splitProvisionalText("Prefix   ", { start: 6, end: 9 }), null);

  // Joining space before spoken word stays in `before` so only the word gets underlined.
  assert.deepEqual(splitProvisionalText("Prefix hello world", { start: 6, end: 18 }), {
    before: "Prefix ",
    provisional: "hello world",
    after: "",
  });

  // Mid-draft CJK phrase with surrounding text.
  assert.deepEqual(splitProvisionalText("今天下午三点开会，顺便过一下方案", { start: 4, end: 8 }), {
    before: "今天下午",
    provisional: "三点开会",
    after: "，顺便过一下方案",
  });

  // Multiline provisional phrase keeps internal newlines intact.
  assert.deepEqual(splitProvisionalText("Line 1\nLine 2\nLine 3", { start: 7, end: 13 }), {
    before: "Line 1\n",
    provisional: "Line 2",
    after: "\nLine 3",
  });

  // Out-of-bounds range clamps safely without throwing.
  assert.deepEqual(splitProvisionalText("abc", { start: -4, end: 99 }), {
    before: "",
    provisional: "abc",
    after: "",
  });
});

test("measureTextareaMirrorGeometry mirrors padding box, typography, direction, and scroll offset", () => {
  const textarea = document.createElement("textarea");
  textarea.setAttribute("dir", "auto");
  textarea.style.paddingTop = "4px";
  textarea.style.paddingRight = "6px";
  textarea.style.paddingBottom = "4px";
  textarea.style.paddingLeft = "6px";
  textarea.style.borderStyle = "solid";
  textarea.style.borderLeftWidth = "2px";
  textarea.style.borderTopWidth = "1px";
  textarea.style.fontSize = "14px";
  textarea.style.lineHeight = "20px";
  document.body.appendChild(textarea);

  Object.defineProperty(textarea, "offsetLeft", { value: 10, configurable: true });
  Object.defineProperty(textarea, "offsetTop", { value: 5, configurable: true });
  Object.defineProperty(textarea, "clientWidth", { value: 320, configurable: true });
  Object.defineProperty(textarea, "clientHeight", { value: 72, configurable: true });
  textarea.scrollLeft = 4;
  textarea.scrollTop = 18;

  const geometry = measureTextareaMirrorGeometry(textarea);
  assert.ok(geometry);
  assert.equal(geometry.dir, "auto");
  assert.equal(geometry.clipStyle.left, "12px");
  assert.equal(geometry.clipStyle.top, "6px");
  assert.equal(geometry.clipStyle.width, "320px");
  assert.equal(geometry.clipStyle.height, "72px");
  assert.equal(geometry.clipStyle.overflow, "hidden");
  assert.equal(geometry.clipStyle.pointerEvents, "none");
  assert.equal(geometry.contentStyle.width, "320px");
  assert.equal(geometry.contentStyle.paddingLeft, "6px");
  assert.equal(geometry.contentStyle.fontSize, "14px");
  assert.equal(geometry.contentStyle.lineHeight, "20px");
  assert.equal(geometry.contentStyle.color, "transparent");
  assert.equal(geometry.contentStyle.whiteSpace, "pre-wrap");
  assert.equal(geometry.contentStyle.transform, "translate3d(-4px, -18px, 0)");
  assert.equal(mirrorScrollTransform(0, 24), "translate3d(0px, -24px, 0)");

  textarea.remove();
});
