import assert from "node:assert/strict";
import { isAppAgentAccessMode, readAppAgentAccessMode } from "./appAgentAccessMode";

test("only exactly all reads as all; anything else is the narrower selected", () => {
  assert.equal(readAppAgentAccessMode("all"), "all");
  for (const value of ["selected", "ALL", "all ", "some", "", null, undefined, 1]) {
    assert.equal(readAppAgentAccessMode(value), "selected", String(value));
  }
});

test("a mode written is exactly all or selected", () => {
  assert.equal(isAppAgentAccessMode("all"), true);
  assert.equal(isAppAgentAccessMode("selected"), true);
  for (const value of ["Selected", "none", "", null, undefined]) assert.equal(isAppAgentAccessMode(value), false, String(value));
});
