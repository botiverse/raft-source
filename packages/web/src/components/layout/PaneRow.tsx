import type { ComponentProps } from "react";
import { cn } from "@botiverse/raft-ui/cn";

/**
 * A row of a pane's head that isn't a raft-ui PanelHeader: a strip under a
 * conversation's header (its announcement, a conversion under way), a web
 * page's address or find row. Its box, seam included, is the head height
 * every pane shares (`h-panel-header`, index.css: raft-ui's
 * `--shell-header-height`, as PanelHeader's), so beside another pane its seam
 * joins that pane's: the announcement strip was 41px against an Artifact's
 * 44px version row (#triage:#779).
 *
 * - `phone="line"`: on a phone, where nothing sits beside it, one 40px line
 *   under its seam (a strip stays one line there); the head height from md up.
 * - `phone="list"`: on a phone, the toolbar over a list (raft-ui
 *   `list-toolbar`, 49px with its seam); the head height from md up, where a
 *   list sits beside a conversation (Activity's filter row, #triage:#781: the
 *   list-toolbar height is the head's only with a mouse in a window at least
 *   600px tall, 44px beside a short window's 40px head).
 *
 * The box only: what it lays out inside (flex, gaps, padding) is the caller's
 * `className`; its height is not (tests/paneRow.guard.test.ts).
 */
const PHONE_HEIGHT = {
  head: "h-panel-header",
  line: "h-[calc(--spacing(10)+1px)] md:h-panel-header",
  list: "h-list-toolbar md:h-panel-header",
} as const;

export function PaneRow({ phone = "head", className, ...props }: ComponentProps<"div"> & {
  phone?: "head" | "line" | "list";
}) {
  return (
    <div
      data-pane-row=""
      className={cn(
        "relative shrink-0 border-b border-line-seam bg-layer-canvas",
        PHONE_HEIGHT[phone],
        className,
      )}
      {...props}
    />
  );
}
