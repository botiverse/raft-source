import { useEffect, useRef } from "react";
import { isMemberScopedMentionChannel } from "../../components/message/mentionCandidates";
import { reportMentionList } from "../../utils/mentionListTrace";

type MentionScope = Parameters<typeof isMemberScopedMentionChannel>[0];

type Opening = {
  channelId: string;
  startedAt: number;
  membersLoaded: boolean;
  ended: boolean;
};

function now(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Reports one slock.composer.mention_list per @ picker opening (Hands
 * f157b679): `show` turning on starts it, the list first becoming `visible`
 * ends it as `shown`, `show` turning off before that ends it as
 * `closed_empty`. An opening still running when the composer switches
 * channel or unmounts is dropped without an event: the person left rather
 * than closed the picker, and the candidates would already be another
 * channel's.
 */
export function useMentionListTrace({
  channelId,
  show,
  visible,
  candidateCount,
  mentionScope,
  membersLoaded,
}: {
  channelId: string;
  show: boolean;
  visible: boolean;
  candidateCount: number;
  mentionScope: MentionScope;
  membersLoaded: boolean;
}): void {
  const openingRef = useRef<Opening | null>(null);

  // The picker's show/visible are what the event measures; no handler sees
  // the list appear (it waits on the roster and the ranker), so the effect
  // is the observation point.
  // oxlint-disable react-doctor/no-event-handler
  useEffect(() => {
    const previous = openingRef.current;
    if (previous && previous.channelId !== channelId) previous.ended = true;
    if (show && !previous) openingRef.current = { channelId, startedAt: now(), membersLoaded, ended: false };
    const opening = openingRef.current;
    if (!show) openingRef.current = null;
    if (!opening || opening.ended || (show && !visible)) return;
    opening.ended = true;
    reportMentionList({
      outcome: show ? "shown" : "closed_empty",
      waitMs: now() - opening.startedAt,
      candidateCount,
      memberScoped: isMemberScopedMentionChannel(mentionScope),
      membersLoaded: opening.membersLoaded,
    });
  }, [channelId, show, visible, candidateCount, mentionScope, membersLoaded]);
  // oxlint-enable react-doctor/no-event-handler
}
