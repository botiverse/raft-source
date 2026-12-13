import { memo, useCallback, useState } from "react";
import { useIntl } from "react-intl";
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ScrollArea,
  TextLink,
} from "@botiverse/raft-ui";
import { QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { AgentFailedTurnNoticeWire } from "@botiverse/raft-shared";
import { deferredDialog } from "../../boot/deferredUi";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useAgentDisplayState } from "../../store/agentStore";
import { useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { activityPresence } from "../../utils/activity";
import AvatarSlot from "../ui/AvatarSlot";
import { PHONE_MEDIA_QUERY } from "../ui/NarrowDialog";
import AppTooltip from "../ui/Tooltip";
import { WorkingFaces } from "../layout/WorkingNowSummary";
import {
  retryConversationFailedTurn,
  useConversationFailedTurnStore,
} from "./conversationFailedTurnState";
import type { ResolvedFailedTurnRow } from "./conversationFailedTurnState";
import { failedTurnHintSeparator, formatFailedTurnNotice } from "./failedTurnCopy";
import type { FailedTurnActionKind } from "./failedTurnCopy";

const ResetAgentDialog = deferredDialog(() => import("../agent/ResetAgentDialog"));
const FailedTurnSignInButton = deferredDialog(() =>
  import("./FailedTurnSignInButton").then((mod) => ({ default: mod.FailedTurnSignInButton })),
);

const INLINE_ACTION_BTN_CLASS = "relative pointer-events-auto inline text-footnote font-semibold after:absolute after:-inset-x-1 after:-inset-y-3 sm:after:content-none";

const TOOLTIP_CONTENT_PROPS = { className: "max-w-[360px] break-words" } as const;

function ManagerSentenceWithTooltip({
  notice,
  sentence,
}: {
  notice: AgentFailedTurnNoticeWire;
  sentence: string;
}) {
  const rawDetail = useConversationFailedTurnStore((store) => store.rawDetailByTurnId[notice.turnId]);
  if (!notice.canManage || typeof rawDetail !== "string" || rawDetail.length === 0) {
    return <>{sentence}</>;
  }
  return (
    <AppTooltip content={rawDetail} contentProps={TOOLTIP_CONTENT_PROPS}>
      <span className="pointer-events-auto">{sentence}</span>
    </AppTooltip>
  );
}

function FailedTurnActionControl({
  row,
  action,
  actionLabel,
  retryAriaLabel,
  showViewLogs,
  retrying,
  mutedInkClassName,
  onAfterAction,
}: {
  row: ResolvedFailedTurnRow;
  action: FailedTurnActionKind | null;
  actionLabel: string | null;
  retryAriaLabel: string | null;
  showViewLogs: boolean;
  retrying: boolean;
  mutedInkClassName: string;
  onAfterAction?: () => void;
}) {
  const { formatMessage } = useIntl();
  const nav = useAppNavigate();
  const [resetOpen, setResetOpen] = useState(false);

  const handleRetry = useCallback(() => {
    void retryConversationFailedTurn({
      notice: row.notice,
      agentName: row.agentName,
      formatMessage,
    });
  }, [formatMessage, row.agentName, row.notice]);

  const handleOpenSettings = useCallback(() => {
    onAfterAction?.();
    nav.toAgentRuntimeSettings(row.agentId);
  }, [nav, onAfterAction, row.agentId]);

  const handleViewLogs = useCallback(() => {
    onAfterAction?.();
    nav.toAgentActivity(row.agentId);
  }, [nav, onAfterAction, row.agentId]);

  const handleOpenReset = useCallback(() => {
    setResetOpen(true);
  }, []);

  const handleCloseReset = useCallback(() => {
    setResetOpen(false);
    onAfterAction?.();
  }, [onAfterAction]);

  if (!action || !actionLabel) return null;

  return (
    <span className="inline">
      {action === "retry" ? (
        <TextLink
          type="button"
          variant="strong"
          disabled={retrying}
          aria-label={retryAriaLabel ?? undefined}
          data-testid={`failed-turn-retry-${row.agentId}`}
          onClick={handleRetry}
          className={INLINE_ACTION_BTN_CLASS}
        >
          {actionLabel}
        </TextLink>
      ) : action === "sign_in" ? (
        <FailedTurnSignInButton
          agentId={row.agentId}
          machineId={row.machineId}
          runtimeId={row.runtimeId}
          label={actionLabel}
          className={INLINE_ACTION_BTN_CLASS}
          onAfterAction={onAfterAction}
        />
      ) : action === "change_model" || action === "open_settings" ? (
        <TextLink
          type="button"
          variant="strong"
          data-testid={`failed-turn-action-${action}-${row.agentId}`}
          onClick={handleOpenSettings}
          className={INLINE_ACTION_BTN_CLASS}
        >
          {actionLabel}
        </TextLink>
      ) : action === "reset_session" ? (
        <>
          <TextLink
            type="button"
            variant="strong"
            data-testid={`failed-turn-action-reset-${row.agentId}`}
            onClick={handleOpenReset}
            className={INLINE_ACTION_BTN_CLASS}
          >
            {actionLabel}
          </TextLink>
          {resetOpen ? (
            <ResetAgentDialog
              agentId={row.agentId}
              agentName={row.agentName}
              canFullReset={false}
              initialMode="session"
              onClose={handleCloseReset}
            />
          ) : null}
        </>
      ) : null}
      {showViewLogs ? (
        <>
          <span aria-hidden="true" className={mutedInkClassName}>{" · "}</span>
          <TextLink
            type="button"
            variant="strong"
            data-testid={`failed-turn-view-logs-${row.agentId}`}
            onClick={handleViewLogs}
            className={INLINE_ACTION_BTN_CLASS}
          >
            {formatMessage({ id: "message.failedTurn.action.viewLogs" })}
          </TextLink>
        </>
      ) : null}
    </span>
  );
}

function FailedTurnPopoverRow({
  row,
  nowMs,
  mutedInkClassName,
  onClose,
}: {
  row: ResolvedFailedTurnRow;
  nowMs: number;
  mutedInkClassName: string;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const autoResumeEnabled = useServerFeatureFlag(QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY).enabled;
  const retrying = useConversationFailedTurnStore((store) => Boolean(store.retryingTurnIds[row.notice.turnId]));
  const displayState = useAgentDisplayState(row.agentId, row.agentStatus ? { status: row.agentStatus } : undefined);
  const formatted = formatFailedTurnNotice(formatMessage, row.notice, row.agentName, nowMs, {
    retrying,
    autoResumeEnabled,
  });
  return (
    <li
      data-testid={`failed-turn-popover-row-${row.agentId}`}
      className="flex items-start gap-3 px-4 py-2"
    >
      <AvatarSlot
        context="compact-row"
        type="agent"
        agentAvatarUrl={row.agentAvatarUrl}
        presence={activityPresence(displayState.activity, displayState.runningWorkers)}
      />
      <span className="flex min-w-0 flex-1 items-baseline justify-between gap-3 text-footnote text-foreground">
        <span className="min-w-0 flex-1 break-words">
          <ManagerSentenceWithTooltip notice={row.notice} sentence={formatted.sentence} />
          {formatted.othersHint ? (
            <>
              {failedTurnHintSeparator(formatted.sentence)}
              <span className={mutedInkClassName}>{formatted.othersHint}</span>
            </>
          ) : null}
        </span>
        {formatted.action ? (
          <span className="shrink-0">
            <FailedTurnActionControl
              row={row}
              action={formatted.action}
              actionLabel={formatted.actionLabel}
              retryAriaLabel={formatted.retryAriaLabel}
              showViewLogs={formatted.showViewLogs}
              retrying={retrying}
              mutedInkClassName={mutedInkClassName}
              onAfterAction={onClose}
            />
          </span>
        ) : null}
      </span>
    </li>
  );
}

function FailedTurnPopoverRows({
  rows,
  nowMs,
  mutedInkClassName,
  onClose,
}: {
  rows: readonly ResolvedFailedTurnRow[];
  nowMs: number;
  mutedInkClassName: string;
  onClose: () => void;
}) {
  return (
    <ul className="m-0 flex list-none flex-col p-0 py-1.5" data-testid="failed-turn-popover-list">
      {rows.map((row) => (
        <FailedTurnPopoverRow key={row.notice.turnId} row={row} nowMs={nowMs} mutedInkClassName={mutedInkClassName} onClose={onClose} />
      ))}
    </ul>
  );
}

/**
 * Failed turn notice segment placed at the start of the line floating above the composer
 * (before any working/typing segment, separated by ` · `).
 */
export const AgentFailedTurnSegment = memo(function AgentFailedTurnSegment({
  rows,
  nowMs,
  mutedInkClassName,
}: {
  rows: readonly ResolvedFailedTurnRow[];
  nowMs: number;
  /** The typing line's ink, reused for secondary "Others" guidance and separators. */
  mutedInkClassName: string;
}) {
  const { formatMessage } = useIntl();
  const autoResumeEnabled = useServerFeatureFlag(QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY).enabled;
  const isPhone = useMediaQuery(PHONE_MEDIA_QUERY);
  const retryingTurnIds = useConversationFailedTurnStore((store) => store.retryingTurnIds);
  const [listOpen, setListOpen] = useState(false);
  const openList = useCallback(() => setListOpen(true), []);
  const closeList = useCallback(() => setListOpen(false), []);

  if (rows.length === 0) return null;

  if (rows.length === 1) {
    const row = rows[0]!;
    const retrying = Boolean(retryingTurnIds[row.notice.turnId]);
    const formatted = formatFailedTurnNotice(formatMessage, row.notice, row.agentName, nowMs, {
      retrying,
      autoResumeEnabled,
    });
    return (
      <span
        data-testid="agent-failed-turn-single"
        className="inline-flex min-w-0 items-start gap-1.5"
      >
        <span className="mt-px shrink-0">
          <WorkingFaces items={rows} still testId="agent-failed-turn-faces" />
        </span>
        <span className="min-w-0 flex-1 break-words text-footnote text-foreground">
          <ManagerSentenceWithTooltip notice={row.notice} sentence={formatted.sentence} />
          {formatted.othersHint ? (
            <>
              {failedTurnHintSeparator(formatted.sentence)}
              <span className={mutedInkClassName} data-testid="agent-failed-turn-others">
                {formatted.othersHint}
              </span>
            </>
          ) : null}
          {formatted.action ? (
            <>
              {" "}
              <FailedTurnActionControl
                row={row}
                action={formatted.action}
                actionLabel={formatted.actionLabel}
                retryAriaLabel={formatted.retryAriaLabel}
                showViewLogs={formatted.showViewLogs}
                retrying={retrying}
                mutedInkClassName={mutedInkClassName}
              />
            </>
          ) : null}
        </span>
      </span>
    );
  }

  const triggerLabel = formatMessage({ id: "message.failedTurn.multipleTrigger" }, { count: rows.length });
  const popoverTitle = formatMessage({ id: "message.failedTurn.popoverTitle" });

  if (isPhone) {
    return (
      <span data-testid="agent-failed-turn-multiple" className="inline-flex min-w-0 items-center gap-1.5">
        <WorkingFaces items={rows} still testId="agent-failed-turn-faces" />
        <TextLink
          type="button"
          variant="strong"
          data-testid="agent-failed-turn-trigger"
          onClick={openList}
          className={INLINE_ACTION_BTN_CLASS}
        >
          {triggerLabel}
        </TextLink>
        <Drawer open={listOpen} onOpenChange={setListOpen} swipeDirection="down">
          <DrawerContent data-testid="agent-failed-turn-sheet">
            <DrawerHeader>
              <DrawerTitle>{popoverTitle}</DrawerTitle>
            </DrawerHeader>
            <DrawerBody className="px-0">
              <FailedTurnPopoverRows rows={rows} nowMs={nowMs} mutedInkClassName={mutedInkClassName} onClose={closeList} />
            </DrawerBody>
          </DrawerContent>
        </Drawer>
      </span>
    );
  }

  return (
    <span data-testid="agent-failed-turn-multiple" className="inline-flex min-w-0 items-center gap-1.5">
      <WorkingFaces items={rows} still testId="agent-failed-turn-faces" />
      <Popover open={listOpen} onOpenChange={setListOpen}>
        <PopoverTrigger
          data-testid="agent-failed-turn-trigger"
          render={<TextLink type="button" variant="strong" className={INLINE_ACTION_BTN_CLASS} />}
        >
          {triggerLabel}
        </PopoverTrigger>
        {listOpen ? (
          <PopoverContent
            side="top"
            align="start"
            role="dialog"
            aria-label={popoverTitle}
            className="w-[360px] p-0"
            data-testid="agent-failed-turn-popover"
          >
            <div className="flex min-h-11 items-center border-b border-line-seam px-4 py-2.5 text-headline">
              {popoverTitle}
            </div>
            <ScrollArea tabIndex={-1} className="max-h-[min(60vh,420px)]">
              <FailedTurnPopoverRows rows={rows} nowMs={nowMs} mutedInkClassName={mutedInkClassName} onClose={closeList} />
            </ScrollArea>
          </PopoverContent>
        ) : null}
      </Popover>
    </span>
  );
});
