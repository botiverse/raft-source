// #raft-airwing-1:#33: a Worker's standing prompt, sent again after a
// compaction, on a launch with no native carrier for it.
//
// A runtime that carries the standing prompt natively (systemPrompt,
// appendSystemPrompt, developer instructions, injected config) keeps it
// across a compaction. A launch with no carrier (`standingPromptInFirstInput`:
// Cursor today, as OAR refuses both prompt options for it) has it only in the
// first input, which a compaction summarizes away, and with it the `raft
// worker report` / `raft worker end` usage. So once a compaction completes,
// WorkerHost sends the whole standing prompt again, unchanged, after one line
// of Raft's own (Sage's wording, #33 msg 36e5fb8a) so the Worker does not
// read it as a new assignment:
//
// - a turn is open: steered into it as lead-in, empty line, standing prompt,
//   with nothing after it;
// - idle, or the steer was refused: the next input carries it ahead, as
//   lead-in, empty line, standing prompt, section break, the input.
//
// What it does not restore: the frame and brief ("your first message"). After
// a compaction that message is a summary; this re-sends the commands only.

import { asAxSurfaceText, type AxSurfaceText } from "@botiverse/raft-shared";
import { axSurfaceLiteral, composeAxSurfaces } from "../agentRuntimeInput";
import { WAKE_SECTION_BREAK } from "../startupMemoryBlock";

/** The line ahead of the re-sent standing prompt (Sage, #33 msg 36e5fb8a), word for word. */
export const COMPACTION_RESTAND_LEAD_IN: AxSurfaceText = axSurfaceLiteral(
  "Lead-in line ahead of a Worker's standing prompt re-sent after a compaction (no native carrier)",
  "[Raft notice: Your conversation was compacted, so your standing instructions follow again, unchanged. Nothing new is asked of you: carry on with what you were doing.]",
);

/** What is steered into an open turn after a compaction: the lead-in, an empty line, the standing prompt unchanged, nothing after it. */
export function compactionRestandText(standingPrompt: string): AxSurfaceText {
  return composeAxSurfaces(COMPACTION_RESTAND_LEAD_IN, WAKE_SECTION_BREAK, asAxSurfaceText(standingPrompt));
}

/** The next input after a compaction the open turn did not take: the re-send, the section break, then the input as it was. */
export function withCompactionRestand(standingPrompt: string, input: string): string {
  return `${compactionRestandText(standingPrompt)}${WAKE_SECTION_BREAK}${input}`;
}
