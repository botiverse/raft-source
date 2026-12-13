const DECIMAL_DIGITS_RE = /^\d+$/;

/**
 * A query parameter that names a whole number: only decimal digits (no sign,
 * fraction, exponent or spaces), one value (a repeated parameter arrives as an
 * array and is refused), at most Number.MAX_SAFE_INTEGER. Null when it is not
 * one; the caller decides what absent or empty means before calling.
 *
 * Read with `Number(x) || default`, `-5`, `1.5` or `1e30` reached SQL as a
 * negative LIMIT or a value no bigint holds, and the read failed with a 500
 * (GET /messages/sync, #proj-deploy:#77).
 */
export function parseWholeNumberQueryParam(raw: unknown): number | null {
  if (typeof raw !== "string" || !DECIMAL_DIGITS_RE.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * A page-size query parameter: absent, empty or 0 read as `fallback` (as
 * `Number(x) || fallback` did), a larger whole number is capped at `max`.
 * Null for anything else (negative, fraction, exponent, NaN, Infinity, a
 * repeated parameter): the caller refuses it with a 400.
 */
export function parseLimitQueryParam(raw: unknown, fallback: number, max: number): number | null {
  if (raw === undefined || raw === "") return fallback;
  if (typeof raw !== "string" || !DECIMAL_DIGITS_RE.test(raw)) return null;
  // Digits only, so Number() is finite up to ~309 digits and Infinity past
  // that; either way the cap applies.
  const value = Number(raw);
  return value === 0 ? fallback : Math.min(value, max);
}
