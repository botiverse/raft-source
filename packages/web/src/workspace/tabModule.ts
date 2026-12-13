/**
 * How a kind of object plugs into the workspace tabs shell (`workspace_tabs_v0`,
 * #proj-workspace:#479; rules: raft-design design/patterns/tabs-and-panes.md).
 *
 * The shell does what is the same for every object: panes, tab bars, widths,
 * the tab's menu, dragging, maximizing, Escape's last step. Each kind of object
 * is a module answering the same nine questions, registered from its own file
 * with `registerTabModule` (task: Noel, Artifact: Remy, page: AppFather; file,
 * thread and panel: Kirby), so a new kind adds a module and never changes the
 * shell:
 *
 *   (1) what its tab says          useLabel
 *   (2) its row of buttons         ToolRow, useHasToolRow
 *   (3) its ⋯ (object actions)     objectMenu
 *   (4) what counts as new         useNew
 *   (5) what shows when it can't   useAvailability
 *       open
 *   (6) where it opens             placeOpen
 *   (7) how it lives in the        useBackground
 *       background
 *   (8) Escape inside it           TabContentProps.registerEscape,
 *                                  forwardEscape
 *   (9) its narrow layout          TabState.layout
 *
 * plus its identity (`key`: one tab per object), its body (`Content`) and an
 * optional `Provider` that everything of the module's in one tab shares.
 *
 * A module never reads the flag (only the shell's entry does, via
 * useWorkspaceTabsOn). What it knows about its tab (front, visible, focused,
 * maximized, layout) the shell hands it as a {@link TabState}. A module may
 * register whatever the flag; until the shell reads the registry (and with the
 * flag off), a registration changes nothing.
 *
 * Types, and a registry that stores registrations; the shell that reads them
 * is workspace/shell/ (WorkspaceShellEntry), and the modules it registers are
 * listed in workspace/shell/moduleList.ts only. Nothing here imports
 * raft-ui's tab parts; rows and menus are React components the shell places
 * in its panes and menus.
 *
 * Every callback the shell passes (`registerEscape`, `forwardEscape`,
 * `focusPane`, `handFocus`, `closeTab`) keeps its identity for the tab's life,
 * so it is safe in an effect's dependencies.
 */
import type { Brand } from "@botiverse/raft-shared";
import type { ComponentType, ReactNode } from "react";

import type { OpenOptions, PaneObjectKind, PaneObjectRef, PaneObjectRefOf } from "./openObject";
import type { TabId } from "./tabId";

/**
 * Identity: one tab per object within a main anchor's set of tabs (a
 * channel's, the Tasks page's…). `"<kind>:<module key>"`, made only by
 * {@link tabKeyOf}; opening a ref whose key is already open there brings that
 * tab to the front instead of adding one.
 */
export type TabKey = Brand<string, "TabKey">;

/** (9) How much room the tab's pane has: a wide pane, a narrow one (under 280px), or a phone (the tab fills the screen). */
export type TabLayout = "wide" | "narrow" | "phone";

/**
 * What a module knows about its tab, from the shell, live. The only way a
 * module learns whether it is open, in front or seen: never from the flag,
 * never by asking the shell's store.
 */
export type TabState<K extends PaneObjectKind> = {
  /** The tab, made by the shell; what a page passes back as `openerTab` when it opens something. */
  tabId: TabId;
  /**
   * The latest ref opened into this tab. Opening the same object again (same
   * key) replaces it, so what isn't identity (`focusedMessageId`, `commentId`,
   * `version`…) follows the latest open.
   */
  ref: PaneObjectRefOf<K>;
  /**
   * Goes up by one every time openObject lands on this tab, its first open
   * included, and also when the same ref is opened again. When it changes,
   * Content focuses and highlights what `ref` points at again (the message,
   * the comment), as today's focusNonce does.
   */
  openSeq: number;
  /**
   * (6) In the pane beside the conversation or list (opened from a list worked
   * through one item at a time): the next item from that list replaces it.
   * `false`: a tab kept until closed. Either way it has a TabId and a label.
   * A replacement is a new tab: a new `tabId`, a fresh Provider, `openSeq`
   * from 1; nothing of the item it replaced carries over.
   */
  beside: boolean;
  /** The front tab of its pane: it shows its × and its row. */
  front: boolean;
  /** (4) On screen: in front, its pane neither folded nor hidden by another pane's maximize. Clear what's new once true. */
  visible: boolean;
  /** (8) Its pane has the focus. Escape pressed in the pane reaches only its front tab's handlers; each tab has its own stack. */
  paneFocused: boolean;
  /** (9) Its pane is maximized: the body has the whole width. */
  maximized: boolean;
  /** (9) Its narrow layout: the module lays out its row and body for this. */
  layout: TabLayout;
};

