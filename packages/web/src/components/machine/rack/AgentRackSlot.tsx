import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, PointerEvent as ReactPointerEvent } from "react";
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from "@botiverse/raft-ui";
import { useAgentDisplayState } from "../../../store/agentStore";
import type { Agent } from "../../../store/agentStore";
import { useProfileStore } from "../../../store/profileStore";
import { openConversationAgentActivity } from "../../../utils/profilePanelUrl";
import AgentActivityDot from "../../agent/AgentActivityDot";
import ProfilePreviewCardContent from "../../message/DeferredProfilePreviewCardContent";
import AvatarSlot from "../../ui/AvatarSlot";

/** The drag payload type for an agent slot (one agent at a time). */
export const AGENT_SLOT_DRAG_TYPE = "application/x-raft-agent-id";

const PREVIEW_HOVER_DELAY_MS = 200;
const POINTER_FOCUS_GUARD_MS = 600;

/**
 * One agent on a computer row: its avatar with the activity light on the
 * corner (the sidebar's AgentActivityDot). It behaves like a message-list
 * avatar: hovering shows the same profile preview card with the same delays,
 * and clicking (or tapping on a phone) opens the agent's profile. Draggable
 * onto another computer's row when the viewer may move it (`draggable`).
 *
 * The Base UI PreviewCard mounts lazily after the 200ms hover/focus delay so
 * rendering 100+ agent slots on the Computers page avoids mounting idle
 * PreviewCard roots during initial paint.
 */
export function AgentRackSlot({
  agent,
  draggable,
  dimmed = false,
  onDragStart,
  onDragEnd,
}: {
  agent: Agent;
  draggable: boolean;
  /** The agent's computer is offline: the slot reads as away. */
  dimmed?: boolean;
  onDragStart?: (agent: Agent) => void;
  onDragEnd?: () => void;
}) {
  const previewActionsRef = useRef<{ close: () => void; unmount: () => void } | null>(null);
  const [previewState, setPreviewState] = useState<{ engaged: boolean; defaultOpen: boolean }>({
    engaged: false,
    defaultOpen: false,
  });
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDownRef = useRef(false);
  const restoreFocusRef = useRef(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const displayState = useAgentDisplayState(agent.id, agent);
  const name = agent.displayName || agent.name;

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearHoverTimer();
    if (pointerDownTimerRef.current !== null) {
      clearTimeout(pointerDownTimerRef.current);
      pointerDownTimerRef.current = null;
    }
  }, [clearHoverTimer]);

  useLayoutEffect(() => {
    if (!previewState.engaged || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const node = buttonRef.current;
    if (node && document.activeElement !== node) {
      node.focus({ preventScroll: true });
    }
  }, [previewState.engaged]);

  const armPointerGuard = useCallback((durationMs: number) => {
    pointerDownRef.current = true;
    if (pointerDownTimerRef.current !== null) clearTimeout(pointerDownTimerRef.current);
    pointerDownTimerRef.current = setTimeout(() => {
      pointerDownTimerRef.current = null;
      pointerDownRef.current = false;
    }, durationMs);
  }, []);

  // Close the card before moving anywhere, or it stays over the destination.
  const openProfile = useCallback(() => {
    clearHoverTimer();
    previewActionsRef.current?.close();
    useProfileStore.getState().openProfile("agent", agent.id);
  }, [agent.id, clearHoverTimer]);
  const openActivity = useCallback((agentId: string) => {
    previewActionsRef.current?.close();
    openConversationAgentActivity(useProfileStore.getState().openProfile, agentId);
  }, []);
  const handleDragStart = useCallback((event: DragEvent<HTMLButtonElement>) => {
    clearHoverTimer();
    event.dataTransfer.setData(AGENT_SLOT_DRAG_TYPE, agent.id);
    event.dataTransfer.effectAllowed = "move";
    previewActionsRef.current?.close();
    onDragStart?.(agent);
  }, [agent, clearHoverTimer, onDragStart]);
  const dragProps = useMemo(() => (draggable
    ? { draggable: true, onDragStart: handleDragStart, onDragEnd }
    : {}), [draggable, handleDragStart, onDragEnd]);

  const handleIdlePointerEnter = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === "touch") return;
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null;
      restoreFocusRef.current = false;
      setPreviewState({ engaged: true, defaultOpen: true });
    }, PREVIEW_HOVER_DELAY_MS);
  }, [clearHoverTimer]);

  const handleIdlePointerDown = useCallback(() => {
    clearHoverTimer();
    armPointerGuard(POINTER_FOCUS_GUARD_MS);
  }, [armPointerGuard, clearHoverTimer]);

  const handleIdlePointerUp = useCallback(() => {
    armPointerGuard(80);
  }, [armPointerGuard]);

  const handleIdleFocus = useCallback(() => {
    if (pointerDownRef.current) return;
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null;
      restoreFocusRef.current = true;
      setPreviewState({ engaged: true, defaultOpen: true });
    }, PREVIEW_HOVER_DELAY_MS);
  }, [clearHoverTimer]);

  const handlePreviewOpenChange = useCallback((open: boolean) => {
    if (!open) {
      setPreviewState((current) => (current.defaultOpen ? { ...current, defaultOpen: false } : current));
    }
  }, []);

  const buttonClassName = `relative z-raised shrink-0 rounded-control outline-none group/avatar-trigger focus-visible:shadow-focus ${draggable ? "cursor-grab active:cursor-grabbing" : ""} ${dimmed ? "opacity-dimmed grayscale" : ""}`;
  const avatar = (
    <AvatarSlot
      context="compact-row"
      type="agent"
      agentAvatarUrl={agent.avatarUrl}
      badge={<AgentActivityDot agentId={agent.id} size="sm" />}
    />
  );

  if (!previewState.engaged) {
    return (
      <button
        ref={buttonRef}
        type="button"
        aria-label={name}
        onClick={openProfile}
        onPointerEnter={handleIdlePointerEnter}
        onPointerLeave={clearHoverTimer}
        onPointerDown={handleIdlePointerDown}
        onPointerUp={handleIdlePointerUp}
        onPointerCancel={handleIdlePointerUp}
        onFocus={handleIdleFocus}
        onBlur={clearHoverTimer}
        data-testid={`rack-slot-${agent.id}`}
        data-agent-activity={displayState.activity}
        className={buttonClassName}
        {...dragProps}
      >
        {avatar}
      </button>
    );
  }

  return (
    <PreviewCard defaultOpen={previewState.defaultOpen} onOpenChange={handlePreviewOpenChange} actionsRef={previewActionsRef}>
      <PreviewCardTrigger
        delay={PREVIEW_HOVER_DELAY_MS}
        closeDelay={120}
        render={(
          <button
            ref={buttonRef}
            type="button"
            aria-label={name}
            onClick={openProfile}
            data-testid={`rack-slot-${agent.id}`}
            data-agent-activity={displayState.activity}
            className={buttonClassName}
            {...dragProps}
          />
        )}
      >
        {avatar}
      </PreviewCardTrigger>
      <PreviewCardContent sideOffset={6}>
        <ProfilePreviewCardContent
          mentionType="agent"
          mentionId={agent.id}
          fallbackAgent={agent}
          onOpenAgentActivity={openActivity}
        />
      </PreviewCardContent>
    </PreviewCard>
  );
}
