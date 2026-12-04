// screens.wide.*: the responses behind the wide-layout cases, from the shared fixture
// (fixtureData.json `homeChannelList` + `wideShell`). Shared by the render host's store priming
// and the playwright stubs, so what the app refetches after mount is what it was primed with.
// No imports: the spec loads it as is.

type HomeChannelList = {
  channels: readonly { id: string; name: string; type: string; unread: number; muted: boolean }[];
  directMessages: readonly { id: string; peerType: string; peerId: string; name: string; unread: number }[];
};

type WideMessage = {
  id: string;
  seq: number;
  authorKind: string;
  authorId: string;
  authorName: string;
  body: string;
  createdAtIso: string;
};

type WideShell = {
  channelId: string;
  channelDescription: string;
  messages: readonly WideMessage[];
  threadRootId: string;
  threadChannelId: string;
  threadMessages: readonly WideMessage[];
  taskId: string;
  taskConversationId: string;
  taskMessages: readonly WideMessage[];
};

type WideTask = { id: string; channelId: string; channelName: string; status: string; claimedById: string | null; createdById: string };

export function wideShellChannels(home: HomeChannelList, wide: WideShell, serverId: string, createdAt: string) {
  return home.channels.map((channel) => ({
    id: channel.id,
    serverId,
    name: channel.name,
    description: channel.id === wide.channelId ? wide.channelDescription : null,
    type: channel.type,
    createdAt,
    joined: true,
    activityMuted: channel.muted,
    activityMuteSupported: true,
  }));
}

export function wideShellDirectMessages(home: HomeChannelList, serverId: string, createdAt: string) {
  return home.directMessages.map((dm) => ({
    id: dm.id,
    serverId,
    name: dm.id,
    description: null,
    type: "dm",
    createdAt,
    joined: true,
    peerType: dm.peerType,
    peerId: dm.peerId,
    peerName: dm.name,
    peerDisplayName: dm.name,
  }));
}

/** The unread counts of the sidebar's rows: the open channel is read, as opening it makes it. */
export function wideShellUnread(home: HomeChannelList, wide: WideShell): Record<string, number> {
  return Object.fromEntries(
    [...home.channels, ...home.directMessages]
      .filter((row) => row.unread > 0 && row.id !== wide.channelId)
      .map((row) => [row.id, row.unread]),
  );
}

function messageRow(message: WideMessage, channelId: string, threadId: string | null) {
  return {
    id: message.id,
    seq: message.seq,
    channelId,
    senderType: message.authorKind,
    senderId: message.authorId,
    senderName: message.authorName,
    senderDisplayName: message.authorName,
    messageType: "chat",
    content: message.body,
    threadId,
    createdAt: message.createdAtIso,
    attachments: [],
    reactions: [],
  };
}

/** GET /messages/channel/:id, for the open channel and its thread; null for any other. */
export function wideShellMessages(wide: WideShell, channelId: string) {
  if (channelId === wide.channelId) return wide.messages.map((message) => messageRow(message, channelId, null));
  if (channelId === wide.threadChannelId) return wide.threadMessages.map((message) => messageRow(message, channelId, null));
  if (channelId === wide.taskConversationId) return wide.taskMessages.map((message) => messageRow(message, channelId, null));
  return null;
}

/** The open task's full row (GET /tasks/channel/:id/number/:n): the summary row and its conversation. */
export function wideShellTask<T extends WideTask>(wide: WideShell, tasks: readonly T[]) {
  const task = tasks.find((row) => row.id === wide.taskId);
  return task ? { ...task, conversationChannelId: wide.taskConversationId, sourceMessageId: null, isLegacy: false } : null;
}

/** GET /tasks/server/counts. */
export function wideShellTaskCounts(tasks: readonly WideTask[], viewerId: string) {
  const counts: Record<string, number> = {};
  for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1;
  const assigned = tasks.filter((task) => task.claimedById === viewerId).length;
  const created = tasks.filter((task) => task.createdById === viewerId).length;
  return {
    counts,
    relations: { assigned_to_me: assigned, created_by_me: created, from_my_message: 0 },
    mine: { assigned, created, from_my_message: 0 },
  };
}

/** GET /channels/:id/threads/:rootId. */
export function wideShellThreadSummary(wide: WideShell) {
  return {
    threadChannelId: wide.threadChannelId,
    replyCount: wide.threadMessages.length,
    lastReplyAt: wide.threadMessages[wide.threadMessages.length - 1]?.createdAtIso ?? null,
    participantIds: [...new Set(wide.threadMessages.map((message) => message.authorId))],
    unreadCount: 0,
    firstUnreadMessageId: null,
  };
}
