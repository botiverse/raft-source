import { useEffect, useState } from "react";
import type { IntlShape } from "react-intl";
import { refusalSentenceOf } from "./apiErrorResponse";

// The server never pushes a flip at the freeze time, so clients compare the
// deadline against their own clock; the server still rejects writes with its
// own clock, so skew only moves the banner by the skew.
/** Channel metadata of the free plan's external channel freeze (channelStore's Channel). */
export type ExternalFreezeFields = {
  /**
   * The freeze of this server's side, on its external channels (any type):
   * read-only from this time, a notice before it; null otherwise.
   */
  externalFreezeAt?: string | null;
};

type JointLimitFields = ExternalFreezeFields & {
  type?: string;
};

function deadlineMs(value: string | null | undefined): number {
  return value ? Date.parse(value) : Number.NaN;
}

/** This server is frozen out of the channel: it is over the free plan's external channel limit and the time has passed. */
export function isExternalFreezeActive(channel: JointLimitFields | null | undefined, nowMs: number = Date.now()): boolean {
  const deadline = deadlineMs(channel?.externalFreezeAt);
  return Number.isFinite(deadline) && nowMs >= deadline;
}

/** The freeze time while it is still ahead (the notice before it); null otherwise. */
export function externalFreezeUpcomingAt(channel: JointLimitFields | null | undefined, nowMs: number = Date.now()): string | null {
  if (!channel?.externalFreezeAt || !Number.isFinite(deadlineMs(channel.externalFreezeAt))) return null;
  return isExternalFreezeActive(channel, nowMs) ? null : channel.externalFreezeAt;
}

/**
 * Re-render once when the freeze time passes, so an open channel switches
 * from the notice to read-only without waiting for new metadata.
 */
export function useRerenderAtJointDeadline(deadline: string | null | undefined): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!deadline) return;
    const delay = Date.parse(deadline) - Date.now();
    if (!Number.isFinite(delay) || delay < 0) return;
    // setTimeout caps at ~24.8 days; the external freeze's launch grace is
    // 14, so one timer suffices.
    const timer = setTimeout(() => setTick((tick) => tick + 1), delay + 50);
    return () => clearTimeout(timer);
  }, [deadline]);
}

/**
 * Message for a failed joint invite accept: the server's sentence (the
 * accept route's codes, its limits and the name collision only picked
 * wording, #wg-ax:#13 P3), else the generic line (a 5xx, no answer).
 */
export function jointInviteAcceptErrorMessage(
  err: unknown,
  formatMessage: IntlShape["formatMessage"],
): string {
  return refusalSentenceOf(err) ?? formatMessage({ id: "channel.joint.acceptFailed" });
}

/**
 * Converting a channel to a joint channel refused (joint_party_limit,
 * joint_channel_plan_limit_reached, ...): the server's sentence, else the
 * generic line. Those codes only picked wording (#wg-ax:#13 P3).
 */
export function jointConvertErrorText(err: unknown, formatMessage: IntlShape["formatMessage"]): string {
  return refusalSentenceOf(err) ?? formatMessage({ id: "channel.edit.failedConvertJoint" });
}

/**
 * Disconnecting this server's copy of a joint channel refused (guests_present:
 * why, and the next step): the server's sentence, else the generic line,
 * never a code or a 5xx's text. `serverName`: the server letting go.
 */
export function jointDisconnectErrorText(err: unknown, serverName: string, formatMessage: IntlShape["formatMessage"]): string {
  return refusalSentenceOf(err) ?? formatMessage({ id: "channel.edit.disconnectServerFailed" }, { server: serverName });
}

/** The same from Settings' orphaned joint channels, with that list's own line. */
export function orphanedJointDisconnectErrorText(err: unknown, formatMessage: IntlShape["formatMessage"]): string {
  return refusalSentenceOf(err) ?? formatMessage({ id: "settings.orphanedJointChannels.failedDisconnect" });
}
