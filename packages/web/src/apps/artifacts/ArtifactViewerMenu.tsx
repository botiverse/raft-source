import { Fragment, useCallback, useMemo, useRef, useState } from "react";
import type { ReactNode, Ref, RefObject } from "react";
import { useIntl } from "react-intl";
import {
  Bug,
  Download,
  EllipsisVertical,
  Files,
  Flag,
  FolderDown,
  GitFork,
  Link,
  Pencil,
  Share,
  SquareDashedMousePointer,
  Trash2,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  PanelAction,
  Text,
  helperText,
  useToast,
} from "@botiverse/raft-ui";
import type { DialogContentProps } from "@botiverse/raft-ui";
import {
  CommentIcon,
  FollowArtifactIcon,
  UnfollowArtifactIcon,
} from "@botiverse/ricons";
import type { ArtifactHome, ArtifactViewerData } from "@botiverse/raft-shared";

import ConfirmDialog from "../../components/ConfirmDialog";
import Tooltip from "../../components/ui/Tooltip";
import { useArtifactPhoneLayout } from "./artifactPhoneLayout";
import { useArtifactsEmbedOrigin } from "../../store/artifactsEmbedOrigin";
import { copyTextToClipboard } from "../../utils/selectMarkdown";
import { useOwnerWindow } from "../../utils/ownerDocument";
import { trackArtifactViewerAction } from "./artifactAnalytics";
import { artifactErrorCode } from "./artifactApi";
import { artifactEmbedCode, copyTextLater, offersEmbed } from "./artifactEmbed";
import type { LaterCopy } from "./artifactEmbed";
import { artifactUrl } from "./artifactLinks";
import { currentOwnFollowSeq, useOwnFollow } from "./artifactOwnFollows";
import { artifactSource, deleteArtifactHere, renameArtifactHere, setArtifactFollowingHere } from "./artifactSource";
import { useCommentWritesOnArtifact } from "./artifactCommentWrites";
import { useArtifactDownload } from "./artifactDownloads";
import { artifactVisibility } from "./ArtifactScopeLabel";
import type { ArtifactVisibility } from "./ArtifactScopeLabel";
import { artifactShareHost, artifactShareNoteKey } from "./artifactShareHost";
import { startArtifactForkNote } from "./artifactForkInRaft";
import { ArtifactNarrowHomeDialogs, homeRefusalMessage, isStaleHomeRefusal } from "./ArtifactNarrowHome";
import type { ArtifactHomeConfirmation } from "./ArtifactNarrowHome";
import { currentArtifactServerName } from "./artifactServerName";
import { ArtifactRenameDialog } from "./ArtifactRenameDialog";
import { ArtifactVersionHistoryMenuItem } from "./ArtifactVersionHistory";
import { ArtifactOpenElsewhereItem } from "./ArtifactOpenElsewhereItem";
import { useArtifactOpenElsewhereShown } from "./artifactWindowOpening";
import type { PickVersion } from "./ArtifactVersionHistory";
import { ColumnMoveMenuItems, useColumnMoveItems } from "../../components/layout/appPanelHead";
import { readsAsOutsider, readsInOwnServer } from "./artifactOwnServer";
import { artifactAbuseHref } from "./artifactAbuseReport";
import { ArtifactHostMenuItems } from "./artifactHostMenu";
import { artifactHostMenuShown } from "./artifactPageOpening";
import { useArtifactSettle } from "./useArtifactSettle";
import type { ArtifactSettle } from "./useArtifactSettle";
import { ArtifactSettleMenuItem } from "./ArtifactSettledParts";
import { POLITE_ERROR } from "./artifactToasts";

// The ⋯ menu's actions and the dialogs they open, one copy for both places an
// Artifact is read signed in: the in-app viewer (ArtifactViewer: the side
// card, expanded, a phone page) and its own page (ArtifactStandalonePage,
// `/artifacts/<id>`; #proj-workspace:#79). What it offers comes from the
// viewer data's capabilities alone, never from which of them draws it: a
// reader who may only read it (an outsider) gets fewer items on either.

/** What turning off link sharing (unpublish) says when the server refused it, by its code. */
function unpublishRefusal(code: string | null) {
  switch (code) {
    case "FORBIDDEN": return "artifacts.unpublish.forbidden";
    case "NOT_PUBLIC": return "artifacts.unpublish.notPublic";
    case "NAME_TAKEN": return "artifacts.unpublish.nameTaken";
    case "NOT_VISIBLE": return "artifacts.unpublish.notVisible";
    default: return "artifacts.unpublish.failed";
  }
}

