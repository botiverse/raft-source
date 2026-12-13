import { useCallback, useEffect, useState } from "react";
import type { RefObject } from "react";

/**
 * Full screen for a player: `target` (the picture with its bar) fills the screen, or leaves it. In
 * Raft Desktop full screen takes the whole window (raft-design patterns/video.md).
 */
export function useVideoFullscreen(target: RefObject<HTMLElement | null>): { fullscreen: boolean; toggleFullscreen: () => void } {
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const doc = target.current?.ownerDocument;
    if (!doc) return undefined;
    const sync = () => setFullscreen(Boolean(target.current) && doc.fullscreenElement === target.current);
    doc.addEventListener("fullscreenchange", sync);
    return () => doc.removeEventListener("fullscreenchange", sync);
  }, [target]);
  const toggleFullscreen = useCallback(() => {
    const element = target.current;
    const doc = element?.ownerDocument;
    if (!element || !doc) return;
    if (doc.fullscreenElement === element) void doc.exitFullscreen?.().catch(() => {});
    else void element.requestFullscreen?.().catch(() => {});
  }, [target]);
  return { fullscreen, toggleFullscreen };
}
