import assert from "node:assert/strict";
import { ACTIVITY_CLIENT_REQUEST_ID_MAX_CHARS, parseActivityClientRequestId } from "./activityObjectsContract";

// #triage:#645: the request id a client sends with an object write, echoed on its activity:changed.
test("parseActivityClientRequestId takes a short token, the first of repeated headers, and ignores anything else", () => {
  assert.equal(parseActivityClientRequestId("web-req_645"), "web-req_645");
  assert.equal(parseActivityClientRequestId(["first", "second"]), "first", "an array (defensive: Node joins a repeated header into one string)");
  assert.equal(parseActivityClientRequestId("first, second"), undefined, "a repeated header as Node joins it");
  assert.equal(parseActivityClientRequestId("x".repeat(ACTIVITY_CLIENT_REQUEST_ID_MAX_CHARS)), "x".repeat(ACTIVITY_CLIENT_REQUEST_ID_MAX_CHARS));
  for (const bad of [undefined, null, "", "x".repeat(ACTIVITY_CLIENT_REQUEST_ID_MAX_CHARS + 1), "not ok!", "a/b", 645]) {
    assert.equal(parseActivityClientRequestId(bad), undefined, String(bad));
  }
});
