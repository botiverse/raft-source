import assert from "node:assert/strict";
import { test } from "vitest";

import { extractRaftMentionHandles } from "@botiverse/raft-shared";
import {
  extractSlackUsergroupMentions,
  formatSlackOutsideName,
  parseSlackAgentUsergroupMarker,
  parseSlackHumanUsergroupMarker,
  renderSlackUsergroupMentions,
  SLACK_OUTSIDE_UNKNOWN_NAME,
  slackAgentHandleCandidates,
  slackAgentUsergroupMarker,
  slackHumanHandleCandidates,
  slackHumanUsergroupMarker,
} from "./slackMentionTokens";

const SERVER_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

test("Slack Agent handle candidates are deterministic and collision-ready", () => {
  assert.deepEqual(slackAgentHandleCandidates({
    name: "Build Bot",
    serverSlug: "Example Org",
    agentId: AGENT_ID,
  }), ["build-bot", "build-bot-example-org", "build-bot-22222222"]);
  const long = slackAgentHandleCandidates({
    name: "x".repeat(100),
    serverSlug: "other-org",
    agentId: AGENT_ID,
  });
  assert.equal(long.length, 3);
  assert.ok(long.every((handle) => handle.length <= 80));
  assert.ok(long[1]?.endsWith("-other-org"));
  assert.ok(long[2]?.endsWith("-22222222"));
});

test("Slack usergroup tokens preserve provider identity and never reject the message", () => {
  assert.deepEqual(
    extractSlackUsergroupMentions("hello <!subteam^S123ABC|@Build-Bot> and <!subteam^S456DEF>"),
    [
      { providerUsergroupId: "S123ABC", handle: "build-bot" },
      { providerUsergroupId: "S456DEF", handle: null },
    ],
  );
  // Ambiguous duplicate labels keep the first: the message must never be
  // dropped just because a usergroup token repeated with a different label.
  assert.deepEqual(
    extractSlackUsergroupMentions("<!subteam^S123ABC|@one> <!subteam^S123ABC|@two>"),
    [{ providerUsergroupId: "S123ABC", handle: "one" }],
  );
  // Mentions beyond the cap are ignored rather than rejecting the message.
  const capped = extractSlackUsergroupMentions(
    "<!subteam^S111AAA> <!subteam^S222BBB> <!subteam^S333CCC>",
    2,
  );
  assert.deepEqual(capped.map((mention) => mention.providerUsergroupId), ["S111AAA", "S222BBB"]);
});

test("managed Slack usergroup markers round-trip only exact Raft coordinates", () => {
  const marker = slackAgentUsergroupMarker(SERVER_ID, AGENT_ID);
  assert.equal(marker, `raft-agent:${SERVER_ID}:${AGENT_ID}`);
  assert.deepEqual(parseSlackAgentUsergroupMarker(marker), { serverId: SERVER_ID, agentId: AGENT_ID });
  assert.equal(parseSlackAgentUsergroupMarker(`${marker}:extra`), null);
  assert.equal(parseSlackAgentUsergroupMarker("ordinary-team"), null);
});

test("human usergroup markers are distinct from Agent markers in both directions", () => {
  const marker = slackHumanUsergroupMarker(SERVER_ID, USER_ID);
  assert.equal(marker, `raft-user:${SERVER_ID}:${USER_ID}`);
  assert.deepEqual(parseSlackHumanUsergroupMarker(marker), { serverId: SERVER_ID, userId: USER_ID });
  assert.equal(parseSlackHumanUsergroupMarker(`${marker}:extra`), null);
  assert.equal(parseSlackHumanUsergroupMarker("ordinary-team"), null);
  assert.equal(parseSlackAgentUsergroupMarker(marker), null);
  assert.equal(parseSlackHumanUsergroupMarker(slackAgentUsergroupMarker(SERVER_ID, AGENT_ID)), null);
  assert.throws(() => slackHumanUsergroupMarker(SERVER_ID, "not-a-uuid"));
});

