import { currentTimeMs } from "@botiverse/raft-shared";

import type { ArtifactDashboardItem } from "./artifactDashboardItems";
import type { ArtifactDashboardView } from "./artifactDashboardPrefs";
import { hasNews } from "./artifactNews";

/** Status filter on the Artifacts home page (#362). */
export const ARTIFACT_HOME_STATUS_FILTERS = ["unsettled", "all", "settled"] as const;
export type ArtifactHomeStatusFilter = (typeof ARTIFACT_HOME_STATUS_FILTERS)[number];

/** Grid view splits a week bucket ("This week" or "Last week") into days once it reaches this many items. */
export const ADAPTIVE_WEEK_SPLIT_THRESHOLD = 8;

const DAY_MS = 86_400_000;
const DAY_FORMATTERS = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_DATE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function getDayKeyFormatter(timeZone?: string | null): Intl.DateTimeFormat {
  const key = timeZone ?? "";
  let formatter = DAY_FORMATTERS.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      ...(timeZone ? { timeZone } : {}),
    });
    DAY_FORMATTERS.set(key, formatter);
  }
  return formatter;
}

function getWeekdayDateFormatter(locale: string | string[], timeZone?: string | null): Intl.DateTimeFormat {
  const localeKey = Array.isArray(locale) ? locale.join(",") : locale;
  const key = `${localeKey}\u0000${timeZone ?? ""}`;
  let formatter = WEEKDAY_DATE_FORMATTERS.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale || "en", {
      weekday: "short",
      month: "short",
      day: "numeric",
      ...(timeZone ? { timeZone } : {}),
    });
    WEEKDAY_DATE_FORMATTERS.set(key, formatter);
  }
  return formatter;
}

function calendarDayKey(date: Date, timeZone?: string | null): string {
  return getDayKeyFormatter(timeZone).format(date);
}

