import {
  ConversationPanelBody,
  ConversationPanelContent,
  ConversationPanelFooter,
  ConversationPanelRoot,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  MessageList,
  MessageListEndFade,
  MessageListNotice,
  PanelAction,
  PanelActions,
  PanelHeader,
  PanelHeaderContent,
  PanelMeta,
  PanelTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemLeading,
  SelectItemText,
  SelectList,
  SelectTrigger,
  TextSans,
  cn,
} from "@botiverse/raft-ui";
import type { DialogProps } from "@botiverse/raft-ui";
import { ChevronDown, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps } from "react";
import { useIntl } from "react-intl";
import api from "../../api/client";
import { trackSendPromptClosed, trackSendPromptOpened } from "../../analytics/sendPrompt";
import { MessageContentClampLinesContext } from "../../components/message/messageContentClamp";
import { DateDivider } from "../../components/message/DateDivider";
import MessageItem from "../../components/message/MessageItem";
import type { MentionEntry, ReadOnlySenderProjection } from "../../components/message/MessageItem";
import { COMPOSER_FULL_EDGE_CLASS, composerHostClassName, TIMELINE_ROW_INSET, TIMELINE_START_ABOVE_ROW } from "../../components/message/composerHost";
import { computeMessageGrouping, followedByFor } from "../../components/message/messageGrouping";
import AvatarSlot from "../../components/ui/AvatarSlot";
import DialogCard from "../../components/ui/DialogCard";
import { PHONE_MEDIA_QUERY } from "../../components/ui/NarrowDialog";
import { narrowSurfaceClass, useNarrowKeyboardBox } from "../../components/ui/narrowSheet";
import { isFromForeignLayer, keepEscapeTakenInside, useOverlayLayer } from "../../components/ui/useOverlayLayer";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import { useAgentStore } from "../../store/agentStore";
import type { Agent } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { useChannelStore } from "../../store/channelStore";
import { useMessageStore } from "../../store/messageStore";
import type { Message } from "../../store/messageStore";
import { useServerStore } from "../../store/serverStore";
import { ComposerSendKeyHintShownContext } from "../composer/composerSendKey";
import { MessageInput } from "../composer/MessageInput";
import { defaultSendPromptAgent, orderSendPromptAgents, sendPromptRecipients } from "./sendPromptAgents";
import { SEND_PROMPT_DRAFT_KEY } from "./sendPromptDraft";

const PREVIEW_LIMIT = 5;
/** A long message in the look back shows this many lines, with Show more. */
const PREVIEW_CLAMP_LINES = 3;
const NO_MENTIONS = new Map<string, MentionEntry>();

/** The Create task dialog's frame (TaskConversationDialog): 960 wide, min(86vh, 900) tall. */
const DESKTOP_FRAME_CLASS = "h-[min(86vh,900px)] w-[min(960px,calc(100vw-2rem))] max-w-none";
/** A phone: the whole screen (the narrow sheet's surface, full height, square corners). */
const PHONE_FRAME_CLASS = cn(narrowSurfaceClass(), "top-0 h-dvh max-h-none rounded-none transition-none");

type OpenChangeDetails = Parameters<NonNullable<DialogProps["onOpenChange"]>>[1];

/** The last few messages of the DM with `channelId`, read-only; null while loading, "failed" when they couldn't be read. */
function useDmPreview(channelId: string | null): Message[] | null | "failed" {
  const [state, setState] = useState<{ channelId: string | null; messages: Message[] | null | "failed" }>({ channelId: null, messages: null });
  useEffect(() => {
    if (!channelId) return;
    let live = true;
    api
      .get(`/messages/channel/${channelId}?limit=${PREVIEW_LIMIT}`)
      .then(({ data }) => {
        const list = (data?.messages ?? data) as Message[] | undefined;
        if (live) setState({ channelId, messages: Array.isArray(list) ? list.slice(-PREVIEW_LIMIT) : [] });
      })
      .catch(() => {
        // Not "your first message": the DM exists, its messages just didn't load.
        if (live) setState({ channelId, messages: "failed" });
      });
    return () => {
      live = false;
    };
  }, [channelId]);
  if (!channelId) return [];
  return state.channelId === channelId ? state.messages : null;
}

