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
const GATED_PAGES = [
  {
    docId: "aws-federation",
    clientKeys: ["raft-aws-federation-ff2f12"],
    heading: /^# AWS access through Raft AWS Federation$/m,
    searches: ["aws federation", "AWS STS AssumeRoleWithWebIdentity", "aws session role"],
    missQuery: "aws federation role",
    names: /aws-federation|AWS Federation/i,
  },
  {
    // The App's current key, and the one it had as Vault: an install under either shows the page.
    docId: "secrets",
    clientKeys: ["secrets", "vault"],
    heading: /^# Secrets$/m,
    searches: ["secrets app", "share revoke secret", "vault secret"],
    missQuery: "secrets app share",
    names: /\bvault\b|secrets app|`secrets`/i,
  },
] as const;

function installedWith(...clientKeys: string[]) {
  return agentKnowledgeAudienceForServer("server-1", async () => clientKeys);
}

const lookupFails = () => agentKnowledgeAudienceForServer("server-1", async () => {
  throw new Error("db down");
});

for (const page of GATED_PAGES) {
  const topics = [page.docId, `agent-knowledge/${page.docId}`, `manual/agent-knowledge/${page.docId}`];
  const installed = () => installedWith("some-other-app", page.clientKeys[0]);
  // Every other gated App installed, this one not.
  const notInstalled = () => installedWith(
    "some-other-app",
    ...GATED_PAGES.filter((other) => other.docId !== page.docId).flatMap((other) => other.clientKeys),
  );
  const mentionsGatedPage = (value: unknown) => page.names.test(JSON.stringify(value));

  test(`${page.docId}: with the App installed, get serves the page under every documented form`, async () => {
    for (const topic of topics) {
      const resolved = await resolveAgentKnowledgeDocWithDiscovery(topic, installed());
      assert.ok(resolved, `${topic} must resolve`);
      assert.equal(resolved.doc.docId, page.docId);
      assert.match(resolved.doc.content, page.heading);
    }
  });

  test(`${page.docId}: the App installed under any of its keys, alone, serves and finds the page`, async () => {
    for (const key of page.clientKeys) {
      const resolved = await resolveAgentKnowledgeDocWithDiscovery(page.docId, installedWith(key));
      assert.equal(resolved?.doc.docId, page.docId, key);
      const { results } = await searchAgentKnowledgeDocsWithResolution(page.searches[0], null, installedWith(key));
      assert.ok(results.some((result) => result.slug === page.docId), key);
    }
  });

  test(`${page.docId}: with the App installed, search returns the page`, async () => {
    for (const query of page.searches) {
      const { results } = await searchAgentKnowledgeDocsWithResolution(query, null, installed());
      assert.ok(results.some((result) => result.slug === page.docId), `${query} must find ${page.docId}`);
    }
  });

  test(`${page.docId}: with the App installed, a not-found can offer the page`, async () => {
    const candidates = await findKnowledgeMissCandidates(page.missQuery, 3, installed());
    assert.ok(candidates.some((candidate) => candidate.slug === page.docId));
  });

  for (const [label, audience] of [
    ["without the App", notInstalled],
    ["when the install lookup fails", lookupFails],
    ["with no audience at all", () => undefined],
  ] as const) {
    test(`${page.docId}: ${label}, get is an ordinary not_found with an unknown topic's guidance`, async () => {
      for (const topic of topics) {
        assert.equal(await resolveAgentKnowledgeDoc(topic, audience()), null, topic);
        assert.equal(await resolveAgentKnowledgeDocWithDiscovery(topic, audience()), null, topic);
        const guidance = await buildAgentKnowledgeNotFoundGuidanceWithCandidates(topic, true, audience());
        // A candidate's matchedTerms echo the caller's own words ("vault"); what it names is slug and title.
        const named = guidance.candidates.map(({ slug, title }) => ({ slug, title }));
        assert.equal(mentionsGatedPage(named), false, `${topic} candidates`);
        assert.equal(guidance.suggestedTopicIds.includes(page.docId), false, `${topic} suggestions`);
        // Apart from the search command and "(matched: ...)" echoing the caller's own words, nothing names the page.
        const ownText = guidance.suggestedNextAction.split("\n")
          .filter((line) => !line.startsWith("raft manual search"))
          .map((line) => line.replace(/ \(matched: [^)]*\)$/, ""));
        assert.equal(mentionsGatedPage(ownText), false, `${topic} text`);
      }
    });

    test(`${page.docId}: ${label}, search and suggestions never include the page`, async () => {
      for (const query of page.searches) {
        const outcome = await searchAgentKnowledgeDocsWithResolution(query, null, audience());
        assert.equal(mentionsGatedPage(outcome.results), false, query);
        const candidates = await findKnowledgeMissCandidates(query, 10, audience());
        assert.equal(mentionsGatedPage(candidates), false, query);
      }
    });
  }

  test(`${page.docId}: the sync not-found guidance never names the page`, () => {
    for (const topic of [page.docId, ...page.docId.split("-")]) {
      assert.equal(buildAgentKnowledgeNotFoundGuidance(topic).suggestedTopicIds.includes(page.docId), false);
    }
  });

  test(`${page.docId}: no shared Manual page links to or names the gated page or its App`, async () => {
    const manualRoot = path.resolve(import.meta.dirname, "../../../../manual");
    const entries = await readdir(manualRoot, { withFileTypes: true, recursive: true });
    const offenders: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const file = path.join(entry.parentPath, entry.name);
      if (path.relative(manualRoot, file) === `agent-knowledge/${page.docId}.md`) continue;
      const source = await readFile(file, "utf8");
      // `names` covers the App's keys too (a key as plain text can be an ordinary word: "secrets").
      if (page.names.test(source)) {
        offenders.push(path.relative(manualRoot, file));
      }
    }
    assert.deepEqual(offenders, []);
  });
}

test("the install lookup runs once per audience, and not at all for an ungated get", async () => {
  const [{ docId: GATED_DOC_ID, clientKeys: [GATED_CLIENT_KEY] }] = GATED_PAGES;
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
