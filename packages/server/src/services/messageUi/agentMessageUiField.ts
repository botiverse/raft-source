// What an agent reads of a message's generated view (#proj-chat:#74). Kept
// apart from messageUiService.ts so the message services can import it
// without the check and the flag service behind it.
import { agentMessageUiMarker, isMessageUiKind, isMessageUiMetadata, MESSAGE_UI_KIND, type AgentMessageUiMarker } from "@botiverse/raft-shared";

/**
 * The agent-facing `message_ui` of a message row: that a view is there and
 * where people see it. Never the source or the snapshot. `own`: the reading
 * agent sent the message.
 */
export function agentMessageUiField(actionMetadata: unknown, own = false): { message_ui?: AgentMessageUiMarker } {
  const marker = agentMessageUiMarker(actionMetadata, { own });
  return marker ? { message_ui: marker } : {};
}

/**
 * A generated view's `action_metadata` as an agent may read it: its kind and
 * version, nothing else. The source and the snapshot are for people's
 * clients; an agent reads the message's text and the `message_ui` marker, and
 * a view's author reads its own source back through its own route. Any other
 * metadata is returned as it is.
 */
export function withoutAgentHiddenMessageUi<T>(metadata: T): T {
  if (!isMessageUiKind(metadata)) return metadata;
  const version = (metadata as { version?: unknown }).version;
  return { kind: MESSAGE_UI_KIND, ...(typeof version === "number" ? { version } : {}) } as T;
}

/**
 * Whether a committed message's view and a replay's are the same send:
 * neither has one, or both have the same source (its hash). The snapshot is
 * what Raft made from the source, so it is not compared.
 */
export function sameMessageUi(committed: unknown, replay: unknown): boolean {
  const a = isMessageUiMetadata(committed) ? committed.sourceHash : null;
  const b = isMessageUiMetadata(replay) ? replay.sourceHash : null;
  return a === b;
}
