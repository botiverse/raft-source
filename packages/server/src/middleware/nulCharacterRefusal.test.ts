import assert from "node:assert/strict";
import { test } from "vitest";

import { refusalSentenceProblem } from "@botiverse/raft-shared";

import { findNulCharacter, nulCharacterRefusalSentence, refuseNulCharacterInAgentApiBody, refuseNulCharacterInBody } from "./nulCharacterRefusal";

test("finds the first NUL character and names its field", () => {
  assert.equal(findNulCharacter({ content: "fine", mentions: ["a"] }), null);
  assert.equal(findNulCharacter({ count: 1, flag: true, none: null }), null);
  assert.deepEqual(findNulCharacter({ content: "a\u0000b" }), { path: "content" });
  assert.deepEqual(findNulCharacter({ tasks: [{ title: "ok" }, { title: "x\u0000" }] }), { path: "tasks[1].title" });
  assert.deepEqual(findNulCharacter(["\u0000"]), { path: "[0]" });
  assert.deepEqual(findNulCharacter({ meta: { "a\u0000": 1 } }), { path: "meta" }, "a NUL in a key names the object holding it");
  assert.deepEqual(findNulCharacter({ meta: { "not shown!": "\u0000" } }), { path: "meta" }, "a key that cannot be shown stops the path at its parent");
  assert.deepEqual(findNulCharacter({ a: "ok", b: "\u0000", c: "\u0000" }), { path: "b" }, "the first one in body order");
});

test("a left-out field and everything under it is not checked; its siblings still are", () => {
  const skipped = new Set(["files[].content", "meta"]);
  assert.equal(findNulCharacter({ files: [{ path: "a", content: "x\u0000" }], meta: { k: "\u0000" } }, skipped), null);
  assert.deepEqual(findNulCharacter({ files: [{ path: "a\u0000", content: "x\u0000" }] }, skipped), { path: "files[0].path" });
  assert.deepEqual(findNulCharacter({ content: "\u0000" }, skipped), { path: "content" }, "only the named path is left out");
});

test("the refusal sentence is a valid refusal sentence for any path", () => {
  for (const path of ["content", "tasks[0].title", "", "Query parameter q", "The query string", "The request path"]) {
    assert.equal(refusalSentenceProblem(nulCharacterRefusalSentence(path)), null, path);
  }
  assert.equal(nulCharacterRefusalSentence(""), "The request contains a NUL character (U+0000), which cannot be stored: remove it and send again.");
});

function run(handler: typeof refuseNulCharacterInBody, method: string, path: string, body: unknown): number | "next" {
  let status: number | "next" = "next";
  const res = { status(code: number) { status = code; return this; }, json() { return this; }, setHeader() {}, getHeader() {}, locals: {} };
  handler({ method, path, body } as never, res as never, () => {});
  return status;
}

test("the agent API leaves out only the listed requests and fields", () => {
  const N = "\u0000";
  const agentApi = (method: string, path: string, body: unknown) => run(refuseNulCharacterInAgentApiBody, method, path, body);
  assert.equal(agentApi("POST", "/activity", { events: [{ toolOutput: N }] }), "next");
  assert.equal(agentApi("POST", "/artifacts/push", { title: "t", files: [{ path: "a.md", content: N }] }), "next");
  assert.equal(agentApi("POST", "/artifacts/push", { title: N, files: [] }), 400, "the title still goes to Postgres");
  assert.equal(agentApi("POST", "/assistant/owner-artifact/as-owner", { files: [{ path: "a", content: N }] }), "next");
  assert.equal(agentApi("POST", "/mcp/call", { arguments: { q: N } }), "next");
  assert.equal(agentApi("POST", "/send", { content: N }), 400);
  assert.equal(agentApi("GET", "/activity", { content: N }), 400, "the method is part of the match");
  assert.equal(run(refuseNulCharacterInBody, "POST", "/activity", { content: N }), 400, "the person's surfaces leave nothing out");
});

function runRequest(handler: typeof refuseNulCharacterInBody, req: { method: string; path: string; query?: unknown; body?: unknown }) {
  const answer: { status: number | "next"; body?: { code?: string; error?: string } } = { status: "next" };
  const res = {
    status(code: number) { answer.status = code; return this; },
    json(body: { code?: string; error?: string }) { answer.body = body; return this; },
    setHeader() {}, getHeader() {}, locals: {},
  };
  handler(req as never, res as never, () => {});
  return answer;
}

test("the query string and an encoded path NUL are refused on every mount, with the same code", () => {
  const N = "\u0000";
  for (const handler of [refuseNulCharacterInBody, refuseNulCharacterInAgentApiBody]) {
    // GET /api/tasks/server?q=, GET /api/messages/search?q=&senderId=, reactions ?emoji=
    for (const [query, field] of [
      [{ q: `a${N}b` }, "Query parameter q"],
      [{ q: "fine", senderId: N }, "Query parameter senderId"],
      [{ emoji: [":ok:", `x${N}`] }, "Query parameter emoji[1]"],
      [{ [`k${N}`]: "v" }, "The query string"],
    ] as const) {
      const answer = runRequest(handler, { method: "GET", path: "/search", query });
      assert.equal(answer.status, 400, field);
      assert.equal(answer.body?.code, "content_contains_nul", field);
      assert.equal(answer.body?.error, nulCharacterRefusalSentence(field), field);
    }
    for (const path of ["/abc%00/reactions", "/x/%00"]) {
      const answer = runRequest(handler, { method: "GET", path, query: {} });
      assert.equal(answer.status, 400, path);
      assert.equal(answer.body?.code, "content_contains_nul", path);
    }
    assert.equal(runRequest(handler, { method: "GET", path: "/search", query: { q: "%00 as text", emoji: "\u{1F44D}" } }).status, "next");
    assert.equal(runRequest(handler, { method: "GET", path: "/a%2500b", query: {} }).status, "next", "an encoded percent sign is not a NUL");
  }
});
