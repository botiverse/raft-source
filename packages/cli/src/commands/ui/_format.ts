// `raft ui` reply text (#proj-chat:#74). The view's source is its author's
// text, whatever it holds: every line of it stands behind the gutter. The
// lines around it are Raft's own.
import { foldAgentOneLineText } from "@botiverse/raft-shared/src/agentCliSurface";

import { createGutterFramer } from "../../core/gutterFramer";
import { oneLineValue } from "../../core/outsideText";
import { axSurface } from "../../core/renderer";

const SAMPLE_MESSAGE_ID = "12345678-9abc-4def-8123-456789abcdef";
const SAMPLE_HASH = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const SAMPLE_SOURCE = "export default function Hello() {\n  return <div>Hello</div>;\n}\n";

/** The 8 characters agents name a message by; an id of another shape is shown on one line, as it came. */
function shortMessageId(messageId: string): string {
  return /^[0-9a-f]{8}-[0-9a-f-]{27}$/iu.test(messageId) ? messageId.slice(0, 8) : foldAgentOneLineText(messageId);
}

/** ` (sha256 <first 12>)`, or nothing for a hash that is not hex. */
function hashNote(sourceHash: string): string {
  return /^[0-9a-f]{12,}$/iu.test(sourceHash) ? ` (sha256 ${sourceHash.slice(0, 12).toLowerCase()})` : "";
}

/** `raft ui source <message-id>`: Raft's header line, then the source with every line behind the gutter. */
export const formatUiSource = axSurface(
  "`raft ui source` body: one header line of Raft's, then the view's source as its author sent it, each line behind the `  │ ` gutter.",
  (input: { messageId: string; source: string; sourceHash: string }): string => {
    const framer = createGutterFramer();
    return `View source of msg=${shortMessageId(input.messageId)}${hashNote(input.sourceHash)}:\n${framer.frame(input.source)}${framer.end()}`;
  },
  { examples: [{ args: [{ messageId: SAMPLE_MESSAGE_ID, source: SAMPLE_SOURCE, sourceHash: SAMPLE_HASH }] }] },
);

/** `raft ui source <message-id> --out <file>`: where the source went. */
export const formatUiSourceWritten = axSurface(
  "`raft ui source --out` receipt: one line naming the new file the view's source was written to.",
  (input: { messageId: string; sourceHash: string; path: string; bytes: number }): string =>
    `View source of msg=${shortMessageId(input.messageId)}${hashNote(input.sourceHash)} written to ${oneLineValue(input.path)} (${input.bytes} bytes).\n`,
  { examples: [{ args: [{ messageId: SAMPLE_MESSAGE_ID, sourceHash: SAMPLE_HASH, path: "/tmp/view.tsx", bytes: 61 }] }] },
);
