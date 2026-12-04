/**
 * The Raft Design System scrim: the dim behind every modal surface. It is
 * raft-ui's Dialog overlay (`bg-layer-backdrop`: oklch(0 0 0 / 0.651) light,
 * 0.6 dark; no blur). Its colour and opacity are the same everywhere; whether
 * it moves follows its layer (Jasper, 2026-10-21): under a centred dialog it
 * appears at once, like the dialog; under a sheet or drawer it fades in with
 * the slide (index.css). raft-ui draws its own for Dialog, AlertDialog, Drawer
 * and Lightbox from the same token; a page slock draws itself (a preview page
 * of a dialog) uses this class.
 */
export const SCRIM_CLASS = "bg-layer-backdrop";
