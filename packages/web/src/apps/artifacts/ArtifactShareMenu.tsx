import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode, Ref } from "react";
import { useIntl } from "react-intl";
import { Check, Code, FileUp, Forward, Link, Share } from "lucide-react";
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  Field,
  FieldDescription,
  FieldLabel,
  ListRow,
  ListRowBody,
  ListRowIcon,
  ListRowTitle,
  PanelAction,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemDescription,
  SelectItemIndicator,
  SelectItemLeading,
  SelectItemText,
  SelectList,
  SelectTrigger,
  SelectValue,
  Separator,
  closestOverlay,
  helperText,
  useToast,
} from "@botiverse/raft-ui";
import { PopoverBody } from "@botiverse/raft-ui/wip";
import type { ArtifactHome } from "@botiverse/raft-shared";

import Tooltip from "../../components/ui/Tooltip";
import { hostMenuItems } from "../../embed";
import { isElementNode, useOwnerWindow } from "../../utils/ownerDocument";
import { trackArtifactViewerAction } from "./artifactAnalytics";
import { useCopyArtifactLinkInPanel } from "./artifactCopyLink";
import { artifactShareScopeIcon } from "./artifactHomePresentation";
import { useLoungeNamedHome } from "./artifactHomeWords";
import { artifactUrl } from "./artifactLinks";
import { offersForkInRaft } from "./artifactForkInRaft";
import { readsAsOutsider, readsInOwnServer } from "./artifactOwnServer";
import { requestArtifactHostAction } from "./artifactPageOpening";
import { artifactAudience } from "./ArtifactScopeLabel";
import type { ArtifactVisibility } from "./ArtifactScopeLabel";
import { useArtifactServerName } from "./artifactServerName";
import { artifactShareFile, artifactShareTarget, offersArtifactShare, shareArtifactFile } from "./artifactShareFile";
import type { ArtifactShareTarget } from "./artifactShareFile";
import { artifactSource } from "./artifactSource";
import { artifactShareHost } from "./artifactShareHost";
import { useArtifactSurface } from "./ArtifactSurface";
import { POLITE_ERROR } from "./artifactToasts";
import { useCloseOnExternalLeave } from "./useCloseOnExternalLeave";
import { isShareAbort } from "./webShareFiles";

const COPIED_FEEDBACK_MS = 1500;

type HomeKind = ArtifactHome["kind"];
type CopiedSlot = "link" | "embed" | null;

interface ScopeChoice {
  value: HomeKind;
  label: string;
  description: string;
  icon: ReactNode;
}

/**
 * Cross-realm-safe check for presses inside a child Select list or confirmation Dialog opened from the Share panel,
 * so the non-modal Share Popover stays open behind them (including inside a Desktop object window, #337 PR3).
 */
function isChildOverlayTarget(target: EventTarget | null): boolean {
  const overlay = closestOverlay(target as Node | null);
  if (overlay) {
    const slot = overlay.getAttribute("data-slot");
    if (slot === "select-portal" || slot === "dialog-portal") return true;
  }
  if (isElementNode(target)) {
    return target.closest("[data-slot='dialog-popup'], [data-slot='dialog-backdrop'], [data-slot='select-content'], [data-slot='select-popup'], [data-slot='select-positioner']") !== null;
  }
  return false;
}

/** The file pre-read for "Send file to other apps" once the phone Share sheet opens: null if the read failed. */
interface ShareFileRead {
  target: ArtifactShareTarget;
  file: File | null;
}

