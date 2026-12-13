/**
 * A Slack member picked in Slack, chipped at the place the bridge wrote the
 * label (externalMentionSpans.test.ts draws where): the chip is the Slack
 * member's and opens that Slack member's profile, never a Raft one, even when
 * a Raft person has the same name; two members with one display name each
 * open their own. A Raft-authored `@handle` mention of a Slack member opens as
 * before.
 */
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ExternalMessageAuthorProjection } from "@botiverse/raft-shared";
import { MessageMarkdownBody } from "../src/components/message/MessageMarkdownBody";
import type { MentionEntry } from "../src/components/message/messageMarkdownRefs";
import type { ExternalMentionSpan } from "../src/components/message/externalMentionSpans";
import type { ChannelExternalMember } from "../src/hooks/useChannelMembers";
import { TestIntlProvider } from "./helpers/intl";

const NO_MENTIONS = new Map<string, MentionEntry>();
const ignore = () => {};

function slackMember(id: string, displayName: string): ChannelExternalMember {
  return { id, provider: "slack", displayName, handles: [], actorKind: "human", avatarUrl: null, workspaceName: "Acme" };
}

const MEMBERS = new Map<string, ChannelExternalMember>([
  ["proj-tygg", slackMember("proj-tygg", "Tygg")],
  ["proj-bob", slackMember("proj-bob", "Bob Smith")],
  ["proj-sam-1", slackMember("proj-sam-1", "Sam Lee")],
  ["proj-sam-2", slackMember("proj-sam-2", "Sam Lee")],
  ["proj-raft-mentioned", slackMember("proj-raft-mentioned", "slackhandle")],
]);

/** The span of the `nth` (0-based) occurrence of `label` in `content`. */
function spanOf(content: string, label: string, id: string, nth = 0): ExternalMentionSpan {
  let start = -1;
  for (let seen = 0; seen <= nth; seen += 1) start = content.indexOf(label, start + 1);
  assert.ok(start >= 0, `${label} #${nth} is in the body`);
  return { id, label, start, end: start + label.length };
}

function renderBody(content: string, options: {
  spans?: readonly ExternalMentionSpan[];
  mentionMap?: Map<string, MentionEntry>;
  structuredMentionMap?: Map<string, MentionEntry>;
  calls?: string[];
} = {}) {
  const calls = options.calls ?? [];
  render(
    <TestIntlProvider>
      <MessageMarkdownBody
        content={content}
        channels={[]}
        mentionMap={options.mentionMap ?? NO_MENTIONS}
        structuredMentionMap={options.structuredMentionMap ?? NO_MENTIONS}
        onNavigateChannel={ignore}
        onNavigateDm={ignore}
        onNavigateAgent={(id) => calls.push(`agent:${id}`)}
        onNavigateHuman={(id) => calls.push(`human:${id}`)}
        onNavigateExternal={(profile: ExternalMessageAuthorProjection) => calls.push(`external:${profile.projectionId}`)}
        timeFormatOptions={{}}
        readReceiptChannelId=""
        readReceiptMessageSeq={undefined}
        readReceiptEnabled={false}
        channelParticipantExternalsById={MEMBERS}
        externalMentionSpans={options.spans}
      />
    </TestIntlProvider>,
  );
  return calls;
}

afterEach(() => {
  cleanup();
});

async function click(link: HTMLElement) {
  await act(async () => {
    fireEvent.click(link);
  });
}

test("the picked +slack:tygg opens the Slack member; a typed @tygg in the bridged body is text", async () => {
  const content = "@tygg said hi to +slack:tygg";
  // A bridged body is drawn with no free-text name directory (MessageItem's
  // EXTERNAL_MESSAGE_MENTION_MAP).
  const calls = renderBody(content, { spans: [spanOf(content, "+slack:tygg", "proj-tygg")] });
  const links = screen.getAllByRole("link");
  assert.equal(links.length, 1);
  assert.equal(links[0]!.textContent, "+slack:tygg");
  assert.ok(document.body.textContent?.startsWith("@tygg said hi to "), "the typed @tygg reads as written");
  await click(links[0]!);
  assert.deepEqual(calls, ["external:proj-tygg"]);
});

test("an unlinked Slack member named like a Raft person opens the Slack member, never the Raft profile", async () => {
  const content = "+slack:tygg approved";
  const calls = renderBody(content, {
    spans: [spanOf(content, "+slack:tygg", "proj-tygg")],
    mentionMap: new Map([["tygg", { displayName: "Tygg", type: "user", id: "user-tygg" }]]),
  });
  const link = screen.getByRole("link");
  await click(link);
  assert.deepEqual(calls, ["external:proj-tygg"]);
});

test("two members with the same display name each open their own profile", async () => {
  const content = "+slack:\"Sam Lee\" and +slack:\"Sam Lee\"";
  const calls = renderBody(content, {
    spans: [
      spanOf(content, "+slack:\"Sam Lee\"", "proj-sam-1", 0),
      spanOf(content, "+slack:\"Sam Lee\"", "proj-sam-2", 1),
    ],
  });
  const links = screen.getAllByRole("link");
  assert.equal(links.length, 2);
  await click(links[0]!);
  await click(links[1]!);
  assert.deepEqual(calls, ["external:proj-sam-1", "external:proj-sam-2"]);
});

test("a hand-typed +slack:tygg with no recorded place opens nothing", () => {
  renderBody("hello +slack:tygg");
  assert.equal(screen.queryAllByRole("link").length, 0);
});

test("a Raft-authored @handle mention of a Slack member opens it as before", async () => {
  const calls = renderBody("hi @slackhandle", {
    structuredMentionMap: new Map([["slackhandle", { displayName: "slackhandle", type: "external", id: "proj-raft-mentioned" }]]),
  });
  const link = screen.getByRole("link");
  assert.equal(link.textContent, "@slackhandle");
  await click(link);
  assert.deepEqual(calls, ["external:proj-raft-mentioned"]);
});

test("#82: a Raft-authored @name of an IM member is chipped at its recorded place; a Raft @bob beside it, or inside it, stays the Raft person's", async () => {
  const content = "@bob.smith（Slack） and @bob";
  const calls = renderBody(content, {
    spans: [spanOf(content, "@bob.smith（Slack）", "proj-bob")],
    mentionMap: new Map([["bob", { displayName: "Bob", type: "user", id: "user-bob" }]]),
  });
  const links = screen.getAllByRole("link");
  assert.deepEqual(links.map((link) => link.textContent), ["@bob.smith（Slack）", "@Bob"]);
  await click(links[0]!);
  await click(links[1]!);
  assert.deepEqual(calls, ["external:proj-bob", "human:user-bob"]);
});
