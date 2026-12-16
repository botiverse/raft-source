import assert from "node:assert/strict";

import { COMPACT_ROW_TITLE_WRAP } from "../src/components/task/compactRow";

// cs116: on the Tasks page a task whose title is a whole message (a task from before task conversations) made its
// row a narrow strip thousands of pixels tall.

test("a Tasks page title wraps at most 3 lines, breaking anywhere, and can still shrink", () => {
  assert.match(COMPACT_ROW_TITLE_WRAP, /(^| )line-clamp-3( |$)/);
  assert.match(COMPACT_ROW_TITLE_WRAP, /\[overflow-wrap:anywhere\]/);
  assert.match(COMPACT_ROW_TITLE_WRAP, /(^| )min-w-0( |$)/);
});
