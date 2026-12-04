/**
 * The ⋮ at the end of a comment's one-line header: a row action (DS Button `variant="ghost" size="icon-sm"`, 28px
 * with every pointer, its `::after` reaching 44px; DS Button › Row actions). raft-ui's Comment has no header action
 * part yet (CommentEntryHeader has no action slot), so the line places it: at the line's end, its box on the content
 * edge (no pull outward into the card's padding), centred on the line and taking `2 × --overhang` back so the line
 * keeps its own height (DS Alignment: a control taller than the line is moved onto it, not making it taller).
 *
 * Its focus ring (4px, `focus-ring`) keeps at least 4px clear of the card's border, the inset of the card's other
 * controls: at the end it reaches 4px into the card's padding (11.5px inside an active border), leaving 7.5px; above,
 * on the card's first line, it reaches `--overhang` + 4px, which is 7px (3px of overhang) on a 22px line. Only a 20px
 * line has 4px of overhang, 0.5px more than the 3.5px `--ring-room` (11.5px less the ring and the 4px), and that
 * half pixel goes below the line instead, so on a 20px line the button sits 0.5px under the line's centre.
 *
 * The line is the author's `text-subhead` (20px by touch, 22px with a mouse); a tag in it (AgentTag, 22px by touch) is
 * at least as tall, and the line takes the taller.
 */
export const COMMENT_LINE_END_BUTTON = [
  "ms-auto [--ring-room:calc(11.5px-4px-4px)]",
  "[--overhang:calc((var(--row-action-size)-var(--text-subhead--line-height))/2)]",
  "-mt-[min(var(--overhang),var(--ring-room))] -mb-[calc(2*var(--overhang)-min(var(--overhang),var(--ring-room)))]",
].join(" ");

/**
 * The same ⋮ on a draft's line, which its Draft Badge sets: 20px with a mouse (`h-5`), 22px by touch. Measured against
 * 20px both ways (by touch the badge then keeps the line at its 22px), so with a mouse the line stays the badge's 20px
 * rather than the 22px a subhead line would give it.
 */
export const DRAFT_LINE_END_BUTTON = [
  "ms-auto [--ring-room:calc(11.5px-4px-4px)]",
  "[--overhang:calc((var(--row-action-size)-(--spacing(5)))/2)]",
  "-mt-[min(var(--overhang),var(--ring-room))] -mb-[calc(2*var(--overhang)-min(var(--overhang),var(--ring-room)))]",
].join(" ");
