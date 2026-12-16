import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { desc, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { agentKnowledgeEvents, users } from "../db/schema";
import { recordAgentKnowledgeEvent, sanitizeAgentKnowledgeContent } from "../services/agentKnowledgeService";
import { agentKnowledgeAuditWriteFailuresTotal } from "../metrics";
import {
  MANUAL_CONTEXT_CAPABILITY,
  RAFT_CLIENT_CAPABILITIES_HEADER,
  RAFT_CLIENT_VERSION_HEADER,
  RAFT_COMPUTER_VERSION_HEADER,
  RAFT_DAEMON_VERSION_HEADER,
  RAFT_RUNTIME_HEADER,
} from "@botiverse/raft-shared";
import { createAgent } from "../services/agentService";
import { mintAgentCredential, type AgentCapability } from "../services/agentCredentialService";
import { createServer } from "../services/serverService";
import { SERVER_VERSION } from "../version";
import * as computerVersionService from "../services/computerVersionService";
import * as oauthService from "../services/oauthService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

type Fixture = {
  ownerId: string;
  agentId: string;
  serverId: string;
  apiKey: string;
  readOnlyApiKey: string;
};

const DEFAULT_INTENT = "Help the user accomplish their Raft workflow";
const DEFAULT_REASON = "Need the relevant Manual guidance at this point";
const VALID_KNOWLEDGE_CONTEXT = `&intent=${encodeURIComponent(DEFAULT_INTENT)}&reason=${encodeURIComponent(DEFAULT_REASON)}`;

function agentHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    "X-Raft-Client": "cli",
    [RAFT_CLIENT_CAPABILITIES_HEADER]: MANUAL_CONTEXT_CAPABILITY,
  };
}

function legacyAgentHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    "X-Raft-Client": "cli",
  };
}

async function mintAgentKey(agentId: string, scopes: readonly AgentCapability[]): Promise<string> {
  const minted = await mintAgentCredential({
    agentId,
    scopes,
    name: `knowledge-test-${scopes.join("-")}`,
    issuedVia: "computer",
    createdByUserId: null,
  });
  return minted.apiKey;
}

async function seedFixture(): Promise<Fixture> {
  const db = getDb();
  const suffix = randomUUID();
  const [owner] = await db.insert(users).values({
    email: `agent-knowledge-${suffix}@slock.test`,
    name: `agent-knowledge-${suffix}`,
    displayName: "Agent Knowledge Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
  }).returning();

  const server = await createServer("Agent Knowledge Test", `agent-knowledge-${suffix}`, owner.id);
  const agent = await createAgent(server.id, "AgentKnowledgeBot", { runtime: "claude", model: "sonnet" });

  return {
    ownerId: owner.id,
    agentId: agent.id,
    serverId: server.id,
    apiKey: await mintAgentKey(agent.id, ["knowledge"]),
    readOnlyApiKey: await mintAgentKey(agent.id, ["read"]),
  };
}

async function latestKnowledgeEvent() {
  const [event] = await getDb()
    .select()
    .from(agentKnowledgeEvents)
    .orderBy(desc(agentKnowledgeEvents.requestedAt))
    .limit(1);
  return event;
}

test("agent-api knowledge get returns a versioned doc and emits metadata-only event", async ({ app }) => {
    const fixture = await seedFixture();
    const intent = "Help the user understand their Raft workspace";
    const reason = "Need workspace home guidance";
    const res = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home&turn_id=turn-1&trace_id=trace-1&operation=search&resolution=language_gate&intent=${encodeURIComponent(intent)}&reason=${encodeURIComponent(reason)}`,
      { headers: agentHeaders(fixture.apiKey) },
    );

    assert.equal(res.status, 200);
    const body = await res.json() as {
      ok?: boolean;
      docId?: string;
      docVersion?: string;
      docState?: string;
      content?: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.docId, "slock-home");
    assert.match(body.docVersion ?? "", /^sha256:[0-9a-f]{16}$/);
    assert.equal(body.docState, "published");
    assert.ok(body.content && body.content.length > 0);

    const event = await latestKnowledgeEvent();
    assert.ok(event);
    assert.equal(event.agentId, fixture.agentId);
    assert.equal(event.serverId, fixture.serverId);
    assert.equal(event.docId, "slock-home");
    assert.equal(event.topicOrPath, "slock-home");
    assert.equal(event.docVersion, body.docVersion);
    assert.equal(event.docState, "published");
    assert.equal(event.source, "cli");
    assert.equal(event.status, "success");
    assert.equal(event.operation, "get", "operation must be route-owned, not caller-selected");
    assert.equal(event.resolution, "exact_id", "resolution must be route-owned, not caller-selected");
    assert.equal(event.turnId, "turn-1");
    assert.equal(event.traceId, "trace-1");
    assert.equal(event.intent, intent);
    assert.equal(event.reason, reason);
    assert.equal(event.contextContractVersion, MANUAL_CONTEXT_CAPABILITY);
    assert.equal(event.responseBytes, Buffer.byteLength(body.content, "utf8"));
    assert.equal(JSON.stringify(event).includes(body.content.slice(0, 20)), false);
});

test("agent-api knowledge get emits actionable not_found guidance without doc version", async ({ app }) => {
    const fixture = await seedFixture();
    const res = await fetch(`${app.baseUrl}/internal/agent-api/knowledge?topic=missing-topic${VALID_KNOWLEDGE_CONTEXT}`, {
      headers: agentHeaders(fixture.apiKey),
    });

    assert.equal(res.status, 404);
    const body = await res.json() as {
      ok?: boolean;
      code?: string;
      error?: string;
      suggestedNextAction?: string;
      details?: unknown;
    };
    assert.equal(body.ok, undefined, "a refusal is the envelope, without ok");
    assert.equal(body.code, "knowledge_not_found");
    // Everything an agent needs is in the step; the body carries no extra fields.
    assert.equal(body.details, undefined);
    // The sentence says why; the commands are in the step, not the sentence.
    assert.match(body.error ?? "", /Manual topic not found/);
    assert.doesNotMatch(body.error ?? "", /\n|raft manual|--intent/);
    assert.match(body.suggestedNextAction ?? "", /raft manual get index --intent/);
    assert.match(body.suggestedNextAction ?? "", /--intent "Learn available Raft workflows"/);
    assert.match(body.suggestedNextAction ?? "", /--reason "Browse the topic catalog after a missing topic"/);
    assert.doesNotMatch(body.suggestedNextAction ?? "", /['$`;]/);
    const suggestedTopicIds = /Available topics include: ([^\n]+)\.$/m.exec(body.suggestedNextAction ?? "")?.[1]?.split(", ");
    assert.ok(Array.isArray(suggestedTopicIds));
    assert.ok(suggestedTopicIds.length > 0);
    assert.ok(suggestedTopicIds.length <= 5);
    assert.ok(suggestedTopicIds.includes("server"));
    for (const topicId of suggestedTopicIds) {
      assert.doesNotMatch(topicId, /\//);
      assert.doesNotMatch(topicId, /^docs-/);
    }

    const event = await latestKnowledgeEvent();
    assert.ok(event);
    assert.equal(event.agentId, fixture.agentId);
    assert.equal(event.topicOrPath, "missing-topic");
    assert.equal(event.status, "not_found");
    assert.equal(event.operation, "get");
    assert.equal(event.resolution, null);
    assert.equal(event.docId, null);
    assert.equal(event.docVersion, null);
    assert.equal(event.docState, null);
});

