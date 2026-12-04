import { setHostHash } from "../embed";

/** `url` as it is sent to the App, parsed (so normalized), when its scheme is one of `protocols`; null for anything else. */
function hrefOf(url: string, protocols: readonly string[]): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return protocols.includes(parsed.protocol) ? parsed.href : null;
}

/**
 * `#host=open-external&to=<encodeURIComponent(url)>`: with the host shell, the page asks the App to open a link to
 * another site outside its WebView, as the person's link setting says (the system browser by default, or a clean
 * in-App browser with no Raft sign-in). The page never goes there itself: a third-party page in the App's own WebView
 * is where a Raft sign-in could reach it (#proj-workspace:#355; Lagoon, Tenny). The settings WebView handles it from
 * mobile 1.28 (Reef); an older App ignores it, so the tap does nothing there, which is the safe side, and the link's
 * Copy link is the way through. Only ever an http(s) URL; null for anything else, which is never sent.
 */
export function hostOpenExternalHash(url: string): string | null {
  const href = hrefOf(url, ["https:", "http:"]);
  return href === null ? null : `#host=open-external&to=${encodeURIComponent(href)}`;
}

/**
 * `#host=open-app&to=<encodeURIComponent(url)>`: as `#host=open-external`, for an App's homepage, to an App that opens
 * Apps itself (`hostOpen=app`, embed.ts; #proj-workspace:#356, Lagoon): it then knows the link is an App's. No other
 * parameter. Only ever an https URL; null for anything else, which is never sent this way.
 */
export function hostOpenAppHash(url: string): string | null {
  const href = hrefOf(url, ["https:"]);
  return href === null ? null : `#host=open-app&to=${encodeURIComponent(href)}`;
}

/** Asks the App to open `url` outside (hostOpenExternalHash): false, having asked nothing, for a URL that isn't http(s). */
export function requestHostOpenExternal(url: string): boolean {
  const hash = hostOpenExternalHash(url);
  if (hash === null) return false;
  setHostHash(hash);
  return true;
}

/** Asks the App to open an App's homepage (hostOpenAppHash): false, having asked nothing, for a URL that isn't https. */
export function requestHostOpenApp(url: string): boolean {
  const hash = hostOpenAppHash(url);
  if (hash === null) return false;
  setHostHash(hash);
  return true;
}
