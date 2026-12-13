import type { MouseEvent as ReactMouseEvent } from "react";

import { isElementNode } from "../../utils/ownerDocument";
import type { OpenOptions } from "../openObject";

/**
 * The element an open started from: `triggerEl`, else the trigger's
 * `currentTarget` (with React's event, the element whose handler runs). Any
 * window's element.
 */
export function triggerElementOf(opts: OpenOptions): Element | null {
  if (opts.triggerEl) return opts.triggerEl;
  const target = opts.trigger?.currentTarget;
  return isElementNode(target) ? target : null;
}

/** A mouse click (not a key press), React's or the DOM's, read by shape: an object window's events come from another realm. */
export function mouseTriggerOf(opts: OpenOptions): MouseEvent | ReactMouseEvent | null {
  const trigger = opts.trigger;
  return trigger && "button" in trigger ? trigger : null;
}

/**
 * Whether the open started inside an object window (features/objectWindows),
 * whose surfaces the main window's app renders into another document: what
 * components read from useObjectWindow, known here from the trigger element
 * (none: the main window).
 */
export function startedInObjectWindow(opts: OpenOptions): boolean {
  const el = triggerElementOf(opts);
  return el !== null && typeof document !== "undefined" && el.ownerDocument !== document;
}