function agentName(agent: Pick<Agent, "displayName" | "name">): string {
  return agent.displayName || agent.name;
}

/** Drawn inside the popup: a modal layer of the shortcut registry while the dialog is open. */
function OpenOverlayLayer() {
  useOverlayLayer();
  return null;
}

/**
 * Send prompt (#wg-announcement:#40): hand a prefilled prompt to one agent,
 * drawn as the DM with it (cindyz's approved design). The head is the
 * agent's (avatar, name, description) and switches agent; under it the last
 * few messages of that DM, read-only, as the DM draws them; at the bottom the
 * chat composer, prefilled and editable, whose send opens (or creates) the DM,
 * sends and lands there. × or Esc closes; no button row.
 */
export function SendPromptDialog({
  prompt,
  onClose,
  pickerDefaultOpen = false,
}: {
  prompt: string;
  onClose: () => void;
  /** Open with the agent list showing (the visual-testing fixture's "switch" case). */
  pickerDefaultOpen?: boolean;
}) {
  const { formatMessage } = useIntl();
  const nav = useAppNavigate();
  const userId = useAuthStore((state) => state.user?.id);
  const agents = useAgentStore((state) => state.agents);
  const officialId = useServerStore((state) => state.current?.officialOnboardingAgentId);
  const dmChannels = useChannelStore((state) => state.dmChannels);
  const activity = useChannelStore((state) => state.channelActivity);
  const openDM = useChannelStore((state) => state.openDM);
  const phone = useMediaQuery(PHONE_MEDIA_QUERY);

  const recipients = useMemo(() => sendPromptRecipients(agents, userId), [agents, userId]);
  const dmByAgent = useMemo(() => {
    const map = new Map<string, string>();
    for (const dm of dmChannels) if (dm.peerType === "agent" && dm.peerId) map.set(dm.peerId, dm.id);
    return map;
  }, [dmChannels]);
  const recentAgentIds = useMemo(
    () =>
      dmChannels
        .filter((dm) => dm.peerType === "agent" && dm.peerId && activity[dm.id])
        .sort((a, b) => String(activity[b.id]).localeCompare(String(activity[a.id])))
        .map((dm) => dm.peerId as string),
    [dmChannels, activity],
  );

  // The suggestion and the list's order are fixed when the dialog opens: later activity doesn't move them.
  const [suggested] = useState(() => defaultSendPromptAgent(recipients, officialId, recentAgentIds));
  const [orderedIds] = useState(() => orderSendPromptAgents(recipients, suggested.agent?.id, recentAgentIds).map((agent) => agent.id));
  const ordered = useMemo(() => {
    const byId = new Map(recipients.map((agent) => [agent.id, agent]));
    const listed = orderedIds.map((id) => byId.get(id)).filter((agent): agent is Agent => Boolean(agent));
    // An agent added while the dialog is open goes last.
    return [...listed, ...recipients.filter((agent) => !orderedIds.includes(agent.id))];
  }, [recipients, orderedIds]);
  const [agentId, setAgentId] = useState<string | null>(null);
  const pickedId = agentId ?? suggested.agent?.id ?? null;
  // The suggestion can leave the list while the dialog is open (agent removed): the first one stands in.
  const picked = ordered.find((agent) => agent.id === pickedId) ?? ordered[0] ?? null;
  const [sending, setSending] = useState(false);
  const closedRef = useRef(false);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const keyboardBox = useNarrowKeyboardBox(phone);

  // The composer starts from the announcement's words every time the dialog
  // opens: the draft slot is seeded before the composer mounts (it reads its
  // draft once, on mount) and cleared when the dialog goes.
  const [seeded, setSeeded] = useState(false);
  useLayoutEffect(() => {
    useMessageStore.getState().setDraft(SEND_PROMPT_DRAFT_KEY, prompt);
    setSeeded(true);
    return () => useMessageStore.getState().clearDraft(SEND_PROMPT_DRAFT_KEY);
  }, [prompt]);

  useEffect(() => {
    trackSendPromptOpened(suggested.kind);
  }, [suggested]);

  const preview = useDmPreview(picked ? (dmByAgent.get(picked.id) ?? null) : null);
  const changedAgent = Boolean(picked && picked.id !== suggested.agent?.id);

  const cancel = useCallback(() => {
    if (!closedRef.current) {
      closedRef.current = true;
      // The composer keeps its text in the draft slot as it is typed.
      const text = useMessageStore.getState().drafts[SEND_PROMPT_DRAFT_KEY] ?? "";
      trackSendPromptClosed("cancelled", text !== prompt, changedAgent);
    }
    onClose();
  }, [prompt, changedAgent, onClose]);

  const handleOpenChange = useCallback((open: boolean, details: OpenChangeDetails) => {
    if (open) return;
    // While a send is in flight the dialog stays: it closes on success, or the composer gets its text back on failure.
    if (sending) {
      details.cancel();
      return;
    }
    // An Esc or press from a layer opened over the dialog from outside its tree (a lightbox) is that layer's.
    if (details.reason !== "close-press" && isFromForeignLayer(details.event, popupRef.current)) {
      details.cancel();
      return;
    }
    cancel();
  }, [cancel, sending]);

  const handleKeyDown = useCallback<NonNullable<ComponentProps<typeof DialogContent>["onKeyDown"]>>((event) => {
    // An Esc something inside already took (the agent list) doesn't close the dialog.
    if (event.defaultPrevented) keepEscapeTakenInside(event);
  }, []);

  const handlePickAgent = useCallback((next: string | null) => {
    if (next) setAgentId(next);
  }, []);

  // The composer's send: open (or create) the DM, send there, land in it. A
  // failure throws back to the composer, which keeps the text and says so.
  const send = useCallback(async (content: string) => {
    if (!picked) throw new Error("no agent");
    const text = content.trim();
    setSending(true);
    try {
      const dm = await openDM(picked.id);
      await useMessageStore.getState().sendMessage(dm.id, text);
      closedRef.current = true;
      trackSendPromptClosed("sent", text !== prompt.trim(), changedAgent);
      onClose();
      nav.toDm(dm.id);
    } finally {
      setSending(false);
    }
  }, [picked, openDM, prompt, changedAgent, onClose, nav]);

  const initialFocus = useCallback(() => {
    // On a desktop the caret starts in the composer; on a phone the dialog itself, so no keyboard covers the history.
    if (phone) return popupRef.current ?? true;
    return popupRef.current?.querySelector<HTMLElement>("[data-testid=composer-textarea]") ?? true;
  }, [phone]);

  if (recipients.length === 0) {
    return (
      <DialogCard title={formatMessage({ id: "sendPrompt.heading" })} onClose={cancel} narrow="sheet">
        <p className="text-muted-foreground" data-testid="send-prompt-no-agents">
          {formatMessage({ id: "sendPrompt.noAgents" })}
        </p>
      </DialogCard>
    );
  }

  const closeButton = (
    <DialogClose render={<PanelAction aria-label={formatMessage({ id: "common.close" })} data-testid="send-prompt-close" />}>
      <X />
    </DialogClose>
  );

  return (
    <Dialog open disablePointerDismissal onOpenChange={handleOpenChange}>
      <DialogContent
        ref={popupRef}
        className={phone ? PHONE_FRAME_CLASS : DESKTOP_FRAME_CLASS}
        style={phone ? keyboardBox : undefined}
        initialFocus={initialFocus}
        onKeyDown={handleKeyDown}
        data-testid="send-prompt-dialog"
      >
        <OpenOverlayLayer />
        <DialogTitle className="sr-only">{formatMessage({ id: "sendPrompt.heading" })}</DialogTitle>
        <ConversationPanelRoot className="min-h-0 flex-1 bg-layer-popover">
          <PanelHeader>
            {phone ? closeButton : null}
            <PanelHeaderContent>
              {picked ? (
                <AgentPicker agents={ordered} picked={picked} onPick={handlePickAgent} defaultOpen={pickerDefaultOpen} />
              ) : null}
            </PanelHeaderContent>
            {phone ? null : <PanelActions>{closeButton}</PanelActions>}
          </PanelHeader>
          <ConversationPanelContent className="bg-layer-popover">
            <ConversationPanelBody>
              {picked ? <DmLookBack key={picked.id} agent={picked} messages={preview} /> : null}
              <MessageListEndFade className="from-layer-popover" />
            </ConversationPanelBody>
            <ConversationPanelFooter className={cn(composerHostClassName(false), "bg-layer-popover")}>
              {seeded && picked ? (
                <div className={COMPOSER_FULL_EDGE_CLASS} data-testid="send-prompt-composer">
                  {/* The chat composer itself. `compact` drops its attachments
                      (no attach buttons, no drop, no paste upload); no
                      `showTaskButton` and the as-task shortcut off drop
                      "As task"; plain text: no @ or # pickers (no channel
                      to scope them to yet); no "⌘Enter to send" hint (the
                      Send button is the action). It sends through `send`. */}
                  <ComposerSendKeyHintShownContext value={false}>
                    <MessageInput
                      channelId={SEND_PROMPT_DRAFT_KEY}
                      channelName={agentName(picked)}
                      variant="compact"
                      asTaskShortcutDisabled
                      plainText
                      loadMentionMembers={false}
                      onSendOverride={send}
                      autoFocus
                      submitBusy={sending}
                      textareaId="send-prompt-message"
                    />
                  </ComposerSendKeyHintShownContext>
                </div>
              ) : null}
            </ConversationPanelFooter>
          </ConversationPanelContent>
        </ConversationPanelRoot>
      </DialogContent>
    </Dialog>
  );
}