/** What a refused new title says, by the server's code. */
function renameRefusal(code: string | null) {
  switch (code) {
    case "FORBIDDEN": return "artifacts.rename.forbidden";
    case "NOT_VISIBLE": return "artifacts.unpublish.notVisible";
    default: return "artifacts.rename.failed";
  }
}

/** What a write's answer changed, on the data it was made on and the version shown then. */
interface WriteAnswer {
  on: ArtifactViewerData;
  shownKey: string;
  home: ArtifactHome;
  capabilities?: ArtifactViewerData["capabilities"];
  /** Where a narrowing may take it now (#75): it follows the home and the capabilities. Absent: the data's. */
  originalHome?: ArtifactViewerData["originalHome"];
}

/** What a viewer-shaped answer (the home, unpublish and viewer routes) changes on the data shown. */
function viewerWrite(next: ArtifactViewerData): Pick<WriteAnswer, "home" | "capabilities" | "originalHome"> {
  return { home: next.card.home, capabilities: next.capabilities, originalHome: next.originalHome ?? null };
}

/**
 * Renaming it from ⋯'s Rename Artifact (task #147): the Rename Artifact dialog
 * (ArtifactRenameDialog, #proj-workspace:#169; the header's title is only
 * read).
 */
export interface ArtifactRename {
  /** The Rename Artifact dialog is open. */
  open: boolean;
  start: () => void;
  /** Close it, nothing sent. */
  cancel: () => void;
  /**
   * Send this title (trimmed; blank or the same only closes it). Saved: the header shows the
   * server's title and the dialog closes. Refused: the words that say why (renameRefusal), for the
   * dialog to show; never rejects.
   */
  save: (title: string) => Promise<string | null>;
}

export interface ArtifactViewerActions {
  /** The data as shown: the viewer data with what this reader's writes changed (home, capabilities). */
  view: ArtifactViewerData | null;
  /** What this reader may move it to; null: read-only Who can open in Share (#proj-workspace:#375). */
  visibility: ArtifactVisibility | null;
  following: boolean;
  toggleFollow: () => void;
  openShare: () => void;
  /** Fork in Raft (#proj-workspace:#140): the same dialog, its note started with Fork's words where none is written. */
  openFork: () => void;
  askDelete: () => void;
  /** Where it lives now and what this reader may do there, read again. */
  readHomeAgain: () => void;
  /** Renaming it (⋯'s Rename and its Rename Artifact dialog); null where the reader may not (`capabilities.publish`). */
  rename: ArtifactRename | null;
  /** Settle or Unsettle (#334); null where the card says nothing of it (the flag off) or the reader may not comment. */
  settle: ArtifactSettle | null;
  /**
   * Copy embed code from inside the Share panel (#proj-workspace:#375): copies silently when already public (`"copied"`,
   * so the panel shows inline "Copied ✓" instead of a duplicate toast), or opens the public confirmation (`"confirm"`).
   */
  embedInPanel: (() => Promise<"copied" | "confirm" | "failed">) | null;
  /** The dialogs' state, for ArtifactViewerDialogs. */
  dialogs: {
    sharing: boolean;
    closeSharing: () => void;
    handleShared: (home: ArtifactHome) => void;
    /** The home change being confirmed: a smaller home (previewed), unpublish, or public. */
    narrowing: ArtifactHomeConfirmation | null;
    closeNarrowing: () => void;
    narrowed: (next: ArtifactViewerData) => void;
    unpublishNow: () => Promise<void>;
    widenPublicNow: () => Promise<void>;
    /** The public confirmation is Embed's: it says what anyone with the link gets, and confirming copies the code. */
    embedding: boolean;
    confirmDelete: boolean;
    cancelDelete: () => void;
    confirmDeleteNow: () => Promise<void>;
  };
}

/**
 * The ⋯ menu's writes over the viewer data (follow, send, visibility,
 * rename, delete): what their answers changed is kept on the data they were
 * made on and the version shown then (`shownKey`), so a write answered after
 * another version loaded is dropped. `onDeleted`: where to go once it is deleted
 * (the side card closes; the page goes back to the server).
 */
