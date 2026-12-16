// The composer's two pickers (#triage:#849): "Attach media" lists images,
// video and audio; "Attach file" filters nothing. Rendered to markup, no DOM.
import assert from "node:assert/strict";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test } from "vitest";
import { ComposerFilePickers } from "../src/features/composer/ComposerFilePickers";

function pickerInputs(): string[] {
  const html = renderToStaticMarkup(
    createElement(ComposerFilePickers, { imageInputRef: createRef(), fileInputRef: createRef(), onChange: () => {} }),
  );
  return html.match(/<input[^>]*>/g) ?? [];
}

test("Attach media accepts audio along with images and video", () => {
  const media = pickerInputs().find((input) => input.includes('data-testid="composer-media-input"'));
  assert.ok(media);
  assert.match(media, /accept="image\/\*,video\/\*,audio\/\*"/);
  assert.match(media, /multiple/);
});

test("Attach file has no type filter", () => {
  const inputs = pickerInputs();
  assert.equal(inputs.length, 2);
  const file = inputs.find((input) => !input.includes("composer-media-input"));
  assert.ok(file);
  assert.doesNotMatch(file, /accept=/);
  assert.match(file, /multiple/);
});
