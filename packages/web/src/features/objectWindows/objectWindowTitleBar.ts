/**
 * Shared title-bar marker for object windows (features/objectWindows, direction A):
 * `titleBar.css` pads a `data-raft-titlebar` row clear of the window controls
 * (from `objectWindowChrome.ts`) and makes it the drag region.
 * Kept in a plain `.ts` module so `.tsx` component files export only components.
 */
export const WINDOW_TITLE_BAR = { "data-raft-titlebar": "" } as const;
