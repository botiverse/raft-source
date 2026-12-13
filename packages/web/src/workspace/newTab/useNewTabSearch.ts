import { useEffect, useState } from "react";
import { WEB_SEARCH_QUERY_MAX_CHARS } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactSearchHit, PersonSearchHit } from "@botiverse/raft-shared";

import api from "../../api/client";
import { fetchServerTaskPage } from "../../components/task/tasksPage/tasksPageApi";
import { useChannelStore } from "../../store/channelStore";
import type { Task } from "../../store/taskStore";
import { NEW_TAB_RESULTS_PER_KIND, parseTaskReference } from "./newTabModel";
import type { TaskReference } from "./newTabModel";

/**
 * What the New tab finds on the server for the words in its field (tabs-and-panes.md, New tab, "Typing"), through
 * the client's existing reads only:
 * - documents and members: one core search (`GET /api/search?include=people`): the Artifacts app's group where the
 *   app is on for the server (a server without it sends no group), and core's people group;
 * - tasks: a task's reference (`#7`, `launch-week:#25`, `#launch-week:#25`, `dm:@Martin:#7`) is looked up by its
 *   number (`GET /tasks/channel/:id/number/:n`); other words search the tasks the person can see, as the Tasks
 *   page's field does (`GET /tasks/server?q=`).
 * Files come from the page's own list of the channel's files (no server-wide file search exists).
 *
 * After the search page's pause (200ms), the two reads go out together; new words (or another conversation) abort
 * them, and an answer of an older run is dropped. A read that fails shows nothing (the other still does). Until both
 * answered, `pending`: "no results" isn't known yet. The results answer the words in the field only: older words'
 * leave the screen at once.
 */

export interface NewTabSearchResults {
  documents: readonly ArtifactCard[];
  tasks: readonly Task[];
  people: readonly PersonSearchHit[];
  /** A read hasn't answered these words yet. */
  pending: boolean;
}

/** The reads one run makes; it is settled when each answered or failed. */
const READS = ["search", "tasks"] as const;
type Read = (typeof READS)[number];

interface Run {
  /** This run, of all (a run for the same words again is another). */
  id: number;
  /** The words and the conversation the run is for. */
  key: string;
  documents: readonly ArtifactCard[];
  tasks: readonly Task[];
  people: readonly PersonSearchHit[];
  settled: readonly Read[];
}

const EMPTY: Omit<Run, "id" | "key"> = { documents: [], tasks: [], people: [], settled: [] };
let runs = 0;
const NOTHING: NewTabSearchResults = { documents: [], tasks: [], people: [], pending: false };
/** As the search page's (useAppSearchGroups APP_SEARCH_DEBOUNCE_MS). */
const SEARCH_PAUSE_MS = 200;

/** The items of the group `app` in a search answer (WebSearchResponse), if it has one. */
function groupItems<T>(data: unknown, app: string): T[] {
  const groups = typeof data === "object" && data !== null ? (data as { groups?: unknown }).groups : undefined;
  if (!Array.isArray(groups)) return [];
  const group = groups.find((each: unknown) => typeof each === "object" && each !== null && (each as { app?: unknown }).app === app) as { items?: unknown } | undefined;
  return Array.isArray(group?.items) ? (group.items as T[]) : [];
}

async function searchCore(q: string, signal: AbortSignal): Promise<Pick<Run, "documents" | "people">> {
  const { data } = await api.get("/search", { params: { q, include: "people", limit: NEW_TAB_RESULTS_PER_KIND }, signal });
  return {
    documents: groupItems<ArtifactSearchHit>(data, "artifacts").slice(0, NEW_TAB_RESULTS_PER_KIND).map((hit) => hit.card),
    people: groupItems<PersonSearchHit>(data, "people").slice(0, NEW_TAB_RESULTS_PER_KIND),
  };
}

/** The board a reference names, as this person's conversation id; null where none is known here (a Lounge's). */
function boardOf(reference: TaskReference, conversationId: string | null): string | null {
  if (reference.board === "here") return conversationId;
  if (reference.board === "lounge") return null;
  const { channels, dmChannels } = useChannelStore.getState();
  const name = reference.name.toLowerCase();
  const list = reference.board === "dm" ? dmChannels.filter((channel) => channel.peerName?.toLowerCase() === name) : channels.filter((channel) => channel.type !== "dm" && channel.type !== "thread" && channel.name.toLowerCase() === name);
  return list[0]?.id ?? null;
}

async function searchTasks(q: string, conversationId: string | null, signal: AbortSignal): Promise<Pick<Run, "tasks">> {
  const reference = parseTaskReference(q);
  if (reference) {
    const board = boardOf(reference, conversationId);
    if (!board) return { tasks: [] };
    const { data } = await api.get(`/tasks/channel/${board}/number/${reference.number}`, { signal });
    const task = (data as { task?: Task } | null)?.task;
    return { tasks: task ? [task] : [] };
  }
  const page = await fetchServerTaskPage({ filters: { query: q }, sort: "activity", limit: NEW_TAB_RESULTS_PER_KIND, detail: "summary" }, signal);
  return { tasks: page.tasks };
}

/** The server's results for `words` (trimmed; "" searches nothing) in the conversation `conversationId`. */
export function useNewTabSearch(words: string, conversationId: string | null): NewTabSearchResults {
  const key = `${conversationId ?? ""}\n${words}`;
  const searchable = words.length > 0 && [...words].length <= WEB_SEARCH_QUERY_MAX_CHARS;
  const [run, setRun] = useState<Run | null>(null);
  useEffect(() => {
    if (!searchable) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      // A new run: only its own answers count towards it.
      runs += 1;
      const id = runs;
      setRun({ id, key, ...EMPTY });
      const settle = (read: Read, answer: Promise<Partial<Omit<Run, "id" | "key" | "settled">>>) => {
        const done = (found: Partial<Run>) => {
          if (signal.aborted) return;
          setRun((now) => (now?.id === id ? { ...now, ...found, settled: [...now.settled, read] } : now));
        };
        answer.then(done, () => done({}));
      };
      settle("search", searchCore(words, signal));
      settle("tasks", searchTasks(words, conversationId, signal));
    }, SEARCH_PAUSE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [conversationId, key, searchable, words]);
  if (!searchable) return NOTHING;
  if (run?.key !== key) return { ...NOTHING, pending: true };
  return { documents: run.documents, tasks: run.tasks, people: run.people, pending: run.settled.length < READS.length };
}
