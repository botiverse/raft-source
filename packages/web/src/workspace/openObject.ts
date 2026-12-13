/**
 * The one entry for opening an object (#proj-workspace:#479; contract agreed in
 * the design thread #proj-workspace:4a79be72, v2 and its amendments).
 *
 * Every place that opens a task, an Artifact, a file, a page (an App or a web
 * page), a thread or a channel panel calls `openObject(ref, opts)` and nothing
 * else: what to open is the `ref`, where the click came from is `opts`. The
 * caller passes the raw click or key press (`trigger`) and never decides on
 * ⌘ / Ctrl / middle click itself; the entry does, per kind.
 *
 * This file only DISPATCHES by kind. Each module writes the function that
 * opens its kind today and registers it with `registerLegacyOpener` from its
 * own file (task: Noel, page: AppFather, Artifact: Remy; file, thread and
 * panel: workspace/legacyOpeners/), so no two owners edit the same file.
 * With `workspace_tabs_v0` off, openObject calls the registered opener for
 * the ref's kind: moving a call site onto openObject changes no behaviour.
 * With it on, the workspace tabs shell (workspace/shell/, loaded lazily by
 * WorkspaceShellEntry, which renders it only while the flag is on) registers
 * its router (`registerShellRouter`) while it is mounted: openObject asks it
 * first, and the legacy opener opens whatever it leaves (`"legacy"`). A
 * registered router is the flag's answer here: the shell and openObject never
 * disagree (useServerFeatureFlag keeps a flag on for a consumer that has shown
 * it on, even when a later read says off).
 *
 * A page opened by a web link is decided first, once, whatever the flag (#proj-workspace:#506): in Raft or the system
 * browser (or the first-time question), by the page module's link decision (`registerPageOpenDecision`). Only "in
 * Raft" goes on to the shell router and the legacy opener, which lay it out (a workspace tab, or beside the
 * conversation) and never decide it again.
 *
 * The answer: `true` when the app took over the open (the trigger's default is
 * then prevented, here, when `trigger` is given); `false` when it did not, for
 * example on a public or standalone page outside the app, so the caller lets
 * the native `<a href>` navigate. No opener registered for the kind: an error
 * in the console in development, and `false`.
 */
import type { ChannelId } from "@botiverse/raft-shared";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";

import type { Message } from "../store/messageStore";
import type { TabId } from "./tabId";

export type { TabId } from "./tabId";

/** A task, known by `taskId` (not its number). */
export type TaskObjectRef = {
  kind: "task";
  taskId: string;
  /** The task's channel: today's openers need it (a cold-start link has only this). Not part of the task's identity. */
  channelId: string;
  /** The task's conversation as this server sees it (its local channel id), when the click already has it: saves the
   *  dialog a lookup. Not part of the task's identity; absent, the dialog finds it (a joint channel's always does). */
  conversationChannelId?: string;
  /** A message of the task's conversation to land on (a search hit, a link to it). */
  focusedMessageId?: string;
  /** A legacy orphan (the deprecated tasks table: no message and no conversation yet; the server makes its
   *  conversation once its status or assignee changes). What the task is, not which: with workspace_tabs_v0 off
   *  the legacy opener opens the read-only legacy task panel; with it on, the task opens as a task tab. */
  legacy?: true;
};

export type ArtifactObjectRef = {
  kind: "artifact";
  artifactId: string;
  version?: number;
  file?: string;
  /** Land on this comment; with `openComments`, in the open comment list. */
  commentId?: string;
  /** Open the comment list. */
  openComments?: boolean;
};

/**
 * A file (an attachment), known by `fileId`. `file` and `hostMessage` are what
 * the click already has, not part of the file's identity: there is no read of
 * an attachment's metadata by id, and today's previews need it.
 */
export type FileObjectRef = {
  kind: "file";
  fileId: string;
  /** Picks the preview (image, document, HTML, video, audio, or a download). */
  file: {
    filename: string;
    mimeType: string;
    sizeBytes: number;
    width?: number | null;
    height?: number | null;
    /** Needed for SVG and HEIC images, which preview only through it. */
    thumbnailUrl?: string | null;
    hasThumbnail?: boolean;
  };
  /** The message the file is attached to: the preview's comment context. */
  hostMessage?: Pick<Message, "id" | "channelId" | "senderId" | "senderType">;
};

