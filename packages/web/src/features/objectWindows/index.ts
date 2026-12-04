// Object windows (#337): open a platform object in a window of its own in Raft
// Desktop (objectWindowStore.ts). The public entry, for core and for an app's
// kind (Artifacts' mini viewer, Chat windows): register a kind, open and close
// its windows, read the window a component is drawn in. ObjectWindowsHost is
// mounted once above MainLayout at the signed-in shell level.

export {
  MAX_OBJECT_WINDOWS,
  canOpenObjectWindows,
  closeAllObjectWindows,
  closeObjectWindow,
  focusedObjectWindow,
  objectWindowServerOf,
  openObjectWindow,
  openObjectWindowDetailed,
  openObjectWindowInMain,
  registerObjectWindowKind,
  reloadObjectWindow,
  replaceObjectWindowObject,
  resetObjectWindowPinchZoom,
  setObjectWindowTitle,
} from "./objectWindowStore";
export type {
  ObjectWindowKind,
  ObjectWindowRender,
  ObjectWindowRenderProps,
  ObjectWindowServer,
  OpenObjectWindowOptions,
  OpenObjectWindowResult,
  ReplaceObjectWindowOptions,
} from "./objectWindowStore";
export { useObjectWindow } from "./objectWindowContext";
export type { ObjectWindowContextValue } from "./objectWindowContext";
export { raiseMainWindow } from "./raiseMainWindow";
export { useObjectWindowEdge } from "./objectWindowEdge";
export { takeObjectWindowNavigationIntent } from "./objectWindowLinkRouting";
export { openInSystemBrowser } from "./systemBrowser";
export { ObjectWindowsHost } from "./ObjectWindowsHost";
export { ObjectWindowFrameBar } from "./ObjectWindowFrameBar";
export { ObjectWindowOpenInMainAction } from "./ObjectWindowOpenInMainAction";
export { ObjectWindowOtherServerPlaceholder } from "./ObjectWindowOtherServerPlaceholder";
export { isObjectWindowServerLive, resolveObjectWindowMainServer, useObjectWindowServer } from "./objectWindowServer";
export type { ObjectWindowServerState, ResolvedObjectWindowMainServer } from "./objectWindowServer";
export { registerObjectWindowServerLayout, useObjectWindowServerLayout } from "./objectWindowServerLayout";
export { WINDOW_TITLE_BAR } from "./objectWindowTitleBar";
export { canUseChatObjectWindow, useChatObjectWindowEnabled } from "./chatObjectWindowFlag";
export {
  CHAT_OBJECT_WINDOW_KIND,
  chatNewWindowShortcutMessageId,
  chatWindowPayloadOf,
  formatChatWindowTitle,
  isChatNewWindowClick,
  openChatInWindow,
  openChatInWindowOrWarn,
  replaceChatWindow,
  tryOpenChatInWindow,
  warnIfObjectWindowLimitReached,
} from "./chatWindowOpening";
export type { ChatWindowPayload, OpenChatWindowOptions, OpenChatWindowResult } from "./chatWindowOpening";
export {
  THREAD_OBJECT_WINDOW_KIND,
  canOpenActivityItemInNewWindow,
  onThreadWindowOpened,
  openThreadInWindow,
  openThreadInWindowOrWarn,
  threadWindowKey,
  threadWindowPayloadOf,
  tryOpenActivityItemInWindow,
  tryOpenThreadInWindow,
} from "./threadWindowOpening";
export type { OpenThreadWindowOptions, ThreadWindowPayload } from "./threadWindowOpening";