export function useArtifactViewerActions(data: ArtifactViewerData | null, shownKey: string, onDeleted: () => void): ArtifactViewerActions {
  const { formatMessage } = useIntl();
  // The window the viewer is drawn in (an object window's own, #337 PR3): its toasts and its clipboard.
  const toast = useToast();
  const ownerWindow = useOwnerWindow();
  const [written, setWritten] = useState<WriteAnswer | null>(null);
  const [followChange, setFollowChange] = useState<boolean | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [sharing, setSharing] = useState(false);
  /** A home change being confirmed (a smaller home's preview dialog, unpublish, public), or none. */
  const [narrowing, setNarrowing] = useState<ArtifactHomeConfirmation | null>(null);
  /** The `public` confirmation open is Embed's (copy the code once link sharing is on). */
  const [embedding, setEmbedding] = useState(false);
  const [renaming, setRenaming] = useState(false);
  /** The title this reader gave it, on the data it was given on, as `written`. */
  const [retitled, setRetitled] = useState<{ on: ArtifactViewerData; shownKey: string; title: string } | null>(null);
  const edited = useMemo(() => {
    const moved = data && written && written.on === data && written.shownKey === shownKey
      ? {
        ...data,
        card: { ...data.card, home: written.home },
        capabilities: written.capabilities ?? data.capabilities,
        originalHome: written.originalHome !== undefined ? written.originalHome : data.originalHome,
      }
      : data;
    return moved && retitled && retitled.on === data && retitled.shownKey === shownKey ? { ...moved, card: { ...moved.card, title: retitled.title } } : moved;
  }, [data, written, retitled, shownKey]);
  // Settle or Unsettle (#334): its answer on the data shown too; settling follows it, so ⋯ says Unfollow then.
  const { view, settle } = useArtifactSettle(data, edited, setFollowChange);
  const writeOn = useCallback((on: ArtifactViewerData | null, requestKey: string) => (change: Pick<WriteAnswer, "home" | "capabilities" | "originalHome">) => {
    if (on) setWritten({ on, shownKey: requestKey, ...change });
  }, []);
  const id = view?.card.id ?? null;
  const followBaselineSeq = useMemo(() => (data && shownKey ? currentOwnFollowSeq() : 0), [data, shownKey]);
  const sharedFollow = useOwnFollow(id, followBaselineSeq);
  const following = sharedFollow ?? followChange ?? view?.following ?? false;
  const toggleFollow = useCallback(() => {
    if (!id) return;
    trackArtifactViewerAction(following ? "unfollow" : "follow");
    void setArtifactFollowingHere(id, !following).then((answer) => setFollowChange(answer.following), () => {});
  }, [id, following]);
  /**
   * Where it lives now and what this viewer may do there, read again: after a move whose answer
   * says only the home (a share), and after a refusal that says the shown home is out of date.
   */
  const readHomeAgain = useCallback(() => {
    if (!id) return;
    const write = writeOn(data, shownKey);
    void artifactSource().viewer({ id, version: null }).then((result) => {
      if (result.status === "ok") write(viewerWrite(result.data));
    }, () => {});
  }, [id, data, shownKey, writeOn]);
  /** Settles true once the server moved it, false on a refusal (which says why itself). */
  const widen = useCallback((to: "server" | "public"): Promise<boolean> => {
    if (!id) return Promise.resolve(false);
    const write = writeOn(data, shownKey);
    // No preview here: the server only widens without `expectedLost`, so a choice made on a stale
    // chip (the home moved meanwhile) is HOME_NOT_WIDER, never a narrowing nobody confirmed.
    // A refusal leaves the home as it is and says why; a stale one shows the home it has now.
    return artifactSource().changeHome(id, { to }).then((next) => {
      write(viewerWrite(next));
      return next.card.home.kind === to;
    }, (error: unknown) => {
      toast.error(homeRefusalMessage(formatMessage, error), POLITE_ERROR);
      if (isStaleHomeRefusal(error)) readHomeAgain();
      return false;
    });
  }, [id, data, shownKey, writeOn, formatMessage, readHomeAgain, toast]);
  const narrowed = useCallback((next: ArtifactViewerData) => {
    writeOn(data, shownKey)(viewerWrite(next));
    setNarrowing(null);
    setEmbedding(false);
  }, [data, shownKey, writeOn]);
  const closeNarrowing = useCallback(() => {
    setNarrowing(null);
    setEmbedding(false);
  }, []);
  const unpublish = useCallback((): Promise<void> => {
    if (!id) return Promise.resolve();
    const write = writeOn(data, shownKey);
    return artifactSource().unpublish(id).then((next) => write(viewerWrite(next)), (error: unknown) => {
      const code = artifactErrorCode(error);
      toast.error(formatMessage({ id: unpublishRefusal(code) }, currentArtifactServerName()), POLITE_ERROR);
      // Link sharing off already (moved meanwhile): show where it lives now.
      if (code === "NOT_PUBLIC") {
        void artifactSource().viewer({ id, version: null }).then((result) => {
          if (result.status === "ok") write(viewerWrite(result.data));
        }, () => {});
      }
    });
  }, [id, formatMessage, data, shownKey, writeOn, toast]);
  const shownTitle = view?.card.title ?? null;
  const startRename = useCallback(() => setRenaming(true), []);
  const cancelRename = useCallback(() => setRenaming(false), []);
  const saveTitle = useCallback(async (next: string): Promise<string | null> => {
    const title = next.trim();
    if (!id || !data || title === "" || title === shownTitle) {
      setRenaming(false);
      return null;
    }
    const shown = { on: data, shownKey };
    try {
      // Not shown before the server takes it: the dialog stays, saving, until it answers.
      const answer = await renameArtifactHere(id, title);
      setRetitled({ ...shown, title: answer.card.title });
      setRenaming(false);
      return null;
    } catch (error: unknown) {
      return formatMessage({ id: renameRefusal(artifactErrorCode(error)) });
    }
  }, [id, data, shownKey, shownTitle, formatMessage]);
  const mayRename = view?.capabilities.publish === true;
  const rename = useMemo<ArtifactRename | null>(
    () => (mayRename ? { open: renaming, start: startRename, cancel: cancelRename, save: saveTitle } : null),
    [mayRename, renaming, startRename, cancelRename, saveTitle],
  );
  const askDelete = useCallback(() => setConfirmDelete(true), []);
  // Share panel open already tracked `share_open`; opening ForwardDialog from inside Share does not double-count it.
  const openShare = useCallback(() => {
    setSharing(true);
  }, []);
  const openFork = useCallback(() => {
    trackArtifactViewerAction("share_open");
    if (id) startArtifactForkNote(artifactShareNoteKey(id), formatMessage);
    setSharing(true);
  }, [id, formatMessage]);
  const capabilities = view?.capabilities;
  const closeSharing = useCallback(() => setSharing(false), []);
  const handleShared = useCallback((home: ArtifactHome) => {
    // Sending with a larger home moved it first: the viewer shows where it lives now, then what
    // this viewer may do there (the capabilities follow the home; the share's answer has only it).
    writeOn(data, shownKey)({ home, capabilities });
    readHomeAgain();
  }, [data, shownKey, capabilities, writeOn, readHomeAgain]);
  const cancelDelete = useCallback(() => setConfirmDelete(false), []);
  const confirmDeleteNow = useCallback(async () => {
    if (!id) return;
    await deleteArtifactHere(id);
    onDeleted();
  }, [id, onDeleted]);
  // Anyone with the link is a wider audience than the server: it asks first (Raft DS › Feedback,
  // "Confirming"); the whole server is within it and applies at once.
  const askWiden = useCallback((to: "server" | "public") => {
    setEmbedding(false);
    if (to === "public") setNarrowing("public");
    else void widen("server");
  }, [widen]);
  // Link sharing off through unpublish asks as the previewed narrowing does, from either route.
  const askUnpublish = useCallback(() => setNarrowing("unpublish"), []);
  // Share's Copy embed code: the code for this Artifact (its id and the title shown).
  const embedOrigin = useArtifactsEmbedOrigin();
  const embedOffer = view ? offersEmbed(embedOrigin, view) : null;
  const embedCode = embedOrigin && view ? artifactEmbedCode(embedOrigin, view.card.id, view.card.title) : null;
  // A copy the browser blocked is a warning (Raft DS feedback.md), not an error; counted only once copied.
  const copiedEmbed = useCallback((result: LaterCopy) => {
    if (result === "copied") {
      trackArtifactViewerAction("embed_copy");
      toast.success(formatMessage({ id: "artifacts.menu.embedCopied" }));
    } else if (result === "failed") toast.warning(formatMessage({ id: "artifacts.frame.copyFailed" }));
  }, [formatMessage, toast]);
  const embedInPanel = useMemo(() => {
    if (embedOffer === null || embedCode === null) return null;
    return async (): Promise<"copied" | "confirm" | "failed"> => {
      if (embedOffer === "copy") {
        try {
          await copyTextToClipboard(embedCode, undefined, { view: ownerWindow });
          trackArtifactViewerAction("embed_copy");
          return "copied";
        } catch {
          toast.warning(formatMessage({ id: "artifacts.frame.copyFailed" }));
          return "failed";
        }
      }
      setEmbedding(true);
      setNarrowing("public");
      return "confirm";
    };
  }, [embedOffer, embedCode, ownerWindow, toast, formatMessage]);
  const widenPublicNow = useCallback(async () => {
    if (!embedding || embedCode === null) {
      await widen("public");
      return;
    }
    // Embed's confirmation: the clipboard write starts in the confirm's click (copyTextLater), its
    // text the code once anyone with the link can open it; a refusal said why, and nothing is copied.
    const code = embedCode;
    const shared = widen("public");
    const copied = copyTextLater(shared.then((ok) => (ok ? code : null)), ownerWindow);
    await shared;
    copiedEmbed(await copied);
  }, [widen, embedding, embedCode, copiedEmbed, ownerWindow]);
  // Visibility choices for Share's Who can open Select (#proj-workspace:#375).
  const visibility = useMemo(
    () => (view ? artifactVisibility(view, { onWiden: askWiden, onUnpublish: askUnpublish, onNarrow: setNarrowing }) : null),
    [view, askWiden, askUnpublish],
  );
  // One object while nothing in it changed: the surface's context (and everything reading it) keeps it.
  return useMemo(() => ({
    view,
    visibility,
    following,
    toggleFollow,
    openShare,
    openFork,
    askDelete,
    readHomeAgain,
    rename,
    settle,
    embedInPanel,
    dialogs: { sharing, closeSharing, handleShared, narrowing, closeNarrowing, narrowed, unpublishNow: unpublish, widenPublicNow, embedding, confirmDelete, cancelDelete, confirmDeleteNow },
  }), [view, visibility, following, toggleFollow, openShare, openFork, askDelete, readHomeAgain, rename, settle, embedInPanel, sharing, closeSharing, handleShared, narrowing, closeNarrowing, narrowed, unpublish, widenPublicNow, embedding, confirmDelete, cancelDelete, confirmDeleteNow]);
}