/**
 * An App or a web page, one kind: whether a URL is an App is decided by the
 * entry from its domain. `app.clientId` is a hint for an App known before its
 * URL (the rail, the new tab's App rows): the entry takes its start URL from
 * the App's registration. Never a credential: identity is still checked by
 * domain. At least one of `url` and `app`.
 */
export type PageObjectRef =
  | { kind: "page"; url: string; app?: { clientId: string } }
  | { kind: "page"; url?: undefined; app: { clientId: string } };

/** A thread, known by its parent message. */
export type ThreadObjectRef = {
  kind: "thread";
  parentMessageId: string;
  /** The parent message's conversation (today's thread opener needs it). Not part of the thread's identity. */
  channelId: string;
  /** The thread's own conversation, when already known (saves a lookup). */
  threadChannelId?: string;
  /** A reply to land on. */
  focusedMessageId?: string;
};

export type ChannelPanel = "tasks" | "files" | "channelDetails" | "memberDetails";

/** A channel's panel; `memberDetails` names the member and its type (the profile it opens needs both). */
export type PanelObjectRef =
  | { kind: "panel"; panel: Exclude<ChannelPanel, "memberDetails">; channelId: string }
  | { kind: "panel"; panel: "memberDetails"; channelId: string; memberId: string; memberType: "agent" | "human" | "computer" };

/**
 * The shell's own New tab page (#proj-workspace:#490; tabs-and-panes.md, New tab): no object, a page that answers
 * "what does this pane want to show next". `id` makes each one its own tab (one per press). Only the shell makes it
 * (the tab bar's +, ⌘T in the desktop app); nothing opens it through openObject, and it has no legacy opener.
 */
export type NewTabObjectRef = { kind: "newTab"; id: string };

export type PaneObjectRef =
  | TaskObjectRef
  | ArtifactObjectRef
  | FileObjectRef
  | PageObjectRef
  | ThreadObjectRef
  | PanelObjectRef
  | NewTabObjectRef;

export type PaneObjectKind = PaneObjectRef["kind"];

/** The ref of one kind, narrowed. */
export type PaneObjectRefOf<K extends PaneObjectKind> = Extract<PaneObjectRef, { kind: K }>;

/**
 * Where the open came from:
 * - "conversation": a card, link or `#7` in a message;
 * - "list": Activity, the Tasks page, search results, the Artifacts page (`list` says which);
 * - "panel": a list in a channel panel (its task list, its files), or a link in a details panel (an App's
 *   homepage on its details, an agent's App row's View service);
 * - "newTab": the new tab's box and lists;
 * - "rail": an App on the rail;
 * - "url": an `?open=…` deep link in the address;
 * - "page": something a page opened (a new window, "Open in new tab"; `openerTab` says which page).
 */
export type OpenFrom = "conversation" | "list" | "panel" | "newTab" | "rail" | "url" | "page";

/** Which list, for `from: "list"`: next-replaces-previous holds only within one list. */
export type OpenList = "activity" | "tasks" | "search" | "artifacts";

