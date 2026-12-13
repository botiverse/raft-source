import assert from "node:assert/strict";
import { NAME_MAX_LENGTH, validateAgentNameReason } from "@botiverse/raft-shared";

import { agentNameFromFolder, dirBasename, freeAgentName, withServerSentence } from "../src/components/handoff/handoffSessions";
import { refusalSentenceOf } from "../src/utils/apiErrorResponse";

// The handoff flow defaults the agent name to the session's folder name; the
// server refuses names that are not validateAgentNameReason-clean (a bare 400).

test("a folder name with dots or spaces becomes dashes", () => {
  assert.equal(agentNameFromFolder("my.app"), "my-app");
  assert.equal(agentNameFromFolder("my project"), "my-project");
  assert.equal(agentNameFromFolder(dirBasename("/Users/me/code/my.app")), "my-app");
});

test("repeats collapse and the ends are trimmed", () => {
  assert.equal(agentNameFromFolder("a..b  c"), "a-b-c");
  assert.equal(agentNameFromFolder("_.hidden-dir_"), "hidden-dir");
  assert.equal(agentNameFromFolder("snake_case"), "snake_case");
});

test("a folder name not starting with a letter gets a prefix", () => {
  assert.equal(agentNameFromFolder("2024-site"), "agent-2024-site");
  assert.equal(agentNameFromFolder("42"), "agent-42");
});

test("a long folder name is cut to the maximum length", () => {
  const name = agentNameFromFolder("a".repeat(30) + "-" + "b".repeat(19));
  assert.equal(name, "a".repeat(30) + "-b");
  assert.ok(name!.length <= NAME_MAX_LENGTH);
  // Cut right after a separator: the trailing dash is trimmed.
  assert.equal(agentNameFromFolder("x".repeat(31) + "-yyyyyyyyyyyyyyyyy"), "x".repeat(31));
  // The prefix counts toward the limit.
  const prefixed = agentNameFromFolder("1" + "z".repeat(49));
  assert.equal(prefixed?.length, NAME_MAX_LENGTH);
  assert.ok(prefixed?.startsWith("agent-1"));
});

test("letters beyond ASCII are kept", () => {
  assert.equal(agentNameFromFolder("café"), "café");
  assert.equal(agentNameFromFolder("项目 文档"), "项目-文档");
});

test("nothing usable gives null so the flow falls back to its own default", () => {
  assert.equal(agentNameFromFolder("..."), null);
  assert.equal(agentNameFromFolder("  "), null);
  assert.equal(agentNameFromFolder("-_-"), null);
  assert.equal(agentNameFromFolder(null), null);
  assert.equal(agentNameFromFolder(dirBasename("/")), null);
  // Still refused by the server (reserved handle): no name rather than a 400.
  assert.equal(agentNameFromFolder("all"), null);
});

test("every name it returns is one the server accepts", () => {
  for (const folder of ["my.app", "2024-site", "my project", "x".repeat(50), "a b.c-d_e", "1.2.3", "Ünïcödé dir"]) {
    const name = agentNameFromFolder(folder);
    if (name !== null) assert.equal(validateAgentNameReason(name), null, `${folder} -> ${name}`);
  }
});

test("a create refusal shows the server's sentence, not axios's status line", () => {
  const refusal = Object.assign(new Error("Request failed with status code 400"), {
    response: { status: 400, data: { error: "Agent name must start with a letter and can only contain letters, numbers, hyphens, and underscores" } },
  });
  assert.equal(refusalSentenceOf(refusal), "Agent name must start with a letter and can only contain letters, numbers, hyphens, and underscores");
  // No sentence (network error, 5xx): null, so the flow shows its local fallback.
  assert.equal(refusalSentenceOf(new Error("Network Error")), null);
  assert.equal(refusalSentenceOf({ response: { status: 500, data: { error: "Failed to create agent" } } }), null);
});

test("a briefing failure adds the server's sentence to the localized line, else the line alone", () => {
  const line = "Agent Leo was created, but sending the briefing failed.";
  const refusal = Object.assign(new Error("Request failed with status code 403"), {
    response: { status: 403, data: { error: "You cannot send messages in this conversation" } },
  });
  assert.equal(withServerSentence(line, refusal), `${line} You cannot send messages in this conversation`);
  assert.equal(withServerSentence(line, new Error("Network Error")), line);
  assert.equal(withServerSentence(line, { response: { status: 502, data: { error: "Bad gateway" } } }), line);
});

test("a folder name already taken gets the first free number, compared as the server compares handles", () => {
  assert.equal(freeAgentName("my-app", ["Leo"]), "my-app");
  assert.equal(freeAgentName("my-app", ["my-app"]), "my-app-2");
  // Case-insensitive, like the server's confusable keys.
  assert.equal(freeAgentName("my-app", ["My-App", "MY-APP-2"]), "my-app-3");
  // Look-alikes count as taken too (l / 1 confusables).
  assert.equal(freeAgentName("hello", ["he11o"]), "hello-2");
  // The base is shortened so the numbered name stays within the limit.
  const long = "a".repeat(NAME_MAX_LENGTH);
  const numbered = freeAgentName(long, [long]);
  assert.equal(numbered, "a".repeat(NAME_MAX_LENGTH - 2) + "-2");
  assert.equal(validateAgentNameReason(numbered!), null);
  // No free variant: null, so the flow falls back to suggestAgentName.
  const all = ["x", ...Array.from({ length: 98 }, (_, i) => `x-${i + 2}`)];
  assert.equal(freeAgentName("x", all), null);
});