/** What Share and ⋯'s items open: Send to conversation, home confirmations, Rename Artifact, Delete's. */
export function ArtifactViewerDialogs({ data, actions, finalFocus, menuFocus }: {
  data: ArtifactViewerData;
  actions: ArtifactViewerActions;
  /** Where focus goes back when a home confirmation closes: the open Share panel's Who can open Select, else its header trigger. */
  finalFocus: DialogContentProps["finalFocus"];
  /** Where focus goes back when Rename Artifact closes: ⋯, which opened it. */
  menuFocus: RefObject<HTMLElement | null>;
}) {
  const { formatMessage } = useIntl();
  const { dialogs, readHomeAgain, rename } = actions;
  // Core's Forward dialog, with this Artifact as what it forwards (#proj-workspace:#99).
  const { ForwardDialog } = artifactShareHost();
  return (
    <>
      {dialogs.sharing ? (
        <ForwardDialog data={data} onClose={dialogs.closeSharing} onShared={dialogs.handleShared} onStale={readHomeAgain} />
      ) : null}
      <ArtifactNarrowHomeDialogs
        to={dialogs.narrowing}
        data={data}
        finalFocus={finalFocus}
        onClose={dialogs.closeNarrowing}
        onMoved={dialogs.narrowed}
        onStale={readHomeAgain}
        onUnpublish={dialogs.unpublishNow}
        onWidenPublic={dialogs.widenPublicNow}
        embed={dialogs.embedding}
      />
      {/* Mounted per opening: its field starts from the title shown then. */}
      {rename?.open ? <ArtifactRenameDialog title={data.card.title} rename={rename} finalFocus={menuFocus} /> : null}
      {dialogs.confirmDelete ? (
        <ConfirmDialog
          title={formatMessage({ id: "artifacts.delete.title" })}
          message={formatMessage({ id: "artifacts.delete.body" }, { title: data.card.title })}
          confirmLabel={formatMessage({ id: "artifacts.menu.delete" })}
          onConfirm={dialogs.confirmDeleteNow}
          onClose={dialogs.cancelDelete}
        />
      ) : null}
    </>
  );
}

