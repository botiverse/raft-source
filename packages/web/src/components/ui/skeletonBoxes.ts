// The boxes of raft-ui parts a skeleton stands a block in, so the block is
// the part's size: put one where the part goes in the real row or card.

/** A raft-ui Badge's box (`control-height-compact` at `control-radius-compact`: 22px at 6 by touch, 20px at 4 on a desktop): where a badge or a status chip goes. A Skeleton block sets its own
 * `data-[variant=block]:rounded-sticker`, so the radius is also given under that variant. */
export const SKELETON_BADGE_CLASS = "h-control-compact rounded-(--control-radius-compact) data-[variant=block]:rounded-(--control-radius-compact)";

/** A raft-ui Button `size="md"`'s box (its height at each pointer, its radius): where the button goes. */
export const SKELETON_BUTTON_MD_CLASS = "h-8 md:pointer-fine:h-control rounded-control";
