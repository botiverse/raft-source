import type { ReactNode } from "react";

import ColumnResizeHandle from "../../components/ui/ColumnResizeHandle";
import { COLUMN_BOUNDS, MAIN_COLUMN_MIN_WIDTH } from "../../lib/panelBounds";
import { useColumnWidth } from "../../store/columnWidthStore";

/**
 * The viewer's side column (the comment list, comment mode's review in its place, the Files panel,
 * and the Markdown comment margin — #proj-workspace:#447): beside the content, a column whose width
 * is dragged on its left seam (#proj-workspace:#328) and remembered (`artifactComments`: default 340,
 * min 280, max leaving 360 for content); over the content where the viewer is narrow (`cover`), no seam.
 */
export function ArtifactSideColumn({
  id,
  cover,
  borderless = false,
  className,
  ariaLabel,
  dataGround,
  children,
}: {
  id: string;
  cover: boolean;
  /** Markdown margin sits on the page's own ground with no resting hairline; the drag handle draws on hover/drag/focus. */
  borderless?: boolean;
  className?: string;
  ariaLabel?: string;
  dataGround?: string;
  children: ReactNode;
}) {
  const width = useColumnWidth("artifactComments");
  return (
    <aside
      id={id}
      aria-label={ariaLabel}
      data-ground={dataGround}
      className={[
        cover ? "absolute inset-0 z-cover flex" : borderless ? "relative flex shrink-0" : "relative flex shrink-0 border-s border-line-seam",
        className ?? "",
      ].filter(Boolean).join(" ")}
      style={cover ? undefined : { width: `max(${COLUMN_BOUNDS.artifactComments.min}px, min(${width}px, 100% - ${MAIN_COLUMN_MIN_WIDTH}px))` }}
      data-testid={id}
    >
      {cover ? null : <ColumnResizeHandle column="artifactComments" edge="left" ownBorder={!borderless} outsideRow />}
      {children}
    </aside>
  );
}
