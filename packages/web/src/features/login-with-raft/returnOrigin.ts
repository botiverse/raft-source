/**
 * Where a Login with Raft answer goes, as the consent's "Returns to" shows it (#wg-apps-ux:#22): an https address
 * is its host, with its port if it names one; any other (http, common for local development) keeps its scheme, so
 * `http://` is never hidden. The host is the URL parser's: ASCII, as the address bar would show it. Null: not an
 * http(s) address with a host.
 */
export function returnOriginLabel(address: string | URL): string | null {
  let url: URL;
  try {
    url = typeof address === "string" ? new URL(address) : address;
  } catch {
    return null;
  }
  if (!url.host) return null;
  if (url.protocol === "https:") return url.host;
  if (url.protocol === "http:") return `http://${url.host}`;
  return null;
}
