import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

type Message = import("../src/store/messageStore").Message;

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
}

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: new MemoryStorage(),
});
Object.defineProperty(globalThis, "sessionStorage", {
  configurable: true,
  value: new MemoryStorage(),
});

const { normalizePendingMentionActions, normalizeSendMessageResponse } = await import("../src/store/messageStore");
const { PendingMentionActionStrip } = await import("../src/components/message/PendingMentionActionStrip");
const { buildMentionMap } = await import("../src/components/message/mentionLabel");
const { createMessageRefsPlugin } = await import("../src/components/message/messageMarkdownRefs");
const { MESSAGE_MARKDOWN_REHYPE_PLUGINS, messageMarkdownRemarkPlugins } = await import("../src/components/message/messageMarkdownSecurity");
const { default: ReactMarkdown } = await import("react-markdown");
type MentionEntry = import("../src/components/message/messageMarkdownRefs").MentionEntry;
const { TestIntlProvider } = await import("./helpers/intl");

const baseMessage: Message = {
  id: "message-1",
  channelId: "channel-1",
  senderType: "user",
  senderId: "user-1",
  content: "hello",
  createdAt: "2026-06-11T00:00:00.000Z",
};

test("send response normalizer accepts bare message and wrapped pending-actions responses", () => {
  assert.deepEqual(normalizeSendMessageResponse(baseMessage), {
    message: baseMessage,
    pendingMentionActions: [],
    unresolvedMentionHandles: [],
  });

  assert.deepEqual(normalizeSendMessageResponse({
    message: baseMessage,
    pendingMentionActions: [{
      resolutionId: "r-1",
      messageId: "message-1",
      targetType: "agent",
      targetHandle: "@Noel",
      reason: "not in channel",
      availableActions: ["notify", "add"],
      expiresAt: "2026-06-12T00:00:00.000Z",
    }],
  }), {
    message: baseMessage,
    pendingMentionActions: [{
      resolutionId: "r-1",
      messageId: "message-1",
      targetType: "agent",
      targetHandle: "@Noel",
      targetAvatarUrl: null,
      reason: "not in channel",
      availableActions: ["notify", "add"],
      expiresAt: "2026-06-12T00:00:00.000Z",
    }],
    unresolvedMentionHandles: [],
  });

  assert.deepEqual(normalizeSendMessageResponse({
    message: baseMessage,
    unresolvedMentionHandles: ["@same_handle", 42, null],
  }), {
    message: baseMessage,
    pendingMentionActions: [],
    unresolvedMentionHandles: ["@same_handle"],
  });

  assert.deepEqual(normalizeSendMessageResponse({
    message: baseMessage,
    deliveryWarnings: [
      { targetType: "agent", targetId: "agent-1", reason: "agent_stopped" },
      { targetType: "agent", targetId: "agent-2", reason: "other" },
      { targetType: "user", targetId: "user-1", reason: "ignored" },
      { targetType: "agent", targetId: "", reason: "ignored" },
      { targetType: "agent", targetId: "agent-3", reason: "agent_stuck_on_tool" },
    ],
  }), {
    message: baseMessage,
    pendingMentionActions: [],
    unresolvedMentionHandles: [],
    deliveryWarnings: [
      { targetType: "agent", targetId: "agent-1", reason: "agent_stopped" },
      { targetType: "agent", targetId: "agent-3", reason: "agent_stuck_on_tool" },
    ],
  });
});

test("pending action normalizer drops malformed rows and supplies safe defaults", () => {
  assert.deepEqual(normalizePendingMentionActions([
    { id: "r-1", targetHandle: "@Noel", targetAvatarUrl: "pixel:random:Noel" },
    { id: "r-2", targetHandle: "@BlankAvatar", targetAvatarUrl: "   " },
    { targetHandle: "@MissingId" },
  ]), [
    {
      resolutionId: "r-1",
      messageId: "",
      targetType: "unknown",
      targetHandle: "@Noel",
      targetAvatarUrl: "pixel:random:Noel",
      reason: "Mention target was not notified at send time.",
      availableActions: [],
      expiresAt: null,
    },
    {
      resolutionId: "r-2",
      messageId: "",
      targetType: "unknown",
      targetHandle: "@BlankAvatar",
      targetAvatarUrl: null,
      reason: "Mention target was not notified at send time.",
      availableActions: [],
      expiresAt: null,
    },
  ]);
});

