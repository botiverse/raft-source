/**
 * The shape every URL an App registers must have (homepage, return, manifest, setup): absolute, http or https, no
 * user name or password. Throws an Error whose message names `field` and what to fix. Shared by the agent paths
 * (actionCardsService.validateIntegrationUrl, which adds its own refusal type and the private-address check) and a
 * person's form (oauthService's homepage check). A leaf module: actionCardsService already imports oauthService.
 */
export function parseIntegrationUrl(value: string, field: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${field} must be a valid URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`${field} must use http or https`);
  if (parsed.username || parsed.password) throw new Error(`${field} must not include credentials`);
  return parsed;
}