type OpenOptionsBase = {
  /**
   * The click or key press, as the handler got it: React's event (just pass
   * `e`) or a DOM event. The entry reads its modifiers, per kind, and
   * prevents its default when the app took the open. With no `triggerEl`,
   * the event's `currentTarget` is the trigger element (with a React event,
   * the element whose handler runs). Where an opener stops propagation
   * (a thread's ⌘-click window), it does so on the event passed here, so
   * pass React's event for React's propagation to stop.
   */
  trigger?: MouseEvent | KeyboardEvent | ReactMouseEvent | ReactKeyboardEvent;
  /**
   * The element that started the open: focus returns there, and it tells an
   * object window from the main one (a Files panel opened in an object
   * window raises the main window for the preview). Pass it when there is no
   * event (a menu, after an await).
   */
  triggerEl?: HTMLElement | null;
  /** The conversation the click happened in (messages, panels and the new tab pass it; the rail and URL deep links don't). */
  conversationId?: ChannelId;
  /** Today's `artifact_opened` source (message_card, message_chip, link, activity, files…), passed through to the openers. */
  analyticsSource?: string;
  /**
   * Open without taking the focus (behind what is in front). With a `trigger`, the entry decides this itself from
   * it (a middle click); only an open with no event, a request a page sent, passes it.
   */
  background?: boolean;
  /**
   * The person asked for a tab of the object, not what its click does (#proj-workspace:#487): Open as tab in the head
   * of the pane beside the conversation, or the object dragged into a pane. A module whose click opens elsewhere (an
   * image in the Lightbox, a thread in the pane beside the conversation) answers a tab for it in its `placeOpen`
   * where the object can be a tab; one that can't (an App on the web) answers as for a click, and the open isn't a
   * tab. Only the shell's entries pass it (they show with `workspace_tabs_v0` on); a legacy opener ignores it.
   */
  asTab?: boolean;
  /**
   * A button that shows and hides the object (a channel header's Tasks or Files, #proj-workspace:#487): where the
   * object's tab is in front and on screen, the open closes it instead; else it opens, or comes to the front, as any
   * open. Only for `openObjectInShell`: with the shell not mounted the caller's own toggle runs.
   */
  toggle?: boolean;
  /**
   * `kind: "page"` only: the address leaves the App tab that asked for it. Only a request a page sent carries it,
   * as the shell decided it (appTabLeaves, in the desktop app); never guessed from the address.
   */
  leavesApp?: boolean;
  /**
   * `kind: "page"`, a web link (or a link out of an App's page, `leavesApp`) the page module's link decision sent to
   * Raft (#proj-workspace:#506): in front, or behind (`background`); `app`, as an installed App's page (the App rule:
   * a plain click on its link). Set only by
   * the page module's link decisions (registerPageOpenDecision, and a frame's link, webPreview/frameLinks.ts), never
   * by another caller: the shell router and the legacy opener only lay it out, a workspace tab with workspace_tabs_v0
   * on, else beside the conversation.
   */
  inRaft?: { background: boolean; app: boolean };
};

/**
 * What a page asks for (`from: "page"`), which says where it opens: `"link"`, a link or window the page opens (its
 * request to the shell); `"openInBrowser"`, its Open in browser (the address row, the tab's menu, a refusal's
 * button). Typed, never read from `analyticsSource`, which only labels the open for analytics.
 */
export type PageAction = "link" | "openInBrowser";

export type OpenOptions = OpenOptionsBase & (
  | { from: "list"; list: OpenList; openerTab?: TabId }
  /** `openerTab`: the page's tab; null where it has none (the frame beside a conversation) or a request didn't say which. */
  | { from: "page"; openerTab: TabId | null; pageAction: PageAction; list?: OpenList }
  | { from: Exclude<OpenFrom, "list" | "page">; list?: OpenList; openerTab?: TabId }
);

/** Opens one kind the way the app does today. `true`: the app took the open. */
export type LegacyOpener<K extends PaneObjectKind> = (ref: PaneObjectRefOf<K>, opts: OpenOptions) => boolean;

type LegacyOpeners = { [K in PaneObjectKind]?: LegacyOpener<K> };

const legacyOpeners: LegacyOpeners = {};

/**
 * Register the function that opens `kind` today. One per kind, registered by
 * the kind's module from its own file; a later registration replaces the
 * earlier one (hot reload). Returns an unregister function, which removes the
 * opener only while it is still the registered one.
 */
export function registerLegacyOpener<K extends PaneObjectKind>(kind: K, fn: LegacyOpener<K>): () => void {
  (legacyOpeners as Record<K, LegacyOpener<K> | undefined>)[kind] = fn;
  return () => {
    const openers = legacyOpeners as Record<K, LegacyOpener<K> | undefined>;
    if (openers[kind] === fn) delete openers[kind];
  };
}

