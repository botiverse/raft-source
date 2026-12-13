/**
 * An App's return URLs (#wg-apps-ux:#48, Tenny bb40584a): an ordered list of
 * at most 5. Entry 1 is `oauth_clients.return_url` and behaves exactly as the
 * single return URL always did, including its transitional origin proof
 * (installedAppOrigins.ts). Entries 2 to 5 live in `oauth_client_return_urls`
 * and are for redirecting only: an authorize may name one, matched exactly,
 * and they prove no origin.
 *
 * - Each entry is a safe OAuth return URL (isSafeOAuthReturnUrl), stored in
 *   its canonical form (`new URL(x).href`), the same on the web and agent
 *   edit paths, so the list holds no two spellings of one address.
 * - An authorize names one entry (`returnUrl` / `redirect_uri`); it may leave
 *   it out only while the list has one entry (`matchRegisteredReturnUrl`).
 * - A list with entries needs a first one, so a token-only App (agent token
 *   type JWT, no return URL) has none at all.
 * - Removing an entry denies the App's person codes not yet exchanged
 *   (`denyPendingCodesForRemovedReturnUrls`): a legacy code does not say which
 *   entry it was issued for, so all of them go. An OIDC code also carries its
 *   redirect URI, checked against the list again at the exchange.
 */
import { and, asc, eq, gt, inArray, isNull } from "drizzle-orm";
import { currentDate, isSafeOAuthReturnUrl } from "@botiverse/raft-shared";
import type { DatabaseExecutor } from "../db/index";
import { oauthAccessRequests, oauthClientReturnUrls, oauthClients } from "../db/schema";
import { RefusalError } from "../lib/refusal";

/** How many return URLs an App may have, the first included. */
export const MAX_APP_RETURN_URLS = 5;
/** The longest return URL the list takes (the extras' CHECK holds it too). */
export const MAX_APP_RETURN_URL_LENGTH = 2048;

export const APP_RETURN_URLS_INVALID_CODE = "APP_RETURN_URLS_INVALID";

/**
 * The refusal for a bad list. `index` is the 0-based position, in the
 * `returnUrls` sent, of the entry the sentence is about (details.index); a
 * refusal about the whole list has none.
 */
function invalid(error: string, index?: number): RefusalError {
  return new RefusalError(400, {
    code: APP_RETURN_URLS_INVALID_CODE,
    error,
    ...(index === undefined ? {} : { details: { index } }),
  });
}

/**
 * A return URL as it is stored and compared: trimmed, safe, canonical. Null
 * when it is not a safe return URL (https, or http on loopback; no
 * credentials, no fragment).
 */
export function canonicalReturnUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value || !isSafeOAuthReturnUrl(value)) return null;
  return new URL(value).href;
}

/**
 * The list an edit sends (`returnUrls`), checked and canonical: an array of
 * at most 5 safe, distinct URLs, each at most 2048 characters. An empty list
 * clears every return URL. Refuses with APP_RETURN_URLS_INVALID naming the
 * entry, in the sentence and as details.index (0-based).
 */
export function normalizeReturnUrlList(input: unknown): string[] {
  if (!Array.isArray(input)) throw invalid("returnUrls must be a list of URLs.");
  if (input.length > MAX_APP_RETURN_URLS) {
    throw invalid(`An App can have at most ${MAX_APP_RETURN_URLS} return URLs; this list has ${input.length}.`);
  }
  const list: string[] = [];
  input.forEach((entry, index) => {
    const position = index + 1;
    if (typeof entry !== "string" || !entry.trim()) throw invalid(`Return URL ${position} is empty: remove it or give a URL.`, index);
    const url = canonicalReturnUrl(entry);
    if (!url) {
      throw invalid(`Return URL ${position} must be HTTPS (or HTTP on localhost), without credentials or a fragment.`, index);
    }
    if (url.length > MAX_APP_RETURN_URL_LENGTH) {
      throw invalid(`Return URL ${position} is longer than ${MAX_APP_RETURN_URL_LENGTH} characters.`, index);
    }
    if (list.includes(url)) throw invalid(`Return URL ${position} is listed twice: each URL can be listed once.`, index);
    list.push(url);
  });
  return list;
}

