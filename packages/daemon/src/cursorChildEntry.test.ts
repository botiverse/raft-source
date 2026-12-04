import assert from "node:assert/strict";
import { test } from "vitest";

import { CURSOR_CHILD_MODE, cursorChildSpecFromArgv } from "./cursorChildArgv";
import { runCursorChildEntry } from "./cursorChildEntry";

test("the spec is the argument after __cursor-child, the last one OAR appends", () => {
  // SEA: argv[1] repeats the executable; OAR spawns `<exe> ...args spec`.
  assert.equal(cursorChildSpecFromArgv(["/opt/raft-computer", "/opt/raft-computer", CURSOR_CHILD_MODE, '["file:///sdk.js",1,null,null,"m"]']), '["file:///sdk.js",1,null,null,"m"]');
  assert.equal(cursorChildSpecFromArgv(["node", CURSOR_CHILD_MODE, "spec"]), "spec");
  for (const argv of [
    ["/opt/raft-computer", "/opt/raft-computer", CURSOR_CHILD_MODE],
    ["/opt/raft-computer", "/opt/raft-computer", CURSOR_CHILD_MODE, " "],
    ["/opt/raft-computer", "/opt/raft-computer", "__run", "spec"],
    ["/opt/raft-computer", "/opt/raft-computer", CURSOR_CHILD_MODE, "spec", "extra"],
  ]) {
    assert.throws(() => cursorChildSpecFromArgv(argv), /expected the child spec/);
  }
});

test("the child entry hands exactly that spec to runCursorChild and nothing else", () => {
  const seen: string[] = [];
  runCursorChildEntry(["exe", "exe", CURSOR_CHILD_MODE, "the-spec"], (spec) => seen.push(spec));
  assert.deepEqual(seen, ["the-spec"]);
  assert.throws(() => runCursorChildEntry(["exe", "exe"], () => assert.fail("must not run")));
});