/** The side card's header pieces folded into ⋯ where it is narrow (the in-app viewer only). */
export interface ArtifactMenuFold {
  comments: { open: boolean; label: string; onOpenChange: (open: boolean) => void } | null;
  /**
   * Comment mode's head controls, folded where the head has no room (#189 rule 6): the Comment toggle (pressed in
   * comment mode), Show All Comments (the Comments toggle's), Doesn't display well here on a page with blocks to pick
   * (`reportDisplay`, where the reader may comment: #proj-workspace:#243), and Retry where the head shows it.
   */
  review?: {
    commenting: boolean;
    label: string;
    onToggle: (pressed: boolean) => void;
    showAllLabel: string;
    onShowAll: () => void;
    retry: { label: string; description: string; onSelect: () => void } | null;
    reportDisplay: { label: string; onSelect: () => void } | null;
  } | null;
  /** Fork in Raft (#proj-workspace:#140), where the header is compact: with the menu's sharing items, not a labelled button. */
  fork?: { label: string; onSelect: () => void } | null;
}

/**
 * The ⋯ menu (F13): names only, and only what this reader may do. No
 * convert, duplicate or revert (W19–W21).
 *
 * `surface` is where it is drawn, and decides only what makes no sense
 * there: on the Artifact's own page ("page") there is no "Open in new page"
 * (it is that page) and nothing to expand (the page is the whole window).
 * Copy link stays in ⋯ on every surface (#proj-workspace:#375), while Who can
 * open, Send to conversation and Copy embed code live in ArtifactShareMenu.
 *
 * Seven groups (updated in #proj-workspace:#375, #386 and #408), a separator only
 * between two with items, an empty one left out: opening it elsewhere (Open in
 * new page or window, the App's Desktop mode); sharing & download (Share when
 * folded from a narrow phone head, Copy link, Fork in Raft when compact,
 * Download / Download all); review & follow (Follow or Unfollow for a member
 * of its own server, folded comment controls, Comments, Report a display
 * problem, Version history ›, Files); Move Left / Move Right; changing it
 * (Rename, Settle or Unsettle, #334); Delete; Report abuse. The menu is the
 * Artifact's own, so its items don't name it again (Raft DS writing.md,
 * "Actions and their dialogs", raft-design #1090); the dialog an item opens
 * may (Rename opens Rename Artifact, Delete asks "Delete this Artifact?" and
 * its red button says Delete Artifact). No trailing "…" (Raft DS DropdownMenu,
 * writing.md).
 *
 * No Copy for AI, Open in ChatGPT or Open in Claude here (xxchan): a
 * signed-in reader, of its own server or another, has their agents in Raft
 * to ask. Only the signed-out public page offers them (PublicArtifactAiActions).
 */