function ScopeSelect({
  visibility,
  currentHome,
  labelledBy,
  triggerRef,
}: {
  visibility: ArtifactVisibility;
  currentHome: ArtifactHome;
  labelledBy: string;
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  const { formatMessage } = useIntl();
  const server = useArtifactServerName();
  const { home, options, originalConversationId, change } = visibility;
  const original = artifactShareHost().useConversation(home.kind === "conversation" ? null : originalConversationId);

  const items = useMemo<ScopeChoice[]>(() => {
    return options.map((kind) => {
      if (kind === "conversation") {
        const convHome: ArtifactHome | null = home.kind === "conversation"
          ? currentHome
          : original
            ? { kind: "conversation", conversation: { id: original.id, name: original.name, type: original.type } }
            : null;
        return {
          value: "conversation",
          label: convHome ? artifactAudience(formatMessage, convHome, server) : formatMessage({ id: "artifacts.scope.pickConversation" }),
          description: formatMessage({ id: "artifacts.shareMenu.optionConversationDesc" }),
          icon: convHome ? artifactShareScopeIcon(convHome, "item") : artifactShareScopeIcon({ kind: "conversation", conversation: { id: null, name: "", type: "channel" } }, "item"),
        };
      }
      if (kind === "server") {
        return {
          value: "server",
          label: formatMessage({ id: "artifacts.scope.server" }, server),
          description: formatMessage({ id: "artifacts.shareMenu.optionServerDesc" }),
          icon: artifactShareScopeIcon({ kind: "server" }, "item"),
        };
      }
      return {
        value: "public",
        label: formatMessage({ id: "artifacts.scope.public" }),
        description: formatMessage({ id: "artifacts.shareMenu.optionPublicDesc" }),
        icon: artifactShareScopeIcon({ kind: "public" }, "item"),
      };
    });
  }, [options, home.kind, currentHome, original, formatMessage, server]);

  const handleValueChange = useCallback((next: HomeKind | null) => {
    if (!next || !options.includes(next)) return;
    change(next);
  }, [options, change]);

  return (
    <Select chrome="field" value={currentHome.kind} onValueChange={handleValueChange} items={items}>
      <SelectTrigger ref={triggerRef} className="w-full" aria-labelledby={labelledBy} data-testid="artifact-share-scope-select">
        <span aria-hidden="true" className="inline-flex shrink-0 items-center [&_svg]:size-3.5">{artifactShareScopeIcon(currentHome)}</span>
        <SelectValue />
        <SelectIcon />
      </SelectTrigger>
      <SelectContent align="start" className="w-(--anchor-width) min-w-(--anchor-width) max-w-(--anchor-width)" data-testid="artifact-share-scope-options">
        <SelectList>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value} data-testid={`artifact-share-scope-${item.value}`}>
              <SelectItemLeading>{item.icon}</SelectItemLeading>
              <SelectItemText>{item.label}</SelectItemText>
              <SelectItemDescription>{helperText(item.description, { why: "audience", about: "artifact scope" })}</SelectItemDescription>
              <SelectItemIndicator />
            </SelectItem>
          ))}
        </SelectList>
      </SelectContent>
    </Select>
  );
}

