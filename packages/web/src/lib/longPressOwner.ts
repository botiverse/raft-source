import { LONG_PRESS_OWNER_ATTRIBUTE, TOOLTIP_LONG_PRESS_ATTRIBUTE } from "@botiverse/raft-ui";
import { isElementNode } from "../utils/ownerDocument";

/**
 * Raft DS › Tooltip › Touch screens: a long press belongs to the layer that
 * owns it, and a tooltip takes it only when nothing else wants it. Spread
 * this on every element that runs its own touch long press (a row's touch
 * menu, a hold to select) or touch drag (a sortable item, a drag grip), so
 * the tooltips inside it leave the hold to it. raft-ui marks its own
 * (`ContextMenuTrigger`, sortable tabs, ...).
 */
export const LONG_PRESS_OWNER_PROPS: { readonly [LONG_PRESS_OWNER_ATTRIBUTE]: "" } = { [LONG_PRESS_OWNER_ATTRIBUTE]: "" };

/** The owner props when `owns` is true, none otherwise (a row with no touch menu). */
export function longPressOwnerProps(owns: boolean): { readonly [LONG_PRESS_OWNER_ATTRIBUTE]?: "" } {
  return owns ? LONG_PRESS_OWNER_PROPS : {};
}

/**
 * A touch that starts inside a tooltip trigger that takes the hold back
 * (`openOnLongPress`: a disabled button whose reason must show inside an
 * owner). An owner's own DOM touch listener skips it; raft-ui already stops
 * the React `touchstart` there.
 */
export function startsInTooltipLongPress(target: EventTarget | null): boolean {
  return isElementNode(target) && target.closest(`[${TOOLTIP_LONG_PRESS_ATTRIBUTE}]`) !== null;
}
