import assert from "node:assert/strict";

import { hasRealCalendarDate, isStorableCursorInstantText, isStorableInstant, parseStorableInstantText } from "./storableInstant";

test("isStorableInstant takes 1970..9999 and nothing JS reads past it", () => {
  assert.equal(isStorableInstant(new Date("1970-01-01T00:00:00Z")), true);
  assert.equal(isStorableInstant(new Date("2026-12-10T09:00:00+08:00")), true);
  assert.equal(isStorableInstant(new Date("9999-12-31T23:59:59.999Z")), true);
  // Postgres has no year 0; a year past 9999 is written +010000-…
  assert.equal(isStorableInstant(new Date("0000-01-01T00:00:00Z")), false);
  assert.equal(isStorableInstant(new Date("1969-12-31T23:59:59.999Z")), false);
  assert.equal(isStorableInstant(new Date("9999-12-31T23:59:00-01:00")), false);
  assert.equal(isStorableInstant(new Date("+275760-09-13T00:00:00Z")), false);
  assert.equal(isStorableInstant(new Date("not a date")), false);
});

test("hasRealCalendarDate refuses a day JS would roll over", () => {
  assert.equal(hasRealCalendarDate("2024-02-29"), true);
  assert.equal(hasRealCalendarDate("2026-12-31T23:59:59Z"), true);
  assert.equal(hasRealCalendarDate("2026-02-29"), false);
  assert.equal(hasRealCalendarDate("2026-02-31T00:00:00Z"), false);
  assert.equal(hasRealCalendarDate("2026-04-31"), false);
  assert.equal(hasRealCalendarDate("2026-13-01"), false);
  assert.equal(hasRealCalendarDate("2026-00-10"), false);
  assert.equal(hasRealCalendarDate("2026-01-00"), false);
  // Not a YYYY-MM-DD start: the caller's own format check decides.
  assert.equal(hasRealCalendarDate("yesterday"), true);
});

test("isStorableCursorInstantText takes what a walk writes and refuses what timestamptz would not read", () => {
  assert.equal(isStorableCursorInstantText("2026-05-01T12:34:56.123456Z"), true);
  assert.equal(isStorableCursorInstantText("1970-01-01T00:00:00.000000Z"), true);
  assert.equal(isStorableCursorInstantText("9999-12-31T23:59:59.999999Z"), true);
  assert.equal(isStorableCursorInstantText("0000-01-01T00:00:00.000000Z"), false);
  assert.equal(isStorableCursorInstantText("1969-12-31T23:59:59.999999Z"), false);
  assert.equal(isStorableCursorInstantText("2026-02-31T00:00:00.000000Z"), false);
  assert.equal(isStorableCursorInstantText("2026-05-01T24:00:00.000000Z"), false);
  assert.equal(isStorableCursorInstantText("2026-05-01T12:60:00.000000Z"), false);
});

test("text instants: a five-digit or signed year and a day not on the calendar are refused whatever the host's time zone", () => {
  for (const text of ["10000-01-01", "+275760-09-13T00:00:00Z", "-000001-01-01T00:00:00Z", "2026-02-31", "2026-02-31T00:00:00Z", "0000-01-01T00:00:00Z", "1969-12-31", "not a date"]) {
    assert.equal(parseStorableInstantText(text), null, text);
  }
  assert.equal(parseStorableInstantText("2026-12-01T09:00:00.000Z")?.toISOString(), "2026-12-01T09:00:00.000Z");
  assert.equal(parseStorableInstantText(" 2026-08-06T04:38:00+08:00 ")?.toISOString(), "2026-08-05T20:38:00.000Z");
  assert.equal(parseStorableInstantText("9999-12-31T23:59:59Z")?.toISOString(), "9999-12-31T23:59:59.000Z");
});