/** The DM's own head, one line: the agent's avatar, name and description; a press opens the list to switch. */
function AgentPicker({
  agents,
  picked,
  onPick,
  defaultOpen,
}: {
  agents: readonly Agent[];
  picked: Agent;
  onPick: (id: string | null) => void;
  defaultOpen: boolean;
}) {
  const { formatMessage } = useIntl();
  const items = useMemo(() => agents.map((agent) => ({ value: agent.id, label: agentName(agent) })), [agents]);
  const name = agentName(picked);
  const description = picked.description?.trim();
  return (
    <Select<string> items={items} value={picked.id} onValueChange={onPick} defaultOpen={defaultOpen}>
      <SelectTrigger
        aria-label={formatMessage({ id: "sendPrompt.switchAgent" }, { name })}
        data-testid="send-prompt-agent"
        // Hand-rolled: raft-ui's SelectTrigger is a field; this is the head's title, pressable.
        render={(
          <button
            type="button"
            className="-mx-1.5 flex max-w-full min-w-0 items-center rounded-control px-1.5 py-0.5 text-left outline-none hover:overlay-medium active:overlay-medium focus-visible:shadow-focus data-popup-open:overlay-medium"
          />
        )}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <AvatarSlot context="panel-header" type="agent" agentAvatarUrl={picked.avatarUrl} />
          <PanelTitle render={<span />} className="min-w-0 shrink-0 truncate">{name}</PanelTitle>
          {description ? (
            <PanelMeta render={<span />} className="min-w-0" data-testid="send-prompt-agent-description">
              <span className="truncate">{description}</span>
            </PanelMeta>
          ) : null}
          <ChevronDown aria-hidden className="-ml-1 size-4 shrink-0 text-foreground-hint" />
        </span>
      </SelectTrigger>
      <SelectContent className="w-[300px] max-w-[calc(100vw-2rem)]" sideOffset={6}>
        <SelectList>
          {agents.map((agent) => (
            <SelectItem key={agent.id} value={agent.id} data-testid={`send-prompt-agent-${agent.id}`}>
              <SelectItemLeading>
                <AvatarSlot context="menu-item" type="agent" agentAvatarUrl={agent.avatarUrl} />
              </SelectItemLeading>
              <SelectItemText>{agentName(agent)}</SelectItemText>
              <SelectItemIndicator />
            </SelectItem>
          ))}
        </SelectList>
      </SelectContent>
    </Select>
  );
}