test("agent-api knowledge get resolves imported agent knowledge docs by doc id and path alias", async ({ app }) => {
    const fixture = await seedFixture();
    for (const topic of ["server", "agent-knowledge/server", "manual/agent-knowledge/server", "docs/agent-knowledge/server"]) {
      const res = await fetch(`${app.baseUrl}/internal/agent-api/knowledge?topic=${encodeURIComponent(topic)}${VALID_KNOWLEDGE_CONTEXT}`, {
        headers: agentHeaders(fixture.apiKey),
      });

      assert.equal(res.status, 200);
      const body = await res.json() as {
        ok?: boolean;
        docId?: string;
        docVersion?: string;
        docState?: string;
        contentType?: string;
        content?: string;
      };
      assert.equal(body.ok, true);
      assert.equal(body.docId, "server");
      assert.match(body.docVersion ?? "", /^sha256:[0-9a-f]{16}$/);
      assert.equal(body.docState, "published");
      assert.equal(body.contentType, "text/markdown");
      assert.match(body.content ?? "", /doc_id: server/);
      assert.doesNotMatch(body.content ?? "", /Verified against/);
    }
});

test("agent-api knowledge get resolves evidence-driven extra aliases", async ({ app }) => {
    const fixture = await seedFixture();
    const cases = [
      ["list", "index"],
      ["topics", "index"],
      ["channels", "channel"],
      ["agents", "agent"],
      ["threads", "thread"],
      ["runtimes", "runtime"],
      ["role", "server-role"],
      ["daemon", "computer"],
      ["onboarding", "computer"],
      ["setup", "computer"],
      ["agent-browser", "agent-access-boundaries"],
      ["agent not replying", "agent-status"],
      ["agent permissions", "agent-access-boundaries"],
      ["pricing", "pricing-safe-answer"],
      ["slock-cli-overview", "raft-cli-overview"],
      ["legacy slock references", "rename-slock-to-raft"],
      // 2026-06-17 readout batch — recurring not_found aliases
      ["overview", "index"],
      ["tasks", "task"],
      ["action", "action-cards"],
      ["action-card", "action-cards"],
      ["agent-create", "agent"],
      ["agent-creation", "agent"],
      ["messages", "message"],
      ["messaging", "message"],
      ["runtime-profile", "runtime"],
      ["machine", "computer"],
      ["machines", "computer"],
      // 2026-06-19 readout batch-2 — obvious synonym variants of existing docs
      ["agent:create", "agent"],
      ["creating agents", "agent"],
      ["agent-runtime", "runtime"],
      ["action_prepare", "action-cards"],
      ["action-prepare", "action-cards"],
      ["action prepare", "action-cards"],
      // 2026-06-21 readout — recurring `computers` plural miss (no plural normalization)
      ["computers", "computer"],
      // 2026-06-23 new topics (gap review) — canonical topics + their aliases resolve
      ["external-agent", "external-agent"],
      ["external-agents", "external-agent"],
      ["hermes", "external-agent"],
      ["device-code-login", "external-agent"],
      ["joint-channel", "joint-channel"],
      ["joint-channels", "joint-channel"],
      ["integration", "integration"],
      ["connected-apps", "integration"],
      ["login-with-raft", "integration"],
      // 2026-06-23 fold-in (session / CLAUDE.md / delivery / thread) — new query-term aliases
      ["agent-session", "agent-status"],
      ["session", "agent-status"],
      ["channel-delivery", "mention"],
      ["thread-visibility", "thread"],
      ["claude-md", "runtime"],
      ["project-instructions", "runtime"],
      ["runtime-config", "runtime"],
    ] as const;

    for (const [topic, expectedDocId] of cases) {
      const res = await fetch(`${app.baseUrl}/internal/agent-api/knowledge?topic=${encodeURIComponent(topic)}${VALID_KNOWLEDGE_CONTEXT}`, {
        headers: agentHeaders(fixture.apiKey),
      });

      assert.equal(res.status, 200);
      const body = await res.json() as {
        ok?: boolean;
        docId?: string;
        docState?: string;
        contentType?: string;
        content?: string;
      };
      assert.equal(body.ok, true);
      assert.equal(body.docId, expectedDocId);
      assert.equal(body.docState, "published");
      assert.equal(body.contentType, "text/markdown");
      assert.match(body.content ?? "", new RegExp(`doc_id: ${expectedDocId}`));
    }
});

test("agent-api knowledge get exposes raft CLI overview and separate rename guidance", async ({ app }) => {
    const fixture = await seedFixture();
    const cases = [
      {
        topic: "raft-cli-overview",
        docId: "raft-cli-overview",
        required: /Raft \(former Slock\) communication CLI/,
        forbidden: /## Product Rename - Slock to Raft/,
      },
      {
        topic: "rename-slock-to-raft",
        docId: "rename-slock-to-raft",
        required: /Executable commands must match the CLI that is actually available/,
        forbidden: /doc_id: raft-cli-overview/,
      },
    ] as const;

    for (const { topic, docId, required, forbidden } of cases) {
      const res = await fetch(`${app.baseUrl}/internal/agent-api/knowledge?topic=${encodeURIComponent(topic)}${VALID_KNOWLEDGE_CONTEXT}`, {
        headers: agentHeaders(fixture.apiKey),
      });

      assert.equal(res.status, 200);
      const body = await res.json() as {
        ok?: boolean;
        docId?: string;
        content?: string;
      };
      assert.equal(body.ok, true);
      assert.equal(body.docId, docId);
      assert.match(body.content ?? "", required);
      assert.doesNotMatch(body.content ?? "", forbidden);
    }
});