/**
 * (1) What the tab says, by where it comes from. Read live, so a rename, a new
 * status or a new icon shows in every open tab. The shell shows no title
 * while `useAvailability` is `unavailable`, whatever this says.
 */
export type TabLabel =
  /** An App: its registered icon and name, never the page's own favicon or title. */
  | {
      source: "app";
      /** 16px, the App's registered icon. */
      icon: ReactNode;
      /** The App's registered name. */
      title: string;
      /** It asked in the background to sign in with Raft: a key on the tab; it goes on once shown. */
      waitingSignIn?: boolean;
    }
  /** A web page: a globe and its domain (drawn by SiteDomain). */
  | {
      source: "site";
      /** 16px, the globe. */
      icon: ReactNode;
      /** The page's host (`URL.host`), never the whole address: raft-ui's Tab draws it with SiteDomain. */
      title: string;
      /** The page's own title: only a supplement after the domain, only on the front tab. */
      pageTitle?: string;
      /** Served over http ("Not secure"). */
      insecure?: boolean;
    }
  /** A Raft object: a task, an Artifact, a file, a thread, a panel. */
  | {
      source: "object";
      /**
       * 16px: a task's status icon, otherwise the object's type icon. While the
       * object can't open, the module returns the kind's plain icon (a status
       * would reveal it): the shell hides the title, the icon is the module's.
       */
      icon: ReactNode;
      /** The object's title; `null` while it can't open (the tab never reveals it). */
      title: string | null;
      /**
       * What goes before the title, whole: a task's reference (`#channel:#7`,
       * `dm:@Martin:#7`), or the kind a title alone wouldn't say ("Thread"
       * before a thread's first line). raft-ui's Tab lets its place give way
       * first (keeping a task's number).
       */
      prefix?: string;
    };

/**
 * (4) What's new on the object that this person hasn't seen: `count` (1 or
 * more) for what can be counted (new replies, new comments), `dot` for what
 * can't (a new version). Only the module knows; the shell only shows it (on
 * the tab, and as one dot on All tabs while the tab is hidden there). `null`:
 * nothing new.
 */
export type TabNew = { count: number; dot?: false } | { count?: undefined; dot: true } | null;

/** What the shell hands an `actionable` view. */
export type TabActionableProps = {
  /** Close this tab (a removed App's Close tab). */
  closeTab: () => void;
};

/**
 * (5) Whether the object opens. What the pane shows, and whether `Content`
 * is mounted:
 * - `loading`: Content mounted, once `useBackground` has answered (a frame
 *   must load to learn whether it opens; a page unloaded in the background
 *   reloads here, the "wait" look); the module draws its own loading look
 *   inside it;
 * - `ready`: Content mounted;
 * - `unavailable`: the one look, the same for a deleted object and one the
 *   person can't see (no title, no reason): `message` and the shell's Close
 *   tab, instead of Content (a fixed frame is unloaded);
 * - `actionable`: only where the person can do something (install or ask to
 *   install, retry, open in browser, "<App> can no longer be used" with Close
 *   tab): `view` instead of Content. A fixed frame is kept (hidden) unless
 *   `clear`, when it is unloaded at once (an App removed or no longer
 *   allowed: its content cleared). Read only isn't here: the body shows it;
 * - `closed`: the person deleted it here; the shell closes the tab.
 */
export type TabAvailability =
  | { state: "loading" }
  | { state: "ready" }
  | { state: "unavailable"; message: ReactNode }
  | { state: "actionable"; view: (props: TabActionableProps) => ReactNode; clear?: boolean }
  | { state: "closed" };

