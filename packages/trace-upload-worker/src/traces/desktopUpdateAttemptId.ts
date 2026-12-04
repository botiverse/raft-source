// Receipt-side check for the one raw id Desktop update telemetry carries:
// `attempt_id` on `desktop.update.install` / `.applied` / `.swap` (RFC 040
// Q8 exception; contract packages/shared/src/tracing/desktopUpdateTrace.ts).
// The desktop shape-checks it before sending; this checks again so an old,
// patched or hostile client cannot pass any other value through under this
// name. A value of the wrong shape is dropped; the event is kept.
import { sanitizeDesktopUpdateAttemptId } from "@botiverse/raft-shared/src/tracing/desktopUpdateTrace";
import type { LocalEventRecord } from "./otlp";

const CHECKED_EVENTS = new Set(["desktop.update.install", "desktop.update.applied", "desktop.update.swap"]);

/** The record with an ill-shaped `attempt_id` removed; any `attempt_id` on another desktop.update.* family is removed too. */
export function sanitizeDesktopUpdateAttemptIdAttr(record: LocalEventRecord): LocalEventRecord {
  if (!record.attrs || !("attempt_id" in record.attrs)) return record;
  if (CHECKED_EVENTS.has(record.name) && sanitizeDesktopUpdateAttemptId(record.attrs.attempt_id) !== null) return record;
  if (!record.name.startsWith("desktop.update.")) return record;
  const kept = { ...record.attrs };
  delete kept.attempt_id;
  return { ...record, attrs: kept };
}