function dayIndexFromKey(dayKey: string): number {
  const [year = 1970, month = 1, day = 1] = dayKey.split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

/**
 * Monday-based calendar week index (1970-01-01 = day 0 was Thursday, so +3 shifts
 * Monday 1969-12-29 to day 0).
 */
function mondayWeekIndex(dayIdx: number): number {
  return Math.floor((dayIdx + 3) / 7);
}

/** Whether `item` is kept under `status` when the settled feature is active. */
export function isArtifactVisibleForStatus(
  item: Pick<ArtifactDashboardItem, "card" | "news">,
  status: ArtifactHomeStatusFilter,
  settledEnabled: boolean,
): boolean {
  if (!settledEnabled || status === "all") return true;
  const isSettled = item.card.settled != null;
  if (status === "settled") return isSettled;
  // Critical rule (#362): mentioned or unseen-comment items stay visible under "unsettled".
  return !isSettled || item.news.mentioned || item.news.newComments > 0;
}

/** Settled items stay in their date groups dimmed when viewing "all". */
export function isArtifactDimmed(
  item: Pick<ArtifactDashboardItem, "card">,
  status: ArtifactHomeStatusFilter,
  settledEnabled: boolean,
): boolean {
  return settledEnabled && status === "all" && item.card.settled != null;
}

/** The timestamp that determines an item's date group and within-group order. */
export function artifactDateTimestamp(item: Pick<ArtifactDashboardItem, "card" | "openedAt">, byOpened: boolean): string {
  return byOpened ? (item.openedAt ?? item.card.updatedAt) : item.card.updatedAt;
}

export interface ArtifactDateGroupLabels {
  today: string;
  yesterday: string;
  thisWeek: string;
  lastWeek: string;
  earlier: string;
}

export interface ArtifactHomeDateGroup {
  key: string;
  label: string;
  items: ArtifactDashboardItem[];
}

export interface ArtifactHomeDateGroupsResult {
  settledEnabled: boolean;
  status: ArtifactHomeStatusFilter;
  hiddenSettledCount: number;
  dimmedSettledCount: number;
  visible: ArtifactDashboardItem[];
  forYou: ArtifactDashboardItem[];
  dateGroups: ArtifactHomeDateGroup[];
  searching: boolean;
}

export interface ArtifactHomeGroupingOptions {
  view: ArtifactDashboardView;
  status: ArtifactHomeStatusFilter;
  searching: boolean;
  byOpened: boolean;
  labels: ArtifactDateGroupLabels;
  locale?: string | string[];
  timeZone?: string | null;
  now?: number;
  /** Override settled feature detection (e.g. remembered from prior loaded rows for the server). */
  settledEnabled?: boolean;
}

interface PlacedItem {
  item: ArtifactDashboardItem;
  dayKey: string;
  dayIdx: number;
  daysAgo: number;
  weekDiff: number;
  valid: boolean;
  date: Date;
}

function placeItems(
  items: readonly ArtifactDashboardItem[],
  byOpened: boolean,
  todayKey: string,
  todayIdx: number,
  todayWeekIdx: number,
  timeZone?: string | null,
): PlacedItem[] {
  const decorated = items.map((item, index) => {
    const raw = artifactDateTimestamp(item, byOpened);
    const ms = raw ? Date.parse(raw) : Number.NaN;
    const valid = Number.isFinite(ms);
    return { item, index, ms, valid };
  });

  decorated.sort((left, right) => {
    if (left.valid !== right.valid) return left.valid ? -1 : 1;
    if (left.valid && right.valid && left.ms !== right.ms) return right.ms - left.ms;
    return left.index - right.index;
  });

  return decorated.map(({ item, ms, valid }) => {
    if (!valid) {
      return { item, dayKey: "", dayIdx: -Infinity, daysAgo: Infinity, weekDiff: Infinity, valid: false, date: new Date(0) };
    }
    const date = new Date(ms);
    const rawKey = calendarDayKey(date, timeZone);
    const rawIdx = dayIndexFromKey(rawKey);
    // Clamp minor client/server clock skew ahead of "now" to today.
    const dayIdx = rawIdx > todayIdx ? todayIdx : rawIdx;
    const dayKey = rawIdx > todayIdx ? todayKey : rawKey;
    return {
      item,
      dayKey,
      dayIdx,
      daysAgo: todayIdx - dayIdx,
      weekDiff: todayWeekIdx - mondayWeekIndex(dayIdx),
      valid: true,
      date,
    };
  });
}

function dayBucket(
  placed: PlacedItem,
  labels: ArtifactDateGroupLabels,
  locale: string | string[],
  timeZone?: string | null,
  includePastSevenDaysInWeek = false,
): { key: string; label: string } {
  if (!placed.valid) return { key: "earlier", label: labels.earlier };
  if (placed.daysAgo === 0) return { key: `day:${placed.dayKey}`, label: labels.today };
  if (placed.daysAgo === 1) return { key: `day:${placed.dayKey}`, label: labels.yesterday };
  if (placed.daysAgo < 7 || includePastSevenDaysInWeek) {
    return {
      key: `day:${placed.dayKey}`,
      label: getWeekdayDateFormatter(locale, timeZone).format(placed.date),
    };
  }
  return { key: "earlier", label: labels.earlier };
}

function groupPlacedByDay(
  placedList: readonly PlacedItem[],
  labels: ArtifactDateGroupLabels,
  locale: string | string[],
  timeZone?: string | null,
  includePastSevenDaysInWeek = false,
): ArtifactHomeDateGroup[] {
  const groups = new Map<string, ArtifactHomeDateGroup>();
  for (const placed of placedList) {
    const bucket = dayBucket(placed, labels, locale, timeZone, includePastSevenDaysInWeek);
    let group = groups.get(bucket.key);
    if (!group) {
      group = { key: bucket.key, label: bucket.label, items: [] };
      groups.set(bucket.key, group);
    }
    group.items.push(placed.item);
  }
  return [...groups.values()];
}

/**
 * Pure grouping & settled-visibility logic for the Artifacts home (#362):
 * - Applies settled status filter ("unsettled" hides settled except mentioned/newComments;
 *   "all" shows all with settled dimmed; "settled" shows only settled).
 * - Search mode returns a flat list with no "For you" or date headings.
 * - Otherwise extracts "For you" (mentioned || newComments > 0 || newerVersion) without duplication,
 *   sorts remaining items by openedAt ?? updatedAt (when byOpened) else updatedAt, and groups:
 *   - List view: always by calendar day (Today, Yesterday, weekday + short date < 7d, Earlier).
 *   - Grid view: Monday-based calendar weeks (This week, Last week, Earlier), adaptively
 *     splitting This week or Last week into calendar days when that week has >= 8 items.
 */
export function buildArtifactHomeGroups(
  items: readonly ArtifactDashboardItem[],
  options: ArtifactHomeGroupingOptions,
): ArtifactHomeDateGroupsResult {
  const settledEnabled = options.settledEnabled ?? items.some((item) => item.card.settled !== undefined);
  const status: ArtifactHomeStatusFilter = settledEnabled ? options.status : "all";
  const visible = items.filter((item) => isArtifactVisibleForStatus(item, status, settledEnabled));
  const hiddenSettledCount = settledEnabled && status === "unsettled" ? items.length - visible.length : 0;
  const dimmedSettledCount = settledEnabled && status === "all"
    ? visible.filter((item) => isArtifactDimmed(item, status, settledEnabled)).length
    : 0;

  if (options.searching) {
    return {
      settledEnabled,
      status,
      hiddenSettledCount,
      dimmedSettledCount,
      visible,
      forYou: [],
      dateGroups: [],
      searching: true,
    };
  }

  const forYou: ArtifactDashboardItem[] = [];
  const rest: ArtifactDashboardItem[] = [];
  for (const item of visible) {
    if (hasNews(item.news)) forYou.push(item);
    else rest.push(item);
  }

  const now = options.now ?? currentTimeMs();
  const locale = options.locale ?? "en";
  const todayKey = calendarDayKey(new Date(now), options.timeZone);
  const todayIdx = dayIndexFromKey(todayKey);
  const todayWeekIdx = mondayWeekIndex(todayIdx);
  const placed = placeItems(rest, options.byOpened, todayKey, todayIdx, todayWeekIdx, options.timeZone);

  if (options.view === "list") {
    return {
      settledEnabled,
      status,
      hiddenSettledCount,
      dimmedSettledCount,
      visible,
      forYou,
      dateGroups: groupPlacedByDay(placed, options.labels, locale, options.timeZone),
      searching: false,
    };
  }

  const thisWeek: PlacedItem[] = [];
  const lastWeek: PlacedItem[] = [];
  const earlier: ArtifactDashboardItem[] = [];
  for (const entry of placed) {
    if (!entry.valid || entry.weekDiff >= 2) earlier.push(entry.item);
    else if (entry.weekDiff === 0) thisWeek.push(entry);
    else lastWeek.push(entry);
  }

  const dateGroups: ArtifactHomeDateGroup[] = [];
  if (thisWeek.length >= ADAPTIVE_WEEK_SPLIT_THRESHOLD) {
    dateGroups.push(...groupPlacedByDay(thisWeek, options.labels, locale, options.timeZone));
  } else if (thisWeek.length > 0) {
    dateGroups.push({
      key: "week:this",
      label: options.labels.thisWeek,
      items: thisWeek.map((entry) => entry.item),
    });
  }

  if (lastWeek.length >= ADAPTIVE_WEEK_SPLIT_THRESHOLD) {
    dateGroups.push(...groupPlacedByDay(lastWeek, options.labels, locale, options.timeZone, true));
  } else if (lastWeek.length > 0) {
    dateGroups.push({
      key: "week:last",
      label: options.labels.lastWeek,
      items: lastWeek.map((entry) => entry.item),
    });
  }

  if (earlier.length > 0) {
    dateGroups.push({ key: "earlier", label: options.labels.earlier, items: earlier });
  }

  return {
    settledEnabled,
    status,
    hiddenSettledCount,
    dimmedSettledCount,
    visible,
    forYou,
    dateGroups,
    searching: false,
  };
}
