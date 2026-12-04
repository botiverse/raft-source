/**
 * `lounge:@<agent>` refs on the web (#proj-chat:#15): the four forms
 * (`lounge:@agent`, `:<short>` thread, `:#N` task, ` msg=<id>` message) are
 * recognised in message text and Activity text, and resolve to the Lounge of
 * the agent currently called that, as the server resolves them
 * (resolveLoungeChannelIdByAgentName): case-insensitive, exact case wins,
 * ambiguous = none, an old name after a rename = none, an agent with no
 * Lounge = none. What names nothing reads as the text written.
 */
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { formatRaftLoungeTaskRef } from "@botiverse/raft-shared";
import { assistantContextRef } from "../src/assistant/AssistantContextChip";
import {
  MESSAGE_MARKDOWN_REHYPE_PLUGINS,
  messageMarkdownRemarkPlugins,
} from "../src/components/message/messageMarkdownSecurity";
import { createMessageRefsPlugin } from "../src/components/message/messageMarkdownRefs";
import type { MentionEntry } from "../src/components/message/messageMarkdownRefs";
import type { Channel } from "../src/store/channelStore";
import { findLoungeByAgentName, loungeRefSuffix } from "../src/utils/loungeRef";
import type { LoungeRefAgent } from "../src/utils/loungeRef";
import { parseRefToken, resolveRef } from "../src/utils/refTarget";
import type { RefNavContext } from "../src/utils/refTarget";
import { formatTaskConversationRef } from "../src/utils/taskConversation";
import { findThreadRefParentChannel } from "../src/utils/threadRefNavigation";

const KIRBY: LoungeRefAgent = { id: "agent-kirby", name: "kirby" };
const OPS: LoungeRefAgent = { id: "agent-ops", name: "ops" };
const NOLOUNGE: LoungeRefAgent = { id: "agent-quiet", name: "quiet" };

function lounge(id: string, agentId: string): Channel {
  return { id, name: `_lounge-${agentId}-ab12`, type: "channel", loungeAgentId: agentId } as Channel;
}

function agentDm(id: string, agentId: string, loungeChannelId: string): Channel {
  return {
    id,
    name: id,
    type: "dm",
    peerType: "agent",
    peerId: agentId,
    lounge: { channelId: loungeChannelId, joined: false, unreadCount: 0 },
  } as Channel;
}

const KIRBY_LOUNGE = lounge("lounge-kirby", KIRBY.id);
// Ops's Lounge is known only from the agent's DM row (not joined, not opened this session).
const OPS_DM = agentDm("dm-ops", OPS.id, "lounge-ops");
const CHANNELS: Channel[] = [
  { id: "channel-general", name: "general", type: "channel" } as Channel,
  KIRBY_LOUNGE,
  OPS_DM,
];
const AGENTS: LoungeRefAgent[] = [KIRBY, OPS, NOLOUNGE];

