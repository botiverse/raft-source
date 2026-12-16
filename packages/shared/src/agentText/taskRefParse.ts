// Lightweight task-ref parsing (`#channel:#7`, `dm:@peer:#7`, `lounge:@agent:#7`)
// shared by `systemText.ts`, `agentText/taskRef.ts`, and `agentText/attachedFrames.ts`.
// Kept separate from `taskRef.ts` / `attachedFrames.ts` so boot-path callers
// (`systemText.ts`) do not pull `agentOps/hint.ts` into the web startup bundle.

import { formatRaftChannelTaskRef, formatRaftDmTaskRef, formatRaftLoungeTaskRef, parseRaftRefTarget } from "../raftRefs";

export interface ParsedAgentTaskRef {
  /** The canonical ref, `#channel:#7` / `dm:@peer:#7` / `lounge:@agent:#7`. */
  ref: string;
  /** The board's conversation target, `#channel` / `dm:@peer` / `lounge:@agent`. */
  target: string;
  taskNumber: number;
}

/**
 * Parse `#channel:#7` / `dm:@peer:#7` / `lounge:@agent:#7`. The legacy `task #7` (no conversation)
 * is not an address and returns null.
 */
export function parseAgentTaskRef(raw: string): ParsedAgentTaskRef | null {
  const parsed = parseRaftRefTarget(raw.trim());
  if (parsed?.kind !== "task") return null;
  if (parsed.channelName !== undefined) {
    return { ref: formatRaftChannelTaskRef(parsed.channelName, parsed.taskNumber), target: `#${parsed.channelName}`, taskNumber: parsed.taskNumber };
  }
  if (parsed.peerName !== undefined) {
    return { ref: formatRaftDmTaskRef(parsed.peerName, parsed.taskNumber), target: `dm:@${parsed.peerName}`, taskNumber: parsed.taskNumber };
  }
  if (parsed.loungeAgentName !== undefined) {
    return { ref: formatRaftLoungeTaskRef(parsed.loungeAgentName, parsed.taskNumber), target: `lounge:@${parsed.loungeAgentName}`, taskNumber: parsed.taskNumber };
  }
  return null;
}

/** A task ref as a frame or the reply sentence names one: what parseAgentTaskRef reads, written the canonical way. */
export function isRaftFrameTaskRef(value: string): boolean {
  return parseAgentTaskRef(value)?.ref === value;
}