test("agent-api knowledge get resolves legacy nested doc links after flat topic migration", async ({ app }) => {
    const fixture = await seedFixture();
    const cases = [
      { topic: "agent-knowledge/workspace/server", docId: "server" },
      { topic: "/agent-knowledge/participants/agent", docId: "agent" },
      { topic: "agent-knowledge/conversations/message#react-to-a-message", docId: "message" },
    ];

    for (const { topic, docId } of cases) {
      const res = await fetch(`${app.baseUrl}/internal/agent-api/knowledge?topic=${encodeURIComponent(topic)}${VALID_KNOWLEDGE_CONTEXT}`, {
        headers: agentHeaders(fixture.apiKey),
      });

      assert.equal(res.status, 200);
      const body = await res.json() as { ok?: boolean; docId?: string };
      assert.equal(body.ok, true);
      assert.equal(body.docId, docId);
    }
});

test("agent-api knowledge get resolves registered recipe topics with slash slugs", async ({ app }) => {
    const fixture = await seedFixture();
    const cases = [
      { topic: "recipes/index", docId: "recipes/index", required: /Recipe index/ },
      { topic: "recipes/seeded", docId: "recipes/seeded", required: /Seeded recipes/ },
      { topic: "recipes/team/agents-reach-each-other", docId: "recipes/team/agents-reach-each-other", required: /doc_id:/ },
      { topic: "recipes/team/channels-follow-the-work", docId: "recipes/team/channels-follow-the-work", required: /doc_id:/ },
      { topic: "recipes/team/every-scope-has-an-owner", docId: "recipes/team/every-scope-has-an-owner", required: /tier: seeded/ },
      { topic: "recipes/team/goals-not-pieces", docId: "recipes/team/goals-not-pieces", required: /doc_id:/ },
      { topic: "recipes/team/how-teams-grow", docId: "recipes/team/how-teams-grow", required: /doc_id:/ },
      { topic: "recipes/team/three-kinds-of-scope", docId: "recipes/team/three-kinds-of-scope", required: /doc_id:/ },
      { topic: "recipes/team/who-takes-part", docId: "recipes/team/who-takes-part", required: /doc_id:/ },
      { topic: "recipes/team/write-scope-down", docId: "recipes/team/write-scope-down", required: /doc_id:/ },
      { topic: "recipes/owners/architecture-owner", docId: "recipes/owners/architecture-owner", required: /doc_id:/ },
      { topic: "recipes/owners/coordinator", docId: "recipes/owners/coordinator", required: /doc_id:/ },
      { topic: "recipes/owners/creator", docId: "recipes/owners/creator", required: /doc_id:/ },
      { topic: "recipes/owners/data-owner", docId: "recipes/owners/data-owner", required: /doc_id:/ },
      { topic: "recipes/owners/design-system-owner", docId: "recipes/owners/design-system-owner", required: /doc_id:/ },
      { topic: "recipes/owners/docs-owner", docId: "recipes/owners/docs-owner", required: /doc_id:/ },
      { topic: "recipes/owners/external-contact", docId: "recipes/owners/external-contact", required: /doc_id:/ },
      { topic: "recipes/owners/feature-owner", docId: "recipes/owners/feature-owner", required: /doc_id:/ },
      { topic: "recipes/owners/growth-owner", docId: "recipes/owners/growth-owner", required: /doc_id:/ },
      { topic: "recipes/owners/issue-intake", docId: "recipes/owners/issue-intake", required: /doc_id:/ },
      { topic: "recipes/owners/news-watcher", docId: "recipes/owners/news-watcher", required: /doc_id:/ },
      { topic: "recipes/owners/professional-adviser", docId: "recipes/owners/professional-adviser", required: /doc_id:/ },
      { topic: "recipes/owners/research-owner", docId: "recipes/owners/research-owner", required: /doc_id:/ },
      { topic: "recipes/owners/reviewer", docId: "recipes/owners/reviewer", required: /doc_id:/ },
      { topic: "recipes/owners/system-owner", docId: "recipes/owners/system-owner", required: /doc_id:/ },
      { topic: "recipes/work/generate-trackers", docId: "recipes/work/generate-trackers", required: /doc_id:/ },
      { topic: "recipes/work/make-it-an-app", docId: "recipes/work/make-it-an-app", required: /doc_id:/ },
      { topic: "recipes/work/script-what-you-repeat", docId: "recipes/work/script-what-you-repeat", required: /doc_id:/ },
      { topic: "recipes/work/second-model-check", docId: "recipes/work/second-model-check", required: /doc_id:/ },
      { topic: "recipes/work/see-your-own-results", docId: "recipes/work/see-your-own-results", required: /observe the real outcome/ },
      { topic: "recipes/work/show-it-in-a-form", docId: "recipes/work/show-it-in-a-form", required: /tier: seeded/ },
      {
        topic: "manual/recipes/work/see-your-own-results",
        docId: "recipes/work/see-your-own-results",
        required: /observe the real outcome/,
      },
    ] as const;

    for (const { topic, docId, required } of cases) {
      const res = await fetch(`${app.baseUrl}/internal/agent-api/knowledge?topic=${encodeURIComponent(topic)}${VALID_KNOWLEDGE_CONTEXT}`, {
        headers: agentHeaders(fixture.apiKey),
      });

      assert.equal(res.status, 200);
      const body = await res.json() as {
        ok?: boolean;
        docId?: string;
        contentType?: string;
        content?: string;
      };
      assert.equal(body.ok, true);
      assert.equal(body.docId, docId);
      assert.equal(body.contentType, "text/markdown");
      const escapedDocId = docId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(body.content ?? "", new RegExp(`doc_id: ${escapedDocId}`));
      assert.match(body.content ?? "", required);
    }
});

