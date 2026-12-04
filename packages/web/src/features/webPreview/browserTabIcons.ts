import { webPreviewUrl } from "./webPreviewAddress";

// What a built-in browser tab's icon is drawn from (#proj-workspace:#420, BrowserTabIcon): the page's favicon as the
// shell reports it, and whether the page is a local one (the laptop instead of the globe).

/** The longest favicon data URL kept (a 32px PNG is a few KB; anything far larger is not one the shell made). */
const FAVICON_MAX_LENGTH = 64 * 1024;
const FAVICON_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

/**
 * The tab's favicon from the shell's report: only a PNG data URL, which the app shows without asking any site for
 * anything; anything else (an address, another type, too long) is none.
 */
export function browserTabFavicon(value: unknown): string | null {
  return typeof value === "string" && value.length <= FAVICON_MAX_LENGTH && FAVICON_DATA_URL.test(value) ? value : null;
}

/** Whether two tab addresses are on the same origin (a page's favicon is its origin's). */
export function sameOrigin(a: string | null, b: string | null): boolean {
  const origin = (url: string | null) => {
    try {
      return url ? new URL(url).origin : null;
    } catch {
      return null;
    }
  };
  return origin(a) !== null && origin(a) === origin(b);
}

/** Whether the address is this computer's or the local network's: the strip marks it with a laptop instead of a globe. */
export function isLocalAddress(url: string | null): boolean {
  const hostname = webPreviewUrl(url)?.hostname;
  if (!hostname) return false;
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname === "[::1]") return true;
  const parts = hostname.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}
