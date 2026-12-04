import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  agentKnowledgeAudienceForServer,
  buildAgentKnowledgeNotFoundGuidance,
  buildAgentKnowledgeNotFoundGuidanceWithCandidates,
  findKnowledgeMissCandidates,
  resolveAgentKnowledgeDoc,
  resolveAgentKnowledgeDocWithDiscovery,
  searchAgentKnowledgeDocsWithResolution,
} from "./agentKnowledgeService";

// An App-gated Manual page exists only for a caller whose Server has the App
// installed. Everywhere else get, search and not-found suggestions must
// behave exactly as if the page were not there.
const GATED_DOC_ID = "aws-federation";
const GATED_CLIENT_KEY = "raft-aws-federation-ff2f12";
const GATED_TOPICS = [GATED_DOC_ID, `agent-knowledge/${GATED_DOC_ID}`, `manual/agent-knowledge/${GATED_DOC_ID}`];
const SEARCHES = ["aws federation", "AWS STS AssumeRoleWithWebIdentity", "aws session role"];

function installedWith(...clientKeys: string[]) {
  return agentKnowledgeAudienceForServer("server-1", async () => clientKeys);
}

const installed = () => installedWith("some-other-app", GATED_CLIENT_KEY);
const notInstalled = () => installedWith("some-other-app");
const lookupFails = () => agentKnowledgeAudienceForServer("server-1", async () => {
  throw new Error("db down");
});

function mentionsGatedPage(value: unknown): boolean {
  return /aws-federation|AWS Federation/i.test(JSON.stringify(value));
}

test("with the App installed, get serves the page under every documented form", async () => {
  for (const topic of GATED_TOPICS) {
    const resolved = await resolveAgentKnowledgeDocWithDiscovery(topic, installed());
    assert.ok(resolved, `${topic} must resolve`);
    assert.equal(resolved.doc.docId, GATED_DOC_ID);
    assert.match(resolved.doc.content, /^# AWS access through Raft AWS Federation$/m);
  }
});

test("with the App installed, search returns the page", async () => {
  for (const query of SEARCHES) {
    const { results } = await searchAgentKnowledgeDocsWithResolution(query, null, installed());
    assert.ok(results.some((result) => result.slug === GATED_DOC_ID), `${query} must find ${GATED_DOC_ID}`);
  }
});

test("with the App installed, a not-found can offer the page", async () => {
  const candidates = await findKnowledgeMissCandidates("aws federation role", 3, installed());
  assert.ok(candidates.some((candidate) => candidate.slug === GATED_DOC_ID));
});

for (const [label, audience] of [
  ["without the App", notInstalled],
  ["when the install lookup fails", lookupFails],
  ["with no audience at all", () => undefined],
] as const) {
  test(`${label}, get is an ordinary not_found with an unknown topic's guidance`, async () => {
    for (const topic of GATED_TOPICS) {
      assert.equal(await resolveAgentKnowledgeDoc(topic, audience()), null, topic);
      assert.equal(await resolveAgentKnowledgeDocWithDiscovery(topic, audience()), null, topic);
      const guidance = await buildAgentKnowledgeNotFoundGuidanceWithCandidates(topic, true, audience());
      assert.equal(mentionsGatedPage(guidance.candidates), false, `${topic} candidates`);
      assert.equal(guidance.suggestedTopicIds.includes(GATED_DOC_ID), false, `${topic} suggestions`);
      // Apart from the search command echoing the caller's own words, nothing names the page.
      const ownText = guidance.suggestedNextAction.split("\n").filter((line) => !line.startsWith("raft manual search"));
      assert.equal(mentionsGatedPage(ownText), false, `${topic} text`);
    }
  });

  test(`${label}, search and suggestions never include the page`, async () => {
    for (const query of SEARCHES) {
      const outcome = await searchAgentKnowledgeDocsWithResolution(query, null, audience());
      assert.equal(mentionsGatedPage(outcome.results), false, query);
      const candidates = await findKnowledgeMissCandidates(query, 10, audience());
      assert.equal(mentionsGatedPage(candidates), false, query);
    }
  });
}

test("the sync not-found guidance never names the page", () => {
  for (const topic of [GATED_DOC_ID, "aws", "federation"]) {
    assert.equal(buildAgentKnowledgeNotFoundGuidance(topic).suggestedTopicIds.includes(GATED_DOC_ID), false);
  }
});

test("the install lookup runs once per audience, and not at all for an ungated get", async () => {
  let calls = 0;
  const audience = agentKnowledgeAudienceForServer("server-1", async () => {
    calls += 1;
    return [GATED_CLIENT_KEY];
  });
  assert.ok(await resolveAgentKnowledgeDoc("integration", audience));
  assert.ok(await resolveAgentKnowledgeDocWithDiscovery("skills", audience));
  assert.equal(calls, 0, "no gated page in play, no lookup");
  assert.ok(await resolveAgentKnowledgeDoc(GATED_DOC_ID, audience));
  await searchAgentKnowledgeDocsWithResolution("aws federation", null, audience);
  assert.equal(calls, 1);
});

test("no shared Manual page links to or names the gated page or its App", async () => {
  const manualRoot = path.resolve(import.meta.dirname, "../../../../manual");
  const entries = await readdir(manualRoot, { withFileTypes: true, recursive: true });
  const offenders: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (path.relative(manualRoot, file) === `agent-knowledge/${GATED_DOC_ID}.md`) continue;
    const source = await readFile(file, "utf8");
    if (/aws-federation|AWS Federation/i.test(source) || source.includes(GATED_CLIENT_KEY)) {
      offenders.push(path.relative(manualRoot, file));
    }
  }
  assert.deepEqual(offenders, []);
});