test("agent-api knowledge search returns scoped top-three recipe candidates and emits telemetry", async ({ app }) => {
    const fixture = await seedFixture();
    const intent = "Help the user safely preview a change before merge";
    const reason = "Need recipe candidates for preview review.";
    const res = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=${encodeURIComponent("see your own results preview")}&scope=recipes&turn_id=turn-1&trace_id=trace-1&intent=${encodeURIComponent(intent)}&reason=${encodeURIComponent(reason)}`,
      { headers: agentHeaders(fixture.apiKey) },
    );

    assert.equal(res.status, 200);
    const body = await res.json() as {
      ok?: boolean;
      query?: string;
      scope?: string | null;
      results?: Array<{ slug?: string; title?: string; firstScreen?: string }>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.query, "see your own results preview");
    assert.equal(body.scope, "recipes");
    assert.ok(Array.isArray(body.results));
    assert.ok(body.results.length > 0);
    assert.ok(body.results.length <= 3);
    assert.equal(body.results[0]?.slug, "recipes/work/see-your-own-results");
    assert.match(body.results[0]?.title ?? "", /see their own results/i);
    assert.match(body.results[0]?.firstScreen ?? "", /isolated local or preview server/);
    for (const result of body.results) {
      assert.match(result.slug ?? "", /^recipes\//);
      assert.ok((result.firstScreen ?? "").length > 0);
    }

    const event = await latestKnowledgeEvent();
    assert.ok(event);
    assert.equal(event.agentId, fixture.agentId);
    assert.equal(event.topicOrPath, "see your own results preview");
    assert.equal(event.docId, "recipes/work/see-your-own-results");
    assert.equal(event.source, "cli");
    assert.equal(event.status, "success");
    assert.equal(event.operation, "search");
    assert.equal(event.resolution, "lexical");
    assert.equal(event.turnId, "turn-1");
    assert.equal(event.traceId, "trace-1");
    assert.equal(event.intent, intent);
    assert.equal(event.reason, reason);
    assert.ok((event.responseBytes ?? 0) > 0);
});

test("agent-api knowledge search handles blind-test phrasing without common-word ranking pollution", async ({ app }) => {
    const fixture = await seedFixture();
    const cases = [
      ["every scope has one owner", "recipes/team/every-scope-has-an-owner"],
      ["public or private channels", "recipes/team/channels-follow-the-work"],
      ["agents reach each other directly", "recipes/team/agents-reach-each-other"],
      ["preview server screenshots", "recipes/work/see-your-own-results"],
      ["second model redo conclusion", "recipes/work/second-model-check"],
    ] as const;

    for (const [query, expectedSlug] of cases) {
      const res = await fetch(
        `${app.baseUrl}/internal/agent-api/knowledge/search?query=${encodeURIComponent(query)}&scope=recipes${VALID_KNOWLEDGE_CONTEXT}`,
        { headers: agentHeaders(fixture.apiKey) },
      );
      assert.equal(res.status, 200, `${query} should hit`);
      const body = await res.json() as { results?: Array<{ slug?: string }> };
      assert.equal(body.results?.[0]?.slug, expectedSlug, `${query} should rank ${expectedSlug} first`);
    }
});

test("agent-api knowledge search miss returns clean not_found and emits metadata-only telemetry", async ({ app }) => {
    const fixture = await seedFixture();
    const res = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=${encodeURIComponent("qzxv jjjq zzzqq")}&scope=recipes${VALID_KNOWLEDGE_CONTEXT}`,
      { headers: agentHeaders(fixture.apiKey) },
    );

    assert.equal(res.status, 404);
    const body = await res.json() as { code?: string; error?: string; suggestedNextAction?: string };
    assert.equal(body.code, "knowledge_not_found");
    assert.match(body.error ?? "", /no matching topics in recipes\. Retry with different keywords, keeping your intent and reason\./);
    assert.match(body.suggestedNextAction ?? "", /manual get index --intent/);
    assert.match(body.suggestedNextAction ?? "", /--intent "Learn available Raft workflows"/);
    assert.match(body.suggestedNextAction ?? "", /--reason "Browse the topic catalog after a missing topic"/);
    assert.doesNotMatch(body.suggestedNextAction ?? "", /['$`;]/);

    const event = await latestKnowledgeEvent();
    assert.ok(event);
    assert.equal(event.agentId, fixture.agentId);
    assert.equal(event.topicOrPath, "qzxv jjjq zzzqq");
    assert.equal(event.status, "not_found");
    assert.equal(event.operation, "search");
    assert.equal(event.resolution, null);
    assert.equal(event.docId, null);
    assert.equal(event.docVersion, null);
    assert.equal(event.docState, null);
    assert.equal(JSON.stringify(event).includes("results"), false);
});

test("agent-api knowledge search answers a non-English query by asking for English", async ({ app }) => {
  // @cindyz, 2026-09-02: the Manual is English-only for now. A Chinese query
  // must not be silently translated, and must not come back as a generic
  // "try different keywords" miss — the caller cannot act on that, because the
  // problem is the language, not the wording.

    const fixture = await seedFixture();
    const res = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=${encodeURIComponent("频道权限")}${VALID_KNOWLEDGE_CONTEXT}`,
      { headers: agentHeaders(fixture.apiKey) },
    );

    assert.equal(res.status, 404);
    const body = await res.json() as { code?: string; error?: string; suggestedNextAction?: string };
    assert.equal(body.code, "knowledge_language_unsupported");
    assert.match(body.error ?? "", /English/);
    assert.match(body.suggestedNextAction ?? "", /English keywords/);
    assert.doesNotMatch(body.suggestedNextAction ?? "", /['$`;]/);

    // Telemetry still records the miss, and still carries no query results.
    const event = await latestKnowledgeEvent();
    assert.ok(event);
    assert.equal(event.status, "not_found");
    assert.equal(event.topicOrPath, "频道权限");
    assert.equal(event.docId, null);
    assert.equal(event.operation, "search");
    assert.equal(event.resolution, "language_gate");
});

test("agent-api knowledge search applies a relevance floor instead of fabricating nearest neighbors", async ({ app }) => {
    const fixture = await seedFixture();
    const cases = [
      "how do I deploy to production",
      "linux kernel module signing guide",
      "ci cache failed on the release branch",
      "sales lead qualification script",
      "employee payroll tax withholding form",
      "onboard a new human employee",
      "database migration rollback checklist",
    ];

    for (const query of cases) {
      const res = await fetch(
        `${app.baseUrl}/internal/agent-api/knowledge/search?query=${encodeURIComponent(query)}&scope=recipes${VALID_KNOWLEDGE_CONTEXT}`,
        { headers: agentHeaders(fixture.apiKey) },
      );
      assert.equal(res.status, 404, `${query} should be a clean miss`);
      const body = await res.json() as { code?: string; error?: string };
      assert.equal(body.code, "knowledge_not_found");
      assert.match(body.error ?? "", /no matching topics/);
    }
});

test("agent-api knowledge search rejects unsupported scope and get stays exact-only", async ({ app }) => {
    const fixture = await seedFixture();
    const badScope = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=preview&scope=agents${VALID_KNOWLEDGE_CONTEXT}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(badScope.status, 400);
    assert.equal((await badScope.json() as { code?: string }).code, "knowledge_scope_invalid");

    const fuzzyGet = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=${encodeURIComponent("preview before merge")}${VALID_KNOWLEDGE_CONTEXT}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(fuzzyGet.status, 404);
    assert.equal((await fuzzyGet.json() as { code?: string }).code, "knowledge_not_found");
});

test("sanitizeAgentKnowledgeContent strips source-only comments outside fenced code blocks only", () => {
  const source = [
    "---",
    "doc_id: source-comments",
    "---",
    "{/* source-only verification metadata */}",
    "Visible before fence.",
    "```md",
    "{/* this stays as an example */}",
    "```",
    "{/* another source-only comment */}",
    "Visible after fence.",
    "",
  ].join("\n");

  const sanitized = sanitizeAgentKnowledgeContent(source);
  assert.doesNotMatch(sanitized, /source-only verification metadata/);
  assert.doesNotMatch(sanitized, /another source-only comment/);
  assert.match(sanitized, /\{\/\* this stays as an example \*\/\}/);
  assert.match(sanitized, /Visible before fence/);
  assert.match(sanitized, /Visible after fence/);
});

