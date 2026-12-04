// 🍻 joined as the eighth, after ✅ (huxijin, 2026-11-26, #proj-raft-ui:#313).
export const QUICK_REACTION_EMOJIS = ["👍", "❤️", "🎉", "👀", "🔥", "😂", "✅", "🍻"] as const;

/** How long the pointer rests on the toolbar's reaction button before the picker opens. */
export const REACTION_HOVER_OPEN_DELAY_MS = 500;
/** The button's hint ("hover for more reactions") shows before the picker replaces it. */
export const QUICK_REACTION_HINT_DELAY_MS = 250;

/**
 * The hover reaction bar's popup (a raft-ui PopoverContent): one row. raft-ui's popover panel is a flex column (0.106.0),
 * so the bar sets the row direction itself; the buttons sit directly in the popup.
 */
export const QUICK_REACTION_BAR_POPUP_CLASS = "min-w-0 flex-row items-center gap-0.5 p-1 [[data-anchor-hidden]_&]:invisible [[data-anchor-hidden]_&]:pointer-events-none";
