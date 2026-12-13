/**
 * When a page tab can't show its page (the page module; design 第 9.1 版 / artifact v16, module table, row "打不开时",
 * and the scenes "App 打不开时：按你能做什么分" and "网页打不开"), split by what the person can do about it. Only
 * the state and its actions live here; the shell's "can't open" style and the words are drawn by the shell and the
 * page content (pageTabAdapter maps these onto the shell's registration).
 *
 * App (Raft Desktop only; the web has no App tabs, v16):
 * - `appGone`: uninstalled from this server, or the viewer's access revoked. The page is cleared at once (it never
 *   stays in the background), "<App> is no longer available" and Close tab.
 * - `appNotInstalled`: only for a published global App (`third_party_global`) not installed here: Install for a
 *   server admin, Ask a server admin to install for anyone else, and Open as web page (a web tab, no Raft identity).
 *   Any other App not installed here (another server's own App) is a plain web page, its name never shown:
 *   appNotInstalledState returns null for it.
 * - `appDown`: the App's site doesn't load: Retry, and Open <App> website where it has a homepage URL.
 *
 * Web page:
 * - `siteBlocked`: a request the built-in browser blocked: said as today's BrowserBlockedNotice says it, with Open
 *   in browser. Never dropped silently.
 * - `siteDown`: the site or the network is down: "This page can't be opened" and Retry; Open in browser stays on the
 *   web row.
 */
export type PageCantOpen =
  | { kind: "appGone"; reason: "uninstalled" | "revoked" }
  | { kind: "appNotInstalled"; install: "install" | "askAdmin" }
  | { kind: "appDown"; hasHomepage: boolean }
  | { kind: "siteBlocked" }
  | { kind: "siteDown" };

/** What a can't-open state offers, in the order shown (the first is the main action). */
export type PageCantOpenAction = "closeTab" | "install" | "askAdmin" | "openAsWebPage" | "retry" | "openWebsite" | "openInBrowser";

/** How an App's type reads on the server (agentApiContract `appType`). */
export type PageAppType = "server_local" | "slock_builtin" | "third_party_global";

/**
 * An App the link is to that isn't installed here: the not-installed state for a published global App (Install
 * for a server admin, else Ask a server admin), null for any other (open it as a plain web page, no name).
 */
export function appNotInstalledState(app: { appType: PageAppType | null | undefined }, viewer: { serverAdmin: boolean }): PageCantOpen | null {
  if (app.appType !== "third_party_global") return null;
  return { kind: "appNotInstalled", install: viewer.serverAdmin ? "install" : "askAdmin" };
}

/** The actions a can't-open state offers, main action first. */
export function pageCantOpenActions(state: PageCantOpen): PageCantOpenAction[] {
  switch (state.kind) {
    case "appGone":
      return ["closeTab"];
    case "appNotInstalled":
      return [state.install, "openAsWebPage"];
    case "appDown":
      return state.hasHomepage ? ["retry", "openWebsite"] : ["retry"];
    case "siteBlocked":
      return ["openInBrowser"];
    case "siteDown":
      return ["retry"];
  }
}

/** Whether the page's content must go at once (never kept in the frame layer or the background): uninstall, revoke. */
export function pageCantOpenClearsContent(state: PageCantOpen): boolean {
  return state.kind === "appGone";
}
