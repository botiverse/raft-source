import { UserPlus } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import type { PendingMentionAction } from "../../store/messageStore";
import { Button, Card, Separator } from "@botiverse/raft-ui";
import { LOUNGE_AGENT_EXCLUDED_REASON, PendingMentionActionStripRow, pendingMentionCanAdd } from "./PendingMentionActionStripRow";
import { pendingMentionTargetDisplayName } from "./mentionLabel";
import { channelDisplayName } from "../agent/channelDisplayName";
import { useToastViewportFlowNotice } from "../toastViewportBottom";
import { attachFloatingComposerCard } from "./composerFloatingCard";

export type PendingMentionActionLocalState = "notified" | "added";

/**
 * Hints above the composer float; they never move the composer (raft-design, artin + Lagoon,
 * #proj-mobile:7ebe2479; the App's mobile#6817). The card sits directly on the composer: its bottom
 * on the composer's top (8px above the composer column's top edge, the composer's own pt-2; the
 * column is `relative`), where the status row would be, with the float elevation to part it from
 * the messages under it. One hint at a time: while the card shows, the status row (who is typing or
 * working, a failed turn) is hidden and comes back once the card goes (composerFloatingCard.ts).
 * A pure float: the list makes no room for it, so it may cover the end of the newest message while
 * it shows (artin 689f3625). Back to bottom rises above it, and it counts as part of the page's
 * bottom: a toast stacks above it. In the expanded composer, which fills the panel and has no list
 * under it to float over, it stays in the column's flow with its 8px under it, as before.
 */
const PENDING_MENTION_FLOAT_CLASS = [
  "@container w-full px-3 py-2.5",
  "absolute inset-x-0 bottom-full z-float mb-2 shadow-float",
  "[[data-composer-expanded]_&]:static [[data-composer-expanded]_&]:mb-2 [[data-composer-expanded]_&]:shadow-none",
].join(" ");

interface PendingMentionActionStripProps {
  actions: PendingMentionAction[];
  actionState: Record<string, PendingMentionActionLocalState>;
  actionRemoving: Record<string, boolean>;
  actionExecuting: Record<string, PendingMentionActionLocalState>;
  channelName: string;
  /** Why the last add or notify did not go through (MessageInput's mention-action notice): shown at the top of the card. */
  notice?: string;
  /** The names the sent message resolves its mentions with (buildMentionMap), to name a target as that message does. */
  mentionMap?: Parameters<typeof pendingMentionTargetDisplayName>[1];
  onMarkAction: (resolutionId: string, state: PendingMentionActionLocalState) => void;
  onAddAllActions: (resolutionIds: string[]) => void;
  onDismissAction: (resolutionId: string) => void;
}

export function PendingMentionActionStrip({
  actions,
  actionState,
  actionRemoving,
  actionExecuting,
  channelName,
  notice,
  mentionMap,
  onMarkAction,
  onAddAllActions,
  onDismissAction,
}: PendingMentionActionStripProps) {
  const { formatMessage } = useIntl();
  const addableResolutionIds = useMemo(() => actions
    .filter((action) => (
      pendingMentionCanAdd(action)
      && action.reason !== LOUNGE_AGENT_EXCLUDED_REASON
      && !actionState[action.resolutionId]
      && !actionRemoving[action.resolutionId]
    ))
    .map((action) => action.resolutionId), [actions, actionState, actionRemoving]);
  const showAddAll = addableResolutionIds.length > 1;
  const isAddingAll = addableResolutionIds.some((resolutionId) => Boolean(actionExecuting[resolutionId]));
  const channelLabel = channelDisplayName({ name: channelName.replace(/^#/, "") }, { formatMessage }).label;
  const handleAddAllActions = useCallback(() => {
    onAddAllActions(addableResolutionIds);
  }, [onAddAllActions, addableResolutionIds]);
  const flowNoticeRef = useToastViewportFlowNotice();
  const cardRef = useCallback((card: HTMLDivElement | null) => {
    if (!card) return undefined;
    const unregister = flowNoticeRef(card);
    const detach = attachFloatingComposerCard(card);
    return () => {
      detach();
      unregister?.();
    };
  }, [flowNoticeRef]);

  return (
    <Card
      ref={cardRef}
      className={PENDING_MENTION_FLOAT_CLASS}
      data-testid="pending-mention-action-strip"
    >
      {notice ? (
        <div className={`rounded-control bg-fill-muted px-2.5 py-1.5 text-caption font-semibold text-foreground-muted ${actions.length > 0 ? "mb-2" : ""}`} data-testid="pending-mention-action-notice">
          {notice}
        </div>
      ) : null}
      <div className="flex flex-col gap-2 empty:hidden" data-testid="pending-mention-action-rows">
        {actions.map((action) => (
          <PendingMentionActionStripRow
            key={action.resolutionId}
            action={action}
            localState={actionState[action.resolutionId]}
            isRemoving={Boolean(actionRemoving[action.resolutionId])}
            executingState={actionExecuting[action.resolutionId]}
            channelLabel={channelLabel}
            targetDisplayName={mentionMap ? pendingMentionTargetDisplayName(action, mentionMap) : null}
            onMarkAction={onMarkAction}
            onDismissAction={onDismissAction}
          />
        ))}
      </div>
      {showAddAll && (
        <>
        <Separator className="mt-2" />
        <div
          className="flex justify-end pt-2"
          data-testid="pending-mention-action-footer"
        >
          <Button
            type="button"
            variant="outline"
            size="md"
            disabled={isAddingAll}
            onClick={handleAddAllActions}
          >
            <UserPlus size={12} />
            {formatMessage({ id: "message.pendingMention.addAll" })}
          </Button>
        </div>
        </>
      )}
    </Card>
  );
}