describe("findLoungeByAgentName", () => {
  test("names the Lounge of the agent now called that, from its row or its agent's DM row", () => {
    assert.deepEqual(findLoungeByAgentName(AGENTS, CHANNELS, "kirby"), {
      agentId: KIRBY.id, agentName: "kirby", channelId: KIRBY_LOUNGE.id, channel: KIRBY_LOUNGE,
    });
    assert.deepEqual(findLoungeByAgentName(AGENTS, CHANNELS, "ops"), {
      agentId: OPS.id, agentName: "ops", channelId: "lounge-ops", channel: null,
    });
  });

  test("case-insensitive; an exact-case match wins; two that differ only in case and no exact match: none", () => {
    assert.equal(findLoungeByAgentName(AGENTS, CHANNELS, "KIRBY")?.agentId, KIRBY.id);
    const twin: LoungeRefAgent = { id: "agent-kirby-2", name: "Kirby" };
    const channels = [...CHANNELS, lounge("lounge-kirby-2", twin.id)];
    assert.equal(findLoungeByAgentName([...AGENTS, twin], channels, "Kirby")?.agentId, twin.id, "exact case wins");
    assert.equal(findLoungeByAgentName([...AGENTS, twin], channels, "kirby")?.agentId, KIRBY.id, "exact case wins");
    assert.equal(findLoungeByAgentName([...AGENTS, twin], channels, "KIRBY"), null, "ambiguous: none");
    // A twin with no Lounge is no rival (the server counts only agents with a Lounge).
    assert.equal(findLoungeByAgentName([...AGENTS, twin], CHANNELS, "KIRBY")?.agentId, KIRBY.id);
  });

  test("an agent whose Lounge the stores don't hold still names one, found when followed", () => {
    assert.deepEqual(findLoungeByAgentName(AGENTS, CHANNELS, "QUIET"), {
      agentId: NOLOUNGE.id, agentName: "quiet", channelId: null, channel: null,
    });
    const twin: LoungeRefAgent = { id: "agent-quiet-2", name: "Quiet" };
    assert.equal(findLoungeByAgentName([...AGENTS, twin], CHANNELS, "Quiet")?.agentId, twin.id, "exact case wins");
    assert.equal(findLoungeByAgentName([...AGENTS, twin], CHANNELS, "QUIET"), null, "ambiguous: none");
  });

  test("unknown, renamed or deleted agents name nothing", () => {
    assert.equal(findLoungeByAgentName(AGENTS, CHANNELS, "nobody"), null);
    const renamed = AGENTS.map((agent) => (agent.id === KIRBY.id ? { ...agent, name: "kirbo" } : agent));
    assert.equal(findLoungeByAgentName(renamed, CHANNELS, "kirby"), null, "the old name names nothing");
    assert.equal(findLoungeByAgentName(renamed, CHANNELS, "kirbo")?.channelId, KIRBY_LOUNGE.id);
    const deleted = AGENTS.map((agent) => (agent.id === KIRBY.id ? { ...agent, deletedAt: "2026-11-01" } : agent));
    assert.equal(findLoungeByAgentName(deleted, CHANNELS, "kirby"), null);
    assert.equal(findLoungeByAgentName(AGENTS, CHANNELS, ""), null);
  });

  test("a label is the Lounge's title plus what the ref adds", () => {
    assert.equal(loungeRefSuffix({ kind: "lounge", agentName: "kirby" }), "");
    assert.equal(loungeRefSuffix({ kind: "lounge-thread", agentName: "kirby", threadShortId: "1a2b3c4d" }), ":1a2b3c4d");
    assert.equal(loungeRefSuffix({ kind: "task", loungeAgentName: "kirby", taskNumber: 7 }), ":#7");
    assert.equal(
      loungeRefSuffix({ kind: "lounge-message", agentName: "kirby", messageId: "0123abcd", threadParentShortId: null }),
      " msg=0123abcd",
    );
  });
});

// ---- Message text (the Markdown refs plugin) --------------------------------

const TWIN: LoungeRefAgent = { id: "agent-kirby-2", name: "Kirby" };
const TWIN_LOUNGE = lounge("lounge-kirby-2", TWIN.id);

function renderMessage(
  source: string,
  options: { agents?: LoungeRefAgent[]; channels?: Channel[]; refAuthorityServerSlug?: string } = {},
): string {
  const mona: MentionEntry = { displayName: "Kirby", type: "agent", id: KIRBY.id };
  const refs = createMessageRefsPlugin({
    channels: options.channels ?? CHANNELS,
    mentionMap: new Map([["kirby", mona], ["ops", { ...mona, id: OPS.id }]]),
    structuredMentionMap: new Map(),
    resolveTaskRefChannelId: () => null,
    localTaskRefLabel: (target) => `#${target.taskNumber}`,
    threadRefAuthorityUnavailable: false,
    loungeAgents: options.agents ?? AGENTS,
    currentServerSlug: "home",
    refAuthorityServerSlug: options.refAuthorityServerSlug ?? "home",
  });
  return renderToStaticMarkup(createElement(ReactMarkdown, {
    children: source,
    remarkPlugins: messageMarkdownRemarkPlugins(refs),
    rehypePlugins: MESSAGE_MARKDOWN_REHYPE_PLUGINS,
  }));
}

function refTargets(html: string): string[] {
  return [...html.matchAll(/data-raft-ref-target="([^"]+)"/g)].map((match) => match[1]);
}