test("PendingMentionActionStrip renders flush with the composer width", () => {
  const html = renderToStaticMarkup(
    createElement(TestIntlProvider, null,
      createElement(PendingMentionActionStrip, {
        actions: [{
          resolutionId: "resolution-1",
          messageId: "message-1",
          targetType: "agent",
          targetHandle: "Android-Settings-Integrator",
          targetAvatarUrl: "pixel:random:Android-Settings-Integrator",
          reason: "not in channel",
          availableActions: ["add", "notify"],
          expiresAt: null,
        }],
        actionState: {},
        actionRemoving: {},
        actionExecuting: {},
        channelName: "thread",
        onMarkAction: () => undefined,
        onDismissAction: () => undefined,
      }),
    ),
  );

  const rootClass = html.match(/data-testid="pending-mention-action-strip" class="([^"]+)"/)?.[1]
    ?? html.match(/class="([^"]+)" data-testid="pending-mention-action-strip"/)?.[1]
    ?? "";

  assert.ok(rootClass, "strip root should render a class contract");
  assert.match(rootClass, /\bw-full\b/);
  // Raft DS card surface: white surface + content hairline, never a wash.
  assert.match(rootClass, /\bbg-layer-card\b/);
  assert.doesNotMatch(rootClass, /\bbg-(?:palette-yellow|soft-signal)\b/);
  assert.doesNotMatch(rootClass, /\bml-12\b/);
  assert.doesNotMatch(rootClass, /\bmr-2\b/);
  assert.doesNotMatch(html, /Undelivered mentions/);
  assert.doesNotMatch(html, /Message sent, but these @mentions were not delivered/);
  assert.match(html, /@Android-Settings-Integrator/);
  assert.match(html, /pending-mention-target-avatar/);
  assert.doesNotMatch(html, /pending-mention-target-initial/);
  assert.match(html, /was not notified because they are not in #thread/);
  assert.match(html, />Add</);
  assert.match(html, />Notify</);
  assert.match(html, />Ignore</);
});

