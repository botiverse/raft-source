import { useEffect, useLayoutEffect, useRef } from "react";
import { useOwnerDocument } from "../../utils/ownerDocument";

/**
 * Task v2: creating a task is sending a message (design "新建任务 = 发一条消息").
 * The "+" on a channel's Tasks card writes the task in that channel's own
 * composer: As task on, the input focused. Each composer that offers As task
 * says so here for its channel (scoped to its ownerDocument so a Chat object
 * window targets its own composer rather than the main window's).
 */
type TurnOnTaskMode = () => void;

interface ComposerTaskTarget {
  doc: Document;
  turnOn: TurnOnTaskMode;
}

const targets = new Map<string, ComposerTaskTarget[]>();

/**
 * Turns on As task in `channelId`'s composer (when `ownerDocument` is supplied,
 * strictly within that document so a Chat object window never mutates the main
 * window's composer) and focuses it. False when no matching composer offering
 * As task is mounted (the caller falls back to the New task dialog).
 */
export function requestComposerTaskMode(channelId: string, ownerDocument?: Document): boolean {
  const list = targets.get(channelId);
  if (!list || list.length === 0) return false;
  const target = ownerDocument
    ? [...list].reverse().find((entry) => entry.doc === ownerDocument)
    : list[list.length - 1];
  if (!target) return false;
  target.turnOn();
  return true;
}

/** A composer offering As task for `channelId` (null: it offers none). */
export function useComposerTaskModeTarget(channelId: string | null, turnOn: TurnOnTaskMode): void {
  const ownerDocument = useOwnerDocument();
  const latest = useRef(turnOn);
  useLayoutEffect(() => {
    latest.current = turnOn;
  }, [turnOn]);
  useEffect(() => {
    if (!channelId) return;
    const target: ComposerTaskTarget = { doc: ownerDocument, turnOn: () => latest.current() };
    targets.set(channelId, [...(targets.get(channelId) ?? []), target]);
    return () => {
      const rest = (targets.get(channelId) ?? []).filter((t) => t !== target);
      if (rest.length > 0) targets.set(channelId, rest);
      else targets.delete(channelId);
    };
  }, [channelId, ownerDocument]);
}
