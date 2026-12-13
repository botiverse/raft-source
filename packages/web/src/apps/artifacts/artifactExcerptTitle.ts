import { parseArtifactExcerptBlocks } from "@botiverse/raft-shared";
import type { ArtifactExcerptBlock } from "@botiverse/raft-shared";

/** A heading's words as compared with a title: whitespace collapsed, case folded (as the Server's withoutTitleHeading). */
const comparable = (text: string): string => text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * A message card's excerpt without the title it repeats (#proj-mobile:#440, artin and sindresorhus, 2026-11-28): the
 * card's title row already says it, once, at the top. With blocks, a level-1 heading at the start goes, whatever it
 * says (the Server only leaves out a first heading that matches the title word for word), and the first line of
 * `text` with it. Plain text from before blocks has no headings: its first line goes when it repeats the title. Null
 * when nothing is left: the card then shows no preview.
 */
export function excerptWithoutTitle(text: string, blocks: readonly ArtifactExcerptBlock[] | undefined, title: string): { text: string; blocks: readonly ArtifactExcerptBlock[] | undefined } | null {
  const parsed = parseArtifactExcerptBlocks(blocks);
  const [first] = parsed ?? [];
  const dropFirstLine = parsed
    ? first?.type === "heading" && first.level === 1
    : comparable(text.split("\n", 1)[0] ?? "") === comparable(title) && comparable(title) !== "";
  const newline = text.indexOf("\n");
  const rest = !dropFirstLine ? text : newline < 0 ? "" : text.slice(newline + 1);
  if (parsed) {
    const kept = dropFirstLine ? parsed.slice(1) : parsed;
    return kept.length > 0 ? { text: rest, blocks: kept } : null;
  }
  return rest.trim() === "" ? null : { text: rest, blocks: undefined };
}