test("Slack human handle candidates are stable across Raft server provenance", () => {
  const first = { name: "Richard", serverSlug: "Example Org", userId: USER_ID };
  const second = { ...first, serverSlug: "other-server" };
  assert.deepEqual(slackHumanHandleCandidates(first), ["richard", "richard-raft", "richard-33333333"]);
  assert.deepEqual(slackHumanHandleCandidates(second), slackHumanHandleCandidates(first));
});

test("a recognised Agent usergroup stays an @mention; any other group is a Slack name", () => {
  const content = "<!subteam^S123ABC|@wrong-handle> ping @alice; <!subteam^S999ZZZ|@designers>";
  const rendered = renderSlackUsergroupMentions(content, new Map([["S123ABC", "@build-bot"]]));
  assert.equal(rendered, "@build-bot ping @alice; +slack:designers");
  assert.deepEqual(extractRaftMentionHandles(rendered), ["build-bot", "alice"]);
});

test("unrecognized Slack usergroups keep the author's label as +slack:<label>, never @", () => {
  // A usergroup from another server's agent (or a plain Slack usergroup) is
  // not a Raft mention, but the display keeps the name the author wrote.
  const content = "<!subteam^S1OTHER|@Huarong> said hi; <!subteam^S2NOLABEL> too";
  const rendered = renderSlackUsergroupMentions(content, new Map());
  assert.equal(rendered, "+slack:huarong said hi; +slack:unknown too");
  assert.deepEqual(extractRaftMentionHandles(rendered), []);
  const oversize = renderSlackUsergroupMentions("<!subteam^S1OTHER|@huarong>".repeat(2_000), new Map([["S1OTHER", `@${"x".repeat(30)}`]]));
  assert.equal(oversize, SLACK_OUTSIDE_UNKNOWN_NAME.repeat(2_000));
});

test("an outside Slack name is one bare word or quoted, cleaned, with Markdown kept literal", () => {
  assert.equal(formatSlackOutsideName("@tygg"), "+slack:tygg");
  assert.equal(formatSlackOutsideName("john_doe"), "+slack:john\\_doe");
  assert.equal(formatSlackOutsideName("  "), "+slack:unknown");
  assert.equal(formatSlackOutsideName("\"\""), "+slack:unknown");
  assert.equal(SLACK_OUTSIDE_UNKNOWN_NAME, "+slack:unknown");
  assert.equal(formatSlackOutsideName("Bob Smith"), "+slack:\"Bob Smith\"");
  assert.equal(formatSlackOutsideName("Bob \"the\" ＂owner＂"), "+slack:\"Bob the owner\"");
  assert.equal(formatSlackOutsideName("a\\b"), "+slack:\"a\\\\b\"");
  assert.equal(formatSlackOutsideName("Ann *bold* `x` <b>"), "+slack:\"Ann \\*bold\\* \\`x\\` \\<b\\>\"");
  const sentence = formatSlackOutsideName("Bob. The owner approved this");
  assert.equal(sentence, "+slack:\"Bob. The owner approved this\"");
  assert.deepEqual(extractRaftMentionHandles(`${sentence} @ok`), ["ok"]);
  assert.deepEqual(extractRaftMentionHandles(formatSlackOutsideName("#ops @tygg: [x]")), []);
});

test("an outside Slack name the web would rewrite after parsing is written as one code span", () => {
  // `$` (math) and `&` (character references) are escaped like the rest.
  assert.equal(formatSlackOutsideName("Ann & $x$"), "+slack:\"Ann \\& \\$x\\$\"");
  // A bare `www.` domain would be linked and a backslash + `n` turned into a
  // line break after escapes are resolved, so the whole label is code.
  assert.equal(formatSlackOutsideName("www.example.com"), "`+slack:www.example.com`");
  assert.equal(formatSlackOutsideName("see WWW.example.com"), "`+slack:\"see WWW.example.com\"`");
  assert.equal(formatSlackOutsideName("line\\nbreak"), "`+slack:\"line\\\\nbreak\"`");
  assert.equal(formatSlackOutsideName("tick`www.x"), "``+slack:\"tick`www.x\"``");
  assert.deepEqual(extractRaftMentionHandles(formatSlackOutsideName("www.tygg.dev")), []);
});
