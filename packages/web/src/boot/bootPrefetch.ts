/**
 * The API client's side of the boot prefetch (bootInlineScript.ts
 * BOOT_PREFETCH_STATEMENT, docs/frontend/boot-requests.md "From the HTML"):
 * a request the app is about to send takes the answer of the one the boot
 * script already sent, when it is the same request (URL and every header but
 * the trace's). Each answer is taken once, and only within a few seconds of
 * landing; a failed one (an error status, a 401, no network) is never taken,
 * so the app sends its own and its usual handling (refresh, sign-out) runs.
 */

import { latestPagePath } from "../store/channelPageQuery";
import { DM_LIST_PATH } from "../store/dmListQuery";

/** Where the boot script leaves its requests (window.__raftBootFetches). Here, not in bootInlineScript.ts, so the app's bundle doesn't carry the script's text. */
export const BOOT_FETCHES_GLOBAL = "__raftBootFetches";

/** One request the boot script sent: its URL, headers, when it went out (ms), the fetch, optional eagerly drained text body, and when it settled. */
export interface BootFetch {
  readonly u: string;
  readonly h: Readonly<Record<string, string>>;
  readonly t: number;
  readonly p: Promise<Response>;
  /** Optional eagerly started `response.text()` promise so the body drains while the bundle evaluates. */
  b?: Promise<string | null>;
  d?: number;
  /**
   * Set only while Raft Desktop's main-process proxy is on (apps/desktop src/main/bootReadProxy.ts):
   * "main" = main sent it on (`u` is still the API URL); "direct" = the boot script sent it itself.
   */
  v?: "main" | "direct";
}

export interface BootFetchAnswer {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  data: string;
}

/** How long a landed answer may still be taken: it is then as old as one the app's own request could bring. */
export const BOOT_FETCH_TAKE_WITHIN_MS = 10_000;

/** Reads the server answers alike whichever server is current: X-Server-Id is not part of their match. */
const SERVER_AGNOSTIC_PATH = /\/api\/(?:auth\/me|servers)$/;
const HISTORY_READ_PATH = /\/api\/messages\/channel\/[^/?]+\?/;

let sentHistoryRead = false;

function isBootFetch(value: unknown): value is BootFetch {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<BootFetch>;
  return typeof entry.u === "string" && typeof entry.t === "number" && !!entry.h && typeof entry.h === "object"
    && !!entry.p && typeof entry.p.then === "function";
}

/** The boot script's list, still to be taken; entries that can't be taken any more leave it. */
function pending(now: number): BootFetch[] {
  const list = (globalThis as Record<string, unknown>)[BOOT_FETCHES_GLOBAL];
  if (!Array.isArray(list)) return [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const entry: unknown = list[index];
    if (!isBootFetch(entry)) list.splice(index, 1);
    else {
      if (HISTORY_READ_PATH.test(entry.u)) sentHistoryRead = true;
      if (entry.d !== undefined && now - entry.d > BOOT_FETCH_TAKE_WITHIN_MS) list.splice(index, 1);
    }
  }
  return list as BootFetch[];
}

/** The headers as sent, by lower-case name, without the trace's (and the server's for a server-agnostic read). */
function comparableHeaders(headers: Readonly<Record<string, unknown>>, url: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const [name, value] of Object.entries(headers)) {
    // Axios sends no header whose value is empty, null, undefined or false.
    if (value === undefined || value === null || value === false || value === "") continue;
    const key = name.toLowerCase();
    if (key === "traceparent" || (key === "x-server-id" && SERVER_AGNOSTIC_PATH.test(url))) continue;
    result.set(key, String(value));
  }
  return result;
}

function sameHeaders(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [name, value] of a) if (b.get(name) !== value) return false;
  return true;
}

/**
 * The boot script's request for this GET (absolute URL, the headers the API
 * client is about to send), taken out of the list so nothing takes it again;
 * null when there is none.
 */
export function takeBootFetch(url: string, headers: Readonly<Record<string, unknown>>, now = Date.now()): BootFetch | null {
  const list = pending(now);
  if (list.length === 0) return null;
  const wanted = comparableHeaders(headers, url);
  const index = list.findIndex((entry) => entry.u === url && sameHeaders(comparableHeaders(entry.h, url), wanted));
  if (index < 0) return null;
  const [entry] = list.splice(index, 1);
  return entry;
}

/** How long a server read waits for the boot script to send its own (bootServerWait); the app is waiting for the same server list meanwhile. */
export const BOOT_SERVER_WAIT_MS = 2_000;

let serverWaitDone = false;

type PageBootRoute =
  | { kind: "conversation"; id: string }
  | { kind: "tasks" | "activity" | "inbox" | "threads" | "artifacts" | "computers" | "members" | "saved" };

