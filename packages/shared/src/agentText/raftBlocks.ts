// The blocks Raft writes into an agent's input, and which lines of a text
// stand inside one. One list for every reader: the daemon's wake panel and
// session summary (packages/daemon/src/wakeBriefingPanel.ts, which also
// escapes these tags in the text it quotes) and the web's View Context parser
// (raftDeliveryParse.ts). What stands inside a block is quoted, not delivered:
// no reader takes a line there for a received message.

/**
 * The wake panel's sections, the memory block, the interrupted-turn note, a
 * standing prompt update. A name ends where the tag's does: `<object-store>`
 * is not one of them.
 */
export const RAFT_BLOCK_TAG_NAMES = "objects-in-play|object|recent-messages|recent-actions|last-notes|last-note|turn-note|open-todos|active-state|memory-index|interrupted-turn|raft-standing-prompt-update";

/** A line that opens or closes one of those blocks. */
export const RAFT_BLOCK_TAG_LINE_RE = new RegExp(`^</?(?:${RAFT_BLOCK_TAG_NAMES})(?![\\w-])`);
const RAFT_BLOCK_OPEN_LINE_RE = new RegExp(`^<(${RAFT_BLOCK_TAG_NAMES})(?=[\\s>])`);

/**
 * Which lines stand inside one of Raft's blocks, tag lines included. A block
 * runs from its opening tag line to the LAST closing tag line of that name
 * (to the end when there is none), so a body written before closing tags were
 * escaped can't end it early either.
 */
export function linesInsideRaftBlocks(lines: readonly string[]): boolean[] {
  const inside = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const name = RAFT_BLOCK_OPEN_LINE_RE.exec(line)?.[1];
    if (!name) continue;
    let end = i;
    // `<object … />` is one line; any other block runs to its last closing tag line.
    if (!line.trimEnd().endsWith("/>")) {
      const closing = `</${name}>`;
      end = lines.length - 1;
      for (let j = lines.length - 1; j > i; j -= 1) {
        if (lines[j]!.startsWith(closing)) {
          end = j;
          break;
        }
      }
    }
    for (let j = i; j <= end; j += 1) inside[j] = true;
    i = end;
  }
  return inside;
}
