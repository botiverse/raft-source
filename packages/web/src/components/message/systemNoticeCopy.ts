// The text of a generic system notice (shared systemNotice.ts) in a reader's
// language; SystemNoticeText draws it in a system row.

import { formatSystemNoticeDuration, renderSystemNoticeLine } from "@botiverse/raft-shared";
import type { ActionCardSpecEntityRef, SystemNoticeMetadata, SystemNoticeSegment } from "@botiverse/raft-shared";
import { formatShortDateTime } from "../../utils/timeFormatting";
import type { TimeFormatOptions } from "../../utils/timeFormatting";

/**
 * The notice's text in `locale`, one line per line: references named by
 * `nameOf` (default: the name the server saw), durations in the reader's
 * language, times in their time zone and clock.
 */
export function systemNoticeText(
  notice: SystemNoticeMetadata,
  locale: string,
  timeOptions: TimeFormatOptions,
  nameOf: (ref: ActionCardSpecEntityRef) => string = (ref) => ref.fallback,
): string {
  const segmentText = (segment: SystemNoticeSegment) => {
    if ("text" in segment) return segment.text;
    if ("ref" in segment) return nameOf(segment.ref);
    return segment.value.type === "duration"
      ? formatSystemNoticeDuration(segment.value.ms, locale)
      : formatShortDateTime(segment.value.epochMs, timeOptions);
  };
  return notice.lines.map((line) => renderSystemNoticeLine(line, locale).map(segmentText).join("")).join("\n");
}