describe("message text", () => {
  test("all four forms become Lounge refs, the name matched case-insensitively", () => {
    const html = renderMessage(
      "ask lounge:@kirby, see lounge:@Kirby:1a2b3c4d, do lounge:@kirby:#7, read lounge:@kirby msg=0123abcd and lounge:@ops:1a2b3c4d msg=0123abcd",
    );
    assert.deepEqual(refTargets(html), [
      "lounge:@kirby",
      "lounge:@Kirby:1a2b3c4d",
      formatRaftLoungeTaskRef("kirby", 7),
      "lounge:@kirby msg=0123abcd",
      "lounge:@ops:1a2b3c4d msg=0123abcd",
    ]);
    assert.doesNotMatch(html, /data-mention=/, "no @agent mention chipped out of a Lounge ref");
    assert.match(html, /data-raft-ref-kind="lounge-message"/);
    assert.match(html, /data-raft-ref-kind="lounge-thread"/);
  });

  test("angle and labelled forms are Lounge refs too", () => {
    const html = renderMessage("<lounge:@kirby> and [the room](<lounge:@kirby:1a2b3c4d>)");
    assert.deepEqual(refTargets(html), ["lounge:@kirby", "lounge:@kirby:1a2b3c4d"]);
    assert.match(html, /data-raft-ref-labelled="true"[^>]*>the room</);
  });

  test("an agent whose Lounge the stores don't hold: a Lounge ref (found when followed); a task in it: the text written", () => {
    const html = renderMessage("ask lounge:@quiet, lounge:@quiet:1a2b3c4d or lounge:@quiet:#3");
    assert.deepEqual(refTargets(html), ["lounge:@quiet", "lounge:@quiet:1a2b3c4d"]);
    assert.ok(html.includes("lounge:@quiet:#3"));
  });

  test("an unknown, renamed, ambiguous or Lounge-less name reads as the text written, never a mention", () => {
    const renamed = AGENTS.map((agent) => (agent.id === KIRBY.id ? { ...agent, name: "kirbo" } : agent));
    for (const [source, agents] of [
      ["lounge:@nobody", AGENTS],
      ["lounge:@quiet:#3", AGENTS],
      ["lounge:@kirby:1a2b3c4d", renamed],
      ["lounge:@kirby msg=0123abcd", renamed],
      ["lounge:@KIRBY", [...AGENTS, TWIN]],
    ] as const) {
      const html = renderMessage(source, { agents: [...agents], channels: [...CHANNELS, TWIN_LOUNGE] });
      assert.deepEqual(refTargets(html), [], source);
      assert.doesNotMatch(html, /data-mention=/, source);
      assert.ok(html.includes(source), `${source} reads as written`);
    }
  });

  test("a malformed Lounge token stays text, and is not an @mention either", () => {
    const html = renderMessage("lounge:@kirby.x and lounge:@kirby~agent");
    assert.deepEqual(refTargets(html), []);
    assert.doesNotMatch(html, /data-mention=/);
  });

  test("another server's author names no Lounge here (agent names are per server)", () => {
    const html = renderMessage("lounge:@kirby", { refAuthorityServerSlug: "elsewhere" });
    assert.deepEqual(refTargets(html), []);
  });

  test("in code a Lounge ref is code", () => {
    assert.deepEqual(refTargets(renderMessage("`lounge:@kirby`")), []);
  });
});

// ---- Activity text (refTarget) ------------------------------------------------

function makeCtx(agents: LoungeRefAgent[] = AGENTS): { ctx: RefNavContext; calls: string[] } {
  const calls: string[] = [];
  const ctx: RefNavContext = {
    serverSlug: "home",
    getAuthority: () => ({ serverSlug: "home", serverEpoch: 1 }),
    channels: [],
    summaries: {},
    followedThreads: [{ parentChannelId: KIRBY_LOUNGE.id, parentMessageId: "1a2b3c4d-0000" }],
    loadThreadContext: async () => ({ targetMessageId: null }),
    toChannel: (id) => calls.push(`toChannel:${id}`),
    toDm: (id) => calls.push(`toDm:${id}`),
    toMessage: (cid, mid) => calls.push(`toMessage:${cid}:${mid}`),
    toDmMessage: (cid, mid) => calls.push(`toDmMessage:${cid}:${mid}`),
    openThread: ({ parentChannelId, parentMessageId }) => { calls.push(`openThread:${parentChannelId}:${parentMessageId}`); },
    openTask: (channelId, taskNumber) => { calls.push(`openTask:${channelId}:${taskNumber}`); },
    lounges: { agents, channels: CHANNELS },
    loadLounge: async (found) => {
      calls.push(`loadLounge:${found.agentId}`);
      return lounge(found.channelId ?? `lounge-of-${found.agentId}`, found.agentId);
    },
  };
  return { ctx, calls };
}