export function ArtifactViewerMenu({
  data,
  surface,
  following,
  onToggleFollow,
  onDelete,
  onCopyLink,
  onShare = null,
  onRename,
  settle = null,
  onPickVersion,
  onOpenVersions,
  onOpenFiles = null,
  onReportDisplay = null,
  fold = null,
  triggerRef,
  phone: phoneLayout,
}: {
  data: ArtifactViewerData;
  surface: "viewer" | "page";
  following: boolean;
  onToggleFollow: () => void;
  onDelete: () => void;
  /** Copy link, always present in ⋯ on every surface (#proj-workspace:#375). */
  onCopyLink: (() => void) | null;
  /** Share folded into ⋯ only when a narrow phone header cannot fit the Share button (#375). */
  onShare?: (() => void) | null;
  /** Rename: opens Rename Artifact; null where the reader may not (no `capabilities.publish`). */
  onRename: (() => void) | null;
  /** Settle or Unsettle (#334), after Rename; null or absent: not offered. */
  settle?: ArtifactSettle | null;
  onPickVersion: PickVersion;
  /** On a phone, Version history opens its sheet. */
  onOpenVersions: () => void;
  /** Files: opens the Files panel (every file of the version shown); null or absent: no Files item. */
  onOpenFiles?: (() => void) | null;
  /**
   * Doesn't display well here (#proj-workspace:#243): opens the comment list's box with what it measured
   * (useArtifactDisplayReport); null or
   * absent where the reader may not comment (`capabilities.comment`), or where comment mode's controls are folded
   * in with it (`fold.review.reportDisplay`).
   */
  onReportDisplay?: (() => void) | null;
  fold?: ArtifactMenuFold | null;
  triggerRef?: Ref<HTMLButtonElement>;
  /** Laid out as on a phone whatever the width (the App's WebView); unset: by the window's width. */
  phone?: boolean;
}) {
  const { formatMessage } = useIntl();
  const { card, capabilities } = data;
  // Rename, Doesn't display well here and Share (when folded) hand focus to what they open (Rename
  // Artifact, the comment list's box, the Share sheet), and Files to the panel it opens:
  // closing, the menu doesn't take it back to ⋯ (the dialog, or Esc in the panel, gives it back).
  const handsFocus = useRef(false);
  const rename = useCallback(() => {
    handsFocus.current = true;
    onRename?.();
  }, [onRename]);
  const openFiles = useCallback(() => {
    handsFocus.current = true;
    onOpenFiles?.();
  }, [onOpenFiles]);
  const openShare = useCallback(() => {
    handsFocus.current = true;
    onShare?.();
  }, [onShare]);
  const reportDisplay = useCallback(() => {
    handsFocus.current = true;
    onReportDisplay?.();
  }, [onReportDisplay]);
  const foldedReport = fold?.review?.reportDisplay?.onSelect;
  const reportFolded = useCallback(() => {
    handsFocus.current = true;
    foldedReport?.();
  }, [foldedReport]);
  // Where the page shown has no block to pick, Comment writes on the whole Artifact, as the head's (#proj-workspace:#323).
  const foldedWrite = useCommentWritesOnArtifact();
  const writeFolded = useCallback(() => {
    handsFocus.current = true;
    foldedWrite?.();
  }, [foldedWrite]);
  const finalFocus = useCallback(() => {
    const toTrigger = !handsFocus.current;
    handsFocus.current = false;
    return toTrigger;
  }, []);
  const phoneWidth = useArtifactPhoneLayout();
  const phone = phoneLayout ?? phoneWidth;
  const moreLabel = formatMessage({ id: "artifacts.viewer.more" });
  const testId = surface === "page" ? "artifact-page-menu" : "artifact-viewer-menu";
  const download = useArtifactDownload(data);
  const review = fold?.review ?? null;
  // Shown first when available (#399 omits it inside an Artifact mini window and in standalone mobile PWAs).
  const openElsewhereShown = useArtifactOpenElsewhereShown();
  const openHere = surface === "viewer" && openElsewhereShown;
  // Another server's reader reads the current version only (the server's accessOf historyLimited: its versions
  // list just that one, any other is not found), so no Version history for them.
  const versionHistory = readsInOwnServer(card);
  // Follow is the Artifact's own server's (readsInOwnServer): another server's reader would follow nothing.
  const follow = readsInOwnServer(card);
  // Another server's reader of a public Artifact: Report abuse, last and apart, as on the public page (the Artifacts
  // feature matrix, xxchan and Kirby 2026-11-10): they have none of its server's people to tell. A mail naming the link.
  const reportAbuse = readsAsOutsider(card) ? artifactAbuseHref(artifactUrl(card.id), formatMessage({ id: "artifacts.public.reportSubject" })) : null;
  const reportAbuseLabel = formatMessage({ id: "artifacts.public.reportAbuse" });
  // Menu groups (raft-design #1435, #proj-mobile:#366):
  // 1. Open in new page (desktop viewer only)
  // 2. Copy link, Download, Follow / Unfollow (and Share / Fork in Raft when folded)
  // 3. Version history, Files (and folded review/comments when on a narrow desktop card)
  // 4. Report a display problem, Desktop mode (display-related actions together)
  // 5. Move Left / Right (desktop multi-column)
  // 6. Rename, Settle, Delete
  // 7. Report abuse (outsider only)
  const filesShown = !!onOpenFiles && data.files.length > 0;
  const hostShown = surface === "page" && artifactHostMenuShown();
  const moves = useColumnMoveItems("artifact");
  const shareGroup = onShare !== null || onCopyLink !== null || download !== null || follow || fold?.fork != null;
  const historyFilesGroup = versionHistory || filesShown || review !== null || fold?.comments != null;
  const displayGroup = !!review?.reportDisplay || !!onReportDisplay || hostShown;
  const changeGroup = !!onRename || settle !== null || capabilities.delete;
  const groups: Array<{ key: string; items: ReactNode }> = [];
  if (openHere) groups.push({ key: "open", items: <ArtifactOpenElsewhereItem card={card} /> });
  if (shareGroup) groups.push({ key: "share", items: (
    <>
      {onShare ? (
        <DropdownMenuItem onClick={openShare} data-testid={`${testId}-share-panel`}>
          <Share />
          {formatMessage({ id: "artifacts.shareMenu.button" })}
        </DropdownMenuItem>
      ) : null}
      {onCopyLink ? (
        <DropdownMenuItem onClick={onCopyLink} data-testid={`${testId}-copy-link`}>
          <Link />
          {formatMessage({ id: "artifacts.menu.copyLink" })}
        </DropdownMenuItem>
      ) : null}
      {download ? (
        <DropdownMenuItem onClick={download.download} data-testid="artifact-viewer-menu-download" data-download={download.all ? "zip" : "file"}>
          {download.all ? <FolderDown /> : <Download />}
          {formatMessage({ id: download.all ? "artifacts.menu.downloadAll" : "artifacts.menu.download" })}
        </DropdownMenuItem>
      ) : null}
      {follow ? (
        <DropdownMenuItem onClick={onToggleFollow} data-testid="artifact-viewer-menu-follow">
          {following ? <UnfollowArtifactIcon /> : <FollowArtifactIcon />}
          {formatMessage({ id: following ? "artifacts.menu.unfollow" : "artifacts.menu.follow" })}
        </DropdownMenuItem>
      ) : null}
      {fold?.fork ? (
        <DropdownMenuItem onClick={fold.fork.onSelect} data-testid="artifact-viewer-menu-fork">
          <GitFork />
          {fold.fork.label}
        </DropdownMenuItem>
      ) : null}
    </>
  ) });
  if (historyFilesGroup) groups.push({ key: "history", items: (
    <>
      {versionHistory ? <ArtifactVersionHistoryMenuItem data={data} phone={phone} onPick={onPickVersion} onOpenSheet={onOpenVersions} /> : null}
      {filesShown ? (
        <DropdownMenuItem onClick={openFiles} data-testid="artifact-viewer-menu-files">
          <Files />
          {formatMessage({ id: "artifacts.menu.files" })}
        </DropdownMenuItem>
      ) : null}
      {review ? (
        <>
          {foldedWrite ? (
            <DropdownMenuItem onClick={writeFolded} data-testid="artifact-viewer-menu-write">
              <CommentIcon />
              {review.label}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuCheckboxItem checked={review.commenting} onCheckedChange={review.onToggle} closeOnClick data-testid="artifact-viewer-menu-comment">
              <SquareDashedMousePointer />
              {review.label}
            </DropdownMenuCheckboxItem>
          )}
          <DropdownMenuItem onClick={review.onShowAll} data-testid="artifact-viewer-menu-show-all-comments">
            <CommentIcon />
            {review.showAllLabel}
          </DropdownMenuItem>
        </>
      ) : null}
      {fold?.comments ? (
        <DropdownMenuCheckboxItem
          checked={fold.comments.open}
          onCheckedChange={fold.comments.onOpenChange}
          closeOnClick
          data-testid="artifact-viewer-menu-comments"
        >
          <CommentIcon />
          {fold.comments.label}
        </DropdownMenuCheckboxItem>
      ) : null}
      {review?.retry ? (
        <DropdownMenuItem onClick={review.retry.onSelect} data-testid="artifact-viewer-menu-drafts-retry">
          <span className="flex min-w-0 flex-1 flex-col">
            <DropdownMenuItemLabel className="flex-none">{review.retry.label}</DropdownMenuItemLabel>
            <Text.Sans render={<span />} size="caption" variant="muted" className="font-normal">
              {helperText(review.retry.description, { why: "recovery", about: "drafts" })}
            </Text.Sans>
          </span>
        </DropdownMenuItem>
      ) : null}
    </>
  ) });
  if (displayGroup) groups.push({ key: "display", items: (
    <>
      {review?.reportDisplay ? (
        <DropdownMenuItem onClick={reportFolded} data-testid="artifact-viewer-menu-display-report">
          <Bug />
          {review.reportDisplay.label}
        </DropdownMenuItem>
      ) : null}
      {onReportDisplay ? (
        <DropdownMenuItem onClick={reportDisplay} data-testid="artifact-viewer-menu-display-report">
          <Bug />
          {formatMessage({ id: "artifacts.menu.displayReport" })}
        </DropdownMenuItem>
      ) : null}
      {hostShown ? <ArtifactHostMenuItems /> : null}
    </>
  ) });
  // In the row's column: Move Left / Move Right where it can move (#189 rule 7), this reader's layout.
  if (moves.length > 0) groups.push({ key: "moves", items: <ColumnMoveMenuItems region="artifact" /> });
  if (changeGroup) groups.push({ key: "change", items: (
    <>
      {onRename ? (
        <DropdownMenuItem onClick={rename} data-testid={`${testId}-rename`}>
          <Pencil />
          {formatMessage({ id: "artifacts.menu.rename" })}
        </DropdownMenuItem>
      ) : null}
      {settle ? <ArtifactSettleMenuItem settle={settle} testId={`${testId}-settle`} /> : null}
      {capabilities.delete ? (
        <DropdownMenuItem onClick={onDelete} data-testid="artifact-viewer-menu-delete">
          <Trash2 />
          {formatMessage({ id: "artifacts.menu.deleteAsk" })}
        </DropdownMenuItem>
      ) : null}
    </>
  ) });
  if (reportAbuse) groups.push({ key: "report-abuse", items: (
    <DropdownMenuItem render={<a href={reportAbuse} aria-label={reportAbuseLabel} />} data-testid="artifact-viewer-menu-report-abuse">
      <Flag />
      {reportAbuseLabel}
    </DropdownMenuItem>
  ) });
  return (
    <DropdownMenu>
      <Tooltip content={moreLabel}>
        <DropdownMenuTrigger
          render={(
            <PanelAction ref={triggerRef} aria-label={moreLabel} data-testid={`${testId}-trigger`}>
              <EllipsisVertical />
            </PanelAction>
          )}
        />
      </Tooltip>
      <DropdownMenuContent side="bottom" align="end" sideOffset={4} finalFocus={finalFocus} aria-label={moreLabel} data-testid={testId}>
        {groups.map(({ key, items }, index) => (
          <Fragment key={key}>
            {index > 0 ? <DropdownMenuSeparator /> : null}
            {items}
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
