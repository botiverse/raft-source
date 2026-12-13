import { useCallback } from "react";
import type { KeyboardEvent } from "react";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import { isApplePlatform } from "../../utils/keyboardShortcuts";
import { useBrowserTabsStore } from "./browserTabsStore";
import { hasBrowserFind } from "./browserViews";

/**
 * The shell's find keys (apps/desktop webPreviewCommands.ts), with the keyboard in Raft's part of the tab instead of
 * the page (the address field, the find field): Mod+F, Mod+G and Mod+Shift+G, and F3 and Shift+F3 off macOS. A shell
 * with pane keys (raftDesktop.paneFocus) takes them before they get here and hands them over as commands; this stays
 * for a shell that predates it (none of these keys is a menu accelerator, so they reach the page there).
 *
 * Returns the key handler: true when it took the key (and prevented its default), false when the key is someone
 * else's (the next or previous match with no search to step through included).
 */
export function useBrowserFindKeys(bridge: DesktopWebPreviewTabsBridge, conversationId: string, frontId: string | null, frontHasPage: boolean): (event: KeyboardEvent<HTMLElement>) => boolean {
  const find = useBrowserTabsStore((s) => s.find[conversationId]);
  const openFind = useBrowserTabsStore((s) => s.openFind);
  const stepFind = useBrowserTabsStore((s) => s.stepFind);
  const canFind = hasBrowserFind(bridge);
  return useCallback((event: KeyboardEvent<HTMLElement>) => {
    const apple = isApplePlatform(navigator.platform);
    const mod = apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    const letter = mod && !event.altKey ? (event.key?.toLowerCase() ?? "") : "";
    const f3 = !apple && event.key === "F3" && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (!(canFind && frontId !== null && frontHasPage && ((letter === "f" && !event.shiftKey) || letter === "g" || f3))) return false;
    // The next or previous match with no search to step through is left alone: the key is someone else's.
    if (letter !== "f" && !(find?.tabId === frontId && find.text !== "")) return false;
    event.preventDefault();
    if (letter === "f") openFind(conversationId, frontId);
    else stepFind(conversationId, frontId, !event.shiftKey);
    return true;
  }, [canFind, conversationId, find, frontHasPage, frontId, openFind, stepFind]);
}