describe("Activity text", () => {
  test("parses the Lounge forms, longest first", () => {
    assert.deepEqual(parseRefToken("lounge:@kirby"), { loungeAgent: "kirby" });
    assert.deepEqual(parseRefToken("lounge:@kirby:1a2b3c4d"), { loungeAgent: "kirby", threadShortId: "1a2b3c4d" });
    assert.deepEqual(parseRefToken(formatRaftLoungeTaskRef("kirby", 7)), { loungeAgent: "kirby", taskNumber: 7 });
    assert.equal(parseRefToken("lounge:@kirby.x"), null);
  });

  test("resolves and opens the Lounge, its thread and its task", async () => {
    const { ctx, calls } = makeCtx();
    const room = resolveRef({ loungeAgent: "KIRBY" }, ctx);
    assert.equal(room.kind, "lounge");
    assert.equal(room.resolvable, true);
    assert.deepEqual(room.lounge, { agentId: KIRBY.id, suffix: "" });
    await room.navigate();
    const thread = resolveRef({ loungeAgent: "kirby", threadShortId: "1a2b3c4d" }, ctx);
    assert.deepEqual(thread.lounge, { agentId: KIRBY.id, suffix: ":1a2b3c4d" });
    await thread.navigate();
    const task = resolveRef({ loungeAgent: "kirby", taskNumber: 7 }, ctx);
    assert.equal(task.kind, "task");
    await task.navigate();
    assert.deepEqual(calls, [
      `toChannel:${KIRBY_LOUNGE.id}`,
      `toMessage:${KIRBY_LOUNGE.id}:1a2b3c4d-0000`,
      `openThread:${KIRBY_LOUNGE.id}:1a2b3c4d-0000`,
      `openTask:${KIRBY_LOUNGE.id}:7`,
    ]);
  });

  test("a Lounge known only from its agent's DM row is loaded before it is opened", async () => {
    const { ctx, calls } = makeCtx();
    await resolveRef({ loungeAgent: "ops" }, ctx).navigate();
    assert.deepEqual(calls, [`loadLounge:${OPS.id}`, "toChannel:lounge-ops"]);
  });

  test("a Lounge the stores don't hold is found before it is opened; a task in it is plain text", async () => {
    const { ctx, calls } = makeCtx();
    const room = resolveRef({ loungeAgent: "quiet" }, ctx);
    assert.equal(room.resolvable, true);
    assert.deepEqual(room.lounge, { agentId: NOLOUNGE.id, suffix: "" });
    await room.navigate();
    assert.deepEqual(calls, [`loadLounge:${NOLOUNGE.id}`, `toChannel:lounge-of-${NOLOUNGE.id}`]);
    assert.equal(resolveRef({ loungeAgent: "quiet", taskNumber: 7 }, ctx).resolvable, false);
  });

  test("an unknown or renamed agent is plain text and goes nowhere", async () => {
    const renamed = AGENTS.map((agent) => (agent.id === KIRBY.id ? { ...agent, name: "kirbo" } : agent));
    const { ctx, calls } = makeCtx(renamed);
    for (const parts of [{ loungeAgent: "kirby" }, { loungeAgent: "kirby", threadShortId: "1a2b3c4d" }, { loungeAgent: "nobody", taskNumber: 7 }]) {
      const resolved = resolveRef(parts, ctx);
      assert.equal(resolved.resolvable, false);
      assert.equal(resolved.lounge, undefined);
      await resolved.navigate();
    }
    assert.equal(resolveRef({ loungeAgent: "kirby" }, ctx).label, "lounge:@kirby", "reads as written");
    assert.deepEqual(calls, []);
  });
});

// ---- Opening a Lounge thread, formatting Lounge refs ---------------------------

test("a Lounge thread's parent is found by id, even before its row is in the list", () => {
  const intent = { serverSlug: "home", parentChannelName: KIRBY_LOUNGE.name, parentChannelType: "lounge" as const, parentChannelId: "lounge-ops", shortId: "1a2b3c4d" };
  assert.deepEqual(findThreadRefParentChannel(intent, "home", []), { id: "lounge-ops", name: KIRBY_LOUNGE.name, type: "channel" });
  assert.equal(findThreadRefParentChannel({ ...intent, parentChannelId: null }, "home", CHANNELS), null);
  assert.equal(findThreadRefParentChannel(intent, "elsewhere", CHANNELS), null);
});

test("a Lounge's task and the assistant's context are written as lounge:@agent forms, never #<slug>", () => {
  assert.equal(
    formatTaskConversationRef({ taskNumber: 7, channelName: KIRBY_LOUNGE.name, channelType: "channel", loungeAgentName: "kirby" }),
    formatRaftLoungeTaskRef("kirby", 7),
  );
  const named = { agentName: "kirby", title: "Kirby's Lounge" };
  assert.equal(assistantContextRef(KIRBY_LOUNGE, null, false, named)?.token, "lounge:@kirby");
  const inThread = assistantContextRef(KIRBY_LOUNGE, { parentMessageId: "1A2B3C4D-ffff", parentText: "hi" }, false, named);
  assert.equal(inThread?.token, "lounge:@kirby:1a2b3c4d");
  assert.equal(inThread?.conversation, "Kirby's Lounge");
  assert.equal(inThread?.readable, true, "a Lounge is no DM");
  assert.equal(assistantContextRef(KIRBY_LOUNGE, null, true), null, "its agent not loaded: no token");
});
