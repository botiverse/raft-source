import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ChangeEvent, CompositionEvent, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { useShallow } from "zustand/react/shallow";
import { AppWindow, Bot, Globe, ListTodo, Paperclip, Search, UserRound, X } from "lucide-react";
import { Button, PreviewCard, PreviewCardContent, TaskStatusIcon, EmptyState, EmptyStateContent, EmptyStateDescription, EmptyStateIcon, EmptyStateTitle, helperText, InputGroup, InputGroupAddon, InputGroupInput, Kbd, KbdGroup, ScrollArea, Text } from "@botiverse/raft-ui";
import { SiteDomain } from "@botiverse/raft-ui/wip";
import { asChannelId } from "@botiverse/raft-shared";
import type { ArtifactCard, ChannelId, PersonSearchHit, RailPlaceApp } from "@botiverse/raft-shared";

import api from "../../api/client";
import { artifactKindIcon, useConversationArtifacts } from "../../apps/artifacts";
import type { ChannelFileEntry } from "../../components/message/ChannelFilesPanel";
import ProfilePreviewCardContent from "../../components/message/DeferredProfilePreviewCardContent";
import { fileObjectRef } from "../../components/message/fileObjectRef";
import { toRuiTaskStatus } from "../../components/task/taskStatusUi";
import { taskObjectRefOf } from "../../components/task/openTaskObject";
import { fetchServerTaskCounts, taskActivityAt } from "../../components/task/tasksPage/tasksPageApi";
import type { Task } from "../../store/taskStore";
import { formatTaskConversationRef } from "../../utils/taskConversation";
import { SearchHighlight } from "../../features/search/SearchHighlight";
import { NewTabAppTile } from "../../features/webPreview/NewTabAppTile";
import { useNewTabApps } from "../../features/webPreview/newTabData";
import { useChannelStore } from "../../store/channelStore";
import { useChannelDisplayName, useChannelDisplayNameOf } from "../../components/agent/channelDisplayName";
import { findStoredChannel } from "../../store/storedChannel";
import { isApplePlatform } from "../../utils/keyboardShortcuts";
import { formatShortRelativeTime } from "../../utils/relativeTime";
import { openObject } from "../openObject";
import type { PaneObjectRef } from "../openObject";
import { tabKeyOf, tabModuleFor } from "../tabModule";
import type { TabContentProps, TabKey } from "../tabModule";
import { toggleMaximizeFromKey } from "../shell/shellKeys";
import { useWorkspaceTabsStore } from "../shell/tabsStore";
import type { SeenObject } from "../shell/tabsStore";
import { fileRowIcon } from "./fileRowIcon";
import { takeNewTabFocus } from "./newTabFocus";
import {
  addressOption,
  matchesQuery,
  NEW_TAB_CHANNEL_DOCUMENTS,
  NEW_TAB_RESULTS_PER_KIND,
  NEW_TAB_SEEN_MAX,
  optionIds,
  pickRecentlySeen,
  parseTaskReference,
  shownHighlight,
  shownSections,
  stepHighlight,
} from "./newTabModel";
import type { NewTabObjectOption, NewTabOption, NewTabPersonOption, NewTabSection } from "./newTabModel";
import { useNewTabSearch } from "./useNewTabSearch";

/**
 * The New tab's page (tabs-and-panes.md, New tab; the approved prototype, #proj-workspace:#490), top to bottom: the
 * field; In this channel (its latest documents, then its panels that open as tabs); Recently seen (closed tabs
 * included, newest first, without what is open in this set); Apps. A part with nothing in it isn't shown, and nothing
 * that can no longer open is.
 *
 * The field is a combobox over one listbox (`aria-activedescendant`): the focus stays in it, ↑↓ walk through every
 * option shown (App tiles too) and wrap, ↩ opens the highlighted one in this tab, ⌥↩ in another tab after this one.
 * While typing, the first result is highlighted. A key during an IME composition does nothing, and nothing is
 * searched until it ends. Escape, as in a browser's address bar: with text, it clears it; empty, it does nothing of
 * its own (never closing the tab), so the shell's Escape goes on (a maximized pane restores).
 *
 * The layout follows the pane's width (a container query): under 520px rows drop their place, under 360px their time;
 * a maximized pane keeps the content 720px wide, centred.
 */

/** The page's container, for its queries on the pane's width. */
const PAGE_CLASS = "@container/newtab flex min-h-0 min-w-0 flex-1 flex-col bg-layer-canvas";
/** The content's width: whole, and at most 720px, centred, in a wide (maximized) pane. */
const INNER_CLASS = "mx-auto w-full @min-[760px]/newtab:max-w-[720px]";

/** The tab's main anchor's conversation: a channel's or a DM's id; null for any other anchor. */
function conversationOf(anchor: string | null): string | null {
  const match = anchor ? /^(?:channel|dm):(.+)$/.exec(anchor) : null;
  return match ? match[1]! : null;
}

