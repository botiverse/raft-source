/**
 * A panel shown inside a phone sheet, raft-ui's DrawerContent, paints nothing of its own there.
 * The sheet is one surface from the grab handle down, `layer-popover`, with the handle, the head,
 * the content and the foot on it, and only seams between them (DS Drawer, "DrawerContent"; Color,
 * layers). raft-ui's Panel parts do it themselves since 0.105.1 (PanelHeader, PanelFooter; raft-design
 * #1451): this class is for the app's own surfaces, the Artifact panels' columns (`layer-card`) and
 * the sheet's talk bar (`layer-canvas`), which in dark mode laid bands over the sheet's surface
 * (artin, #proj-workspace:#434). Beside the page the same panel keeps its column's surfaces.
 */
export const ON_SHEET_SURFACE_CLASS = "in-data-[slot=drawer-content]:bg-transparent";