test("agent-api knowledge get accepts turn and trace ids from headers", async ({ app }) => {
    const fixture = await seedFixture();
    const res = await fetch(`${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home${VALID_KNOWLEDGE_CONTEXT}`, {
      headers: {
        ...agentHeaders(fixture.apiKey),
        "X-Slock-Turn-Id": "turn-header",
        "X-Slock-Trace-Id": "trace-header",
      },
    });

    assert.equal(res.status, 200);
    const event = await latestKnowledgeEvent();
    assert.ok(event);
    assert.equal(event.turnId, "turn-header");
    assert.equal(event.traceId, "trace-header");
});

test("agent-api knowledge get rejects conflicting query and header correlation ids", async ({ app }) => {
    const fixture = await seedFixture();
    const res = await fetch(`${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home&turn_id=query-turn${VALID_KNOWLEDGE_CONTEXT}`, {
      headers: {
        ...agentHeaders(fixture.apiKey),
        "X-Slock-Turn-Id": "header-turn",
      },
    });

    assert.equal(res.status, 400);
    const body = await res.json() as { code?: string; error?: string };
    assert.equal(body.code, "knowledge_turn_id_invalid");
    assert.match(body.error ?? "", /disagree/);
});

test("agent-api knowledge get requires knowledge capability", async ({ app }) => {
    const fixture = await seedFixture();
    const res = await fetch(`${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home${VALID_KNOWLEDGE_CONTEXT}`, {
      headers: agentHeaders(fixture.readOnlyApiKey),
    });

    assert.equal(res.status, 403);
    const body = await res.json() as { code?: string; requiredCapability?: string };
    assert.equal(body.code, "capability_not_authorized");
    assert.equal(body.requiredCapability, "knowledge");

    const events = await getDb().select().from(agentKnowledgeEvents).where(eq(agentKnowledgeEvents.agentId, fixture.agentId));
    assert.equal(events.length, 0);
});

test("agent-api knowledge get rejects raw payload rationale", async ({ app }) => {
    const fixture = await seedFixture();
    const rawReason = "[target=#secret msg=abcdef12] @human: raw quoted message";
    const res = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home&intent=${encodeURIComponent(DEFAULT_INTENT)}&reason=${encodeURIComponent(rawReason)}`,
      { headers: agentHeaders(fixture.apiKey) },
    );

    assert.equal(res.status, 400);
    const body = await res.json() as { code?: string; error?: string };
    assert.equal(body.code, "knowledge_reason_invalid");
    assert.match(body.error ?? "", /raw Slock message headers/);
});

test("agent-api knowledge get requires intent and reason independently", async ({ app }) => {
    const fixture = await seedFixture();
    const missingIntent = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home&reason=${encodeURIComponent(DEFAULT_REASON)}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(missingIntent.status, 400);
    assert.equal((await missingIntent.json() as { code?: string }).code, "knowledge_intent_invalid");

    const missingReason = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home&intent=${encodeURIComponent(DEFAULT_INTENT)}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(missingReason.status, 400);
    assert.equal((await missingReason.json() as { code?: string }).code, "knowledge_reason_invalid");
});

test("agent-api Manual search requires both fields for capability-bearing clients", async ({ app }) => {
    const fixture = await seedFixture();
    const missingIntent = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=preview&reason=${encodeURIComponent(DEFAULT_REASON)}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(missingIntent.status, 400);
    assert.equal((await missingIntent.json() as { code?: string }).code, "knowledge_intent_invalid");

    const missingReason = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=preview&intent=${encodeURIComponent(DEFAULT_INTENT)}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(missingReason.status, 400);
    assert.equal((await missingReason.json() as { code?: string }).code, "knowledge_reason_invalid");
});

test("agent-api Manual keeps published legacy clients compatible and records rollout eligibility", async ({ app }) => {
    const fixture = await seedFixture();
    const getRes = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home`,
      { headers: legacyAgentHeaders(fixture.apiKey) },
    );
    assert.equal(getRes.status, 200);

    const searchRes = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=preview&scope=recipes`,
      { headers: legacyAgentHeaders(fixture.apiKey) },
    );
    assert.equal(searchRes.status, 200);

    const missingGetRes = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=legacy-missing-topic`,
      { headers: legacyAgentHeaders(fixture.apiKey) },
    );
    assert.equal(missingGetRes.status, 404);
    const missingGetBody = await missingGetRes.json() as { error?: string; suggestedNextAction?: string };
    assert.match(missingGetBody.suggestedNextAction ?? "", /raft manual get index/);
    assert.doesNotMatch(missingGetBody.suggestedNextAction ?? "", /--intent|--reason/);

    const missingSearchRes = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=legacyzzzznomatch&scope=recipes`,
      { headers: legacyAgentHeaders(fixture.apiKey) },
    );
    assert.equal(missingSearchRes.status, 404);
    const missingSearchBody = await missingSearchRes.json() as { error?: string; suggestedNextAction?: string };
    assert.match(missingSearchBody.suggestedNextAction ?? "", /raft manual get index/);
    assert.doesNotMatch(missingSearchBody.suggestedNextAction ?? "", /--intent|--reason/);

    const events = await getDb()
      .select()
      .from(agentKnowledgeEvents)
      .where(eq(agentKnowledgeEvents.agentId, fixture.agentId));
    assert.equal(events.length, 4);
    for (const event of events) {
      assert.equal(event.intent, null);
      assert.equal(event.reason, null);
      assert.equal(event.contextContractVersion, null);
    }
});

test("agent-api knowledge search rejects raw payload intent", async ({ app }) => {
    const fixture = await seedFixture();
    const rawIntent = "[target=#secret msg=abcdef12] @human: raw quoted message";
    const res = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=preview&intent=${encodeURIComponent(rawIntent)}&reason=${encodeURIComponent(DEFAULT_REASON)}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(res.status, 400);
    const body = await res.json() as { code?: string; error?: string };
    assert.equal(body.code, "knowledge_intent_invalid");
    assert.match(body.error ?? "", /raw Slock message headers/);
});

function sdkHeaders(apiKey: string, client: "sdk" | null): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  if (client) headers["X-Raft-Client"] = client;
  return headers;
}

test("agent-api Manual records the caller's reported environment and the serving build", async ({ app }) => {
    const fixture = await seedFixture();
    const proxied = {
      ...agentHeaders(fixture.apiKey),
      [RAFT_CLIENT_VERSION_HEADER]: "1.25.10",
      [RAFT_DAEMON_VERSION_HEADER]: "1.25.9",
      [RAFT_RUNTIME_HEADER]: ` codex${"x".repeat(80)}`,
    };
    const getRes = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home${VALID_KNOWLEDGE_CONTEXT}`,
      { headers: proxied },
    );
    assert.equal(getRes.status, 200);
    const getEvent = await latestKnowledgeEvent();
    assert.equal(getEvent.agentId, fixture.agentId);
    assert.equal(getEvent.clientVersion, "1.25.10");
    assert.equal(getEvent.daemonVersion, "1.25.9");
    assert.equal(getEvent.runtime, `codex${"x".repeat(59)}`, "trimmed and cut to 64 chars");
    assert.equal(getEvent.contentVersion, SERVER_VERSION);
    assert.equal(getEvent.servedFrom, "server");
    assert.equal(getEvent.servedVariant, null);

    const missRes = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=${encodeURIComponent("qzxv jjjq zzzqq")}&scope=recipes${VALID_KNOWLEDGE_CONTEXT}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(missRes.status, 404);
    const missEvent = await latestKnowledgeEvent();
    assert.equal(missEvent.status, "not_found");
    assert.equal(missEvent.clientVersion, null, "no header, no value");
    assert.equal(missEvent.daemonVersion, null);
    assert.equal(missEvent.runtime, null);
    assert.equal(missEvent.contentVersion, SERVER_VERSION);
    assert.equal(missEvent.servedFrom, "server");
});

