import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

// A drag from the last message down past the composer copied its placeholder
// ("Message #general") along with the message (#triage:#797). Chromium neither
// highlights a textarea's placeholder nor puts it in Selection.toString(), but
// does put it in the clipboard; jsdom models none of that, so this holds the
// stylesheet rule that keeps it out.
const css = readFileSync(path.resolve(__dirname, "../src/index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

test("every field's placeholder is unselectable, so a drag past it doesn't copy it", () => {
  const rule = /(?:^|[{}])\s*::placeholder\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, "index.css has a ::placeholder rule for every field");
  assert.match(rule[1], /(?:^|;)\s*user-select:\s*none\s*;/);
  assert.match(rule[1], /-webkit-user-select:\s*none\s*;/);
});

// The same drag still ended inside the composer card, and Chromium painted a
// stray highlight over the empty field's first placeholder letter (customer
// report cs88). The card is unselectable so the selection stops at the last
// message; its fields opt back in, so text the user typed stays selectable.
test("a drag from the message list stops at the composer, whose fields stay selectable", () => {
  const card = /(?:^|[{}])\s*\[data-slot="composer"\]\s*\{([^}]*)\}/.exec(css);
  assert.ok(card, 'index.css has a [data-slot="composer"] rule');
  assert.match(card[1], /(?:^|;)\s*user-select:\s*none\s*;/);
  assert.match(card[1], /-webkit-user-select:\s*none\s*;/);
  const fields = /(?:^|[{}])\s*\[data-slot="composer"\]\s*:is\(([^)]*)\)\s*\{([^}]*)\}/.exec(css);
  assert.ok(fields, "index.css lets the composer's fields be selected again");
  const selectors = fields[1].split(",").map((s) => s.trim());
  assert.ok(selectors.includes("textarea"), "the composer textarea stays selectable");
  assert.ok(selectors.includes('[contenteditable="true"]'), "the live Markdown editor stays selectable");
  assert.match(fields[2], /(?:^|;)\s*user-select:\s*text\s*;/);
  assert.match(fields[2], /-webkit-user-select:\s*text\s*;/);
});
