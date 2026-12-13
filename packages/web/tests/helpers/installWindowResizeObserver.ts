// installResizeObserver, also on jsdom's window: a library that reads it from the element's own window
// (`element.ownerDocument.defaultView.ResizeObserver`, as react-resizable-panels does for raft-ui's PaneGrid) finds
// it there. Import it in a test that renders such a component (the workspace tabs shell's panes).
import "./installResizeObserver";

const view = typeof window === "undefined" ? undefined : (window as unknown as { ResizeObserver?: unknown });
if (view && typeof view.ResizeObserver === "undefined") view.ResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
