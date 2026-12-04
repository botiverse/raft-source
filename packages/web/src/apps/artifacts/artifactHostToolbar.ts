import type { CSSProperties } from "react";

/**
 * The App's toolbar row (the host shell): room above and below its bar buttons for their focus ring
 * (raft-ui `--focus-ring`, 4px outside the button) with 2px clear of the row's edges and its 1px
 * seam (Kirby, on Back's ring, #14027). A head is `--header-height-short`, 48px, on a viewport under
 * 600px tall (index.css), which left a 44px touch button 2px: its ring ran into the row's top and
 * the seam. Raft-ui's bar buttons draw their ring outside, so the row makes the room.
 */
// 13px: 2 x (4px ring + 2px clear) + the 1px seam.
export const HOST_TOOLBAR_ROOM = "min-h-[calc(var(--bar-button-size)+13px)]";

/** Desktop pointer-fine header threshold (44px compact bar vs 56px touch bar). */
export const HOST_HEAD_COMPACT_MAX_PX = 48;

/** Whether the declared host header height uses compact desktop toolbar sizing (<= 48px). */
export function isCompactHostHead(headHeight: number | null): boolean {
  return headHeight !== null && headHeight <= HOST_HEAD_COMPACT_MAX_PX;
}

/**
 * CSS custom-property overrides when the native host declares `hostHead=<px>`
 * (#proj-workspace:#383): locks `--shell-header-height`, `--header-height`, and
 * `--header-height-short` to that height and switches icon controls to the
 * 28px desktop sizing whenever `headHeight <= 48`.
 */
export function hostHeadStyle(headHeight: number | null): CSSProperties | undefined {
  if (headHeight === null) return undefined;
  const height = `${headHeight}px`;
  return {
    "--shell-header-height": height,
    "--header-height": height,
    "--header-height-short": height,
    ...(isCompactHostHead(headHeight)
      ? {
          "--bar-button-size": "28px",
          "--bar-button-radius": "6px",
          "--control-height": "34px",
          "--control-icon-size": "18px",
          // raft-ui's bar button icon: declared on the root from
          // --control-icon-size, so it must be set here too to reach the head.
          "--bar-icon-size": "18px",
          "--control-hit-inset": "5px",
        }
      : null),
  } as CSSProperties;
}