/**
 * (6) Where an open goes, when the module makes an exception to the two
 * rules (from a list worked through one item at a time: the pane beside it,
 * the next item replacing it; from anywhere else: a tab, one per object).
 * - `beside`: the pane beside the conversation or list (`TabState.beside`);
 * - `tab`: a tab; `pane: "side"`, in the side column, splitting one off when
 *   there is none (a task from its channel's task list, a channel panel);
 * - `main`: a main anchor, not a tab (an App on the rail, a person on
 *   Members): the main area's own opener does it, today the kind's legacy
 *   opener;
 * - `elsewhere`: not a tab at all (the Lightbox, a profile card, the system
 *   browser): the kind's legacy opener does it.
 */
export type TabPlacement = { at: "beside" } | { at: "tab"; pane?: "side" } | { at: "main" } | { at: "elsewhere" };

/**
 * (7) How it lives in the background.
 * - `inline`: rendered in its pane and kept mounted while hidden (drafts,
 *   scroll, an expanded header stay); never unloaded. Moving it to another
 *   pane may mount it again there: keep what must survive a move (a draft,
 *   an expanded header) in the Provider, or in a store keyed by `tabId` or
 *   the object.
 * - `fixed`: for any module whose body is a frame (an App, a web page, an
 *   Artifact rendered through Porthole: HTML, Markdown, PDF), not pages
 *   only. Content stays mounted while hidden, as `inline`.
 *   - An iframe lives in the app's one fixed layer (FrameHostLayer,
 *     components/layout/frameHost): Content puts a FrameSlot in the pane's
 *     body and portals the frame into the layer (HostedFramePortal), so it
 *     never changes parent; moving, splitting, maximizing and switching tabs
 *     or channels never reload it. FrameHost's limit is the only one: at
 *     most 8 hidden entries that aren't `busy` (DEFAULT_MAX_HIDDEN_ENTRIES;
 *     a busy one isn't counted), across the shell's tabs and the legacy
 *     beside/side surfaces alike; past that it unloads the one seen longest
 *     ago. The shell counts nothing and unloads nothing. An unloaded frame
 *     reloads when its tab shows again; the tab's Provider and Content are
 *     never mounted again for it.
 *   - A native view (Raft Desktop's built-in browser: an App, a web page)
 *     isn't the shell's to unload: the desktop browser owns it (an App tab's
 *     view is the one the App shows in the main area), it registers no
 *     FrameHost entry and is outside the limit, and `keepLoaded` means
 *     nothing for it. The shell only shows, hides and places it.
 *   - Today the Artifact module renders its frame inline in the tab's body
 *     (DisableFrameHost in ArtifactTabViews), so Artifact tabs are outside
 *     the limit and reload on a channel switch until a follow-up (Remy)
 *     moves them into FrameHost.
 *   `keepLoaded`: the module asks to keep its iframe while it is hidden
 *   (today: a web page tab's frame still on its first load); it has an
 *   effect only through the module's own FrameHost entry, see
 *   `useBackground`. What a module answers for a native view, or the
 *   Artifact module while its frame is inline, keeps nothing.
 */
export type TabBackground = { layer: "inline" } | { layer: "fixed"; keepLoaded?: boolean };

/** What the module's parts get: their tab. */
export type TabPartProps<K extends PaneObjectKind> = { tab: TabState<K> };

/** Wraps everything of the module's in one tab, so it can share React context (comment mode, a find bar's state, the frame). */
export type TabProviderProps<K extends PaneObjectKind> = TabPartProps<K> & { children: ReactNode };

/** (3) A menu's items. */
export type TabMenuProps<K extends PaneObjectKind> = TabPartProps<K> & {
  /**
   * Call from an item that hands focus elsewhere (a dialog, a panel, a find
   * bar, a comment box); otherwise focus goes back to the ⋯ or the tab the
   * menu opened from.
   */
  handFocus: () => void;
};

/** (2) The row of buttons. */
export type TabToolRowProps<K extends PaneObjectKind> = TabPartProps<K> & {
  /**
   * Call from a button, or from an item of a ⋯ the row draws itself, that
   * hands focus elsewhere (a dialog, a panel, a find bar, a comment box), as
   * {@link TabMenuProps.handFocus}.
   */
  handFocus: () => void;
};