function useSharePanelState({ phone, onClose }: { phone: boolean; onClose: () => void }) {
  const { formatMessage } = useIntl();
  const toast = useToast();
  const ownerWindow = useOwnerWindow();
  const { data, actions, kind, shareScopeRef } = useArtifactSurface();
  const server = useArtifactServerName();
  const namedHome = useLoungeNamedHome(data.card.home);
  const audience = artifactAudience(formatMessage, namedHome, server);
  const whoLabelId = useId();

  const [copied, setCopied] = useState<CopiedSlot>(null);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
  }, []);

  const flashCopied = useCallback((slot: Exclude<CopiedSlot, null>) => {
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    setCopied(slot);
    copiedTimerRef.current = window.setTimeout(() => {
      setCopied((prev) => (prev === slot ? null : prev));
      copiedTimerRef.current = null;
    }, COPIED_FEEDBACK_MS);
  }, []);

  const copyLinkInPanel = useCopyArtifactLinkInPanel(data.card, kind);

  const handleCopyClick = useCallback(() => {
    void copyLinkInPanel().then((ok) => {
      if (ok) flashCopied("link");
    });
  }, [copyLinkInPanel, flashCopied]);

  const nav = ownerWindow?.navigator;
  const hostSharesLink = kind === "page" && hostMenuItems().includes("share-link");
  const canNavigatorShare = typeof nav?.share === "function";
  const showOtherApps = phone && (hostSharesLink || canNavigatorShare);

  // Phone-only single-file non-HTML file sharing (#proj-workspace:#435): pre-read bytes when the sheet mounts
  // so clicking calls navigator.share({ files }) synchronously inside the click's user activation (Safari).
  const shareFileTarget = useMemo(
    () => (phone && readsInOwnServer(data.card) ? artifactShareTarget(data) : null),
    [phone, data],
  );
  const showSendFile = useMemo(
    () => shareFileTarget !== null && offersArtifactShare(shareFileTarget, nav),
    [shareFileTarget, nav],
  );
  const [fileRead, setFileRead] = useState<ShareFileRead | null>(null);
  const { id: cardId, version: cardVersion } = data.card;
  useEffect(() => {
    if (!showSendFile || !shareFileTarget) return;
    let current = true;
    artifactSource().readBytes({ id: cardId, version: cardVersion, path: shareFileTarget.path }).then(
      (bytes) => {
        if (current) setFileRead({ target: shareFileTarget, file: artifactShareFile(shareFileTarget, bytes) });
      },
      () => {
        if (current) setFileRead({ target: shareFileTarget, file: null });
      },
    );
    return () => {
      current = false;
    };
  }, [showSendFile, shareFileTarget, cardId, cardVersion]);
  const readyFile = fileRead !== null && fileRead.target === shareFileTarget ? fileRead : null;

  const handleOtherAppsClick = useCallback(() => {
    trackArtifactViewerAction("share");
    if (hostSharesLink) {
      requestArtifactHostAction("share-link");
      onClose();
      return;
    }
    if (typeof nav?.share !== "function") return;
    const url = artifactUrl(data.card.id, data.card.pinned ? data.card.version : null);
    void nav.share({ title: data.card.title, url }).then(
      () => onClose(),
      (err: unknown) => {
        if (isShareAbort(err)) return;
        toast.error(formatMessage({ id: "message.share.failed" }), POLITE_ERROR);
      },
    );
  }, [hostSharesLink, nav, data.card.id, data.card.pinned, data.card.version, data.card.title, onClose, toast, formatMessage]);

  const handleSendFileClick = useCallback(() => {
    if (!readyFile || !nav) return;
    trackArtifactViewerAction("share");
    if (!readyFile.file) {
      toast.error(formatMessage({ id: "message.share.failed" }), POLITE_ERROR);
      return;
    }
    // No await before it: navigator.share({ files }) must run inside this click's user activation.
    void shareArtifactFile(readyFile.file, nav).then(
      (result) => {
        if (result === "shared") onClose();
      },
      () => {
        toast.error(formatMessage({ id: "message.share.failed" }), POLITE_ERROR);
      },
    );
  }, [readyFile, nav, onClose, toast, formatMessage]);

  const handleSendClick = useCallback(() => {
    onClose();
    actions.openShare();
  }, [onClose, actions]);

  const handleEmbedClick = useCallback(() => {
    if (!actions.embedInPanel) return;
    void actions.embedInPanel().then((res) => {
      if (res === "copied") flashCopied("embed");
    });
  }, [actions, flashCopied]);

  return {
    data,
    actions,
    shareScopeRef,
    namedHome,
    audience,
    whoLabelId,
    copied,
    showOtherApps,
    showSendFile,
    sendFileDisabled: readyFile === null,
    handleCopyClick,
    handleOtherAppsClick,
    handleSendFileClick,
    handleSendClick,
    handleEmbedClick,
  };
}

type SharePanelModel = ReturnType<typeof useSharePanelState>;

