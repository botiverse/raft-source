import { useCallback, useEffect, useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { MCP_MODEL_ACCOUNT_PARAM } from "../../components/settings/mcpApps/accountModel/mcpAccountModelView";
import { APPS_SCOPE_PARAM } from "./appsScope";
import { isMcpAppTab } from "./mcpAppTabs";
import type { McpAppTab } from "./mcpAppTabs";

export const INSTALLED_APP_PARAM = "installed_app";
export const MARKETPLACE_APP_PARAM = "marketplace_app";
/** A connected service this Server has (an MCP App), by its id. */
export const MCP_APP_PARAM = "mcp_app";
/**
 * The tab its details open on (`accounts`, `sharing`; Overview has none). Not `?tab=`: that is the
 * page's scope, which a link names once (useAppsScopeLink).
 */
export const MCP_APP_TAB_PARAM = "app_tab";
const DETAIL_PARAMS = [INSTALLED_APP_PARAM, MARKETPLACE_APP_PARAM, MCP_APP_PARAM, MCP_APP_TAB_PARAM];
/**
 * Where an opening came from: dropped from the address once an App opens (raft-design navigation.md, Going back).
 * A link's scope (`?tab=`, already applied: useAppsScopeLink waits for the bot link's write) goes in the same write.
 */
const ORIGIN_PARAMS = ["app_bot", "permission_updates", APPS_SCOPE_PARAM];
/** What the history entry knows of the details its address opens. */
const ENTRY_STATE = "raftAppDetail";

/**
 * What an address opens on the Apps page: an installed App (`?installed_app=<app id>`), a Marketplace listing
 * (`?marketplace_app=<listing id or client id>`), a connected service this Server has (`?mcp_app=<app id>`, and
 * `&app_tab=` for a tab after Overview), or a connected service's listing, which has no address of its
 * own (Raft can't read one listing back by id): its entry alone says it is open, so Back closes it, but a reload
 * doesn't bring it back.
 */
export type AppDetailAddressTarget =
  | { kind: "installed"; id: string }
  | { kind: "marketplace"; id: string }
  | { kind: "mcp"; id: string; tab?: McpAppTab }
  | { kind: "service" };

type Entry = { pushed: boolean; service: boolean };

function entryOf(state: unknown): Entry | null {
  if (!state || typeof state !== "object") return null;
  const entry = (state as Record<string, unknown>)[ENTRY_STATE];
  if (!entry || typeof entry !== "object") return null;
  const { pushed, service } = entry as Record<string, unknown>;
  return { pushed: pushed === true, service: service === true };
}

function withEntry(state: unknown, entry: Entry | null): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(state && typeof state === "object" ? state : {}) };
  if (entry) next[ENTRY_STATE] = entry;
  else delete next[ENTRY_STATE];
  return next;
}

/** The search of an MCP App's details on the Apps page, on a tab after Overview if given (Settings › App authorizations' View app). */
export function mcpAppDetailSearch(appId: string, tab?: McpAppTab): string {
  const params = new URLSearchParams({ [MCP_APP_PARAM]: appId });
  if (tab && tab !== "overview") params.set(MCP_APP_TAB_PARAM, tab);
  return `?${params.toString()}`;
}

/** The target an address names (`?installed_app=` first), or null. */
export function appDetailTargetOf(search: string, state: unknown): AppDetailAddressTarget | null {
  const params = new URLSearchParams(search);
  const installed = params.get(INSTALLED_APP_PARAM)?.trim();
  if (installed) return { kind: "installed", id: installed };
  const marketplace = params.get(MARKETPLACE_APP_PARAM)?.trim();
  if (marketplace) return { kind: "marketplace", id: marketplace };
  const mcp = params.get(MCP_APP_PARAM)?.trim();
  if (mcp) {
    const tab = params.get(MCP_APP_TAB_PARAM)?.trim();
    return isMcpAppTab(tab) && tab !== "overview" ? { kind: "mcp", id: mcp, tab } : { kind: "mcp", id: mcp };
  }
  return entryOf(state)?.service ? { kind: "service" } : null;
}

/**
 * The Apps page's open App as its address (raft-design navigation.md, "Opening an item" and "Going back"): opening
 * one pushes an entry that names it, so the browser's Back (a phone's system Back too) closes it and returns to the
 * list as it was, and a reload, a copied address or a new tab opens it again. Opening another while one is open takes
 * the entry's place (its mark kept), so Close still goes back to the list. Closing is Back where the page pushed the
 * entry, else (a link opened it) the address without it, in place: close never leaves the page nor leaves an entry.
 *
 * - `open(target, { replace })`: `replace` writes in place of the entry on screen (a link's own opening:
 *   `?app_bot=`, `?permission_updates=1`, whose parameters say where it came from and leave with it). An open App
 *   opened again (an MCP App's other tab) takes its own entry's place too, so a tab is never a Back step.
 * - `close()`: as above. `leave()`: the address without it, in place, for a close that goes on somewhere else at
 *   once (a profile opening, which writes its own address next).
 */
export function useAppDetailAddress() {
  const location = useLocation();
  const navigate = useNavigate();
  const target = useMemo(() => appDetailTargetOf(location.search, location.state), [location.search, location.state]);
  // The entry a close already went back from: a second close before Back lands would leave the page under it too.
  const backFrom = useRef<string | null>(null);
  useEffect(() => {
    backFrom.current = null;
  }, [location.key]);

  const { pathname, hash, search, state, key } = location;
  const write = useCallback((params: URLSearchParams, nextState: Record<string, unknown>, replace: boolean) => {
    const nextSearch = params.toString();
    void navigate({ pathname, search: nextSearch ? `?${nextSearch}` : "", hash }, { replace, state: nextState });
  }, [hash, navigate, pathname]);

  const open = useCallback((next: AppDetailAddressTarget, { replace = false }: { replace?: boolean } = {}) => {
    const params = new URLSearchParams(search);
    const already = appDetailTargetOf(search, state);
    for (const param of DETAIL_PARAMS) params.delete(param);
    for (const origin of ORIGIN_PARAMS) params.delete(origin);
    if (next.kind === "installed") params.set(INSTALLED_APP_PARAM, next.id);
    if (next.kind === "marketplace") params.set(MARKETPLACE_APP_PARAM, next.id);
    if (next.kind === "mcp") {
      params.set(MCP_APP_PARAM, next.id);
      if (next.tab && next.tab !== "overview") params.set(MCP_APP_TAB_PARAM, next.tab);
    }
    const service = next.kind === "service";
    if (replace || already) {
      write(params, withEntry(state, { pushed: already ? entryOf(state)?.pushed ?? false : false, service }), true);
      return;
    }
    write(params, withEntry(state, { pushed: true, service }), false);
  }, [search, state, write]);

  const leave = useCallback(() => {
    if (!appDetailTargetOf(search, state)) return;
    const params = new URLSearchParams(search);
    for (const param of DETAIL_PARAMS) params.delete(param);
    // The account row an Agent's 「›」 pointed at belongs to the details it opened.
    params.delete(MCP_MODEL_ACCOUNT_PARAM);
    write(params, withEntry(state, null), true);
  }, [search, state, write]);

  const close = useCallback(() => {
    if (!appDetailTargetOf(search, state)) return;
    if (entryOf(state)?.pushed) {
      if (backFrom.current === key) return;
      backFrom.current = key;
      void navigate(-1);
      return;
    }
    leave();
  }, [key, leave, navigate, search, state]);

  return { target, key, open, close, leave };
}
