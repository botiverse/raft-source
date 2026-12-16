import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { COMPOSER_LIST_STRIP_ATTR } from "../../components/message/composerHost";
import { useShortcutLayer } from "../shortcuts/useShortcutLayer";

// raft-ui's --ease-slide (the Web Animations API takes no CSS variable), and
// the DS's panel duration (a narrow dialog's entry).
const EASE_SLIDE = "cubic-bezier(0.32, 0.72, 0, 1)";
const MOTION_MS = 280;

/** The message list the expanded composer grows over: the host's element marked COMPOSER_LIST_STRIP_ATTR right before one of the frame's ancestors. */
export function findListStrip(from: HTMLElement | null): HTMLElement | null {
  for (let el: HTMLElement | null = from; el; el = el.parentElement) {
    const previous = el.previousElementSibling;
    if (previous instanceof HTMLElement && previous.hasAttribute(COMPOSER_LIST_STRIP_ATTR)) return previous;
  }
  return null;
}

/**
 * The expanded composer (#triage:#615, Kirby e7362d07): a conversation's
 * composer grown over its own message list, for a long message. Desktop
 * only (a phone's composer already grows and its keyboard takes half the
 * screen). It belongs to one conversation: another channel in the same
 * composer starts collapsed. Esc collapses it while focus is in its frame,
 * after anything open inside (a suggestion list) has taken its own Esc.
 *
 * Motion (#triage:#629, cindyz): Expand slides the list's height from where
 * it was down to the strip, 280ms ease-slide, so the composer's top edge
 * rises with it; with reduced motion it is instant. Collapse is instant: a
 * list growing frame by frame mounts rows above and the timeline stops
 * following its end (the strip then showed the oldest messages on the next
 * Expand). Only a person's Expand moves: another conversation's composer
 * simply starts collapsed.
 */
export function useComposerExpand({ enabled, channelId, frameRef }: {
  /** The host opted in (`MessageInput expandable`) and the composer is the full one. */
  enabled: boolean;
  channelId: string;
  frameRef: RefObject<HTMLElement | null>;
}): { canExpand: boolean; expanded: boolean; toggle: () => void; collapse: () => void } {
  const desktop = useMediaQuery("(min-width: 768px)");
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const canExpand = enabled && desktop;
  const [expandedChannelId, setExpandedChannelId] = useState<string | null>(null);
  const expanded = canExpand && expandedChannelId === channelId;
  /** The list and its height just before a person's Expand: the motion's start. */
  const motionFrom = useRef<{ strip: HTMLElement; height: number } | null>(null);
  const noteMotionStart = useCallback(() => {
    const strip = findListStrip(frameRef.current);
    motionFrom.current = strip ? { strip, height: strip.getBoundingClientRect().height } : null;
  }, [frameRef]);
  const collapse = useCallback(() => {
    motionFrom.current = null;
    setExpandedChannelId(null);
  }, []);
  const toggle = useCallback(() => {
    if (canExpand && !expanded) noteMotionStart();
    else motionFrom.current = null;
    setExpandedChannelId((current) => (current === channelId ? null : channelId));
  }, [canExpand, channelId, expanded, noteMotionStart]);
  useLayoutEffect(() => {
    const from = motionFrom.current;
    motionFrom.current = null;
    if (!from || reducedMotion || !from.strip.isConnected || typeof from.strip.animate !== "function") return;
    const to = from.strip.getBoundingClientRect().height;
    if (Math.abs(to - from.height) < 1) return;
    // Out of the flex sizing while it runs, so the height alone decides; the
    // list's own classes take over again at the end, at the same height.
    const frame = (height: number) => ({ height: `${height}px`, flexGrow: 0, flexShrink: 0, flexBasis: "auto" });
    const animation = from.strip.animate([frame(from.height), frame(to)], { duration: MOTION_MS, easing: EASE_SLIDE });
    return () => animation.cancel();
  }, [expanded, reducedMotion]);
  // A layer (dispatcher.ts): a menu opened over the composer is innermost and
  // takes Esc first; a suggestion list prevents it, which this layer respects.
  useShortcutLayer("panel", expanded, {
    onEscape: (event) => {
      const target = event.target;
      if (!(target instanceof Node) || !frameRef.current?.contains(target)) return false;
      collapse();
    },
  });
  return { canExpand, expanded, toggle, collapse };
}
