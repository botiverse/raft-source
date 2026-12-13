import { messageCard } from "@botiverse/raft-ui";

/** The title's class in an ArtifactTitleLine: messageCard's, up to 2 lines, never narrower than 8rem beside what follows it. */
export const ARTIFACT_TITLE_CLASS = messageCard().title({ className: "min-w-0 flex-[1_1_8rem] break-words" });

/**
 * A list row's title (the home page's rows): ARTIFACT_TITLE_CLASS held to one line, merged by the recipe so its
 * `line-clamp-2` gives way rather than racing a second clamp. A list row says its title on one line; a card or a tile
 * may take two (#proj-mobile:#440).
 */
export const ARTIFACT_ROW_TITLE_CLASS = messageCard().title({ className: "min-w-0 flex-[1_1_8rem] break-words line-clamp-1" });

/**
 * The picture's box in a message Artifact card (ArtifactCardCover): 16:10, at most 192 px tall, 120 px below 768 px. The
 * card's picture fills it (object-cover from the top); until the picture is read, and when it can't be, the box is
 * empty (ArtifactCardCoverPending), and so is the loading placeholder's.
 */
export const ARTIFACT_CARD_COVER_BOX_CLASS = "aspect-[16/10] max-h-48 w-full max-md:max-h-30";