function SharePanelBody({ model, phone }: { model: SharePanelModel; phone: boolean }) {
  const { formatMessage } = useIntl();
  const {
    data,
    actions,
    shareScopeRef,
    namedHome,
    audience,
    whoLabelId,
    copied,
    showOtherApps,
    showSendFile,
    sendFileDisabled,
    handleCopyClick,
    handleOtherAppsClick,
    handleSendFileClick,
    handleSendClick,
    handleEmbedClick,
  } = model;

  const rowClass = phone ? "min-h-12 py-2.5" : "py-2";
  const showSend = !offersForkInRaft(data.card);

  return (
    <div className="flex flex-col gap-2.5" data-testid="artifact-share-panel-body">
      <Field className="gap-1.5">
        <FieldLabel id={whoLabelId}>{formatMessage({ id: "artifacts.shareMenu.whoCanOpen" })}</FieldLabel>
        {actions.visibility ? (
          <ScopeSelect visibility={actions.visibility} currentHome={namedHome} labelledBy={whoLabelId} triggerRef={shareScopeRef} />
        ) : (
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2 text-callout font-semibold text-foreground [&_svg]:size-4 [&_svg]:shrink-0" data-testid="artifact-share-readonly-who">
              {artifactShareScopeIcon(namedHome)}
              <span className="min-w-0">{formatMessage({ id: "artifacts.shareMenu.canOpen" }, { audience })}</span>
            </div>
            {readsAsOutsider(data.card) ? null : (
              <FieldDescription data-testid="artifact-share-readonly-reason">
                {helperText(formatMessage({ id: "artifacts.shareMenu.readOnlyReason" }), { why: "audience", about: "artifact scope" })}
              </FieldDescription>
            )}
          </div>
        )}
      </Field>

      <Separator />

      <div className="-mx-4 flex flex-col [--cell-pad-x:8px] md:pointer-fine:[--page-inset:16px]">
        <ListRow variant="entry" action cell onClick={handleCopyClick} className={rowClass} data-testid="artifact-share-copy-link" data-copied={copied === "link" ? "" : undefined}>
          <ListRowIcon className="[&>svg]:size-4">
            {copied === "link" ? <Check /> : <Link />}
          </ListRowIcon>
          <ListRowBody>
            <ListRowTitle className="text-callout font-medium">
              {formatMessage({ id: copied === "link" ? "artifacts.shareMenu.copied" : "artifacts.menu.copyLink" })}
            </ListRowTitle>
          </ListRowBody>
        </ListRow>

        {showSend ? (
          <ListRow variant="entry" action cell onClick={handleSendClick} className={rowClass} data-testid="artifact-share-send">
            <ListRowIcon className="[&>svg]:size-4">
              <Forward />
            </ListRowIcon>
            <ListRowBody>
              <ListRowTitle className="text-callout font-medium">
                {formatMessage({ id: "artifacts.menu.sendToConversation" })}
              </ListRowTitle>
            </ListRowBody>
          </ListRow>
        ) : null}

        {actions.embedInPanel ? (
          <ListRow variant="entry" action cell onClick={handleEmbedClick} className={rowClass} data-testid="artifact-share-embed" data-copied={copied === "embed" ? "" : undefined}>
            <ListRowIcon className="[&>svg]:size-4">
              {copied === "embed" ? <Check /> : <Code />}
            </ListRowIcon>
            <ListRowBody>
              <ListRowTitle className="text-callout font-medium">
                {formatMessage({ id: copied === "embed" ? "artifacts.shareMenu.copied" : "artifacts.menu.embed" })}
              </ListRowTitle>
            </ListRowBody>
          </ListRow>
        ) : null}

        {showOtherApps ? (
          <ListRow variant="entry" action cell onClick={handleOtherAppsClick} className={rowClass} data-testid="artifact-share-other-apps">
            <ListRowIcon className="[&>svg]:size-4">
              <Share />
            </ListRowIcon>
            <ListRowBody>
              <ListRowTitle className="text-callout font-medium">
                {formatMessage({ id: "artifacts.shareMenu.otherApps" })}
              </ListRowTitle>
            </ListRowBody>
          </ListRow>
        ) : null}

        {showSendFile ? (
          <ListRow variant="entry" action cell disabled={sendFileDisabled} onClick={handleSendFileClick} className={rowClass} data-testid="artifact-share-send-file">
            <ListRowIcon className="[&>svg]:size-4">
              <FileUp />
            </ListRowIcon>
            <ListRowBody>
              <ListRowTitle className="text-callout font-medium">
                {formatMessage({ id: "artifacts.shareMenu.sendFileToOtherApps" })}
              </ListRowTitle>
            </ListRowBody>
          </ListRow>
        ) : null}
      </div>
    </div>
  );
}

function SharePopoverPanel({ onClose }: { onClose: () => void }) {
  const model = useSharePanelState({ phone: false, onClose });
  return (
    <PopoverBody>
      <SharePanelBody model={model} phone={false} />
    </PopoverBody>
  );
}

function ShareSheetPanel({ onClose }: { onClose: () => void }) {
  const model = useSharePanelState({ phone: true, onClose });
  return (
    <DrawerBody className="pb-4">
      <SharePanelBody model={model} phone />
    </DrawerBody>
  );
}

/**
 * Phone bottom-sheet Share drawer, mounted inside ArtifactSurfaceMain so it works identically whether opened from the
 * phone header's Share button or from ⋯ -> Share when a narrow phone header folds Share out (#proj-workspace:#375).
 */
