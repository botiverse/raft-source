import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { WORKER_V1_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import {
  agentKnowledgeAudienceForServer,
  buildAgentKnowledgeNotFoundGuidance,
  buildAgentKnowledgeNotFoundGuidanceWithCandidates,
  findKnowledgeMissCandidates,
  resolveAgentKnowledgeDoc,
  resolveAgentKnowledgeDocWithDiscovery,
  searchAgentKnowledgeDocsWithResolution,
} from "./agentKnowledgeService";

// A flag-gated Manual page exists only for a caller whose Server has the flag
// on. Everywhere else get, search and not-found suggestions must behave
// exactly as if the page were not there (cindyz, weekly manual check 11-23).
const GATED_DOC_ID = "worker";
const GATED_TOPICS = [GATED_DOC_ID, `agent-knowledge/${GATED_DOC_ID}`, `manual/agent-knowledge/${GATED_DOC_ID}`];
const SEARCHES = ["raft worker start", "workers"];

function withFlags(...flags: string[]) {
  return agentKnowledgeAudienceForServer("server-1", async () => [], async () => flags);
}

const flagOn = () => withFlags("some_other_flag", WORKER_V1_FEATURE_FLAG_KEY);
const flagOff = () => withFlags("some_other_flag");
const lookupFails = () => agentKnowledgeAudienceForServer("server-1", async () => [], async () => {
  throw new Error("db down");
});

function namesGatedSlug(value: readonly { slug?: string }[]): boolean {
  return value.some((entry) => entry.slug === GATED_DOC_ID);
}

test("with the flag on, get serves the page under every documented form", async () => {
  for (const topic of GATED_TOPICS) {
    const resolved = await resolveAgentKnowledgeDocWithDiscovery(topic, flagOn());
    assert.ok(resolved, `${topic} must resolve`);
    assert.equal(resolved.doc.docId, GATED_DOC_ID);
  }
});

test("with the flag on, search returns the page", async () => {
  for (const query of SEARCHES) {
    const { results } = await searchAgentKnowledgeDocsWithResolution(query, null, flagOn());
    assert.ok(namesGatedSlug(results), `${query} must find ${GATED_DOC_ID}`);
  }
});

for (const [label, audience] of [
  ["with the flag off", flagOff],
  ["when the flag lookup fails", lookupFails],
  ["with no audience at all", () => undefined],
] as const) {
  test(`${label}, get is an ordinary not_found and never suggests the page`, async () => {
    for (const topic of GATED_TOPICS) {
      assert.equal(await resolveAgentKnowledgeDoc(topic, audience()), null, topic);
      assert.equal(await resolveAgentKnowledgeDocWithDiscovery(topic, audience()), null, topic);
      const guidance = await buildAgentKnowledgeNotFoundGuidanceWithCandidates(topic, true, audience());
      assert.equal(namesGatedSlug(guidance.candidates), false, `${topic} candidates`);
      assert.equal(guidance.suggestedTopicIds.includes(GATED_DOC_ID), false, `${topic} suggestions`);
    }
  });

  test(`${label}, search and suggestions never include the page`, async () => {
    for (const query of SEARCHES) {
      const outcome = await searchAgentKnowledgeDocsWithResolution(query, null, audience());
      assert.equal(namesGatedSlug(outcome.results), false, query);
      const candidates = await findKnowledgeMissCandidates(query, 10, audience());
      assert.equal(namesGatedSlug(candidates), false, query);
    }
  });
}

test("the sync not-found guidance never names the page", () => {
  for (const topic of [GATED_DOC_ID, "workers", "work"]) {
    assert.equal(buildAgentKnowledgeNotFoundGuidance(topic).suggestedTopicIds.includes(GATED_DOC_ID), false);
  }
});

test("the flag lookup runs once per audience, and not for an ungated get", async () => {
  let calls = 0;
  const audience = agentKnowledgeAudienceForServer("server-1", async () => [], async () => {
    calls += 1;
    return [WORKER_V1_FEATURE_FLAG_KEY];
  });
  assert.ok(await resolveAgentKnowledgeDoc("integration", audience));
  assert.equal(calls, 0, "no gated page in play, no lookup");
  assert.ok(await resolveAgentKnowledgeDoc(GATED_DOC_ID, audience));
  await searchAgentKnowledgeDocsWithResolution("raft worker start", null, audience);
  assert.equal(calls, 1);
});

test("the shared Manual index does not list the page", async () => {
  const index = await readFile(path.resolve(import.meta.dirname, "../../../../manual/agent-knowledge/index.md"), "utf8");
  assert.doesNotMatch(index, /`worker`|raft worker/);
});
