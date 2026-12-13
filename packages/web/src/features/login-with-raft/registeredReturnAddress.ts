/** An address as the server compares it (`new URL(x).href`); the text itself where it is no URL. */
export function canonicalReturnAddress(address: string): string {
  try {
    return new URL(address).href;
  } catch {
    return address;
  }
}

/**
 * Whether `returnUrl` is one of an App's registered return addresses (as a
 * lookup gives them), compared in canonical form as the server compares them
 * when it issues the code (server oauthClientReturnUrls.ts, #wg-apps-ux:#48):
 * `http://localhost:3000` and `http://localhost:3000/`, or an upper-case host,
 * are one address; never a prefix. The server stores each registered URL
 * canonical, so the App's own spelling must still match here.
 */
export function isRegisteredReturnAddress(returnUrl: string, registered: readonly unknown[]): boolean {
  if (returnUrl.length === 0) return false;
  const wanted = canonicalReturnAddress(returnUrl);
  return registered.some((address) => typeof address === "string" && canonicalReturnAddress(address) === wanted);
}