export function NewTabContent(props: TabContentProps<"newTab">) {
  const anchor = useWorkspaceTabsStore((s) => s.tabs[props.tab.tabId]?.anchor ?? null);
  const conversationId = conversationOf(anchor);
  if (!anchor) return null;
  return conversationId
    ? <NewTabInConversation {...props} anchor={anchor} conversationId={conversationId} />
    : <NewTabPage {...props} anchor={anchor} conversation={null} />;
}

/** What the page knows of the tab's conversation. */
interface ConversationPart {
  id: ChannelId;
  /** A channel's or a DM's: its part's heading says which. */
  kind: "channel" | "dm";
  /** `#name` for a channel; none for a DM. */
  place: string | null;
  /** Its documents, latest first, as loaded (the first page). */
  documents: readonly ArtifactCard[];
  /** Its unfinished tasks; null until known. */
  openTasks: number | null;
  /** Its files (`more`: at least that many); null until known. */
  files: { count: number; more: boolean } | null;
  /** Its latest files (the first page of its list), which typing searches by name. */
  fileEntries: readonly ChannelFileEntry[];
}

/** The first page of a channel's files, for its count: the list has no total. */
const FILES_COUNT_PAGE = 50;

function NewTabInConversation({ conversationId, ...props }: TabContentProps<"newTab"> & { anchor: string; conversationId: string }) {
  const id = asChannelId(conversationId);
  const channel = useChannelStore((s) => findStoredChannel(s, conversationId) ?? null);
  const artifacts = useConversationArtifacts(id).view;
  const documents = artifacts.status === "ready" ? artifacts.cards : NO_CARDS;
  const visible = props.tab.visible;
  // The panels' counts, read again whenever the page shows (they change while it waits behind another tab).
  const [counts, setCounts] = useState<Pick<ConversationPart, "openTasks" | "files" | "fileEntries">>({ openTasks: null, files: null, fileEntries: NO_FILES });
  useEffect(() => {
    if (!visible) return undefined;
    let current = true;
    fetchServerTaskCounts({ channelIds: [conversationId] }).then(
      ({ statuses }) => {
        if (current) setCounts((now) => ({ ...now, openTasks: statuses.backlog + statuses.todo + statuses.in_progress }));
      },
      () => {},
    );
    api.get<{ files?: ChannelFileEntry[]; nextCursor?: string | null }>(`/channels/${conversationId}/files`, { params: { limit: FILES_COUNT_PAGE } }).then(
      ({ data }) => {
        const files = Array.isArray(data.files) ? data.files : NO_FILES;
        if (current) setCounts((now) => ({ ...now, files: { count: files.length, more: Boolean(data.nextCursor) }, fileEntries: files }));
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [conversationId, visible]);
  const kind = props.anchor.startsWith("dm:") ? "dm" : "channel";
  // A Lounge by its agent ("{Name}'s Lounge"), never its slug.
  const place = useChannelDisplayNameOf(channel && kind === "channel" ? channel : null)?.label ?? null;
  const conversation = useMemo<ConversationPart>(() => ({ id, kind, place, documents, ...counts }), [counts, documents, id, kind, place]);
  return <NewTabPage {...props} conversation={conversation} />;
}

const NO_CARDS: readonly ArtifactCard[] = [];
const NO_KEYS: ReadonlySet<string> = new Set();
const NO_FILES: readonly ChannelFileEntry[] = [];

/** The keys of the tabs open in `anchor`'s set. */
function useOpenKeys(anchor: string): ReadonlySet<string> {
  const keys = useWorkspaceTabsStore(useShallow((s) => (s.anchors[anchor]?.panes ?? []).flatMap((pane) => pane.tabIds.map((tabId) => s.tabs[tabId]?.key ?? ""))));
  return useMemo(() => new Set(keys), [keys]);
}

function keyOf(ref: PaneObjectRef): TabKey | null {
  try {
    return tabKeyOf(ref) ?? null;
  } catch {
    return null;
  }
}

/** A recently seen object as a row: what its tab last said, and where it was if that isn't here. */
function seenOption(seen: SeenObject, part: string, anchor: string, openKeys: ReadonlySet<string>, placeOf: (anchor: string) => string | null, time: string | null): NewTabObjectOption | null {
  const { label } = seen;
  // A file shows its type icon as the Files panel's rows do, whatever its tab drew.
  const icon = seen.ref.kind === "file" ? fileRowIcon(seen.ref.file) : label.icon;
  const base = { type: "object" as const, id: `${part}:${seen.key}`, ref: seen.ref, key: seen.key, icon, open: openKeys.has(seen.key), meta: time ?? undefined };
  const place = seen.anchor === anchor ? undefined : placeOf(seen.anchor) ?? undefined;
  if (label.source === "object") return label.title === null ? null : { ...base, title: label.title, prefix: label.prefix, place };
  if (label.source === "site") return { ...base, title: label.pageTitle || label.title, place: label.title, site: { titleIsDomain: !label.pageTitle } };
  return { ...base, title: label.title, place };
}

function documentOption(card: ArtifactCard, part: string, openKeys: ReadonlySet<string>, time: string | null): NewTabObjectOption {
  const ref: PaneObjectRef = { kind: "artifact", artifactId: card.id };
  const key = keyOf(ref);
  return {
    type: "object",
    id: `${part}:${key ?? card.id}`,
    ref,
    key,
    icon: artifactKindIcon(card.kind),
    title: card.title,
    who: card.author.name ?? undefined,
    meta: time ?? undefined,
    open: key !== null && openKeys.has(key),
  };
}

/** Whether `ref` opens as a tab from the New tab (an image opens in the Lightbox, an App on the web in a browser tab). */
function opensAsTab(ref: PaneObjectRef): boolean {
  const module = tabModuleFor(ref.kind) as { placeOpen?: (ref: PaneObjectRef, opts: { from: "newTab" }) => { at: string } | null } | undefined;
  if (!module) return false;
  try {
    const placement = module.placeOpen?.(ref, { from: "newTab" }) ?? null;
    return placement === null || placement.at === "tab" || placement.at === "beside";
  } catch {
    return false;
  }
}

/** `dmPeerName`: the DM's other person, for a DM task's reference (`dm:@Martin:#7`), as its tab says it. */
function taskOption(task: Task, part: string, openKeys: ReadonlySet<string>, time: string | null, dmPeerName: string | null): NewTabObjectOption {
  const ref = taskObjectRefOf(task);
  const key = keyOf(ref);
  return {
    type: "object",
    id: `${part}:${key ?? task.id}`,
    ref,
    key,
    icon: <TaskStatusIcon status={toRuiTaskStatus(task.status)} />,
    title: task.title,
    prefix: formatTaskConversationRef({ taskNumber: task.taskNumber, channelName: task.channelName, channelType: task.channelType, dmPeerName }),
    meta: time ?? undefined,
    open: key !== null && openKeys.has(key),
  };
}

/**
 * A file of the channel's list, where it opens as a tab (a document, an HTML file: the file module's placeOpen);
 * images, videos and sounds open in the Lightbox or a preview, so they are no results.
 */
function fileOption(file: ChannelFileEntry, part: string, openKeys: ReadonlySet<string>, time: string | null): NewTabObjectOption | null {
  const ref = fileObjectRef(
    { ...file, width: file.width ?? null, height: file.height ?? null, thumbnailUrl: file.thumbnailUrl ?? null },
    { id: file.messageId, channelId: file.channelId, senderId: file.uploader.id, senderType: file.uploader.type },
  );
  if (!opensAsTab(ref)) return null;
  const key = keyOf(ref);
  return { type: "object", id: `${part}:${key ?? file.id}`, ref, key, icon: fileRowIcon(file), title: file.filename, who: file.uploader.displayName ?? file.uploader.name ?? undefined, meta: time ?? undefined, open: key !== null && openKeys.has(key) };
}

function personOption(person: PersonSearchHit): NewTabPersonOption {
  return { type: "person", id: `members:${person.kind}:${person.id}`, person };
}

/** The first `max` options, one per object: those found first win. */
function firstOf(max: number, ...lists: NewTabObjectOption[][]): NewTabObjectOption[] {
  const seenKeys = new Set<string>();
  const out: NewTabObjectOption[] = [];
  for (const option of lists.flat()) {
    const id = option.key ?? option.id;
    if (seenKeys.has(id)) continue;
    seenKeys.add(id);
    out.push(option);
    if (out.length === max) break;
  }
  return out;
}

function NewTabPage({ tab, anchor, conversation, registerEscape }: TabContentProps<"newTab"> & { anchor: string; conversation: ConversationPart | null }) {
  const intl = useIntl();
  const { formatMessage, locale } = intl;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listId = useId();
  // What the field shows, and the words searched: they part only while an IME composition is open.
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState("");
  const composing = useRef(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const typing = searched.trim().length > 0;

  // The field takes the focus when this New tab was just added (+, ⌘T): once its body is laid into its pane.
  const tabId = tab.tabId;
  const fieldRef = useCallback((field: HTMLInputElement | null) => {
    inputRef.current = field;
    if (field && takeNewTabFocus(tabId)) requestAnimationFrame(() => field.focus({ preventScroll: true }));
  }, [tabId]);

  const openKeys = useOpenKeys(anchor);
  const seen = useWorkspaceTabsStore((s) => s.seen);
  // Every conversation the person has (channels, DMs, Lounges): where a seen object was, and whether it still is.
  const conversations = useChannelStore(useShallow((s) => ({ channels: s.channels, dmChannels: s.dmChannels, loungeChannels: s.loungeChannels })));
  // A conversation the person has left: what was seen there isn't shown any more.
  const stillThere = useCallback((seenAnchor: string) => {
    const id = /^(?:channel|dm):(.+)$/.exec(seenAnchor)?.[1];
    return id === undefined || findStoredChannel(conversations, id) !== undefined;
  }, [conversations]);
  const channelDisplayName = useChannelDisplayName();
  const placeOf = useCallback((seenAnchor: string) => {
    const id = /^channel:(.+)$/.exec(seenAnchor)?.[1];
    const channel = id ? findStoredChannel(conversations, id) : undefined;
    return channel ? channelDisplayName(channel).label : null;
  }, [channelDisplayName, conversations]);
  const apps = useNewTabApps();
  const time = useCallback((at: string | number) => formatShortRelativeTime(typeof at === "number" ? new Date(at).toISOString() : at, locale), [locale]);
  // What the server finds for the words (PR 2 of #490): documents, tasks (their references too), members.
  const found = useNewTabSearch(typing ? searched.trim() : "", conversation?.id ?? null);
  const { documents: foundDocuments, tasks: foundTasks, people: foundPeople, pending } = found;

  const sections = useMemo<NewTabSection[]>(() => {
    const panels = conversation ? panelOptions(conversation, openKeys, formatMessage) : [];
    if (!typing) {
      const channelDocs = (conversation?.documents ?? NO_CARDS).slice(0, NEW_TAB_CHANNEL_DOCUMENTS).map((card) => documentOption(card, "channel", openKeys, time(card.updatedAt)));
      const inChannel = new Set(channelDocs.map((option) => option.key));
      const recent = pickRecentlySeen(seen, { open: openKeys, shown: inChannel, stillThere, opensAsTab, max: NEW_TAB_SEEN_MAX })
        .flatMap((each) => seenOption(each, "seen", anchor, openKeys, placeOf, time(each.at)) ?? []);
      return shownSections([
        conversation ? { id: "channel", heading: formatMessage({ id: conversation.kind === "dm" ? "workspace.newTab.inConversation" : "workspace.newTab.inChannel" }), place: conversation.place ?? undefined, layout: "rows", options: [...channelDocs, ...panels] } : null,
        { id: "seen", heading: formatMessage({ id: "workspace.newTab.seen" }), layout: "rows", options: recent },
        { id: "apps", heading: formatMessage({ id: "webPreview.newTab.apps" }), layout: "tiles", options: apps.map((app) => ({ type: "app", id: `app:${app.clientId}`, app })) },
      ]);
    }
    const words = searched.trim();
    const address = addressOption(words);
    const reference = parseTaskReference(words) !== null;
    // What the page itself knows, matched by its words (what was seen, the channel's documents and files, the Apps,
    // the panels), with what the server found first.
    const byKind = (kinds: readonly PaneObjectRef["kind"][], part: string) => pickRecentlySeen(seen, { open: NO_KEYS, shown: NO_KEYS, stillThere, opensAsTab, max: seen.length })
      .filter((each) => kinds.includes(each.ref.kind))
      .flatMap((each) => seenOption(each, part, anchor, openKeys, placeOf, time(each.at)) ?? [])
      .filter((option) => matchesQuery(words, option.prefix, option.title, option.place));
    const documents = firstOf(
      NEW_TAB_RESULTS_PER_KIND,
      foundDocuments.map((card) => documentOption(card, "documents", openKeys, time(card.updatedAt))),
      (conversation?.documents ?? NO_CARDS).filter((card) => matchesQuery(words, card.title)).map((card) => documentOption(card, "documents", openKeys, time(card.updatedAt))),
      byKind(["artifact"], "documents"),
    );
    const tasks = firstOf(
      NEW_TAB_RESULTS_PER_KIND,
      foundTasks.map((task) => taskOption(task, "tasks", openKeys, time(taskActivityAt(task)), task.channelType === "dm" ? findStoredChannel(conversations, task.channelId)?.peerName ?? null : null)),
      reference ? [] : byKind(["task"], "tasks"),
    );
    const files = firstOf(
      NEW_TAB_RESULTS_PER_KIND,
      (conversation?.fileEntries ?? NO_FILES).filter((file) => matchesQuery(words, file.filename)).flatMap((file) => fileOption(file, "files", openKeys, time(file.createdAt)) ?? []),
      byKind(["file"], "files"),
    );
    const tasksSection: NewTabSection = { id: "tasks", heading: formatMessage({ id: "workspace.newTab.tasks" }), layout: "rows", options: tasks };
    return shownSections([
      address ? { id: "address", heading: formatMessage({ id: "workspace.newTab.address" }), layout: "rows", options: [address] } : null,
      // A reference asks for a task: its part comes first.
      reference ? tasksSection : null,
      { id: "documents", heading: formatMessage({ id: "workspace.newTab.documents" }), layout: "rows", options: documents },
      reference ? null : tasksSection,
      { id: "files", heading: formatMessage({ id: "workspace.newTab.files" }), layout: "rows", options: files },
      { id: "members", heading: formatMessage({ id: "workspace.newTab.members" }), layout: "rows", options: foundPeople.map(personOption) },
      {
        id: "apps",
        heading: formatMessage({ id: "webPreview.newTab.apps" }),
        layout: "rows",
        options: apps.filter((app) => matchesQuery(words, app.name)).slice(0, NEW_TAB_RESULTS_PER_KIND).map((app) => ({ type: "app", id: `app:${app.clientId}`, app })),
      },
      { id: "seen", heading: formatMessage({ id: "workspace.newTab.seen" }), layout: "rows", options: byKind(["page", "thread"], "seen").slice(0, NEW_TAB_RESULTS_PER_KIND) },
      reference ? null : { id: "panels", heading: formatMessage({ id: "workspace.newTab.panels" }), layout: "rows", options: panels.filter((option) => matchesQuery(words, option.title)).map((option) => ({ ...option, place: conversation?.place ?? undefined })) },
    ]);
  }, [anchor, apps, conversation, conversations, formatMessage, foundDocuments, foundPeople, foundTasks, openKeys, placeOf, searched, seen, stillThere, time, typing]);

  const ids = useMemo(() => optionIds(sections), [sections]);
  // Each option's element id, by its place in the list (unique whatever the option's own id holds).
  const domIds = useMemo(() => new Map(ids.map((id, index) => [id, `${listId}-option-${index}`])), [ids, listId]);
  const optionDomId = useCallback((id: string) => domIds.get(id) ?? "", [domIds]);
  const highlight = shownHighlight(ids, chosen, typing);
  const options = useMemo(() => new Map(sections.flatMap((section) => section.options.map((option) => [option.id, option] as const))), [sections]);

  // A person's profile card, over their row (a person is a glance, not a tab).
  const [card, setCard] = useState<{ person: PersonSearchHit; row: HTMLElement } | null>(null);
  const clear = useCallback(() => {
    setQuery("");
    setSearched("");
    setChosen(null);
    setCard(null);
  }, []);
  // Escape anywhere else in the tab (the field handles its own), as there: an open card closes first, then the words.
  // oxlint-disable-next-line react-doctor/no-prop-callback-in-effect, react-doctor/no-pass-live-state-to-parent -- the module contract's Escape registration (tabModule.ts (8)), not lifted state
  useEffect(() => registerEscape(() => {
    if (card) {
      setCard(null);
      return true;
    }
    if (!inputRef.current?.value) return false;
    clear();
    return true;
  }), [card, clear, registerEscape]);
  const clearAndFocus = useCallback(() => {
    clear();
    inputRef.current?.focus();
  }, [clear]);

  const choose = useCallback((option: NewTabOption, trigger?: MouseEvent | KeyboardEvent) => {
    if (option.type === "person") {
      const row = document.getElementById(optionDomId(option.id));
      if (row) setCard({ person: option.person, row });
      return;
    }
    openObject(refOfOption(option), {
      from: "newTab",
      openerTab: tab.tabId,
      ...(conversation ? { conversationId: conversation.id } : {}),
      ...(trigger ? { trigger } : {}),
    });
  }, [conversation, optionDomId, tab.tabId]);

  const onChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    setQuery(value);
    setChosen(null);
    setCard(null);
    if (!composing.current) setSearched(value);
  }, []);
  const onCompositionStart = useCallback(() => {
    composing.current = true;
  }, []);
  const onCompositionEnd = useCallback((event: CompositionEvent<HTMLInputElement>) => {
    composing.current = false;
    setSearched(event.currentTarget.value);
  }, []);
  const scrollTo = useCallback((id: string | null) => {
    if (id) document.getElementById(optionDomId(id))?.scrollIntoView?.({ block: "nearest" });
  }, [optionDomId]);
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    // Part of an IME composition: the composition's, not the page's.
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = stepHighlight(ids, highlight, event.key === "ArrowDown" ? 1 : -1);
      setChosen(next);
      // The card was over the row the highlight leaves.
      setCard(null);
      scrollTo(next);
      return;
    }
    if (event.key === "Enter") {
      // ⌘↩ is Maximize (tabs-and-panes.md, Keyboard), here too: the shell's key skips a text field.
      if (event.metaKey || event.ctrlKey) {
        if (toggleMaximizeFromKey(event.nativeEvent)) event.preventDefault();
        return;
      }
      if (event.shiftKey) return;
      const option = highlight ? options.get(highlight) : undefined;
      if (!option) return;
      choose(option, event);
      event.preventDefault();
      return;
    }
    // An open profile card closes first.
    if (event.key === "Escape" && card) {
      event.preventDefault();
      setCard(null);
      return;
    }
    if (event.key === "Escape" && event.currentTarget.value) {
      // With text: it clears, and closes the results. Empty: nothing of its own, the shell's Escape goes on.
      event.preventDefault();
      clear();
    }
  }, [card, choose, clear, highlight, ids, options, scrollTo]);
  const closeCard = useCallback((open: boolean) => {
    if (!open) setCard(null);
  }, []);

  const typed = query.length > 0;
  const placeholder = formatMessage({ id: "workspace.newTab.field" });
  return (
    <div className={PAGE_CLASS} data-testid="workspace-new-tab">
      <div className="shrink-0 px-(--column-margin) pt-3 pb-2">
        <div className={INNER_CLASS}>
          <InputGroup>
            <InputGroupAddon align="inline-start">
              <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              ref={fieldRef}
              value={query}
              onChange={onChange}
              onKeyDown={onKeyDown}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              placeholder={placeholder}
              aria-label={placeholder}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={ids.length > 0}
              aria-controls={listId}
              aria-activedescendant={highlight ? optionDomId(highlight) : undefined}
              autoComplete="off"
              spellCheck={false}
              data-testid="workspace-new-tab-field"
            />
            {typed ? (
              <InputGroupAddon align="inline-end">
                <Button type="button" variant="ghost" size="icon-md" onClick={clearAndFocus} aria-label={formatMessage({ id: "search.clearSearch" })}>
                  <X aria-hidden />
                </Button>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
        </div>
      </div>
      <ScrollArea className="min-h-0 flex-1" contentClassName="pb-2" tabIndex={-1}>
        {/* A press anywhere in the list keeps the focus in the field (the keys stay the field's). */}
        <div className={INNER_CLASS} onMouseDown={keepFieldFocus}>
          <div id={listId} role="listbox" aria-label={placeholder} data-testid="workspace-new-tab-results">
            {sections.map((section) => (
              <NewTabPart key={section.id} section={section} query={typing ? searched.trim() : ""} highlight={highlight} optionDomId={optionDomId} onChoose={choose} />
            ))}
          </div>
          {typing && sections.length === 0 && !pending ? (
            <EmptyState className="pt-12" data-testid="workspace-new-tab-empty">
              <EmptyStateIcon><Search /></EmptyStateIcon>
              <EmptyStateContent>
                <EmptyStateTitle>{formatMessage({ id: "workspace.newTab.noResults" }, { query: searched.trim() })}</EmptyStateTitle>
                <EmptyStateDescription>{helperText(formatMessage({ id: "workspace.newTab.noResultsHint" }), { why: "recovery", about: "search" })}</EmptyStateDescription>
              </EmptyStateContent>
            </EmptyState>
          ) : null}
        </div>
      </ScrollArea>
      <div className="sr-only" role="status" aria-live="polite">
        {typing && !pending ? formatMessage({ id: "workspace.newTab.resultCount" }, { count: ids.length }) : ""}
      </div>
      <NewTabLegend typed={typed} />
      {card ? (
        <PreviewCard open onOpenChange={closeCard}>
          <PreviewCardContent anchor={card.row} side="bottom" align="start" sideOffset={4} data-testid="workspace-new-tab-profile-card">
            <ProfilePreviewCardContent
              mentionType={card.person.kind === "agent" ? "agent" : "user"}
              mentionId={card.person.id}
              fallbackLabel={card.person.displayName ?? card.person.name}
            />
          </PreviewCardContent>
        </PreviewCard>
      ) : null}
    </div>
  );
}

/** The channel's panels that open as tabs: Tasks with its unfinished count, Files with its count. */
function panelOptions(conversation: ConversationPart, openKeys: ReadonlySet<string>, formatMessage: ReturnType<typeof useIntl>["formatMessage"]): NewTabObjectOption[] {
  const panel = (panel: "tasks" | "files", icon: ReactNode, title: string, meta: string | undefined): NewTabObjectOption => {
    const ref: PaneObjectRef = { kind: "panel", panel, channelId: conversation.id };
    const key = keyOf(ref);
    return { type: "object", id: `panel:${panel}`, ref, key, icon, title, meta, open: key !== null && openKeys.has(key) };
  };
  const files = conversation.files;
  return [
    panel("tasks", <ListTodo />, formatMessage({ id: "task.panel.heading" }), conversation.openTasks ? formatMessage({ id: "workspace.newTab.openTasks" }, { count: conversation.openTasks }) : undefined),
    panel("files", <Paperclip />, formatMessage({ id: "message.chatPanel.tabFiles" }), files && files.count > 0 ? formatMessage({ id: files.more ? "workspace.newTab.fileCountMore" : "workspace.newTab.fileCount" }, { count: files.count }) : undefined),
  ];
}

function refOfOption(option: Exclude<NewTabOption, NewTabPersonOption>): PaneObjectRef {
  if (option.type === "address") return { kind: "page", url: option.url };
  if (option.type === "app") return { kind: "page", url: option.app.homepageUrl, app: { clientId: option.app.clientId } };
  return option.ref;
}

/** A press on an option keeps the focus in the field; a middle click opens it in another tab. */
function keepFieldFocus(event: MouseEvent) {
  event.preventDefault();
}

function NewTabPart({ section, query, highlight, optionDomId, onChoose }: {
  section: NewTabSection;
  query: string;
  highlight: string | null;
  optionDomId: (id: string) => string;
  onChoose: (option: NewTabOption, trigger?: MouseEvent) => void;
}) {
  const headingId = useId();
  const onAuxClick = useCallback((option: NewTabOption) => (event: MouseEvent) => {
    if (event.button === 1) onChoose(option, event);
  }, [onChoose]);
  const onOpenApp = useCallback((app: RailPlaceApp, event: MouseEvent) => {
    const option = section.options.find((each) => each.type === "app" && each.app.clientId === app.clientId);
    if (option) onChoose(option, event);
  }, [onChoose, section.options]);
  return (
    <div role="group" aria-labelledby={headingId} className="pt-1" data-testid={`workspace-new-tab-part-${section.id}`}>
      <Text.Sans render={<div id={headingId} />} size="group" className="flex min-w-0 items-center gap-2 px-(--column-margin) pt-3">
        <span className="truncate">
          {section.heading}
          {section.place ? <span className="font-normal"> · {section.place}</span> : null}
        </span>
      </Text.Sans>
      {section.layout === "tiles" ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(80px,1fr))] gap-0.5 px-2 py-2 @max-[360px]/newtab:grid-cols-[repeat(auto-fill,minmax(72px,1fr))]">
          {section.options.map((option) => (option.type === "app" ? (
            <NewTabAppTile
              key={option.id}
              app={option.app}
              id={optionDomId(option.id)}
              role="option"
              aria-selected={highlight === option.id}
              tabIndex={-1}
              highlighted={highlight === option.id}
              onMouseDown={keepFieldFocus}
              onAuxClick={onAuxClick(option)}
              onOpen={onOpenApp}
            />
          ) : null))}
        </div>
      ) : (
        <div className="flex flex-col gap-0.5 py-2">
          {section.options.map((option) => (
            <NewTabRow
              key={option.id}
              option={option}
              id={optionDomId(option.id)}
              query={query}
              highlighted={highlight === option.id}
              onChoose={onChoose}
              onAuxClick={onAuxClick(option)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** Rows' cells: the list cell's inset shape, 8px in, the highlight on `brand-soft` (the prototype; Search's cells). */
const ROW_CLASS = [
  "relative isolate flex min-h-(--row-height) w-full cursor-default items-center gap-2 px-(--column-margin) text-left outline-none",
  "before:pointer-events-none before:absolute before:inset-y-0 before:inset-x-2 before:z-below before:rounded-(--radius-control) before:content-['']",
  "hover:before:bg-fill-cell-hover active:before:bg-fill-cell-press",
  "data-[highlighted]:before:bg-brand-soft",
].join(" ");

function NewTabRow({ option, id, query, highlighted, onChoose, onAuxClick }: {
  option: NewTabOption;
  id: string;
  query: string;
  highlighted: boolean;
  onChoose: (option: NewTabOption, trigger?: MouseEvent) => void;
  onAuxClick: (event: MouseEvent) => void;
}) {
  const { formatMessage } = useIntl();
  const open = option.type === "object" && option.open;
  let icon: ReactNode;
  let name: ReactNode;
  let place: ReactNode = null;
  let end: ReactNode = null;
  if (option.type === "address") {
    icon = <Globe />;
    name = formatMessage({ id: "workspace.newTab.openAddress" }, { address: <SiteDomain key="host" host={option.host} /> });
  } else if (option.type === "person") {
    icon = option.person.kind === "agent" ? <Bot /> : <UserRound />;
    name = <SearchHighlight text={option.person.displayName ?? option.person.name} query={query} />;
    place = formatMessage({ id: option.person.kind === "agent" ? "workspace.newTab.agent" : "workspace.newTab.member" });
  } else if (option.type === "app") {
    icon = option.app.iconUrl ? <img src={option.app.iconUrl} alt="" className="size-4 rounded-[4px] object-cover" /> : <AppWindow />;
    name = <SearchHighlight text={option.app.name} query={query} />;
  } else {
    icon = option.icon;
    // A web page's domain is drawn by SiteDomain (tabs-and-panes.md, Rules), its name too while it has no title.
    name = option.site?.titleIsDomain ? <SiteDomain host={option.title} /> : (
      <>
        {option.prefix ? <Text.Mono render={<span />} size="code" variant="note" className="font-normal">{option.prefix} </Text.Mono> : null}
        <SearchHighlight text={option.title} query={query} />
      </>
    );
    place = option.site ? (option.site.titleIsDomain ? null : <SiteDomain host={option.place ?? ""} />) : option.place ?? null;
    if (open) end = <Text.Sans render={<span />} size="caption" variant="note" className="shrink-0">{formatMessage({ id: "workspace.newTab.alreadyOpen" })}</Text.Sans>;
    else if (option.meta || option.who) {
      end = (
        <Text.Mono render={<span />} size="meta" className="shrink-0 @max-[360px]/newtab:hidden">
          {option.who ? <span className="font-sans">{option.who}</span> : null}
          {option.who && option.meta ? " · " : null}
          {option.meta}
        </Text.Mono>
      );
    }
  }
  return (
    <div
      id={id}
      role="option"
      aria-selected={highlighted}
      className={ROW_CLASS}
      data-highlighted={highlighted ? "" : undefined}
      onMouseDown={keepFieldFocus}
      onClick={(event) => onChoose(option, event)}
      onAuxClick={onAuxClick}
      data-testid="workspace-new-tab-option"
      data-option-id={option.id}
    >
      {/* An icon in ink-3, as a list row's (raft-ui ListRowIcon); a task's status icon keeps its own colours. */}
      <Text.Sans render={<span aria-hidden />} size="caption" variant="note" className="flex size-4 shrink-0 items-center justify-center [&_svg]:size-4">{icon}</Text.Sans>
      <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden whitespace-nowrap">
        <span className="min-w-0 truncate font-sans text-body font-semibold text-foreground">{name}</span>
        {place ? <Text.Sans render={<span />} size="caption" variant="note" className="min-w-0 shrink-[1000] truncate @max-[520px]/newtab:hidden">{place}</Text.Sans> : null}
      </span>
      {highlighted && option.type !== "person" ? (
        <Text.Sans render={<span />} size="caption" variant="note" className="flex shrink-0 items-center gap-1">
          {formatMessage({ id: open ? "workspace.newTab.goToTab" : "workspace.newTab.openHere" })}
          <Kbd aria-hidden>{KEY_RETURN}</Kbd>
        </Text.Sans>
      ) : end}
    </div>
  );
}

/** Key caps, drawn as text (the caps are aria-hidden; their names are read instead). */
const KEY_UP = "↑";
const KEY_DOWN = "↓";
const KEY_RETURN = "↩";
const KEY_OPTION = "⌥";
const KEY_ALT = "Alt";
const KEY_ESC = "Esc";

/** The keys at the page's foot: the caps for the eye, their names for a screen reader. Esc only while there is text. */
function NewTabLegend({ typed }: { typed: boolean }) {
  const { formatMessage } = useIntl();
  const mac = isApplePlatform(typeof navigator === "undefined" ? "" : navigator.platform);
  const item = (caps: string[], names: string[], words: string, className = "") => (
    <span className={`inline-flex items-center gap-1.5 ${className}`}>
      <KbdGroup aria-hidden>{caps.map((cap) => <Kbd key={cap}>{cap}</Kbd>)}</KbdGroup>
      <span className="sr-only">{names.join(" ")}</span>
      {words}
    </span>
  );
  const enter = formatMessage({ id: mac ? "keyboardShortcuts.key.return" : "keyboardShortcuts.key.enter" });
  return (
    <Text.Sans render={<div />} size="caption" variant="note" className="shrink-0 border-t border-line-hairline px-(--column-margin) py-2" data-testid="workspace-new-tab-legend">
      <div className={`${INNER_CLASS} flex flex-wrap items-center gap-x-4 gap-y-1`}>
        {item([KEY_UP, KEY_DOWN], [formatMessage({ id: "keyboardShortcuts.key.arrowUp" }), formatMessage({ id: "keyboardShortcuts.key.arrowDown" })], formatMessage({ id: "workspace.newTab.choose" }))}
        {item([KEY_RETURN], [enter], formatMessage({ id: "workspace.newTab.openHere" }))}
        {item([mac ? KEY_OPTION : KEY_ALT, KEY_RETURN], [mac ? formatMessage({ id: "keyboardShortcuts.key.option" }) : KEY_ALT, enter], formatMessage({ id: "workspace.newTab.openAnother" }), "@max-[520px]/newtab:hidden")}
        {typed ? item([KEY_ESC], [formatMessage({ id: "keyboardShortcuts.key.escape" })], formatMessage({ id: "workspace.newTab.escClear" })) : null}
      </div>
    </Text.Sans>
  );
}
