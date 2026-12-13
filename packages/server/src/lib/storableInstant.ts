// Instants a request carries (a filter's date, a cursor's position) reach
// Postgres as timestamptz parameters. JavaScript reads more than Postgres
// stores: `0000-01-01` is a JS date but no Postgres one (there is no year 0),
// a year past 9999 is written `+010000-…`, and `2026-02-31` rolls over to
// March in JS while Postgres refuses it. Any of those, sent on, was a
// "date/time field value out of range" 500 instead of the route's 400.
// These checks keep such values at the route's own refusal.

/** The earliest instant a request may name: nothing Raft stores is older. */
export const STORABLE_INSTANT_MIN_MS = Date.UTC(1970, 0, 1);
/** The last instant of year 9999, the last year a four-digit ISO date holds. */
export const STORABLE_INSTANT_MAX_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/** A Date Postgres stores as timestamptz and every reader writes back as four-digit ISO. */
export function isStorableInstant(date: Date): boolean {
  const ms = date.getTime();
  return Number.isFinite(ms) && ms >= STORABLE_INSTANT_MIN_MS && ms <= STORABLE_INSTANT_MAX_MS;
}

/**
 * Whether text that starts `YYYY-MM-DD` names a real calendar day (no
 * `02-31`, no month 13). Text that does not start that way passes: its own
 * format check decides.
 */
export function hasRealCalendarDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!match) return true;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * A cursor's `YYYY-MM-DDTHH:MM:SS.ffffffZ` instant (as a walk writes it from
 * Postgres) that Postgres reads back: a real calendar day and clock time
 * (no 24:00), within the storable range. The caller checks the shape.
 */
export function isStorableCursorInstantText(text: string): boolean {
  const ms = Date.parse(text);
  if (!Number.isFinite(ms) || !isStorableInstant(new Date(ms))) return false;
  // A JS round trip to the second: catches a rolled-over day or 24:00.
  return new Date(ms).toISOString().slice(0, 19) === text.slice(0, 19);
}

/**
 * A date or time a request sends as text, as Postgres will compare it; null
 * when it is not one. Beyond isStorableInstant: a year of five or more digits
 * or a signed year (`10000-01-01`, `+275760-…`) is refused outright, because
 * JavaScript reads `10000-01-01` as local time and so would accept it on a
 * host east of UTC; and a calendar day that doesn't exist (`2026-02-31`,
 * which JavaScript rolls over to March) is refused.
 */
export function parseStorableInstantText(text: string): Date | null {
  const trimmed = text.trim();
  if (/^[+-]|^\d{5}/.test(trimmed) || !hasRealCalendarDate(trimmed)) return null;
  const date = new Date(trimmed);
  return isStorableInstant(date) ? date : null;
}
