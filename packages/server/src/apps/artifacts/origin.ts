// An Artifact's original message (xxchan, #proj-workspace:2e5a5da3): the one
// through which it entered a conversation, `items.origin_message_id`, set
// once and never moved (save.ts: the attachment's message; webShare.ts: the
// message a share posted while it had none; linkOrigin.ts: the first message
// in its home conversation that links it while it had none). Shown to a reader only while
// they can read that message now (platform/messages messageSource: its
// conversation as the reader's server shows it, the plan's history window,
// not retracted), whatever the Artifact's home: an Artifact moved out of a
// private conversation never names it, nor that it exists, to someone who
// can't see it. Never to a reader outside the Artifact's server (a public
// one read from another server) nor signed out (the public view has no such
// field). Null in every other case, one answer for every reason.
import {
  agentTaskThreadTarget,
  asChannelId,
  asMessageId,
  formatRaftChannelTaskRef,
  formatRaftDmTaskRef,
  formatRaftLoungeTaskRef,
  type AgentApiArtifactReadResponse,
  type ArtifactViewerData,
} from "@botiverse/raft-shared";
import { agentConversationRefs, loungeAgentNames, type ConversationType } from "../../platform/conversations";
import { messageSource, type MessageSource } from "../../platform/messages";
import type { ServerViewActor } from "../../platform/visibility";
import { accessOf, viewActor, type ArtifactAgent } from "./apiCommon";
import type { ArtifactItemRow } from "./schema";
import { readerViewActor, type ArtifactWebReader } from "./webCommon";

/**
 * Formats a message's agent-facing conversation target from its resolved parent
 * conversation (`#channel`, `dm:@peer`), expanding a thread reply to
 * `<target>:<msg8>` and a task conversation message to `#channel:#N`,
 * `dm:@peer:#N` or `lounge:@agent:#N`.
 */
export function formatAgentMessagePlaceTarget(
  ref: { type: ConversationType; target: string },
  place: { threadRootId: string | null; taskNumber: number | null; loungeAgentName?: string },
): string {
  if (place.taskNumber !== null) {
    if (place.loungeAgentName && ref.type !== "dm") {
      return formatRaftLoungeTaskRef(place.loungeAgentName, place.taskNumber);
    }
    if (ref.type === "dm") {
      const peer = ref.target.startsWith("dm:@") ? ref.target.slice(4) : ref.target.replace(/^@/, "");
      return formatRaftDmTaskRef(peer, place.taskNumber);
    }
    return formatRaftChannelTaskRef(ref.target.replace(/^#/, ""), place.taskNumber);
  }
  if (place.threadRootId !== null) {
    return agentTaskThreadTarget(ref.target, place.threadRootId);
  }
  return ref.target;
}

/** The origin's message where the reader (inside the Artifact's server) can read it now, and how it came. */
async function readableOrigin(reader: ServerViewActor, item: ArtifactItemRow): Promise<{ source: MessageSource; via: NonNullable<ArtifactItemRow["originVia"]> } | null> {
  if (!accessOf(reader, item).inside || item.originMessageId === null || item.originVia === null) return null;
  const source = await messageSource(reader, item.originMessageId);
  return source ? { source, via: item.originVia } : null;
}

/** ArtifactViewerData.origin for a signed-in person. */
export async function webOriginOf(reader: ArtifactWebReader, item: ArtifactItemRow): Promise<ArtifactViewerData["origin"]> {
  const origin = await readableOrigin(readerViewActor(reader), item);
  if (!origin) return null;
  const { source, via } = origin;
  return {
    messageId: asMessageId(source.messageId),
    conversationId: asChannelId(source.conversationId),
    ...(source.threadRootId !== null ? { threadRootId: asMessageId(source.threadRootId) } : {}),
    ...(source.task !== null ? {
      task: {
        taskId: source.task.id,
        taskNumber: source.task.number,
        ...(source.task.conversationChannelId !== null ? { conversationChannelId: asChannelId(source.task.conversationChannelId) } : {}),
      },
    } : {}),
    via,
  };
}

/**
 * The agent read's `origin`: the conversation as the agent names it
 * (platform/conversations agentConversationRefs: `#channel`, `dm:@peer`), a
 * thread's as its thread target (`<target>:<root short id>`), a task
 * conversation's as its task ref (`#channel:#N`, `dm:@peer:#N`,
 * `lounge:@agent:#N`); null also when the agent can't name the conversation (a
 * DM peer it can't name).
 */
export async function agentOriginOf(agent: ArtifactAgent, item: ArtifactItemRow): Promise<AgentApiArtifactReadResponse["origin"]> {
  const origin = await readableOrigin(viewActor(agent), item);
  if (!origin) return null;
  const { source, via } = origin;
  const ref = (await agentConversationRefs(agent, [source.conversationId])).get(source.conversationId);
  if (!ref?.target) return null;
  const loungeAgentName = source.task !== null && ref.type === "channel"
    ? (await loungeAgentNames([ref.id])).get(ref.id)
    : undefined;
  return {
    target: formatAgentMessagePlaceTarget(
      { type: ref.type, target: ref.target },
      { threadRootId: source.threadRootId, taskNumber: source.task?.number ?? null, loungeAgentName },
    ),
    messageId: source.messageId,
    via,
  };
}
