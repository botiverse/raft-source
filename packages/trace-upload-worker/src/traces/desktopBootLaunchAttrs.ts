// Receipt-side check for Raft Desktop's ephemeral per-launch grouping keys
// (`launch_id`, `window_seq`) on boot-phase telemetry (`slock.web.boot_timing`
// events and `web.http.client` spans; #proj-desktop:#50/#52).
//
// Privacy conditions (Tenny, #proj-desktop:0c7daba2):
// - Memory-only random v4 UUID (`launch_id`) + 0-based page sequence (`window_seq`).
// - Allowed ONLY on boot-phase telemetry (`slock.web.boot_timing` and
//   `web.http.client`; `slock.agent_activity.*` uses its own daemon `launch_id`
//   checked by `webAgentActivityJoinKeys.ts`), plus `launch_id` alone (no
//   `window_seq`) on `desktop.update.applied`, the new version's once-per-update
//   startup record, so its `click_to_relaunch_ms` joins that launch's
//   boot_timing (#proj-desktop:#28).
//
// Shape-checked again at ingest so an old, patched, or hostile client cannot
// smuggle arbitrary strings under these keys or attach them to unrelated web
// events/spans. Both fields must be valid together or both are dropped.
import type { LocalEventRecord, LocalTraceRecord } from "./otlp";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_WINDOW_SEQ = 1_000_000;

const AGENT_ACTIVITY_EVENT_PREFIX = "slock.agent_activity.";
const BOOT_EVENT_NAME = "slock.web.boot_timing";
const BOOT_SPAN_NAME = "web.http.client";
/** Carries `launch_id` only: the launch the update started (desktopUpdateTrace.ts). */
const UPDATE_APPLIED_EVENT_NAME = "desktop.update.applied";

function isValidDesktopLaunchId(value: unknown): boolean {
  return typeof value === "string" && UUID_V4_RE.test(value);
}

function isValidWindowSeq(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_WINDOW_SEQ;
}

function sanitizeAttrs<T extends { name: string; attrs?: Record<string, unknown> }>(
  record: T,
  allowedName: string,
  keepOtherLaunchId: boolean,
): T {
  const attrs = record.attrs;
  if (!attrs) return record;
  const hasLaunchId = "launch_id" in attrs;
  const hasWindowSeq = "window_seq" in attrs;
  if (!hasLaunchId && !hasWindowSeq) return record;

  if (record.name === allowedName) {
    if (hasLaunchId && hasWindowSeq && isValidDesktopLaunchId(attrs.launch_id) && isValidWindowSeq(attrs.window_seq)) {
      return record;
    }
    const kept = { ...attrs };
    delete kept.launch_id;
    delete kept.window_seq;
    return { ...record, attrs: kept };
  }

  const dropLaunchId = hasLaunchId && !keepOtherLaunchId;
  const dropWindowSeq = hasWindowSeq;
  if (!dropLaunchId && !dropWindowSeq) return record;
  const kept = { ...attrs };
  if (dropLaunchId) delete kept.launch_id;
  if (dropWindowSeq) delete kept.window_seq;
  return { ...record, attrs: kept };
}

/** Validate `launch_id` / `window_seq` on `slock.web.boot_timing` (and `launch_id` on `desktop.update.applied`) and strip them from unrelated web events. */
export function sanitizeDesktopBootLaunchEventAttrs(record: LocalEventRecord): LocalEventRecord {
  const keepOtherLaunchId = record.name.startsWith(AGENT_ACTIVITY_EVENT_PREFIX)
    || (record.name === UPDATE_APPLIED_EVENT_NAME && isValidDesktopLaunchId(record.attrs?.launch_id));
  return sanitizeAttrs(record, BOOT_EVENT_NAME, keepOtherLaunchId);
}

/** Validate `launch_id` / `window_seq` on `web.http.client` and strip them from unrelated web spans. */
export function sanitizeDesktopBootLaunchSpanAttrs<T extends LocalTraceRecord>(record: T): T {
  return sanitizeAttrs(record, BOOT_SPAN_NAME, false);
}
