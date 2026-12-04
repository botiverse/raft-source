export function getDomainFromUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).hostname;
  } catch {
    return trimmed;
  }
}

/**
 * A profile link as the detail page shows it (App detail v6, Basic information): an https address as its host and
 * path without the scheme or a trailing slash ("hands.build/privacy"), a mailto: address as the email address. Null
 * for none, or for an address that doesn't parse (the server stores only valid ones).
 */
export function getProfileLinkLabel(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^mailto:/i.test(trimmed)) return trimmed.slice("mailto:".length) || null;
  try {
    const url = new URL(trimmed);
    const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
    return `${url.host}${path}`;
  } catch {
    return null;
  }
}