/**
 * The last few messages of the DM, as the DM draws them (MessageItem rows,
 * grouped, date dividers), read-only: no hover actions, menus or links. One
 * muted line above says what they are; long ones fold to 3 lines.
 */
const NO_MESSAGES: Message[] = [];

function DmLookBack({ agent, messages: loaded }: { agent: Agent; messages: Message[] | null | "failed" }) {
  const failed = loaded === "failed";
  const messages = failed ? NO_MESSAGES : loaded;
  const { formatMessage } = useIntl();
  const { options } = useTimeFormatter();
  const user = useAuthStore((state) => state.user);
  const agents = useAgentStore((state) => state.agents);
  const channels = useChannelStore((state) => state.channels);
  const endRef = useRef<HTMLDivElement | null>(null);
  const timeZone = options.timeZone ?? undefined;
  const grouping = useMemo(() => computeMessageGrouping(messages ?? [], timeZone), [messages, timeZone]);

  const senderOf = useCallback((message: Message): ReadOnlySenderProjection => {
    if (message.senderType === "agent") {
      const sender = agents.find((candidate) => candidate.id === message.senderId) ?? (message.senderId === agent.id ? agent : null);
      return sender
        ? { displayName: agentName(sender), handle: sender.name, avatarUrl: sender.avatarUrl, description: sender.description }
        : { displayName: message.senderName ?? "", avatarUrl: null, description: null };
    }
    if (user && message.senderId === user.id) {
      return { displayName: user.displayName || user.name, handle: user.name, avatarUrl: user.avatarUrl, description: null };
    }
    return { displayName: message.senderDisplayName || message.senderName || "", avatarUrl: null, description: null };
  }, [agent, agents, user]);

  // Open at the newest message, as a DM does.
  useLayoutEffect(() => {
    if (messages && messages.length > 0) endRef.current?.scrollIntoView?.({ block: "end" });
  }, [messages]);

  return (
    <MessageList aria-label={formatMessage({ id: "sendPrompt.previewLabel" })} data-testid="send-prompt-preview">
      <div className="flex-1" aria-hidden />
      {messages === null ? (
        <div className={`${TIMELINE_ROW_INSET} ${TIMELINE_START_ABOVE_ROW} pb-timeline-end`} aria-busy="true">
          <p className="mx-2 h-5 animate-pulse rounded bg-fill-muted" />
        </div>
      ) : failed ? (
        <div className={`${TIMELINE_ROW_INSET} ${TIMELINE_START_ABOVE_ROW} pb-timeline-end`} data-testid="send-prompt-preview-failed">
          <p className="px-2 font-sans text-callout text-foreground">{formatMessage({ id: "sendPrompt.previewFailed" })}</p>
        </div>
      ) : messages.length === 0 ? (
        // No DM yet: the start of one, as the DM itself would begin.
        <div className={`${TIMELINE_ROW_INSET} ${TIMELINE_START_ABOVE_ROW} pb-timeline-end`} data-testid="send-prompt-first-message">
          <div className="flex flex-col items-start gap-3 px-2">
            <AvatarSlot context="profile-tile" type="agent" agentAvatarUrl={agent.avatarUrl} />
            <div className="flex flex-col gap-0.5">
              <TextSans size="large" className="font-bold">{agentName(agent)}</TextSans>
              <TextSans size="small">{formatMessage({ id: "sendPrompt.firstMessage" })}</TextSans>
            </div>
          </div>
        </div>
      ) : (
        <MessageContentClampLinesContext value={PREVIEW_CLAMP_LINES}>
          <div className={`${TIMELINE_ROW_INSET} ${TIMELINE_START_ABOVE_ROW}`}>
            {/* Read-only, said once and quietly: a look back, not a field. */}
            <MessageListNotice tone="muted" data-testid="send-prompt-recent-notice">
              {formatMessage({ id: "sendPrompt.recentMessages" }, { count: messages.length })}
            </MessageListNotice>
          </div>
          {messages.map((message, index) => {
            const groupState = grouping.get(message.id);
            return (
              <div key={message.id}>
                {groupState?.showDayDivider ? <DateDivider createdAt={message.createdAt} /> : null}
                <div className={TIMELINE_ROW_INSET} style={{ overflow: "clip visible" }}>
                  <MessageItem
                    message={message}
                    mentionMap={NO_MENTIONS}
                    channels={channels}
                    readOnlyProjection
                    readOnlySender={senderOf(message)}
                    canReact={false}
                    hideThreadActions
                    groupState={groupState}
                    followedBy={followedByFor(messages, index, grouping)}
                  />
                </div>
              </div>
            );
          })}
          <div ref={endRef} className="pb-timeline-end" aria-hidden />
        </MessageContentClampLinesContext>
      )}
    </MessageList>
  );
}
