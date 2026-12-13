import { useEffect, useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import { useOwnerDocument } from "../../utils/ownerDocument";
import { registerShortcutHandler } from "./dispatcher";
import type { ShortcutHandler, ShortcutPhase } from "./dispatcher";

export interface UseShortcutOptions {
  /** Off while false: the key goes on as if this component weren't there. Default true. */
  enabled?: boolean;
  /**
   * The element marked with the command's scope (`data-shortcut-scope`) that this handler belongs to: of two
   * surfaces with the same scope, only the one the key is pressed in (or was last clicked) runs.
   */
  scopeRef?: RefObject<Element | null>;
  /**
   * Offered the key wherever the focus is while enabled (after the focused scopes, before global): a page or a
   * text selection that holds no focus of its own.
   */
  ambient?: boolean;
  /**
   * When the key is offered (dispatcher.ts RegistrationOptions `phase`). Default "capture": before the page's own
   * handlers, so an overlay that stops the key can't swallow it, while a field, menu or list keeps the keys it owns.
   * "bubble": after them, as before #triage:#727; shrink-only (tests/fixtures/shortcutBubblePhaseDebt.ts).
   */
  phase?: ShortcutPhase;
}

/**
 * Handle registry command `id` while mounted, through the one keydown dispatcher (dispatcher.ts): it matches the
 * command's keys for this platform, with the person's change applied (overrides.ts), skips IME composition, offers
 * the key to the open layers, then the focused scope, then ambient handlers, then global, and calls preventDefault
 * once a handler takes it. The latest handler is always the one called; registering doesn't change with it.
 * Return false from the handler for "not mine".
 */
export function useShortcut(id: string, handler: ShortcutHandler, { enabled = true, scopeRef, ambient = false, phase = "capture" }: UseShortcutOptions = {}): void {
  const handlerRef = useRef(handler);
  const enabledRef = useRef(enabled);
  // In the commit, as useShortcutLayer does: a key never reaches a handler older than what is drawn.
  useLayoutEffect(() => {
    handlerRef.current = handler;
    enabledRef.current = enabled;
  });
  // Keys typed in the document this component is drawn in (an object window's, features/objectWindows).
  const doc = useOwnerDocument();
  useEffect(() => registerShortcutHandler(id, () => handlerRef.current, {
    enabled: () => enabledRef.current,
    node: scopeRef ? () => scopeRef.current : undefined,
    ambient,
    doc,
    phase,
  }), [id, scopeRef, ambient, doc, phase]);
}
