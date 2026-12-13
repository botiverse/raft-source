/**
 * "Fewest agents" in the Move dialog's sort (#wg-agent-migration:#33 v6):
 * Raft draws an agent as its pixel face, never a Lucide icon (DS ›
 * Iconography, "Pixel avatars are not icons"), so this option gets a mono
 * pixel face in the style of the default agent avatar (the robot's 8x8
 * sprite, eyes in columns 2 and 5). Its cells are whole pixels at 16px, and
 * it sits centered in the box the Lucide icons beside it get.
 *
 * Local until ricons has it: Raft's own icons belong in @botiverse/ricons
 * (raft-design packages/icons), the follow-up named in the PR.
 */
const PIXEL_AGENT_PATH =
  "M1 0h6v1h-6zM0 1h1v1h-1zM7 1h1v1h-1zM0 2h1v1h-1zM2 2h1v1h-1zM5 2h1v1h-1zM7 2h1v1h-1zM0 3h1v1h-1zM2 3h1v1h-1zM5 3h1v1h-1zM7 3h1v1h-1zM0 4h1v1h-1zM7 4h1v1h-1zM0 5h1v1h-1zM3 5h2v1h-2zM7 5h1v1h-1zM0 6h1v1h-1zM7 6h1v1h-1zM1 7h6v1h-6z";

/** `size` in px: the face stays 16px (2px cells), centered in a larger box. */
export function PixelAgentIcon({ size = 16, className }: { size?: number; className?: string }) {
  const pad = Math.max(0, (size - 16) / 4);
  return (
    <svg
      width={size}
      height={size}
      viewBox={`${-pad} ${-pad} ${8 + 2 * pad} ${8 + 2 * pad}`}
      fill="currentColor"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={className}
      // Not data-icon: a PickerTriggerButton sizes every data-icon to 1em, which would blur its cells.
      data-pixel-agent=""
    >
      <path d={PIXEL_AGENT_PATH} />
    </svg>
  );
}
