// Channel mute hint (#wg-ax:#51, flag `channel_mute_hint_v0`). An agent that
// receives a channel's traffic and never acts there is told, on the delivery
// of a top-level message, a fact it cannot see (how many top-level messages
// arrived since its last post there) and the exact command that mutes the
// channel. Raft never mutes by itself: the agent decides.
//
// The Server decides (services/channelMuteHint.ts) and sends the hint as the
// existing `attention_hint` (AttentionHint, trigger "M2"), with these facts in
// its additive `channel_mute` field and the sentence in `copy`, so a Computer
// that already prints attention hints in its inbox notices prints this one
// too, and one that knows it also writes it under the message itself.

import {
  ATTENTION_HINT_COPY_VERSION,
  ATTENTION_HINT_DEFAULT_WINDOW_MS,
  ATTENTION_HINT_SCHEMA,
  type AttentionHint,
} from "./attentionDependencyOracle";

/** The fixed start of the schedule; after the last one, every CHANNEL_MUTE_HINT_REPEAT_EVERY. */
export const CHANNEL_MUTE_HINT_FIRST_THRESHOLDS = [10, 20, 40, 80, 160] as const;
export const CHANNEL_MUTE_HINT_REPEAT_EVERY = 160;

const LAST_FIXED = CHANNEL_MUTE_HINT_FIRST_THRESHOLDS[CHANNEL_MUTE_HINT_FIRST_THRESHOLDS.length - 1]!;

/** Whether `count` is on the schedule: 10, 20, 40, 80, 160, 320, 480, 640, ... */
export function isChannelMuteHintThreshold(count: number): boolean {
  if (!Number.isInteger(count) || count <= 0) return false;
  if (count <= LAST_FIXED) return (CHANNEL_MUTE_HINT_FIRST_THRESHOLDS as readonly number[]).includes(count);
  return count % CHANNEL_MUTE_HINT_REPEAT_EVERY === 0;
}

/** The largest threshold at or below `count`, or null below the first. */
export function channelMuteHintThresholdAtOrBelow(count: number): number | null {
  if (!Number.isFinite(count) || count < CHANNEL_MUTE_HINT_FIRST_THRESHOLDS[0]) return null;
  if (count >= LAST_FIXED) return Math.floor(count / CHANNEL_MUTE_HINT_REPEAT_EVERY) * CHANNEL_MUTE_HINT_REPEAT_EVERY;
  let found: number | null = null;
  for (const threshold of CHANNEL_MUTE_HINT_FIRST_THRESHOLDS) if (threshold <= count) found = threshold;
  return found;
}

/** The threshold after `threshold` (which must be on the schedule). */
export function nextChannelMuteHintThreshold(threshold: number): number {
  const index = (CHANNEL_MUTE_HINT_FIRST_THRESHOLDS as readonly number[]).indexOf(threshold);
  if (index >= 0 && index < CHANNEL_MUTE_HINT_FIRST_THRESHOLDS.length - 1) return CHANNEL_MUTE_HINT_FIRST_THRESHOLDS[index + 1]!;
  return threshold + CHANNEL_MUTE_HINT_REPEAT_EVERY;
}

/** 0 for 10, 1 for 20, ... 4 for 160, 5 for 320, 6 for 480, ... (for telemetry). */
export function channelMuteHintThresholdIndex(threshold: number): number {
  const index = (CHANNEL_MUTE_HINT_FIRST_THRESHOLDS as readonly number[]).indexOf(threshold);
  if (index >= 0) return index;
  return CHANNEL_MUTE_HINT_FIRST_THRESHOLDS.length - 1 + Math.floor((threshold - LAST_FIXED) / CHANNEL_MUTE_HINT_REPEAT_EVERY);
}

export type ChannelMuteHintDecision = {
  /** Top-level messages since the agent's last post, this one included. */
  count: number;
  /** The threshold this hint stands for (the largest one at or below `count`). */
  threshold: number;
  thresholdIndex: number;
  /** Messages until the next reminder: next threshold - count. */
  nextIn: number;
};

/**
 * Whether this top-level delivery carries the hint.
 *
 * `count`: top-level messages since the agent's last post in the channel,
 * this one included. `lastShownThreshold`: the threshold last shown since that
 * post (null: none). `mentioned`: the delivery @mentions the agent personally;
 * such a delivery is clearly relevant, so the hint waits for the next eligible
 * one (the threshold stays unshown, so the next delivery past it shows it).
 */
export function decideChannelMuteHint(input: {
  count: number;
  lastShownThreshold: number | null;
  mentioned: boolean;
}): ChannelMuteHintDecision | null {
  if (input.mentioned) return null;
  const threshold = channelMuteHintThresholdAtOrBelow(input.count);
  if (threshold === null) return null;
  if (input.lastShownThreshold !== null && threshold <= input.lastShownThreshold) return null;
  return {
    count: input.count,
    threshold,
    thresholdIndex: channelMuteHintThresholdIndex(threshold),
    nextIn: nextChannelMuteHintThreshold(threshold) - input.count,
  };
}

/** The command, with the channel ref the agent would type (`#name`). */
export function channelMuteHintCommand(channelRef: string): string {
  return `raft channel mute --target ${JSON.stringify(channelRef)}`;
}

/** The one line the agent reads (#wg-ax:#51 wording, exact). */
export function formatChannelMuteHintText(channelRef: string, count: number, nextIn: number): string {
  return `You haven't posted in ${channelRef} for the last ${count} top-level messages here. `
    + "Decide by your own responsibilities whether anything here is yours; if not, you can mute it: "
    + `${channelMuteHintCommand(channelRef)} (@mentions of you and threads you follow still reach you). `
    + `If you keep it, the next reminder comes after ${nextIn} more.`;
}

/**
 * The hint as it rides the delivery: an `attention_hint` an older Computer
 * already accepts (schema, trigger "M2" and copy version unchanged; K is the
 * threshold; the window is not used by this hint and keeps the default only
 * because older Computers require one), plus the additive `channel_mute`.
 */
export function channelMuteAttentionHint(channelRef: string, decision: ChannelMuteHintDecision, nowMs: number): AttentionHint {
  return {
    schema: ATTENTION_HINT_SCHEMA,
    trigger: "M2",
    scope: channelRef,
    suggested_command: channelMuteHintCommand(channelRef),
    copy: formatChannelMuteHintText(channelRef, decision.count, decision.nextIn),
    copy_version: ATTENTION_HINT_COPY_VERSION,
    epoch_ms: nowMs,
    thresholds: { K: decision.threshold, window_ms: ATTENTION_HINT_DEFAULT_WINDOW_MS },
    channel_mute: {
      count: decision.count,
      threshold: decision.threshold,
      threshold_index: decision.thresholdIndex,
      next_in: decision.nextIn,
    },
  };
}