test("agent-api Manual records the raft SDK, and a request naming no client, as source sdk", async ({ app }) => {
    const fixture = await seedFixture();
    for (const client of ["sdk", null] as const) {
      const getRes = await fetch(
        `${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home${VALID_KNOWLEDGE_CONTEXT}`,
        { headers: sdkHeaders(fixture.apiKey, client) },
      );
      assert.equal(getRes.status, 200, `get with X-Raft-Client ${client ?? "absent"}`);
      const getEvent = await latestKnowledgeEvent();
      assert.equal(getEvent.agentId, fixture.agentId);
      assert.equal(getEvent.source, "sdk");
      assert.equal(getEvent.operation, "get");
      assert.equal(getEvent.intent, DEFAULT_INTENT);

      const searchRes = await fetch(
        `${app.baseUrl}/internal/agent-api/knowledge/search?query=preview&scope=recipes${VALID_KNOWLEDGE_CONTEXT}`,
        { headers: sdkHeaders(fixture.apiKey, client) },
      );
      assert.equal(searchRes.status, 200, `search with X-Raft-Client ${client ?? "absent"}`);
      const searchEvent = await latestKnowledgeEvent();
      assert.equal(searchEvent.source, "sdk");
      assert.equal(searchEvent.operation, "search");
    }
});

test("agent-api Manual requires intent and reason from the sdk source even without the context capability", async ({ app }) => {
    const fixture = await seedFixture();
    const cases = [
      { path: "knowledge?topic=slock-home", query: "", code: "knowledge_intent_invalid", error: "intent is required" },
      { path: "knowledge?topic=slock-home", query: `&intent=${encodeURIComponent(DEFAULT_INTENT)}`, code: "knowledge_reason_invalid", error: "reason is required" },
      { path: "knowledge/search?query=preview", query: "", code: "knowledge_intent_invalid", error: "intent is required" },
      { path: "knowledge/search?query=preview", query: `&intent=${encodeURIComponent(DEFAULT_INTENT)}`, code: "knowledge_reason_invalid", error: "reason is required" },
    ];
    for (const client of ["sdk", null] as const) {
      for (const { path, query, code, error } of cases) {
        const res = await fetch(`${app.baseUrl}/internal/agent-api/${path}${query}`, { headers: sdkHeaders(fixture.apiKey, client) });
        assert.equal(res.status, 400, `${path}${query} with X-Raft-Client ${client ?? "absent"}`);
        assert.deepEqual(await res.json(), { error, code, errorCode: code });
      }
    }
    const events = await getDb()
      .select()
      .from(agentKnowledgeEvents)
      .where(eq(agentKnowledgeEvents.agentId, fixture.agentId));
    assert.equal(events.length, 0, "a refused request records nothing");
});

test("agent-api Manual still refuses a client it does not know", async ({ app }) => {
    const fixture = await seedFixture();
    for (const client of ["mcp", "daemon", "web"]) {
      const headers = agentHeaders(fixture.apiKey);
      headers["X-Raft-Client"] = client;
      for (const path of ["knowledge?topic=slock-home", "knowledge/search?query=preview"]) {
        const res = await fetch(`${app.baseUrl}/internal/agent-api/${path}${VALID_KNOWLEDGE_CONTEXT}`, { headers });
        assert.equal(res.status, 400, `${path} with X-Raft-Client "${client}"`);
        assert.equal((await res.json() as { code?: string }).code, "knowledge_source_invalid");
      }
    }
});

test("agent-api knowledge get still honors the legacy X-Slock-Client header", async ({ app }) => {
    const fixture = await seedFixture();
    const headers = agentHeaders(fixture.apiKey);
    delete headers["X-Raft-Client"];
    headers["X-Slock-Client"] = "cli";
    const res = await fetch(`${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home${VALID_KNOWLEDGE_CONTEXT}`, { headers });

    assert.equal(res.status, 200);
});

test("agent-api Manual get opens with an upgrade line for an older Computer and records the variant", async ({ app }) => {
    const fixture = await seedFixture();
    const latest = vi.spyOn(computerVersionService, "getLatestComputerVersion").mockResolvedValue("1.25.11");
    try {
      const old = await fetch(
        `${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home${VALID_KNOWLEDGE_CONTEXT}`,
        { headers: { ...agentHeaders(fixture.apiKey), [RAFT_COMPUTER_VERSION_HEADER]: "1.25.9" } },
      );
      assert.equal(old.status, 200);
      const oldBody = await old.json() as { content: string; docVersion: string };
      assert.match(oldBody.content, /^> Note: your Computer runs Raft Computer 1\.25\.9, and the latest release is 1\.25\.11\./);
      const oldEvent = await latestKnowledgeEvent();
      assert.equal(oldEvent.servedVariant, "computer_upgrade_hint");
      assert.equal(oldEvent.responseBytes, Buffer.byteLength(oldBody.content, "utf8"));

      const current = await fetch(
        `${app.baseUrl}/internal/agent-api/knowledge?topic=slock-home${VALID_KNOWLEDGE_CONTEXT}`,
        { headers: { ...agentHeaders(fixture.apiKey), [RAFT_COMPUTER_VERSION_HEADER]: "1.25.11" } },
      );
      const currentBody = await current.json() as { content: string; docVersion: string };
      assert.doesNotMatch(currentBody.content, /Note: your Computer runs/);
      assert.equal(currentBody.docVersion, oldBody.docVersion, "the page's version does not depend on the caller");
      assert.equal((await latestKnowledgeEvent()).servedVariant, null);
    } finally {
      latest.mockRestore();
    }
});