test("rendering guard: the row of the reason `lounge_agent_excluded` reads the same for a person as for an agent, with no Notify or Add", () => {
  // Nothing in the row ever told a person's target from an agent's for this reason: this pins that, and the sentence,
  // against a later guard. The server sends the reason for everyone mentioned in a message posted in a Lounge itself
  // (it goes only to the Lounge's agent), with no actions; the row offers none even if a row came with some.
  const excluded = (targetType: "user" | "agent", targetHandle: string, availableActions: string[]) => ({
    resolutionId: `resolution-${targetHandle}`,
    messageId: "message-1",
    targetType,
    targetHandle,
    targetAvatarUrl: `https://cdn.test/${targetHandle}.png`,
    reason: "lounge_agent_excluded",
    availableActions,
    expiresAt: null,
  });
  const html = renderToStaticMarkup(
    createElement(TestIntlProvider, null,
      createElement(PendingMentionActionStrip, {
        actions: [excluded("user", "alice", []), excluded("agent", "Noel", []), excluded("user", "bob", ["add", "notify"])],
        actionState: {},
        actionRemoving: {},
        actionExecuting: {},
        channelName: "_lounge-nova-ab12",
        onMarkAction: () => undefined,
        onAddAllActions: () => undefined,
        onDismissAction: () => undefined,
      }),
    ),
  );
  const said = (target: string) => `${target} won&#x27;t be notified: a message posted here goes only to this Lounge&#x27;s agent. Mention them in a thread to notify them.`;
  for (const target of ["@alice", "@Noel", "@bob"]) assert.ok(html.includes(said(target)), `${target}: ${html}`);
  assert.equal(html.match(/pending-mention-target-avatar/g)?.length, 3, "a person's face as an agent's");
  assert.doesNotMatch(html, /not in #/, "not the channel-membership reason, nor the Lounge's slug");
  assert.doesNotMatch(html, />Add</);
  assert.doesNotMatch(html, />Notify</);
  assert.doesNotMatch(html, /Add all/i);
  assert.equal(html.match(/>Ignore</g)?.length, 3, "each row can still be dismissed");
});

/** A message body's mentions, rendered as a sent message renders them, from the same map the strip is given. */
function sentMessageMentions(content: string, mentionMap: Map<string, MentionEntry>): string[] {
  const refs = createMessageRefsPlugin({
    channels: [],
    mentionMap,
    structuredMentionMap: new Map(),
    resolveTaskRefChannelId: () => null,
    localTaskRefLabel: (target) => `#${target.taskNumber}`,
    threadRefAuthorityUnavailable: false,
    loungeAgents: [],
  });
  const html = renderToStaticMarkup(createElement(ReactMarkdown, {
    children: content,
    remarkPlugins: messageMarkdownRemarkPlugins(refs),
    rehypePlugins: MESSAGE_MARKDOWN_REHYPE_PLUGINS,
  }));
  return [...html.matchAll(/<a [^>]*data-mention="[^"]*"[^>]*>([^<]*)<\/a>/g)].map((match) => match[1]!);
}

/** What each row of the strip calls its target: its title, by test id. */
const rowTargets = (html: string) => [...html.matchAll(/data-testid="pending-mention-action-target"[^>]*>([^<]*)</g)].map((match) => match[1]!);

test("every row names its target exactly as the sent message shows the mention, from the same names: @ and the display name, in the title and each sentence; the handle written for someone nobody knows", () => {
  // The server's row carries only the handle written. The names are the sent message's own (buildMentionMap: every
  // agent and person of the server, and the channel's): someone who is not in a private channel is still named.
  const member = (userId: string, name: string, displayName: string | null) => ({ userId, name, displayName, email: null, description: null, avatarUrl: null, role: "member", joinedAt: "2026-07-04T00:00:00.000Z" });
  const mentionMap = buildMentionMap(
    [{ id: "agent-nova", name: "Nova", displayName: "Nova the Agent" }] as never,
    [member("user-kirby", "qa5537502fa9cb84b1", "WA kirby"), member("user-nameless", "nameless", null)] as never,
  );
  const row = (resolutionId: string, targetType: "user" | "agent", targetHandle: string, reason: string) => ({
    resolutionId, messageId: "message-1", targetType, targetHandle, targetAvatarUrl: null, reason, availableActions: reason === "not_member" ? ["add", "notify"] : [], expiresAt: null,
  });
  const html = renderToStaticMarkup(
    createElement(TestIntlProvider, null,
      createElement(PendingMentionActionStrip, {
        actions: [
          row("not-in-channel", "user", "qa5537502fa9cb84b1", "not_member"),
          row("added", "user", "qa5537502fa9cb84b1", "not_member"),
          row("queued", "user", "qa5537502fa9cb84b1", "not_member"),
          row("lounge", "user", "qa5537502fa9cb84b1", "lounge_agent_excluded"),
          row("lounge-agent", "agent", "Nova", "lounge_agent_excluded"),
          row("unknown", "user", "stranger", "not_member"),
          row("unknown-lounge", "user", "stranger", "lounge_agent_excluded"),
          row("nameless", "user", "nameless", "not_member"),
          // A person's handle that is an agent's name: the row's own kind decides, as the message's mention does.
          row("other-kind", "user", "Nova", "not_member"),
        ],
        actionState: { added: "added", queued: "notified" },
        actionRemoving: {},
        actionExecuting: {},
        channelName: "general",
        mentionMap,
        onMarkAction: () => undefined,
        onAddAllActions: () => undefined,
        onDismissAction: () => undefined,
      }),
    ),
  );
  const loungeNotice = (target: string) => `>${target} won&#x27;t be notified: a message posted here goes only to this Lounge&#x27;s agent.`;
  for (const said of [
    ">@WA kirby was not notified because they are not in #general<",
    ">@WA kirby was added to #general<",
    ">Notification queued for @WA kirby · still not in #general<",
    loungeNotice("@WA kirby"),
    loungeNotice("@Nova the Agent"),
  ]) assert.ok(html.includes(said), `${said}: ${html}`);
  assert.deepEqual(rowTargets(html), ["@WA kirby", "@WA kirby", "@WA kirby", "@WA kirby", "@Nova the Agent", "@stranger", "@stranger", "@nameless", "@Nova"], "each row's title is the name its sentence uses");
  assert.ok(!html.includes("qa5537502fa9cb84b1"), "never the handle of someone who can be named");

  // Nobody known by that handle, or someone with no display name: the handle as written.
  assert.ok(html.includes(">@stranger was not notified because they are not in #general<"));
  assert.ok(html.includes(loungeNotice("@stranger")));
  assert.ok(html.includes(">@nameless was not notified because they are not in #general<"));

  // The sent message, from the same names, reads the same: the two cannot disagree. (`@stranger` names nobody: plain text there.)
  assert.deepEqual(sentMessageMentions("hi @qa5537502fa9cb84b1 @Nova @nameless @stranger", mentionMap), ["@WA kirby", "@Nova the Agent", "@nameless"]);
});

test("a private channel's outsider row offers Add only and says they cannot see the message (#626)", () => {
  const html = renderToStaticMarkup(
    createElement(TestIntlProvider, null,
      createElement(PendingMentionActionStrip, {
        actions: [{
          resolutionId: "resolution-1",
          messageId: "message-1",
          targetType: "user",
          targetHandle: "Carol",
          targetAvatarUrl: null,
          reason: "not_member",
          availableActions: ["add"],
          expiresAt: null,
        }],
        actionState: {},
        actionRemoving: {},
        actionExecuting: {},
        channelName: "secret",
        onMarkAction: () => undefined,
        onDismissAction: () => undefined,
      }),
    ),
  );
  assert.match(html, /@Carol is not in #secret and cannot see this message until added/);
  assert.doesNotMatch(html, /was not notified/);
  assert.match(html, />Add</);
  assert.doesNotMatch(html, />Notify</);
});

test("PendingMentionActionStrip renders completed and removing states", () => {
  const action = {
    resolutionId: "resolution-1",
    messageId: "message-1",
    targetType: "agent",
    targetHandle: "Noel",
    reason: "not in channel",
    availableActions: ["add", "notify"],
    expiresAt: null,
  };
  const renderStrip = (props: {
    actionState?: Record<string, "added" | "notified">;
    actionRemoving?: Record<string, boolean>;
    actionExecuting?: Record<string, "added" | "notified">;
  } = {}) => renderToStaticMarkup(
    createElement(TestIntlProvider, null,
      createElement(PendingMentionActionStrip, {
        actions: [action],
        actionState: props.actionState ?? {},
        actionRemoving: props.actionRemoving ?? {},
        actionExecuting: props.actionExecuting ?? {},
        channelName: "launch",
        onMarkAction: () => undefined,
        onDismissAction: () => undefined,
      }),
    ),
  );

  const defaultHtml = renderStrip();
  assert.match(defaultHtml, />Add</);
  assert.match(defaultHtml, />Notify</);
  assert.match(defaultHtml, />Ignore</);
  assert.match(defaultHtml, /opacity-100/);
  assert.match(defaultHtml, /@Noel was not notified because they are not in #launch/);

  const addedHtml = renderStrip({ actionState: { "resolution-1": "added" } });
  assert.match(addedHtml, />Added</);
  assert.match(addedHtml, /@Noel was added to #launch/);
  assert.doesNotMatch(addedHtml, />Add</);

  const notifiedHtml = renderStrip({ actionState: { "resolution-1": "notified" } });
  assert.match(notifiedHtml, />Queued</);
  assert.match(notifiedHtml, /Notification queued for @Noel · still not in #launch/);
  assert.doesNotMatch(notifiedHtml, />Notify</);

  const removingHtml = renderStrip({ actionRemoving: { "resolution-1": true } });
  assert.match(removingHtml, /opacity-0/);
});
