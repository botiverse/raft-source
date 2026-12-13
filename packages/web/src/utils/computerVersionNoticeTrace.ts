/**
 * slock.computer.version_notice — whether the reinstall notice at the top of a
 * Computer's page (ComputerVersionNotice, tier `reinstall`: the server refused
 * this Computer at connect within COMPUTER_VERSION_REFUSED_RECENTLY_MS for
 * being below the version floor, or for reporting no version) is ever seen,
 * and whether anyone takes its way out (#proj-raft-computer:#148, since
 * slock#16881). The server id is the batch's resource attribute
 * `slock.server_id`, set by the trace-upload worker on every web event.
 *
 * Fields:
 *   step              shown | action
 *   machine_id        the Computer's id, raw, only when it is a UUID;
 *                     otherwise left out (Q8 exception, see attrsOf)
 *   computer_version  the version it was refused with, when known and shaped
 *                     like a version; left out otherwise
 *   reason            computer_version_unsupported | computer_version_unknown
 *   can_manage        whether this person gets the commands (someone who
 *                     cannot manage it is only asked to get an admin)
 *   action            action only: copy_command (an install / setup line
 *                     copied) | install_guide (the install guide opened)
 *
 * `shown` goes once per page load per Computer, however often the page
 * renders or is reopened, with the values of that first render (`can_manage`
 * can still be false there while the person's role loads). The notice shows
 * wherever a Computer's detail does: its page, the profile panel, Search.
 */
import type { ComputerVersionGateReason } from "@botiverse/raft-shared";
import { emitWebEvent } from "./webAuthTrace";

const VERSION_NOTICE = "slock.computer.version_notice" as const;

export type ComputerVersionNoticeAction = "copy_command" | "install_guide";

export interface ComputerVersionNoticeContext {
  machineId: string;
  computerVersion: string | null;
  reason: ComputerVersionGateReason;
  canManage: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_RE = /^v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,40})?$/;

type Emitter = typeof emitWebEvent;
let emitter: Emitter = emitWebEvent;
const shownThisPageLoad = new Set<string>();

/** Test seam. */
export function __setComputerVersionNoticeEmitterForTest(next: Emitter | null): void {
  emitter = next ?? emitWebEvent;
}

/** Test seam: forget which Computers' notices were reported shown. */
export function __resetComputerVersionNoticeShownForTest(): void {
  shownThisPageLoad.clear();
}

function attrsOf(context: ComputerVersionNoticeContext): Record<string, unknown> {
  return {
    // Q8 exception (RFC 040 §4; Tenny, privacy owner, #proj-raft-computer:#148
    // afd685ec): `machine_id` may go raw on slock.computer.version_notice only,
    // and only UUID-shaped. Never add the Computer's name, hostname, path or
    // owner (or any other id) to this event without a new ruling.
    ...(UUID_RE.test(context.machineId) ? { machine_id: context.machineId.toLowerCase() } : {}),
    ...(context.computerVersion && VERSION_RE.test(context.computerVersion) ? { computer_version: context.computerVersion } : {}),
    reason: context.reason,
    can_manage: context.canManage,
  };
}

function emit(attrs: Record<string, unknown>): void {
  try {
    emitter(VERSION_NOTICE, attrs);
  } catch {
    // Reporting must never affect the notice.
  }
}

/** The notice is on screen. Once per page load per Computer. */
export function reportComputerVersionNoticeShown(context: ComputerVersionNoticeContext): void {
  if (shownThisPageLoad.has(context.machineId)) return;
  shownThisPageLoad.add(context.machineId);
  emit({ step: "shown", ...attrsOf(context) });
}

/** The person took one of the notice's ways out. Every time. */
export function reportComputerVersionNoticeAction(context: ComputerVersionNoticeContext, action: ComputerVersionNoticeAction): void {
  emit({ step: "action", action, ...attrsOf(context) });
}