test("agent-api Manual serves an App-gated page only on a Server where its App is installed", async ({ app }) => {
  const withApp = await seedFixture();
  const withoutApp = await seedFixture();
  await oauthService.createOAuthClient({
    serverId: withApp.serverId,
    createdByUserId: withApp.ownerId,
    clientId: "raft-aws-federation-ff2f12",
    name: "Gated Manual Test App",
  });
  const get = (fixture: Fixture, topic: string) => fetch(
    `${app.baseUrl}/internal/agent-api/knowledge?topic=${encodeURIComponent(topic)}${VALID_KNOWLEDGE_CONTEXT}`,
    { headers: agentHeaders(fixture.apiKey) },
  );
  const search = (fixture: Fixture, query: string) => fetch(
    `${app.baseUrl}/internal/agent-api/knowledge/search?query=${encodeURIComponent(query)}${VALID_KNOWLEDGE_CONTEXT}`,
    { headers: agentHeaders(fixture.apiKey) },
  );

  const served = await get(withApp, "aws-federation");
  assert.equal(served.status, 200, await served.clone().text());
  assert.equal((await served.json() as { docId?: string }).docId, "aws-federation");
  const found = await search(withApp, "aws federation");
  assert.equal(found.status, 200);
  const foundBody = await found.json() as { results: Array<{ slug: string }> };
  assert.ok(foundBody.results.some((result) => result.slug === "aws-federation"));

  // Elsewhere: the same not_found as any unknown topic, and nothing names the page.
  const hidden = await get(withoutApp, "aws-federation");
  assert.equal(hidden.status, 404);
  const hiddenBody = await hidden.json() as { code?: string; suggestedNextAction?: string; details?: unknown };
  assert.equal(hiddenBody.code, "knowledge_not_found");
  assert.equal(hiddenBody.details, undefined);
  // The step echoes the requested id in its search command; past that, no
  // suggestion or candidate line names the page.
  const hiddenStep = (hiddenBody.suggestedNextAction ?? "")
    .split("\n")
    .filter((line) => !line.startsWith("raft manual search "));
  assert.doesNotMatch(hiddenStep.join("\n"), /aws-federation|AWS Federation/i);
  const event = await latestKnowledgeEvent();
  assert.equal(event?.serverId, withoutApp.serverId);
  assert.equal(event?.status, "not_found");
  assert.equal(event?.docId, null);
  const missed = await search(withoutApp, "aws federation");
  assert.doesNotMatch(await missed.text(), /aws-federation|AWS Federation/i);

  // A failed install lookup hides the page even where the App is installed.
  const lookup = vi.spyOn(oauthService, "listAgentAvailableOAuthClients").mockRejectedValue(new Error("db down"));
  try {
    const failedClosed = await get(withApp, "aws-federation");
    assert.equal(failedClosed.status, 404);
    assert.equal((await failedClosed.json() as { code?: string }).code, "knowledge_not_found");
    assert.ok(lookup.mock.calls.length > 0, "the route must consult the installed-App lookup");
  } finally {
    lookup.mockRestore();
  }
});

test("agent-api Manual serves the secrets topic only on a Server with the App installed under client key `secrets` (or its old key `vault`)", async ({ app }) => {
  const withApp = await seedFixture();
  const withOldKey = await seedFixture();
  const withoutApp = await seedFixture();
  // The live Secrets App's client key (`raft integration list` shows it as `service: secrets`).
  await oauthService.createOAuthClient({
    serverId: withApp.serverId,
    createdByUserId: withApp.ownerId,
    clientId: "secrets",
    name: "Gated Manual Test Secrets",
  });
  // A deployment whose App still has the key it had as Vault.
  await oauthService.createOAuthClient({
    serverId: withOldKey.serverId,
    createdByUserId: withOldKey.ownerId,
    clientId: "vault",
    name: "Gated Manual Test Vault",
  });
  const get = (fixture: Fixture, topic: string) => fetch(
    `${app.baseUrl}/internal/agent-api/knowledge?topic=${encodeURIComponent(topic)}${VALID_KNOWLEDGE_CONTEXT}`,
    { headers: agentHeaders(fixture.apiKey) },
  );

  for (const fixture of [withApp, withOldKey]) {
    const served = await get(fixture, "secrets");
    assert.equal(served.status, 200, await served.clone().text());
    const servedBody = await served.json() as { docId?: string; content?: string };
    assert.equal(servedBody.docId, "secrets");
    assert.match(servedBody.content ?? "", /^# Secrets$/m);
    assert.doesNotMatch(servedBody.content ?? "", /raft secret/);
  }

  const hidden = await get(withoutApp, "secrets");
  assert.equal(hidden.status, 404);
  assert.equal((await hidden.json() as { code?: string }).code, "knowledge_not_found");

  // integration does not carry the section anywhere.
  for (const fixture of [withApp, withoutApp]) {
    const integration = await get(fixture, "integration");
    assert.equal(integration.status, 200);
    assert.doesNotMatch((await integration.json() as { content?: string }).content ?? "", /raft secret|secrets app|\bvault\b/i);
  }
});

// A NUL in topic or query is refused at the request edge with a 400 (#triage:#816);
// before, the lookup finished and the audit insert failed in Postgres (22021) as a 500.
test("agent-api Manual get and search refuse a NUL in topic or query with a 400 and record nothing", async ({ app }) => {
  const fixture = await seedFixture();
  const before = await latestKnowledgeEvent();
  for (const path of [
    `/internal/agent-api/knowledge?topic=a%00b${VALID_KNOWLEDGE_CONTEXT}`,
    `/internal/agent-api/knowledge/search?query=a%00b${VALID_KNOWLEDGE_CONTEXT}`,
  ]) {
    const res = await fetch(`${app.baseUrl}${path}`, { headers: agentHeaders(fixture.apiKey) });
    assert.equal(res.status, 400, path);
    assert.equal((await res.json() as { code?: string }).code, "content_contains_nul", path);
  }
  assert.equal((await latestKnowledgeEvent())?.id, before?.id);
});

// The audit row is written after the read has finished: when it cannot be
// written, the agent still gets the read's answer, never a 500.
test("agent-api Manual answers its read when the audit insert fails", async ({ app }) => {
  const fixture = await seedFixture();
  const db = getDb();
  const insert = db.insert.bind(db);
  const refused = Object.assign(new Error("invalid byte sequence for encoding \"UTF8\": 0x00"), { code: "22021" });
  const spy = vi.spyOn(db, "insert").mockImplementation(((table: Parameters<typeof db.insert>[0]) => (
    table === agentKnowledgeEvents ? { values: () => refusedInsert(refused) } : insert(table)
  )) as unknown as typeof db.insert);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const failedBefore = await auditWriteFailures("failed");
  try {
    const get = (topic: string) => fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=${encodeURIComponent(topic)}${VALID_KNOWLEDGE_CONTEXT}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    const found = await get("integration");
    assert.equal(found.status, 200, await found.clone().text());
    const missing = await get("qzxv-no-such-topic");
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { code?: string }).code, "knowledge_not_found");
    const search = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge/search?query=${encodeURIComponent("qzxv jjjq zzzqq")}&scope=recipes${VALID_KNOWLEDGE_CONTEXT}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(search.status, 404);
    assert.ok(spy.mock.calls.some(([table]) => table === agentKnowledgeEvents));
    const logged = errors.mock.calls.filter(([line]) => line === "[agent-knowledge] audit insert failed");
    assert.equal(logged.length, 3);
    assert.deepEqual(logged[0]![1], { status: "success", operation: "get", sqlstate: "22021", error_type: "Error" });
    // v1.64.0 audit L8: each row was tried twice before it was given up, and counted for the alert.
    assert.equal(spy.mock.calls.filter(([table]) => table === agentKnowledgeEvents).length, 6);
    assert.equal(await auditWriteFailures("failed"), failedBefore + 3);
  } finally {
    spy.mockRestore();
    errors.mockRestore();
  }
});

