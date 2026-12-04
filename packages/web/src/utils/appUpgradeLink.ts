import { readUpgradeLinkApp } from "@botiverse/raft-shared";
import type { UpgradeLinkAppId } from "@botiverse/raft-shared";

/**
 * The link one of Raft's own apps (Deck) sends a person to, to upgrade a
 * server it needs Pro on (task #30): `/servers/<serverId>/upgrade?from=<app>&return=<url>`.
 * AppUpgradeLinkRoute opens the app's upgrade dialog there; once the server
 * is on Pro the page goes back to `return`, only when it is one of this
 * deployment's addresses for that app (appUpgradeReturn). The server's
 * checkout redirects (validateRedirectUrl) never take an app's address:
 * Stripe always returns to Raft, and only this page leaves for the app.
 * The app opens the link as a page of its own (a new tab or the whole
 * window), never inside a frame: Stripe Checkout doesn't load framed.
 */
export const APP_UPGRADE_ROUTE = "/servers/:serverId/upgrade";
export const APP_UPGRADE_FROM_PARAM = "from";
export const APP_UPGRADE_RETURN_PARAM = "return";

/** `https://host[:port]`, lowercase DNS labels: no wildcard, path, credentials, query or fragment (the server's FRAMED_BY_ORIGINS check, config/appUrl.ts). */
const HTTPS_ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;

export type AppReturnOrigins = ReadonlyMap<UpgradeLinkAppId, readonly string[]>;

/**
 * An app's address the page may leave for: made only by appUpgradeReturn,
 * which checked it against the app's origins. The dialog request carries it
 * and appUpgradeExit takes nothing else, so no unchecked string reaches a
 * navigation.
 */
export type AppReturnUrl = string & { readonly __appReturnUrl: unique symbol };

/**
 * `new URL`, or null for what it can't parse. Not `URL.canParse`: the build
 * still targets browsers without it (Safari 16.4, Chrome 111).
 */
function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * VITE_APP_UPGRADE_RETURN_ORIGINS, set per deployment by its web deploy
 * workflow: `<app>=<origin>`, then any more origins of that app, comma or
 * space separated (`deck=https://deck.raft.build,https://deck-aws-dev.raft.build`).
 * Each deployment names the apps that sign in with it: production names
 * Deck and its development copy (both use production Raft); staging names
 * none (Tenny, task #30). An unlisted app, and anything that is not an exact
 * https origin, is left out (with the origins after an unlisted app). Unset
 * or empty (staging, local, previews, Raft Desktop): no app's address, so a
 * link still opens the dialog but never goes back.
 */
export function parseAppReturnOrigins(raw: string | undefined): AppReturnOrigins {
  const origins = new Map<UpgradeLinkAppId, string[]>();
  // The app the origins that follow belong to; none before the first `<app>=`.
  let app: UpgradeLinkAppId | undefined;
  for (const token of (raw ?? "").split(/[\s,]+/)) {
    const separator = token.indexOf("=");
    if (separator >= 0) app = readUpgradeLinkApp(token.slice(0, separator));
    const origin = separator >= 0 ? token.slice(separator + 1) : token;
    if (!app || !HTTPS_ORIGIN.test(origin) || parseUrl(origin)?.origin !== origin) continue;
    const list = origins.get(app) ?? [];
    if (!list.includes(origin)) list.push(origin);
    origins.set(app, list);
  }
  return origins;
}

/** This deployment's addresses (read when asked: a few entries at most). */
function deploymentReturnOrigins(): AppReturnOrigins {
  return parseAppReturnOrigins(import.meta.env?.VITE_APP_UPGRADE_RETURN_ORIGINS);
}

/**
 * Where the page may go back to for `app`: `raw` when it is an https address
 * on one of the app's origins for this deployment (`origins`, by default the
 * build's), without credentials; undefined otherwise (the person stays in
 * Raft). The only maker of an AppReturnUrl.
 */
export function appUpgradeReturn(
  app: UpgradeLinkAppId | undefined,
  raw: string | null | undefined,
  origins?: AppReturnOrigins,
): AppReturnUrl | undefined {
  if (!app || !raw) return undefined;
  const url = parseUrl(raw);
  if (!url || url.protocol !== "https:" || url.username || url.password) return undefined;
  return (origins ?? deploymentReturnOrigins()).get(app)?.includes(url.origin) ? url.toString() as AppReturnUrl : undefined;
}

/**
 * Leaves Raft for the app's address (`replace`: this page is not kept in the
 * history, for a link that had nothing to show). The one way out, so a test
 * can watch it instead of the page navigating.
 */
export const appUpgradeExit = {
  leave(url: AppReturnUrl, { replace = false }: { replace?: boolean } = {}): void {
    if (replace) window.location.replace(url);
    else window.location.assign(url);
  },
};
