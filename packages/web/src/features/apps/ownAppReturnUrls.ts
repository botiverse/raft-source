import { useCallback, useMemo, useRef, useState } from "react";
import { isSafeOAuthReturnUrl } from "@botiverse/raft-shared";
import { canonicalReturnAddress } from "../login-with-raft/registeredReturnAddress";
import type { OAuthClientRecord } from "./connected-apps/oauthClientRecords";

/**
 * An App's return URLs as the editor edits them (#wg-apps-ux:#42 build-11, server slock #17632, docs/raft-app
 * README § Return URLs): an ordered list of at most 5. The first is the App's main one (it alone proves the App's
 * origin); the others only send people back. The server stores each canonical (`new URL(x).href`) and refuses a
 * duplicate, an unsafe URL or one over 2048 characters with 400 APP_RETURN_URLS_INVALID naming the entry
 * ("Return URL 2 …"): the same rules are checked here first, on the entry.
 */
export const MAX_RETURN_URLS = 5;
export const MAX_RETURN_URL_LENGTH = 2048;

/** One box of the list; `key` stays with it when an earlier one is removed. */
export type ReturnUrlRow = { key: number; value: string };
/** What is wrong with a box: a rule checked here, or the server's own words for it. */
export type ReturnUrlRowError = "duplicate" | "invalid" | "tooLong" | "mainEmpty" | { server: string };

/**
 * Each box's problem, in order (null: none). A duplicate (the same address as an earlier box, compared canonical, or
 * as typed where it is no URL) shows as it is typed; an unsafe or too long one once `checkAll` (a save was tried).
 * An empty box is left out of the save, except the first while others are filled: that would quietly make the next
 * one the main URL (the one that proves the App's address), so it is removed with its × instead.
 */
export function returnUrlRowErrors(values: readonly string[], checkAll: boolean): Array<ReturnUrlRowError | null> {
  const seen = new Set<string>();
  const othersFilled = values.slice(1).some((value) => value.trim());
  return values.map((raw, index) => {
    const value = raw.trim();
    if (!value) return checkAll && index === 0 && othersFilled ? "mainEmpty" : null;
    const canonical = canonicalReturnAddress(value);
    if (seen.has(canonical)) return "duplicate";
    seen.add(canonical);
    if (!checkAll) return null;
    if (!isSafeOAuthReturnUrl(value)) return "invalid";
    return canonical.length > MAX_RETURN_URL_LENGTH ? "tooLong" : null;
  });
}

/** The list a save sends: the boxes' addresses in order, empty ones left out. */
export function returnUrlsToSave(values: readonly string[]): string[] {
  return values.map((value) => value.trim()).filter(Boolean);
}

/**
 * The box the server's refusal names, or null when it names none (a list too long, a refusal of another kind).
 * APP_RETURN_URLS_INVALID carries `details.index`, the 0-based position in the `returnUrls` sent (slock #17778; empty
 * boxes weren't sent); a server without it says "Return URL <n> …" (1-based) in its English text, read only then.
 * An index that isn't one of the URLs sent names no box.
 */
export function returnUrlRefusalRow(err: unknown, values: readonly string[]): number | null {
  const data = (err as { response?: { status?: number; data?: { code?: unknown; error?: unknown; details?: { index?: unknown } } } } | null)?.response;
  if (data?.status !== 400 || data.data?.code !== "APP_RETURN_URLS_INVALID") return null;
  const index = data.data.details?.index;
  let position: number;
  if (index !== undefined) {
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return null;
    position = index + 1;
  } else {
    const named = typeof data.data.error === "string" ? /^Return URL (\d+) /u.exec(data.data.error)?.[1] : undefined;
    if (!named) return null;
    position = Number(named);
  }
  let sent = 0;
  for (let row = 0; row < values.length; row += 1) {
    if (!values[row]!.trim()) continue;
    sent += 1;
    if (sent === position) return row;
  }
  return null;
}

/** The boxes an App's record fills: its list (an older server: its one URL), or one empty box. */
function valuesOf(client: Pick<OAuthClientRecord, "returnUrl" | "returnUrls">): string[] {
  if (client.returnUrls && client.returnUrls.length > 0) return client.returnUrls;
  return [client.returnUrl ?? ""];
}

/**
 * The editor's return URL boxes. A new App's form has one Return URL (`first`, `setFirst`), sent as `returnUrl`
 * (creating takes one); a saved App's (an App built here's Sign-in and permissions tab, or the editor dialog) edits
 * the list and saves it whole as `returnUrls` (`edit`), refilled from the answer.
 */
export function useReturnUrlRows() {
  const nextKey = useRef(1);
  const [rows, setRows] = useState<ReturnUrlRow[]>([{ key: 0, value: "" }]);
  const [checkAll, setCheckAll] = useState(false);
  const [refusal, setRefusal] = useState<{ key: number; message: string } | null>(null);
  const rowsOf = useCallback((values: readonly string[]) => values.map((value) => ({ key: nextKey.current++, value })), []);
  const fill = useCallback((client: Pick<OAuthClientRecord, "returnUrl" | "returnUrls"> | null) => {
    setRows(rowsOf(client ? valuesOf(client) : [""]));
    setCheckAll(false);
    setRefusal(null);
  }, [rowsOf]);
  const change = useCallback((key: number, value: string) => {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, value } : row)));
    setRefusal((current) => (current?.key === key ? null : current));
  }, []);
  const setFirst = useCallback((value: string) => {
    setRows((current) => (current.length === 0 ? rowsOf([value]) : [{ ...current[0]!, value }, ...current.slice(1)]));
  }, [rowsOf]);
  const add = useCallback(() => setRows((current) => (current.length >= MAX_RETURN_URLS ? current : [...current, ...rowsOf([""])])), [rowsOf]);
  const remove = useCallback((key: number) => {
    setRows((current) => current.filter((row) => row.key !== key));
    setRefusal((current) => (current?.key === key ? null : current));
  }, []);
  const values = useMemo(() => rows.map((row) => row.value), [rows]);
  const errors = useMemo(() => {
    const checked = returnUrlRowErrors(values, checkAll);
    return rows.map((row, index): ReturnUrlRowError | null => (refusal?.key === row.key ? { server: refusal.message } : checked[index] ?? null));
  }, [checkAll, refusal, rows, values]);
  /** Before a save of the list: false (and every problem shown on its box) when it can't be sent as it is. */
  const check = useCallback(() => {
    setCheckAll(true);
    return returnUrlRowErrors(values, true).every((error) => error === null);
  }, [values]);
  /** A refused save: true when the refusal names a box, which then shows it. */
  const showRefusal = useCallback((err: unknown) => {
    const index = returnUrlRefusalRow(err, values);
    const row = index === null ? undefined : rows[index];
    const message = (err as { response?: { data?: { error?: string } } }).response?.data?.error;
    if (!row || !message) return false;
    setRefusal({ key: row.key, message });
    return true;
  }, [rows, values]);
  /** The PATCH fields: the whole list (a saved App's), or the first URL alone. */
  const edit = useCallback((wholeList: boolean) => (wholeList
    ? { returnUrls: returnUrlsToSave(values) }
    : { returnUrl: values[0] || null }), [values]);
  return { rows, errors, first: values[0] ?? "", fill, change, setFirst, add, remove, check, showRefusal, edit };
}

export type ReturnUrlRows = ReturnType<typeof useReturnUrlRows>;