/**
 * The full list as an authorize and every answer read it: the first URL, then
 * the extras in order. None without a first URL (a rollback's edit may have
 * cleared it under extras that stay unread), and no repeat of an address.
 */
export function returnUrlListOf(first: string | null, extras: readonly string[]): string[] {
  if (!first) return [];
  const list = [first];
  for (const url of extras) {
    if (list.length >= MAX_APP_RETURN_URLS) break;
    if (!list.includes(url)) list.push(url);
  }
  return list;
}

/** Each App's extras (positions 2 to 5), in order. */
export async function listExtraReturnUrls(executor: DatabaseExecutor, clientIds: readonly string[]): Promise<Map<string, string[]>> {
  const ids = [...new Set(clientIds)];
  const byClient = new Map<string, string[]>();
  if (ids.length === 0) return byClient;
  const rows = await executor.select({ clientId: oauthClientReturnUrls.clientId, url: oauthClientReturnUrls.url })
    .from(oauthClientReturnUrls)
    .where(inArray(oauthClientReturnUrls.clientId, ids))
    .orderBy(asc(oauthClientReturnUrls.clientId), asc(oauthClientReturnUrls.position));
  for (const row of rows) {
    const list = byClient.get(row.clientId);
    if (list) list.push(row.url);
    else byClient.set(row.clientId, [row.url]);
  }
  return byClient;
}

/** One App's full list (returnUrlListOf). */
export async function readReturnUrlList(executor: DatabaseExecutor, client: { id: string; returnUrl: string | null }): Promise<string[]> {
  if (!client.returnUrl) return [];
  const extras = await listExtraReturnUrls(executor, [client.id]);
  return returnUrlListOf(client.returnUrl, extras.get(client.id) ?? []);
}

/**
 * Each of these rows with its `returnUrls` beside `returnUrl` (which stays the
 * first entry, for older clients): one read for all of them.
 */
export async function withReturnUrls<T extends { id: string; returnUrl: string | null }>(
  executor: DatabaseExecutor,
  rows: readonly T[],
): Promise<Array<T & { returnUrls: string[] }>> {
  const extras = await listExtraReturnUrls(executor, rows.filter((row) => row.returnUrl).map((row) => row.id));
  return rows.map((row) => ({ ...row, returnUrls: returnUrlListOf(row.returnUrl, extras.get(row.id) ?? []) }));
}

/**
 * The list an edit asks for, from its two fields, or undefined when it asks
 * for no change. `returnUrls` is the whole list; `returnUrl` alone replaces
 * entry 1 and keeps the rest (dropping its own address from them), and an
 * empty one clears the whole list. Both: they must agree on entry 1.
 * `returnUrl` here is already the caller's normalized value (null to clear).
 */
export function requestedReturnUrlList(input: {
  returnUrl: string | null | undefined;
  returnUrls: unknown;
  current: readonly string[];
}): string[] | undefined {
  if (input.returnUrls !== undefined) {
    const list = normalizeReturnUrlList(input.returnUrls);
    if (input.returnUrl !== undefined && (input.returnUrl ?? null) !== (list[0] ?? null)) {
      throw new RefusalError(400, {
        code: "APP_RETURN_URLS_CONFLICT",
        error: "returnUrl and the first entry of returnUrls differ: send returnUrls alone, or the same URL in both.",
      });
    }
    return list;
  }
  if (input.returnUrl === undefined) return undefined;
  if (input.returnUrl === null) return [];
  return [input.returnUrl, ...input.current.slice(1).filter((url) => url !== input.returnUrl)];
}

/**
 * Writes entries 2 to 5 of `list` (entry 1 is the caller's oauth_clients
 * update), under the App's row lock the edit already holds. Answers whether
 * the list lost an address it had.
 */
export async function writeExtraReturnUrls(tx: DatabaseExecutor, input: {
  clientId: string;
  before: readonly string[];
  after: readonly string[];
}): Promise<{ removed: string[] }> {
  const beforeExtras = input.before.slice(1);
  const afterExtras = input.after.slice(1);
  const unchanged = beforeExtras.length === afterExtras.length && beforeExtras.every((url, index) => url === afterExtras[index]);
  if (!unchanged) {
    await tx.delete(oauthClientReturnUrls).where(eq(oauthClientReturnUrls.clientId, input.clientId));
    if (afterExtras.length > 0) {
      await tx.insert(oauthClientReturnUrls).values(afterExtras.map((url, index) => ({
        clientId: input.clientId,
        position: index + 2,
        url,
      })));
    }
  }
  // Canonical forms: a URL stored before canonicalization that the edit only re-spelled is not removed.
  return { removed: input.before.filter((url) => !input.after.includes(canonicalReturnUrl(url) ?? url)) };
}

