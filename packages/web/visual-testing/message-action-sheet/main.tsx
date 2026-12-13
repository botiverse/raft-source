import { StrictMode, useCallback, useState } from "react";
import ReactDOM from "react-dom/client";
import {
  Avatar,
  AvatarFallback,
  MessageItem,
  MessageItemAvatarSlot,
  MessageItemBody,
  MessageItemContent,
  MessageItemHeader,
  MessageItemSender,
  MessageItemTime,
  MessageList,
  PanelHeader,
  PanelTitle,
} from "@botiverse/raft-ui";
import { VisualTestingRoot } from "../VisualTestingRoot";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { MessageActionSheet as EagerMessageActionSheet } from "../../src/components/message/MessageActionSheet";
import { MessageActionSheet as DeferredMessageActionSheet } from "../../src/components/message/DeferredMessageActionSheet";
import type { MessageActionSheetDetent } from "../../src/components/message/messageActionSheetModel";
import "../../src/index.css";

// Visual harness for the phone message action sheet (#proj-frontend:#117, #120).
// ?case=compact|full&menu=own|other|readonly&mode=light|dark&open=load|tap
// - open=tap: nothing is open until Kate's message is tapped; each tap mounts a
//   fresh, open sheet through the lazy wrapper, as MessageItem's long-press
//   does, so the open can be recorded frame by frame (#proj-frontend:#121).
// - own: your own message, still editable: 11 actions with Edit and Delete
// - other: someone else's message: 9 actions
// - readonly: someone else's message in a read-only channel: 6 actions, no reactions
const params = new URLSearchParams(window.location.search);
const caseId = params.get("case") ?? "compact";
const menu = params.get("menu") ?? "other";
const mode = params.get("mode") === "dark" ? "dark" : "light";
const writable = menu !== "readonly";
const own = menu === "own";
const openOnTap = params.get("open") === "tap";
const MessageActionSheet = openOnTap ? DeferredMessageActionSheet : EagerMessageActionSheet;

const SAMPLE_MESSAGE = [
  "Mobile Web long-press opens a bottom sheet built on raft-ui Drawer.",
  "",
  "It opens at its actions' own height (at most 66%) and swipes up to Full (82dvh); Select text / Add reaction switch subviews in place without stacking a second sheet.",
].join("\n");

const noop = () => {};
const OPENED_AT_MS = Date.now() - 2000;

function MessageActionSheetVisualScene() {
  // An action closes the sheet, as MessageItem's do, so a tap can be recorded
  // from press to close.
  const [open, setOpen] = useState(!openOnTap);
  const [mounted, setMounted] = useState(!openOnTap);
  const [sheetKey, setSheetKey] = useState(0);
  const [openedAtMs, setOpenedAtMs] = useState(OPENED_AT_MS);
  const close = useCallback(() => setOpen(false), []);
  const closed = useCallback(() => {
    if (openOnTap) setMounted(false);
  }, []);
  const openSheet = useCallback(() => {
    if (!openOnTap) return;
    setSheetKey((key) => key + 1);
    setOpenedAtMs(Date.now());
    setMounted(true);
    setOpen(true);
  }, []);
  const initialDetent: MessageActionSheetDetent = caseId === "full" ? "full" : "compact";
  return (
    <div data-shot="scene" className="relative flex h-dvh w-full flex-col bg-layer-canvas text-foreground">
      <PanelHeader>
        <PanelTitle>#proj-frontend</PanelTitle>
      </PanelHeader>
      <MessageList className="flex-1 px-2 py-2">
        <MessageItem>
          <MessageItemAvatarSlot>
            <Avatar type="human" size="md">
              <AvatarFallback>A</AvatarFallback>
            </Avatar>
          </MessageItemAvatarSlot>
          <MessageItemContent>
            <MessageItemHeader>
              <MessageItemSender>Artea</MessageItemSender>
              <MessageItemTime dateTime="2026-11-29T09:12:00.000Z">09:12</MessageItemTime>
            </MessageItemHeader>
            <MessageItemBody>
              Let&apos;s align the mobile web long-press menu with the App&apos;s sheet.
            </MessageItemBody>
          </MessageItemContent>
        </MessageItem>

        <MessageItem data-popup-open={open ? "" : undefined} data-testid="sheet-trigger-message" onClick={openSheet}>
          <MessageItemAvatarSlot>
            <Avatar type="agent" size="md">
              <AvatarFallback>K</AvatarFallback>
            </Avatar>
          </MessageItemAvatarSlot>
          <MessageItemContent>
            <MessageItemHeader>
              <MessageItemSender>Kate</MessageItemSender>
              <MessageItemTime dateTime="2026-11-29T09:15:00.000Z">09:15</MessageItemTime>
            </MessageItemHeader>
            <MessageItemBody>{SAMPLE_MESSAGE}</MessageItemBody>
          </MessageItemContent>
        </MessageItem>
      </MessageList>

      {mounted ? <MessageActionSheet
        key={sheetKey}
        open={open}
        initialView="actions"
        initialDetent={initialDetent}
        openedAtMs={openedAtMs}
        onClose={close}
        onClosed={closed}
        showQuickReactions={writable}
        onQuickReact={noop}
        onEmojiPickerOpened={noop}
        onEmojiPicked={noop}
        showThreadSection={writable}
        showReplyInThread={writable}
        onReplyInThread={close}
        showOwnThreadFollow={false}
        threadFollowed={false}
        onToggleOwnThreadFollow={noop}
        enclosingThreadFollowed={null}
        enclosingThreadFollowDisabled={false}
        onToggleEnclosingThreadFollow={noop}
        showMarkThreadUnread={false}
        onMarkThreadUnread={noop}
        showTaskSection={writable}
        linkedTaskStatus={null}
        onToggleTaskDone={noop}
        onCreateTask={close}
        showQuote={writable}
        onQuoteWholeMessage={noop}
        onCopyMarkdown={noop}
        onCopyLink={noop}
        showForward
        onForward={close}
        canSelectText
        onSelectTextOpened={noop}
        showSelectMessage
        onSelectMessage={close}
        isSaved={false}
        onToggleSave={close}
        showManualTranslation={false}
        manualTranslationPending={false}
        onManualTranslate={noop}
        viewContextAgentId={null}
        onViewContext={noop}
        showDelete={own}
        onDelete={close}
        showEdit={own}
        onEdit={close}
        senderName="Kate"
        time="09:15"
        markdown={SAMPLE_MESSAGE}
        quoteChannelId="ch-visual"
        messageId="msg-visual-1"
        senderType="agent"
        createdAt="2026-11-29T09:15:00.000Z"
      /> : null}
    </div>
  );
}

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <MessageActionSheetVisualScene />
    </VisualTestingRoot>
  </StrictMode>,
);

const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(render);
else render();
