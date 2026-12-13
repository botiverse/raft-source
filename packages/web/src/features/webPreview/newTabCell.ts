/** A cell of a New tab page: its fill on the list cell's shape, its hover and press, and the keyboard's ring. */
export const NEW_TAB_CELL = [
  "group/cell relative isolate min-w-0 outline-none",
  "before:pointer-events-none before:absolute before:inset-0 before:z-below before:rounded-(--radius-control) before:content-['']",
  "hover:before:bg-fill-cell-hover active:before:bg-fill-cell-press",
  "focus-visible:keyboard:before:inset-ring-2 focus-visible:keyboard:before:inset-ring-foreground",
].join(" ");