/** The route the page's URL names, as the boot script reads it; null when the boot script sends no server reads. */
function pageBootRoute(): PageBootRoute | null {
  const pathname = globalThis.location?.pathname ?? "";
  const conv = /^\/s\/[^/]+\/(?:channel|dm)\/([0-9A-Za-z_-]+)\/?$/.exec(pathname);
  if (conv) return { kind: "conversation", id: conv[1]! };
  const page = /^\/s\/[^/]+\/(tasks|activity|inbox|threads|artifacts|computers|members|saved)(?:\/|$)/.exec(pathname);
  if (page) return { kind: page[1] as Exclude<PageBootRoute["kind"], "conversation"> };
  return null;
}

/** Whether this URL is one of the server reads the boot script sends for `route` (bootInlineScript.ts, S). */
function isBootServerRead(url: string, route: PageBootRoute): boolean {
  let path: string;
  try {
    const parsed = new URL(url);
    path = parsed.pathname + parsed.search;
  } catch {
    return false;
  }
  const at = path.indexOf("/api/");
  if (at < 0) return false;
  path = path.slice(at + "/api".length);
  switch (route.kind) {
    case "conversation":
      return (
        path === `/channels/${route.id}`
        || path === latestPagePath(route.id)
        || path === "/channels?archived=include"
        || path === DM_LIST_PATH
        || /^\/servers\/[0-9a-f-]{36}\/(?:sidebar-order|members)$/i.test(path)
      );
    case "tasks":
      return path.startsWith("/tasks/server?") || path.startsWith("/tasks/server/counts?");
    case "activity":
    case "inbox":
    case "threads":
      return path.startsWith("/channels/inbox?");
    case "artifacts":
      return path === "/artifacts/dashboard/all" || path === "/artifacts/dashboard/all?sort=opened";
    case "saved":
      return path === "/channels/saved?limit=50&offset=0&sort=desc";
    case "computers":
      return /^\/servers\/[0-9a-f-]{36}\/machines$/i.test(path) || path === "/agents";
    case "members":
      return /^\/servers\/[0-9a-f-]{36}\/members$/i.test(path) || path === "/agents";
  }
}

interface AbortLike { readonly aborted?: boolean; addEventListener?: (type: "abort", listener: () => void) => void; removeEventListener?: (type: "abort", listener: () => void) => void }

/**
 * On a device that doesn't remember the server's id, the boot script sends
 * the server's reads only once its own server list answers, and the app, given
 * the same list, could ask first and send them again. For exactly those reads,
 * while the script's wait (its list's `w`) is on, this is a promise of the
 * boot script's request once that wait is over (at most BOOT_SERVER_WAIT_MS,
 * or until the app's request is aborted: then null and the boot answer is left
 * for the next ask). Anything else, or once one wait is over, null at once,
 * so the request goes out inside the call as before (client.ts: a click's read
 * leaves before React renders).
 */
export function bootServerWait(url: string, headers: Readonly<Record<string, unknown>>, signal?: AbortLike): Promise<BootFetch | null> | null {
  if (serverWaitDone || signal?.aborted) return null;
  const list = (globalThis as Record<string, unknown>)[BOOT_FETCHES_GLOBAL] as { w?: unknown } | undefined;
  const wait = list?.w as Promise<unknown> | undefined;
  if (!wait || typeof wait.then !== "function") return null;
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "x-server-id")) return null;
  const route = pageBootRoute();
  if (!route || !isBootServerRead(url, route)) return null;
  return (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      Promise.resolve(wait).catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, BOOT_SERVER_WAIT_MS); }),
      new Promise<void>((resolve) => { onAbort = resolve; signal?.addEventListener?.("abort", resolve); }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener?.("abort", onAbort);
    if (signal?.aborted) return null;
    serverWaitDone = true;
    return takeBootFetch(url, headers);
  })();
}

/** Its answer when it succeeded (2xx), as the browser gave it to the page; null for anything else. */
export async function readBootFetch(entry: BootFetch): Promise<BootFetchAnswer | null> {
  try {
    const response = await entry.p;
    if (!response.ok) return null;
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => { headers[name] = value; });
    const data = await (entry.b ?? response.text());
    if (typeof data !== "string") return null;
    return { status: response.status, statusText: response.statusText, headers, data };
  } catch {
    return null;
  }
}

/**
 * Whether the boot script read a page of message history. Its read then went
 * out before the socket's starting sync horizon could be asked for, so that
 * horizon is not safe (socketBridge); the page's own horizon still is.
 */
export function bootSentHistoryRead(): boolean {
  pending(Date.now());
  return sentHistoryRead;
}

export function __resetBootFetchesForTest(): void {
  delete (globalThis as Record<string, unknown>)[BOOT_FETCHES_GLOBAL];
  sentHistoryRead = false;
  serverWaitDone = false;
}