/**
 * A return URL left the list: deny the App's person codes that are approved
 * and not yet exchanged (the exchange answers access_denied). A legacy code
 * does not record the URL it was issued for, so every one goes; codes last
 * 10 minutes, so this costs at most an in-flight sign-in its retry. Runs
 * under the App's row lock: an authorize re-reads the list under a share lock
 * on that row before it inserts its code (lockReturnUrlForCode), so no code
 * for a removed URL is written after this.
 */
export async function denyPendingCodesForRemovedReturnUrls(tx: DatabaseExecutor, input: {
  clientId: string;
  removed: readonly string[];
  codeTtlMs: number;
}): Promise<number> {
  if (input.removed.length === 0) return 0;
  const now = currentDate();
  const denied = await tx.update(oauthAccessRequests)
    .set({ status: "denied", updatedAt: now })
    .where(and(
      eq(oauthAccessRequests.clientId, input.clientId),
      eq(oauthAccessRequests.principalType, "human"),
      eq(oauthAccessRequests.status, "approved"),
      isNull(oauthAccessRequests.consumedAt),
      gt(oauthAccessRequests.createdAt, new Date(now.getTime() - input.codeTtlMs)),
    ))
    .returning({ id: oauthAccessRequests.id });
  return denied.length;
}

/**
 * Inside an authorize's code-writing transaction: takes a share lock on the
 * App's row (an edit holds FOR UPDATE while it changes the list) and checks
 * that `returnUrl` is still listed. A code is thus written either before an
 * edit that removes its URL (which then denies it) or after, refused here.
 */
export async function lockReturnUrlForCode(tx: DatabaseExecutor, input: { clientId: string; returnUrl: string | null }): Promise<void> {
  const [client] = await tx.select({ id: oauthClients.id, returnUrl: oauthClients.returnUrl })
    .from(oauthClients)
    .where(eq(oauthClients.id, input.clientId))
    .limit(1)
    .for("share");
  if (!client) throw new Error("returnUrl does not match registered OAuth client");
  if (input.returnUrl === null) return;
  const list = await readReturnUrlList(tx, client);
  if (!list.includes(input.returnUrl)) throw new Error("returnUrl does not match registered OAuth client");
}

/**
 * Which registered entry an authorize names, or "mismatch". `requested`
 * omitted (null or blank) is the only entry when there is one; with several,
 * the authorize must name one. A named URL matches an entry when their
 * canonical forms are equal: exact, never a prefix. An unsafe or empty list
 * matches nothing (null when nothing is requested and nothing is registered:
 * a client without a callback).
 */
export function matchRegisteredReturnUrl(list: readonly string[], requested: string | null | undefined): string | null | "mismatch" {
  const raw = requested?.trim() || null;
  if (list.some((url) => !isSafeOAuthReturnUrl(url))) return "mismatch";
  if (raw === null) {
    if (list.length === 0) return null;
    return list.length === 1 ? list[0]! : "mismatch";
  }
  const wanted = canonicalReturnUrl(raw);
  if (!wanted) return "mismatch";
  return list.find((url) => url === raw || canonicalReturnUrl(url) === wanted) ?? "mismatch";
}

/**
 * At an OIDC code's exchange: whether the redirect URI sealed in the code is
 * still one of the App's return URLs. An edit that removed it refuses the
 * code even when the deny above missed it (a code sealed before this check
 * existed, or one whose row the edit could not see yet).
 */
export async function isReturnUrlStillRegistered(executor: DatabaseExecutor, input: { clientId: string; returnUrl: string }): Promise<boolean> {
  const [client] = await executor.select({ id: oauthClients.id, returnUrl: oauthClients.returnUrl })
    .from(oauthClients)
    .where(eq(oauthClients.id, input.clientId))
    .limit(1);
  if (!client) return false;
  return matchRegisteredReturnUrl(await readReturnUrlList(executor, client), input.returnUrl) !== "mismatch";
}
