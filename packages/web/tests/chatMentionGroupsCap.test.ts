import assert from "node:assert/strict";
import { COMPOSER_SUGGESTION_MAX_RESULTS } from "@botiverse/raft-shared/src/composerSuggestionSearch";
import { chatMentionGroups } from "../src/components/message/chatMentionGroups";
import { buildMentionCandidateGroups } from "../src/components/message/mentionCandidates";
import type { MentionCandidate } from "../src/components/message/mentionCandidates";

test("chatMentionGroups caps rendered blank-query rows at COMPOSER_SUGGESTION_MAX_RESULTS while prioritizing in-channel members and keeping auxiliary icons stable", () => {
  const candidates: MentionCandidate[] = [
    ...Array.from({ length: 120 }, (_, i): MentionCandidate => ({
      id: `outsider-${i}`,
      name: `outsider-${i}`,
      displayName: `Outsider ${i}`,
      type: "agent",
      avatarUrl: null,
    })),
    ...Array.from({ length: 12 }, (_, i): MentionCandidate => ({
      id: `member-${i}`,
      name: `member-${i}`,
      displayName: `Member ${i}`,
      type: "user",
      avatarUrl: null,
    })),
    {
      id: "slack-1",
      name: "slack-peer",
      displayName: "Slack Peer",
      type: "external",
      avatarUrl: null,
    },
  ];
  const memberIds = new Set(Array.from({ length: 12 }, (_, i) => `member-${i}`));
  const formatMessage = (({ id }: { id: string }) => id) as never;

  const groupedFirst = chatMentionGroups(
    buildMentionCandidateGroups({ candidates, query: "", channelMemberIds: memberIds }),
    formatMessage,
  );
  const groupedSecond = chatMentionGroups(
    buildMentionCandidateGroups({ candidates, query: "", channelMemberIds: memberIds }),
    formatMessage,
  );

  const totalItems = groupedFirst.reduce((sum, g) => sum + g.items.length, 0);
  assert.equal(totalItems, COMPOSER_SUGGESTION_MAX_RESULTS);
  // All 12 channel members + 1 Slack external lead, followed by 17 outsiders (12 + 1 + 17 = 30).
  assert.equal(groupedFirst[0]?.items.length, 13);
  assert.equal(groupedFirst[1]?.items.length, 17);
  // Auxiliary icon elements are module-constant references so memoized rows don't bust on icon identity.
  assert.equal(groupedFirst[0]?.items[12]?.auxiliary, groupedSecond[0]?.items[12]?.auxiliary);
  assert.equal(groupedFirst[1]?.items[0]?.auxiliary, groupedSecond[1]?.items[0]?.auxiliary);
});
