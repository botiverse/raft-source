/**
 * Add from a mention in a private channel (#triage:#626), behind
 * `private_mention_add_v0` (shared featureFlags.ts).
 *
 * With the flag on, a person who holds `addChannelMembers` in a private
 * channel has their @mentions resolved among the server's people and agents
 * (their hidden human directory still applies to people outside the channel),
 * and an outsider gets a never-notified mention row with a sender-only "Add"
 * (no Notify: they cannot read the channel). Everyone else resolves among
 * members only. An add made from a mention posts the membership notice.
 *
 * The flag is read through the per-process flag cache, so a send with the
 * flag off adds no query; an evaluation failure reads as off.
 */
import { PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { cachedServerFlagAnswers } from "./featureFlagReadCache";
import { evaluateFeatureFlag } from "./featureFlagService";

export async function privateMentionAddEnabled(serverId: string | null | undefined): Promise<boolean> {
  if (!serverId) return false;
  try {
    const [enabled] = await cachedServerFlagAnswers([serverId], PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY, async () => [
      (await evaluateFeatureFlag({ key: PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY, serverId })).enabled === true,
    ]);
    return enabled === true;
  } catch (err) {
    console.error("[PrivateMentionAdd] flag evaluation failed; reading it as off", serializeErrorForLog(err));
    return false;
  }
}
