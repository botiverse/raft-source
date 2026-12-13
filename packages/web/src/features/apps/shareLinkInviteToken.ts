import { INTEGRATION_INVITE_PATH_PREFIX } from "@botiverse/raft-shared";

/**
 * The invite token in a pasted App share link (`buildIntegrationInviteUrl`: `<origin>/integration-invites/<token>`),
 * whatever Raft address it was made on, with or without its scheme; null for anything else. Only the path is read: the link's
 * page here asks the server about the token (GET /integration-invites/:token), which decides.
 */
export function shareLinkInviteToken(pasted: string): string | null {
  const text = pasted.trim();
  if (!text) return null;
  let url: URL;
  try {
    // A link copied without its scheme ("raft.build/integration-invites/…") is still the link.
    url = new URL(/^[a-z][a-z0-9+.-]*:/iu.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const prefix = `${INTEGRATION_INVITE_PATH_PREFIX}/`;
  if (!url.pathname.startsWith(prefix)) return null;
  const rest = url.pathname.slice(prefix.length).replace(/\/+$/u, "");
  if (!rest || rest.includes("/")) return null;
  let token: string;
  try {
    token = decodeURIComponent(rest);
  } catch {
    return null;
  }
  return token.trim() ? token : null;
}