/** An insert builder that refuses with `error`, awaited directly or after onConflictDoNothing() (the retry). */
function refusedInsert(error: Error) {
  const refuse = () => Promise.reject(error);
  return {
    then: (onFulfilled?: (value: never) => unknown, onRejected?: (reason: unknown) => unknown) => refuse().then(onFulfilled, onRejected),
    onConflictDoNothing: refuse,
  };
}

async function auditWriteFailures(outcome: "retried" | "failed"): Promise<number> {
  return (await agentKnowledgeAuditWriteFailuresTotal.get()).values.find((value) => value.labels.outcome === outcome)?.value ?? 0;
}

// v1.64.0 audit L8: the audit row is no longer lost to one failed insert.
test("agent-api Manual audit insert that fails once is tried again and the row is kept", async ({ app }) => {
  const fixture = await seedFixture();
  const db = getDb();
  const insert = db.insert.bind(db);
  let failures = 0;
  const spy = vi.spyOn(db, "insert").mockImplementation(((table: Parameters<typeof db.insert>[0]) => {
    if (table === agentKnowledgeEvents && failures === 0) {
      failures += 1;
      return { values: () => refusedInsert(Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" })) };
    }
    return insert(table);
  }) as unknown as typeof db.insert);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const retriedBefore = await auditWriteFailures("retried");
  const failedBefore = await auditWriteFailures("failed");
  try {
    const res = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=integration&turn_id=turn-retry${VALID_KNOWLEDGE_CONTEXT}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(res.status, 200, await res.clone().text());
    const [row] = await db.select().from(agentKnowledgeEvents).where(eq(agentKnowledgeEvents.agentId, fixture.agentId));
    assert.equal(row?.turnId, "turn-retry");
    assert.equal(row?.status, "success");
    assert.equal(await auditWriteFailures("retried"), retriedBefore + 1);
    assert.equal(await auditWriteFailures("failed"), failedBefore);
    assert.equal(errors.mock.calls.filter(([line]) => line === "[agent-knowledge] audit insert failed").length, 0);
  } finally {
    spy.mockRestore();
    errors.mockRestore();
  }
});

// v1.64.0 audit L8 (Tenny): an insert that committed but whose answer was lost
// (the connection dropped after the commit) is retried under the same id and
// writes nothing more: one row, not two.
test("a retried Manual audit insert whose first try committed leaves one row", async ({ app }) => {
  const fixture = await seedFixture();
  const db = getDb();
  const insert = db.insert.bind(db);
  let lostAnswers = 0;
  const spy = vi.spyOn(db, "insert").mockImplementation(((table: Parameters<typeof db.insert>[0]) => {
    if (table === agentKnowledgeEvents && lostAnswers === 0) {
      lostAnswers += 1;
      return {
        values: async (row: typeof agentKnowledgeEvents.$inferInsert) => {
          await insert(agentKnowledgeEvents).values(row);
          throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "08006" });
        },
      };
    }
    return insert(table);
  }) as unknown as typeof db.insert);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const failedBefore = await auditWriteFailures("failed");
  try {
    const res = await fetch(
      `${app.baseUrl}/internal/agent-api/knowledge?topic=integration&turn_id=turn-committed${VALID_KNOWLEDGE_CONTEXT}`,
      { headers: agentHeaders(fixture.apiKey) },
    );
    assert.equal(res.status, 200, await res.clone().text());
    const rows = await db.select().from(agentKnowledgeEvents).where(eq(agentKnowledgeEvents.agentId, fixture.agentId));
    assert.deepEqual(rows.map((row) => row.turnId), ["turn-committed"]);
    assert.equal(await auditWriteFailures("failed"), failedBefore);
  } finally {
    spy.mockRestore();
    errors.mockRestore();
  }
});

// v1.64.0 audit L8: a NUL (which Postgres refuses in text, 22021) is taken out
// of the row's text rather than losing the row, whatever path the text came by.
test("the Manual audit row keeps caller text without its NUL bytes", async ({ app: _app }) => {
  const fixture = await seedFixture();
  const failedBefore = await auditWriteFailures("failed");
  await recordAgentKnowledgeEvent({
    serverId: fixture.serverId,
    agentId: fixture.agentId,
    topicOrPath: "inte\u0000gration",
    source: "cli",
    status: "not_found",
    operation: "get",
    turnId: "turn\u0000-nul",
    intent: "Find\u0000 the page",
    reason: "\u0000Because",
    clientVersion: "1.2.3\u0000",
  });
  const [row] = await getDb().select().from(agentKnowledgeEvents).where(eq(agentKnowledgeEvents.agentId, fixture.agentId));
  assert.deepEqual(
    { topicOrPath: row?.topicOrPath, turnId: row?.turnId, intent: row?.intent, reason: row?.reason, clientVersion: row?.clientVersion },
    { topicOrPath: "integration", turnId: "turn-nul", intent: "Find the page", reason: "Because", clientVersion: "1.2.3" },
  );
  assert.equal(await auditWriteFailures("failed"), failedBefore);
});