/** The body. */
export type TabContentProps<K extends PaneObjectKind> = TabPartProps<K> & {
  /**
   * (8) Escape inside it. Register a handler that closes the object's own
   * layer it stands for (its find bar, a comment card, a picker, its
   * pulled-down header…) and returns `true`, or returns `false` when that
   * layer isn't open. Handlers are a stack: on Escape the shell asks the
   * last registered first, and stops at the first `true` (and prevents the
   * key's default); when all return `false` it goes on (a maximized pane
   * restores). One layer per press, never clearing a draft. A handler gets
   * the key's `KeyboardEvent` (its target says where focus was: a layer
   * that closes only while focus is inside it reads it); it may ignore it.
   * The shell never asks for a key whose default was already prevented, nor
   * one that is part of an IME composition. Returns the unregister function.
   * The shell doesn't hear a key pressed while focus is inside a
   * cross-origin frame: an App or a web page keeps its Escape; a frame that
   * reports it uses `forwardEscape`.
   */
  registerEscape: (handler: (event: KeyboardEvent) => boolean) => () => void;
  /**
   * (8) Call when a cross-origin frame the body renders (a Porthole Artifact,
   * an HTML document) reports an Escape pressed inside it. The shell runs the
   * same chain as an Escape pressed in the pane: this tab's registered
   * handlers, last first, stopping at the first that closes a layer, then its
   * own steps (a maximized pane restores). `event`: the key event the frame
   * reported, if the body has one; without it the handlers get a synthetic
   * Escape keydown.
   */
  forwardEscape: (event?: KeyboardEvent) => void;
  /**
   * Call when the body's cross-origin frame reports a press inside it: the
   * shell marks this pane focused, as a pointer press anywhere else in a pane
   * does (the shell can't see presses inside the frame).
   */
  focusPane: () => void;
  /** Close this tab: the object left it for a place of its own (a thread popped out into its own window). */
  closeTab: () => void;
};

/** (3) The object's own actions. */
export type TabObjectMenu<K extends PaneObjectKind> = {
  /**
   * `row`: the ⋯ at the end of its row (an object of the app's own: a task,
   * an Artifact, a file). `tabMenu`: first in the tab's menu, before the
   * shell's own items (no kind uses it now: a page draws its ⋯ in its row, #proj-workspace:#485).
   */
  at: "row" | "tabMenu";
  /** `row`: the ⋯'s accessible name and tooltip ("More actions" by default; a task's is "Task actions"). */
  label?: string;
  /**
   * The items: DropdownMenu items for `row`, ContextMenu items for `tabMenu`.
   * At most one ⋯ per pane, no tab or pane actions here (the shell adds them).
   * `tabMenu` items render outside the module's Provider (see `Provider`):
   * they read by `tab.tabId`.
   */
  Items: ComponentType<TabMenuProps<K>>;
};

