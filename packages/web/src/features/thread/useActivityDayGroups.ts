import { useMemo } from "react";
import { useIntl } from "react-intl";
import { useCurrentDay } from "../../hooks/useCurrentDay";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import type { ActivitySortDirection, InboxItem } from "../../store/inboxStore";
import { groupInboxRowsByDay, groupRowsByDay } from "./activityDayGroups";
import type { ActivityDayGroup, DayGroup, DayGroupOptions } from "./activityDayGroups";

/** The listed rows by day, with headings that flip when the person's day ends. */
export function useActivityDayGroups(items: readonly InboxItem[], sortDirection: ActivitySortDirection): ActivityDayGroup[] {
  const options = useDayGroupOptions();
  return useMemo(() => groupInboxRowsByDay(items, { ...options, sortDirection }), [items, options, sortDirection]);
}

/** Rows already in the order they show (newest first), by day, with the same headings. */
export function useDayGroups<T>(rows: readonly T[], timeOf: (row: T) => string): DayGroup<T>[] {
  const options = useDayGroupOptions();
  return useMemo(() => groupRowsByDay(rows, timeOf, options), [options, rows, timeOf]);
}

function useDayGroupOptions(): DayGroupOptions {
  const { formatMessage } = useIntl();
  const { options } = useTimeFormatter();
  const timeZone = options.timeZone ?? undefined;
  const today = useCurrentDay(timeZone);
  const { locale } = options;
  return useMemo(() => ({
    today,
    timeZone,
    locale,
    todayLabel: formatMessage({ id: "message.dateDivider.today" }),
    yesterdayLabel: formatMessage({ id: "message.dateDivider.yesterday" }),
  }), [formatMessage, locale, timeZone, today]);
}
