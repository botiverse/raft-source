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
