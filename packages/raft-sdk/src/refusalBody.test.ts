import assert from "node:assert/strict";

import { REFUSAL_BODY_MAX_BYTES, REFUSAL_BODY_READ_MS, smallJsonRefusalBody } from "./refusalBody";

function streamOf(chunks: string[], { end = true } = {}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (end) controller.close();
    },
  });
}

const JSON_TYPE = { "content-type": "application/json" };

test("a small JSON body is read; a 5xx, non-JSON or declared-large one is not", async () => {
  assert.deepEqual(await smallJsonRefusalBody(Response.json({ error: "Nope, log in again." }, { status: 401 })), { error: "Nope, log in again." });
  assert.equal(await smallJsonRefusalBody(Response.json({ error: "x y" }, { status: 502 })), undefined);
  assert.equal(await smallJsonRefusalBody(new Response("{\"error\":\"x y\"}", { status: 401, headers: { "content-type": "text/plain" } })), undefined);
  assert.equal(await smallJsonRefusalBody(new Response("{}", { status: 401, headers: { ...JSON_TYPE, "content-length": String(REFUSAL_BODY_MAX_BYTES + 1) } })), undefined);
});

test("a streamed body over the cap, with no content-length, is cut and not read", async () => {
  const padded = JSON.stringify({ error: "Invalid or expired access token", pad: "x".repeat(REFUSAL_BODY_MAX_BYTES) });
  const half = Math.floor(padded.length / 2);
  const response = new Response(streamOf([padded.slice(0, half), padded.slice(half)]), { status: 401, headers: JSON_TYPE });
  assert.equal(await smallJsonRefusalBody(response), undefined);
});

test("a body that stalls is given up on after the time limit", async () => {
  const started = Date.now();
  const response = new Response(streamOf(["{\"error\":"], { end: false }), { status: 401, headers: JSON_TYPE });
  assert.equal(await smallJsonRefusalBody(response), undefined);
  const took = Date.now() - started;
  assert.ok(took >= REFUSAL_BODY_READ_MS - 50 && took < REFUSAL_BODY_READ_MS + 1_500, `gave up after ${took} ms`);
});