function legacyOpenerFor<K extends PaneObjectKind>(kind: K): LegacyOpener<K> | undefined {
  return (legacyOpeners as Record<K, LegacyOpener<K> | undefined>)[kind];
}

/**
 * What the shell's router answers for an open: `true` or `false` as an opener
 * does (it took the open, or not), or `"legacy"` to leave it to the kind's
 * legacy opener (a kind with no module yet, an open from a list, a module's
 * `main` or `elsewhere` placement).
 */
export type ShellRouteResult = boolean | "legacy";

export type ShellRouter = (ref: PaneObjectRef, opts: OpenOptions) => ShellRouteResult;

let shellRouter: ShellRouter | null = null;

/**
 * The workspace tabs shell's router (workspace/shell/routeOpen.ts), registered
 * by the shell while it is mounted, so only with `workspace_tabs_v0` on and
 * its chunk loaded. One at a time; returns an unregister function, which
 * removes the router only while it is still the registered one.
 */
export function registerShellRouter(fn: ShellRouter): () => void {
  shellRouter = fn;
  return () => {
    if (shellRouter === fn) shellRouter = null;
  };
}

/** Whether the workspace tabs shell's router is registered (workspace_tabs_v0 on, its chunk loaded): an open in Raft lays out as a tab. */
export function hasShellRouter(): boolean {
  return shellRouter !== null;
}

/**
 * The page module's one decision for a page a web link opens (pageLinkOpener.ts): `true` it took the open (the system
 * browser, the first-time question), `false` it leaves it to the link's own way, or the options to lay it out with
 * (`inRaft`), or the same options where it isn't a web link's to decide. Registered when that module loads.
 */
export type PageOpenDecision = (ref: PageObjectRef, opts: OpenOptions) => boolean | OpenOptions;

let pageOpenDecision: PageOpenDecision | null = null;

export function registerPageOpenDecision(fn: PageOpenDecision): () => void {
  pageOpenDecision = fn;
  return () => {
    if (pageOpenDecision === fn) pageOpenDecision = null;
  };
}

/**
 * Only the shell's answer for an open: `true` when the workspace tabs shell took it (a tab opened, came to the
 * front, or, for a `toggle`, closed; the trigger's default is then prevented); `false` when the shell isn't
 * mounted (`workspace_tabs_v0` off, its chunk not loaded) or leaves the open to today's opener, and the caller then
 * runs today's code, unchanged. For a call site whose today isn't one registered opener's (a message's image
 * gallery, a header button's toggle, a thread's ⌘-click window): with the flag off it is exactly today's.
 */
export function openObjectInShell(ref: PaneObjectRef, opts: OpenOptions): boolean {
  if (!shellRouter) return false;
  const routed = shellRouter(ref, opts);
  if (routed === "legacy" || !routed) return false;
  opts.trigger?.preventDefault();
  return true;
}

/**
 * Open `ref`. Returns whether the app took the open (see the file comment);
 * when it did and `opts.trigger` is given, its default is prevented here.
 */
export function openObject(ref: PaneObjectRef, initialOpts: OpenOptions): boolean {
  let opts = initialOpts;
  // A web link's page: in Raft or not is decided once, here, before the shell and today's opener split.
  if (ref.kind === "page" && pageOpenDecision) {
    const decided = pageOpenDecision(ref, opts);
    if (typeof decided === "boolean") {
      if (decided) opts.trigger?.preventDefault();
      return decided;
    }
    opts = decided;
  }
  // The shell first, where it is mounted (only with the flag on); anything it leaves goes to today's opener.
  if (shellRouter) {
    const routed = shellRouter(ref, opts);
    if (routed !== "legacy") {
      if (routed) opts.trigger?.preventDefault();
      return routed;
    }
  }
  const opener = legacyOpenerFor(ref.kind) as LegacyOpener<PaneObjectKind> | undefined;
  if (!opener) {
    if (import.meta.env.DEV) console.error(`openObject: no opener registered for kind "${ref.kind}"`, ref);
    return false;
  }
  const took = opener(ref, opts);
  if (took) opts.trigger?.preventDefault();
  return took;
}