/** One kind's module: its answers to the nine questions. */
export type TabModule<K extends PaneObjectKind> = {
  /**
   * Identity: which object `ref` is, within its kind (a task by its id, an
   * Artifact by its id with versions inside the one tab, a thread by its
   * parent message, a panel by channel and panel). Not what the click adds (a
   * message to land on, a comment, a version). A kind with two kinds of
   * identity keeps them apart (a page: `app:<client id>` for an App,
   * `url:<URL>` for a web page).
   */
  key: (ref: PaneObjectRefOf<K>) => string;
  /** (1) What its tab says. A hook: subscribe to the object, so the label follows renames. */
  useLabel: (tab: TabState<K>) => TabLabel;
  /**
   * (2) Its row of buttons, the shell's PaneToolRow, left of the ⋯; absent
   * where the kind never has one. Items give way as the pane narrows in the
   * order the module declares (raft-ui FitToolbar steps); the ⋯ always stays.
   * A module may leave out `objectMenu` and draw its own ⋯ at the end of this
   * row instead (when its items are the row's collapsed buttons, say). The
   * pane still has at most one ⋯: the objectMenu's or the row's, never both.
   */
  ToolRow?: ComponentType<TabToolRowProps<K>>;
  /**
   * (2) Whether this tab has a row, where it varies within the kind (an App
   * on its own domain has none, a web page has one; the file list has none,
   * the task list has one). Absent: a row whenever `ToolRow` is given.
   * Ignored without `ToolRow`.
   */
  useHasToolRow?: (tab: TabState<K>) => boolean;
  /** (3) Its ⋯: the object's own actions. Absent: none (a panel), or the row draws its own (see `ToolRow`). */
  objectMenu?: TabObjectMenu<K>;
  /** (4) What counts as new. Absent: never anything. */
  useNew?: (tab: TabState<K>) => TabNew;
  /** (5) Whether it opens, and what shows when it can't. */
  useAvailability: (tab: TabState<K>) => TabAvailability;
  /**
   * (6) Where it opens: its exceptions to the two rules; `null` (or absent)
   * for the rules. Decided before a tab exists, from the open alone.
   */
  placeOpen?: (ref: PaneObjectRefOf<K>, opts: OpenOptions) => TabPlacement | null;
  /**
   * (6) Whether a tab of `ref` kept from before (the shell's stored tabs, read back on a load or a server switch)
   * comes back. Absent: it does. False where the object can no longer be a tab here (a web page in a browser,
   * #proj-workspace:#499): the shell leaves it out quietly, as a stored ref it can't read.
   */
  restores?: (ref: PaneObjectRefOf<K>) => boolean;
  /**
   * (7) How it lives in the background. Absent: `inline`. `null`: not known
   * yet (an Artifact before it knows its type); the shell shows its own
   * loading look and doesn't mount Content until the first answer that isn't
   * `null`. The shell reads `layer` once, from that answer; it never changes
   * for the tab after that. `keepLoaded` is live (a web page's frame: true
   * during its first load, until it loads or gives up, false after) and is
   * the module's own statement: the shell reads only `layer`. It must come
   * from the same state the module sets its iframe's FrameHost entry `busy`
   * from, one source (the page module's first-load busy feeds both): while
   * that is true FrameHost never unloads the hidden frame; when it turns
   * false the entry is eligible again and FrameHost checks its limit at that
   * moment. A page answers `fixed` at once, so its frame loads while
   * availability is `loading`.
   */
  useBackground?: (tab: TabState<K>) => TabBackground | null;
  /**
   * Wraps everything of the module's in one tab: the hooks above, ToolRow
   * and Content (the shell renders the last two into the pane through
   * portals, so they keep its React context), so they can share React
   * context. The tab's menu is not inside it: raft-ui's Tab renders it in the
   * pane's tab bar, so `objectMenu` items at `tabMenu` read what they need
   * by `tab.tabId`, never from this Provider's context. The shell mounts it
   * once per tab, for the tab's life: switching tabs or channels, moving,
   * splitting, maximizing and unloading a frame don't mount it again.
   * Absent: no wrapper.
   */
  Provider?: ComponentType<TabProviderProps<K>>;
  /**
   * The object itself, below its row. It answers (8) through `registerEscape`
   * and `forwardEscape`, and (9) from `tab.layout`.
   */
  Content: ComponentType<TabContentProps<K>>;
};

type TabModules = { [K in PaneObjectKind]?: TabModule<K> };

/** Not reactive: the shell reads it when it renders a tab, so modules register on import, before the shell renders. */
const tabModules: TabModules = {};

/**
 * Register `kind`'s module, from the module's own file. One per kind; a later
 * registration replaces the earlier one (hot reload). Returns an unregister
 * function, which removes the module only while it is still the registered one.
 */
export function registerTabModule<K extends PaneObjectKind>(kind: K, module: TabModule<K>): () => void {
  const modules = tabModules as Record<K, TabModule<K> | undefined>;
  modules[kind] = module;
  return () => {
    if (modules[kind] === module) delete modules[kind];
  };
}

/** The registered module for `kind`, if any. */
export function tabModuleFor<K extends PaneObjectKind>(kind: K): TabModule<K> | undefined {
  return (tabModules as Record<K, TabModule<K> | undefined>)[kind];
}

/** The tab key of `ref`, or `undefined` when no module is registered for its kind. */
export function tabKeyOf(ref: PaneObjectRef): TabKey | undefined {
  const module = tabModuleFor(ref.kind);
  return module ? (`${ref.kind}:${module.key(ref)}` as TabKey) : undefined;
}