export function ArtifactShareSheet() {
  const { formatMessage } = useIntl();
  const { phone, shareOpen, setShareOpen, actions } = useArtifactSurface();
  const narrowingOpen = actions.dialogs.narrowing !== null;

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen && narrowingOpen) return;
    setShareOpen(nextOpen);
  }, [narrowingOpen, setShareOpen]);

  const close = useCallback(() => setShareOpen(false), [setShareOpen]);

  if (!phone) return null;
  const shareLabel = formatMessage({ id: "artifacts.shareMenu.button" });
  return (
    <Drawer open={shareOpen} onOpenChange={handleOpenChange}>
      <DrawerContent className="safe-bottom" data-testid="artifact-share-sheet">
        <DrawerHeader>
          <DrawerTitle>{shareLabel}</DrawerTitle>
        </DrawerHeader>
        {shareOpen ? <ShareSheetPanel onClose={close} /> : null}
      </DrawerContent>
    </Drawer>
  );
}

/**
 * Header Share button (#proj-workspace:#375, #proj-workspace:#408):
 * - Wide desktop surfaces (`showLabel = true`: standalone page, Desktop mini-window, and wide desktop viewers >= 560px): `[ <ScopeIcon> Share ]`
 * - Compact surfaces (`showLabel = false`: narrow side-column viewer < 560px, phone): icon-only `[ <Share> ]`
 * Opens a non-auto-closing Popover on desktop/mini-window and `ArtifactShareSheet` (Drawer) on phone.
 */
export function ArtifactShareButton({
  showLabel,
  testId,
  triggerRef,
  onHandFocus,
}: {
  showLabel: boolean;
  testId: string;
  triggerRef?: Ref<HTMLButtonElement>;
  onHandFocus?: () => void;
}) {
  const { formatMessage } = useIntl();
  const { data, actions, phone, shareOpen, setShareOpen } = useArtifactSurface();
  const server = useArtifactServerName();
  const namedHome = useLoungeNamedHome(data.card.home);
  const shareLabel = formatMessage({ id: "artifacts.shareMenu.button" });
  const audience = artifactAudience(formatMessage, namedHome, server);
  const buttonLabel = formatMessage({ id: "artifacts.shareMenu.buttonLabel" }, { audience });

  const narrowingOpen = actions.dialogs.narrowing !== null;

  const handleOpenChange = useCallback((nextOpen: boolean, eventDetails?: { event?: Event }) => {
    if (!nextOpen) {
      if (narrowingOpen) return;
      const target = eventDetails?.event?.target ?? null;
      if (isChildOverlayTarget(target)) return;
    }
    if (nextOpen) {
      onHandFocus?.();
      trackArtifactViewerAction("share_open");
    }
    setShareOpen(nextOpen);
  }, [narrowingOpen, onHandFocus, setShareOpen]);

  const close = useCallback(() => setShareOpen(false), [setShareOpen]);
  // A desktop's panel has no backdrop: a press in the Artifact's page beside it, or an Esc there, closes it too.
  useCloseOnExternalLeave(shareOpen && !phone && !narrowingOpen, close);

  const openPhoneSheet = useCallback(() => {
    trackArtifactViewerAction("share_open");
    setShareOpen(true);
  }, [setShareOpen]);

  if (phone) {
    return (
      <Tooltip content={buttonLabel}>
        <PanelAction ref={triggerRef} aria-label={buttonLabel} aria-haspopup="dialog" aria-expanded={shareOpen} onClick={openPhoneSheet} data-testid={testId}>
          <Share />
        </PanelAction>
      </Tooltip>
    );
  }

  return (
    <Popover open={shareOpen} onOpenChange={handleOpenChange}>
      <Tooltip content={buttonLabel}>
        <PopoverTrigger
          ref={triggerRef}
          render={(
            <PanelAction aria-label={buttonLabel} data-testid={testId}>
              {showLabel ? (
                <>
                  <span aria-hidden="true" className="inline-flex shrink-0 items-center [&_svg]:size-3.5">{artifactShareScopeIcon(namedHome)}</span>
                  <span>{shareLabel}</span>
                </>
              ) : (
                <Share />
              )}
            </PanelAction>
          )}
        />
      </Tooltip>
      <PopoverContent side="bottom" align="end" sideOffset={6} className="w-[320px] max-w-[calc(100vw-2rem)]" aria-label={shareLabel} data-testid={`${testId}-popover`}>
        {shareOpen ? <SharePopoverPanel onClose={close} /> : <PopoverBody />}
      </PopoverContent>
    </Popover>
  );
}
