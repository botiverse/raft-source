import assert from "node:assert/strict";
import { isWellFormedArtifactFilePath } from "@botiverse/raft-shared";
import { savedFilePath } from "./save";

test("savedFilePath strips line and paragraph separators and always yields a well-formed path", () => {
  const inputs = [
    "report\u2028next.pdf",
    "report\u2029next.pdf",
    "report\u0085next.pdf",
    "report\nnext.pdf",
    "\u2028",
    "\u2029",
    ".\u2028",
    "a/b\\c?d#e%f.txt",
    ".git",
    " .GIT ",
    "..",
    ".",
    "",
  ];
  for (const name of inputs) {
    const path = savedFilePath(name);
    assert.equal(isWellFormedArtifactFilePath(path), true, `${JSON.stringify(name)} -> ${JSON.stringify(path)}`);
  }
  assert.equal(savedFilePath("report\u2028next.pdf"), "report_next.pdf");
  assert.equal(savedFilePath("report\u2029next.pdf"), "report_next.pdf");
  assert.equal(savedFilePath("report\u0085next.pdf"), "report_next.pdf");
});
