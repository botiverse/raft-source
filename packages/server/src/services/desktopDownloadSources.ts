// The desktop download's source token (#proj-analytics:#52, Tenny 2026-11-23; Windows #65).
//
// macOS keeps no download link on the app a person copies out of a dmg (Chrome
// writes none to the quarantine table), and reading the dmg file's own
// attributes from the app would ask for the Downloads folder. What the app
// can see without touching any file is the mounted image's file name
// (`hdiutil info`). So the download redirect names the dmg after a token,
// Hands puts it in `Content-Disposition` (`?name=`), and the app asks
// GET /api/desktop-download/source/<token> for the values. The Windows
// installer is named the same way (#proj-analytics:#65): the browser records
// Hands' signed R2 address, not the link, and the installer leaves the app
// only its own path.
//
// The token is a hash of the cleaned values (parseSignupCampaign): the same
// link always gives the same token, so a token names a campaign, never a
// request, a person or a machine. Only the four values are kept.
import { createHash } from "node:crypto";
import { eq, lt, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { desktopDownloadSources } from "../db/schema";
import { parseSignupCampaign, type SignupCampaign } from "./signupCampaign";

export const DESKTOP_SOURCE_TOKEN = /^[a-z0-9]{8}$/;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

const MAX_VALUE_LENGTH = 200;
/** A row no redirect used for this long is deleted: far past the app's 7-day sign-up window. */
export const DESKTOP_SOURCE_MAX_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const QUERY_KEYS = { utm_source: "utm_source", utm_medium: "utm_medium", utm_campaign: "utm_campaign", ref_domain: "referrer_domain" } as const;

/**
 * The link's campaign and its token, or null. Only when every campaign value
 * the link carries passes the rules (`parseSignupCampaign`, at most 200
 * characters): a made-up query must not mint rows.
 */
export function desktopSourceOf(query: Record<string, unknown>): { token: string; campaign: SignupCampaign } | null {
  const campaign = parseSignupCampaign({
    utm_source: query.utm_source,
    utm_medium: query.utm_medium,
    utm_campaign: query.utm_campaign,
    referrer_domain: query.ref_domain,
  });
  for (const [queryKey, key] of Object.entries(QUERY_KEYS)) {
    const sent = query[queryKey];
    if (sent === undefined) continue;
    const kept = campaign[key];
    if (kept === undefined || typeof sent !== "string" || sent.length > MAX_VALUE_LENGTH || kept.length > MAX_VALUE_LENGTH) return null;
  }
  const token = desktopSourceToken(campaign);
  return token ? { token, campaign } : null;
}

/** The token of these values, or null when there are none. */
export function desktopSourceToken(campaign: SignupCampaign): string | null {
  const values = [campaign.utm_source, campaign.utm_medium, campaign.utm_campaign, campaign.referrer_domain];
  if (values.every((value) => value === undefined)) return null;
  const digest = createHash("sha256").update(JSON.stringify(values.map((value) => value ?? null))).digest();
  // 40 bits, 8 base32 letters: [a-z2-7] is inside Hands' [a-z0-9].
  let bits = 0n;
  for (let i = 0; i < 5; i++) bits = (bits << 8n) | BigInt(digest[i]!);
  let token = "";
  for (let i = 7; i >= 0; i--) token += BASE32[Number((bits >> BigInt(i * 5)) & 31n)];
  return token;
}

// Tokens this process wrote or refreshed today: a redirect writes each
// combination at most once a day per process.
const seen = new Map<string, number>();
const SEEN_MAX = 10_000;
const REFRESH_MS = 24 * 60 * 60 * 1000;
let lastSweep = 0;

/**
 * Keep the values under their token and mark it used now; once a day, delete
 * the rows no redirect used for 30 days. Best effort, never throws, never
 * awaited by the redirect.
 */
export function rememberDesktopSource(token: string, campaign: SignupCampaign, now = Date.now()): Promise<void> {
  const last = seen.get(token);
  if (last !== undefined && now - last < REFRESH_MS) return Promise.resolve();
  if (seen.size >= SEEN_MAX) seen.clear();
  seen.set(token, now);
  return (async () => {
    const db = getDb();
    await db.insert(desktopDownloadSources).values({
      token,
      utmSource: campaign.utm_source ?? null,
      utmMedium: campaign.utm_medium ?? null,
      utmCampaign: campaign.utm_campaign ?? null,
      referrerDomain: campaign.referrer_domain ?? null,
      lastSeenAt: new Date(now),
    }).onConflictDoUpdate({ target: desktopDownloadSources.token, set: { lastSeenAt: sql`excluded.last_seen_at` } });
    if (now - lastSweep >= REFRESH_MS) {
      lastSweep = now;
      await db.delete(desktopDownloadSources).where(lt(desktopDownloadSources.lastSeenAt, new Date(now - DESKTOP_SOURCE_MAX_IDLE_MS)));
    }
  })().catch((err: unknown) => {
    seen.delete(token);
    console.warn("[desktop-download] source not kept:", err instanceof Error ? err.name : "unknown");
  });
}

/** The values for a token, as the link carried them (`ref_domain`, not `referrer_domain`), or null. */
export async function lookupDesktopSource(token: string): Promise<Record<string, string> | null> {
  if (!DESKTOP_SOURCE_TOKEN.test(token)) return null;
  const [row] = await getDb().select().from(desktopDownloadSources).where(eq(desktopDownloadSources.token, token)).limit(1);
  if (!row) return null;
  const values: Record<string, string> = {};
  if (row.utmSource) values.utm_source = row.utmSource;
  if (row.utmMedium) values.utm_medium = row.utmMedium;
  if (row.utmCampaign) values.utm_campaign = row.utmCampaign;
  if (row.referrerDomain) values.ref_domain = row.referrerDomain;
  return values;
}

export function resetDesktopSourceCacheForTest(): void {
  seen.clear();
  lastSweep = 0;
}
