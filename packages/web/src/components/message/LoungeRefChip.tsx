import { useCallback } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import type { Channel } from "../../store/channelStore";
import type { ThreadRefIntent } from "../../utils/threadRefNavigation";
import { loungeRefSuffix } from "../../utils/loungeRef";
import type { LoungeRefTarget, ResolvedLounge } from "../../utils/loungeRef";
import { AgentLoungeIcon, ensureLoungeChannel, useLoungeTitle } from "../agent/agentLounge";
import { ReferenceChip } from "./ReferenceChip";
import { ResolvingTaskRef } from "./MessageTaskRefChips";
import type { OpenTaskRef } from "./MessageTaskRefChips";

/**
 * "Kirby's Lounge" + what the ref adds (`:1a2b3c4d`, `:#7`, ` msg=…`): a
 * Lounge ref reads as the Lounge's title, its agent's current name, never as
 * the name typed (which may differ in case) or the Lounge's reserved slug.
 */
function useLoungeRefLabel(target: LoungeRefTarget, lounge: Pick<ResolvedLounge, "agentId">): string {
  const title = useLoungeTitle(lounge.agentId) ?? "";
  return `${title}${loungeRefSuffix(target)}`;
}

/**
 * A `lounge:@agent` ref in a message: the Lounge (accent, like `#channel`),
 * a thread or a message in it (link, like `#channel:<short>`), drawn as the
 * Lounge's glyph and title. Unresolved refs never get here: they read as the
 * text written (messageMarkdownRefs).
 */
function LoungeRefChip({
  target,
  lounge,
  labelled,
  children,
  serverSlug,
  onNavigateChannel,
  onOpenThread,
  onOpenMessageRef,
}: {
  target: Exclude<LoungeRefTarget, { kind: "task" }>;
  lounge: ResolvedLounge;
  /** `[label](<lounge:@agent>)`: the author's words stand in for the title. */
  labelled: boolean;
  children: ReactNode;
  serverSlug?: string;
  onNavigateChannel: (channel: Channel) => void;
  onOpenThread?: (intent: ThreadRefIntent) => void | Promise<void>;
  onOpenMessageRef?: (channel: Channel, messageId: string, threadParentShortId: string | null) => void | Promise<void>;
}) {
  const { formatMessage } = useIntl();
  const label = useLoungeRefLabel(target, lounge);
  const threadShortId = target.kind === "lounge-thread"
    ? target.threadShortId
    : target.kind === "lounge-message" ? target.threadParentShortId : null;
  const opensThread = threadShortId !== null;
  const canOpen = target.kind === "lounge"
    || (opensThread ? !!onOpenThread && !!serverSlug : !!onOpenMessageRef);

  const open = useCallback(async () => {
    // A Lounge the reader has not opened here is known only from its agent's DM row, or not at all: find it first.
    const channel = await ensureLoungeChannel(lounge, formatMessage);
    if (!channel) return;
    if (target.kind === "lounge") {
      onNavigateChannel(channel);
      return;
    }
    if (threadShortId !== null) {
      if (!serverSlug) return;
      await onOpenThread?.({
        serverSlug,
        parentChannelName: channel.name,
        parentChannelType: "lounge",
        parentChannelId: channel.id,
        shortId: threadShortId,
        focusedMessageId: target.kind === "lounge-message" ? target.messageId : undefined,
      });
      return;
    }
    if (target.kind === "lounge-message") await onOpenMessageRef?.(channel, target.messageId, null);
  }, [formatMessage, lounge, onNavigateChannel, onOpenMessageRef, onOpenThread, serverSlug, target, threadShortId]);
  const onClick = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    void open();
  }, [open]);

  if (!canOpen) return <span>{children}</span>;
  return (
    <ReferenceChip
      as="a"
      href="#"
      onClick={onClick}
      icon={AgentLoungeIcon}
      variant={target.kind === "lounge" ? "accent" : "link"}
      label={labelled ? children : label}
    />
  );
}

/** A task in a Lounge, `lounge:@agent:#7`: the task chip, labelled with the Lounge's title. */
function LoungeTaskRef({
  target,
  lounge,
  channelId,
  renderTaskBadge,
  onOpenTaskRef,
  children,
}: {
  target: Extract<LoungeRefTarget, { kind: "task" }>;
  lounge: ResolvedLounge;
  /** The Lounge's channel: a task ref opens only once it is known. */
  channelId: string;
  renderTaskBadge: (channelId: string, taskNumber: number, label?: string) => ReactNode;
  onOpenTaskRef: OpenTaskRef;
  children: ReactNode;
}) {
  const label = useLoungeRefLabel(target, lounge);
  const badge = renderTaskBadge(channelId, target.taskNumber, label);
  if (badge) return <>{badge}</>;
  return (
    <ResolvingTaskRef channelId={channelId} taskNumber={target.taskNumber} label={label} onOpenTaskRef={onOpenTaskRef}>
      {children}
    </ResolvingTaskRef>
  );
}

/**
 * A resolved `lounge:@agent` ref in a message: a task chip for `:#N`, else
 * the Lounge chip. The text written when it can't open here (no task opener
 * or no Lounge id yet; a thread while thread refs have no authority).
 */
export function LoungeRef({
  target,
  lounge,
  threadRefAuthorityUnavailable,
  renderTaskBadge,
  onOpenTaskRef,
  children,
  ...chip
}: Omit<Parameters<typeof LoungeRefChip>[0], "target"> & {
  target: LoungeRefTarget;
  threadRefAuthorityUnavailable: boolean;
  renderTaskBadge: (channelId: string, taskNumber: number, label?: string) => ReactNode;
  onOpenTaskRef?: OpenTaskRef;
}) {
  if (target.kind === "task") {
    if (!onOpenTaskRef || !lounge.channelId) return <span>{children}</span>;
    return (
      <LoungeTaskRef target={target} lounge={lounge} channelId={lounge.channelId} renderTaskBadge={renderTaskBadge} onOpenTaskRef={onOpenTaskRef}>
        {children}
      </LoungeTaskRef>
    );
  }
  const inThread = target.kind === "lounge-thread" || (target.kind === "lounge-message" && !!target.threadParentShortId);
  if (inThread && threadRefAuthorityUnavailable) return <span>{children}</span>;
  return <LoungeRefChip target={target} lounge={lounge} {...chip}>{children}</LoungeRefChip>;
}
