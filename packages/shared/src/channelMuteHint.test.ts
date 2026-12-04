import assert from "node:assert/strict";

import { ATTENTION_HINT_COPY_VERSION, ATTENTION_HINT_SCHEMA } from "./attentionDependencyOracle";
import {
  channelMuteAttentionHint,
  channelMuteHintThresholdIndex,
  decideChannelMuteHint,
  formatChannelMuteHintText,
  isChannelMuteHintThreshold,
  nextChannelMuteHintThreshold,
} from "./channelMuteHint";

/** Walk a silent agent's count from 1 to `upTo` the way the Server does (one delivery each), returning the counts that showed a hint. */
function shownCounts(upTo: number, mentionedAt: ReadonlySet<number> = new Set()): number[] {
  const shown: number[] = [];
  let lastShownThreshold: number | null = null;
  for (let count = 1; count <= upTo; count += 1) {
    const decision = decideChannelMuteHint({ count, lastShownThreshold, mentioned: mentionedAt.has(count) });
    if (!decision) continue;
    shown.push(count);
    lastShownThreshold = decision.threshold;
  }
  return shown;
}

test("schedule: 10, 20, 40, 80, 160, then every 160; nothing at 11, 159 or 161", () => {
  assert.deepEqual(shownCounts(800), [10, 20, 40, 80, 160, 320, 480, 640, 800]);
  for (const count of [10, 20, 40, 80, 160, 320, 480, 640, 1_600]) assert.equal(isChannelMuteHintThreshold(count), true, String(count));
  for (const count of [0, 1, 9, 11, 30, 159, 161, 240, 319, 321]) assert.equal(isChannelMuteHintThreshold(count), false, String(count));
  assert.equal(decideChannelMuteHint({ count: 11, lastShownThreshold: 10, mentioned: false }), null);
  assert.equal(decideChannelMuteHint({ count: 159, lastShownThreshold: 80, mentioned: false }), null);
  assert.equal(decideChannelMuteHint({ count: 161, lastShownThreshold: 160, mentioned: false }), null);
  assert.deepEqual(
    [10, 20, 40, 80, 160, 320, 480].map(nextChannelMuteHintThreshold),
    [20, 40, 80, 160, 320, 480, 640],
  );
  assert.deepEqual([10, 20, 40, 80, 160, 320, 480].map(channelMuteHintThresholdIndex), [0, 1, 2, 3, 4, 5, 6]);
});

test("the next reminder is M = next threshold - N", () => {
  assert.deepEqual(decideChannelMuteHint({ count: 10, lastShownThreshold: null, mentioned: false }), { count: 10, threshold: 10, thresholdIndex: 0, nextIn: 10 });
  assert.deepEqual(decideChannelMuteHint({ count: 160, lastShownThreshold: 80, mentioned: false }), { count: 160, threshold: 160, thresholdIndex: 4, nextIn: 160 });
  assert.deepEqual(decideChannelMuteHint({ count: 480, lastShownThreshold: 320, mentioned: false }), { count: 480, threshold: 480, thresholdIndex: 6, nextIn: 160 });
});

test("a delivery that @mentions the agent never carries it; the next one does, with its own count", () => {
  assert.equal(decideChannelMuteHint({ count: 10, lastShownThreshold: null, mentioned: true }), null);
  assert.deepEqual(shownCounts(45, new Set([10, 20, 21])), [11, 22, 40]);
  assert.deepEqual(decideChannelMuteHint({ count: 11, lastShownThreshold: null, mentioned: false }), { count: 11, threshold: 10, thresholdIndex: 0, nextIn: 9 });
});

test("a post starts the count again: the schedule restarts at 10", () => {
  // The Server resets by moving the post mark (count back to 0) and clearing the shown threshold.
  assert.deepEqual(shownCounts(25), [10, 20]);
  assert.equal(decideChannelMuteHint({ count: 10, lastShownThreshold: null, mentioned: false })?.threshold, 10);
});

test("the line, word for word, and the attention hint an older Computer accepts", () => {
  const text = formatChannelMuteHintText("#general", 10, 10);
  assert.equal(
    text,
    "You haven't posted in #general for the last 10 top-level messages here. Decide by your own responsibilities whether anything here is yours; if not, you can mute it: raft channel mute --target \"#general\" (@mentions of you and threads you follow still reach you). If you keep it, the next reminder comes after 10 more.",
  );
  const hint = channelMuteAttentionHint("#general", decideChannelMuteHint({ count: 20, lastShownThreshold: 10, mentioned: false })!, 123);
  assert.equal(hint.schema, ATTENTION_HINT_SCHEMA);
  assert.equal(hint.trigger, "M2");
  assert.equal(hint.copy_version, ATTENTION_HINT_COPY_VERSION);
  assert.equal(hint.scope, "#general");
  assert.equal(hint.suggested_command, "raft channel mute --target \"#general\"");
  assert.ok(hint.copy.includes(hint.suggested_command), "the sentence holds the command, so no `Run:` is added");
  assert.deepEqual(hint.channel_mute, { count: 20, threshold: 20, threshold_index: 1, next_in: 20 });
  assert.equal(hint.thresholds.K, 20);
  assert.ok(hint.thresholds.window_ms > 0);
});
