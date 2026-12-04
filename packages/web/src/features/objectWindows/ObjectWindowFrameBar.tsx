import type { ReactNode } from "react";
import { IconTile } from "@botiverse/raft-ui";
import { WINDOW_TITLE_BAR } from "./objectWindowTitleBar";

/**
 * Shared non-interactive 36px draggable frame bar for Raft Desktop object
 * windows (direction A, raft-design "Raft Chat › 桌面应用 › 在独立窗口里打开的对象").
 * Uses the main window's frame tokens (`--layer-frame` / `--foreground-on-frame`),
 * leaves window controls clear via `data-raft-titlebar` (`titleBar.css`), and
 * contains no interactive controls so dragging and double-clicking to maximize
 * match a native title bar.
 */
export function ObjectWindowFrameBar({
  icon,
  iconKind = "tile",
  title,
  testId = "object-window-frame-bar",
}: {
  icon: ReactNode;
  /** `"tile"` wraps glyph icons in `IconTile sm` (27px); `"avatar"` passes avatar stickers straight through without double-boxing. */
  iconKind?: "tile" | "avatar";
  title: ReactNode;
  testId?: string;
}) {
  return (
    <div
      {...WINDOW_TITLE_BAR}
      data-testid={testId}
      className="flex h-[36px] shrink-0 items-center gap-2 border-b border-line-seam bg-layer-frame px-3 text-foreground-on-frame select-none"
    >
      {iconKind === "avatar"
        ? <span aria-hidden className="flex shrink-0">{icon}</span>
        : <IconTile size="sm">{icon}</IconTile>}
      <span className="min-w-0 truncate text-callout font-semibold">{title}</span>
    </div>
  );
}
