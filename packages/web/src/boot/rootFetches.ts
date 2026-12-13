/**
 * An entry that always opens at the root (Raft Desktop): `/` goes on to the
 * last server's remembered page (ServerRedirect), but only once the server list
 * is in, and the page's conversation and messages were asked for after that.
 * These send the two reads with the first requests, into the boot script's list
 * (bootPrefetch.ts), where the page's own requests take them if they come.
 *
 * Plain reads, not the stores' loads (preloadServerRoute): loading a
 * conversation's page opens it and marks it read, and this is only a guess. A
 * deep link, a notification or the server picker can take the person
 * elsewhere, and what they were not shown must stay unread.
 */
import api from "../api/client";
import { placeFor } from "../hooks/placeMemory";
import { getPinnedServerViewId } from "../host/serverViews";
import { refreshExpiredTokenAtBoot } from "../store/authStore";
import { channelDetailRequestConfig } from "../store/channelDetailReason";
import { latestPagePath } from "../store/channelPageQuery";
import { channelWindowChoice } from "../store/channelWindowOpen";
import { messageWindowRequest } from "../store/messagePagePrefetch";
import { serversTable } from "../store/localTables";
import { localTableSession } from "../store/localTables/storeWriters";
import { serverPersistence } from "../store/serverPersistenceRegistry";
import { clientRequestHeaders } from "../utils/clientPlatformHint";
import { isAccessTokenExpired } from "../utils/hostAccessTokenSync";
import { serverSlugOfPath } from "../utils/serverSlugOfPath";
import { BOOT_FETCHES_GLOBAL } from "./bootPrefetch";
import type { BootFetch } from "./bootPrefetch";

export type BootAddress = Pick<Location, "pathname" | "search">;

/** Where the root will go, with a stored session and a last server; else the address itself. */
export function rootDestination(location: BootAddress): BootAddress {
  if (location.pathname !== "/" || location.search !== "" || !localTableSession()) return location;
  if (getPinnedServerViewId() !== null) return location;
  const slug = serverPersistence.readLastServerSlug();
  if (!slug) return location;
  // Runs as the entry starts: whatever is stored, the app must still open.
  try {
    const { pathname, search } = new URL(placeFor(slug), "https://raft.invalid");
    return { pathname, search };
  } catch {
    return location;
  }
}

function hex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `hydrated`: the device's tables are back (startSessionBoot). Never rejects; sends nothing when there is no sound guess. */
export async function sendRootFetches(location: BootAddress, hydrated: Promise<unknown>): Promise<void> {
  const pinnedId = location.pathname === "/" && location.search === "" ? getPinnedServerViewId() : null;
  let destination = pinnedId === null ? rootDestination(location) : location;
  if (pinnedId === null && destination === location) return;
  try {
    await hydrated;
    // Joins the refresh the session boot started; without new tokens the page's own requests decide.
    if (isAccessTokenExpired(localStorage.getItem("slock_access_token"), Date.now()) && !(await refreshExpiredTokenAtBoot())) return;
    const userId = localTableSession();
    const token = localStorage.getItem("slock_access_token");
    if (!userId || !token) return;
    // The server list kept for this person: someone else's last server is not in it.
    // `fresh` means the network's list is in already: the page is about to ask itself.
    if (serversTable.freshness({ userId }) !== "local") return;
    const rows = serversTable.list({ userId });
    if (pinnedId !== null) {
      const pinned = rows.find((row) => row.id === pinnedId);
      if (!pinned) return;
      const parsed = new URL(placeFor(pinned.slug), "https://raft.invalid");
      destination = { pathname: parsed.pathname, search: parsed.search };
    }
    const conversationId = /^\/s\/[^/]+\/(?:channel|dm)\/([0-9A-Za-z_-]+)\/?$/.exec(destination.pathname)?.[1];
    const slug = serverSlugOfPath(destination.pathname);
    if (!conversationId || !slug) return;
    const server = rows.find((row) => row.slug === slug);
    if (!server) return;
    const send = (path: string, extra: Record<string, string> = {}, params?: Record<string, string>) => {
      const url = api.getUri({ url: path, params });
      const global = globalThis as Record<string, unknown>;
      const list = Array.isArray(global[BOOT_FETCHES_GLOBAL]) ? global[BOOT_FETCHES_GLOBAL] as BootFetch[] : (global[BOOT_FETCHES_GLOBAL] = []) as BootFetch[];
      // Pre-bundle boot prefetch (`/app-boot-prefetch.js`) may have already queued this read.
      if (list.some((existing) => existing && existing.u === url)) return;
      const headers: Record<string, string> = {
        Accept: "application/json, text/plain, */*",
        Authorization: `Bearer ${token}`,
        "X-Server-Id": server.id,
        ...clientRequestHeaders(),
        ...extra,
        traceparent: `00-${hex(16)}-${hex(8)}-00`,
      };
      const entry: BootFetch = { u: url, h: headers, t: Date.now(), p: fetch(url, { headers }) };
      entry.p.then((res) => {
        entry.d = Date.now();
        if (res.ok) {
          entry.b = res.text();
          entry.b.catch(() => {});
        }
      }, () => { entry.d = Date.now(); });
      list.push(entry);
    };
    // The headers the page's own requests carry, which the list matches on: once the
    // redirect's server is current, preloadServerRoute is the first to ask.
    send(`/channels/${conversationId}`, channelDetailRequestConfig("preload").headers);
    // Only the window the page would open: around the remembered scroll position
    // (a reload), else the latest page. A place holds no `msg=` or `thread=` (placeMemory.ts).
    const choice = channelWindowChoice(conversationId, null);
    if (choice.kind === "latest") send(latestPagePath(conversationId));
    else {
      const request = messageWindowRequest(conversationId, choice.messageId);
      send(request.url, {}, request.config?.params as Record<string, string>);
    }
  } catch {
    // Nothing sent early: the page asks as before.
  }
}
