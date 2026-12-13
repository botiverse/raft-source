import { useCallback, useRef, useState } from "react";
import type { ImBridgeChannelLinkResponse, ImBridgeLink, ImBridgeProviderId } from "@botiverse/raft-shared";
import { isImBridgeConnectionRefusal, isImBridgeLinkChanged } from "./imBridgesApi";
import type { ImBridgesClient } from "./imBridgesApi";

export type ImBridgeLinkChange = "enable" | "retry" | "pause" | "resume" | "disconnect";

/** What the page says after a change that didn't go as asked. */
export type ImBridgeLinkChangeNotice =
  /** Someone else changed this link meanwhile: the page shows it as it is now and redoes nothing (v3 4.5). */
  | { kind: "changed" }
  /**
   * The read after a change failed, so what is shown may be old: the page says so with Try again, and holds every
   * action until a read succeeds (`changed`: the change was refused as someone else's; peng 18656 #3, Kirby).
   */
  | { kind: "unread"; changed: boolean }
  /** The provider's connection must be fixed first (v3 §1.6 group 2). */
  | { kind: "connection"; provider: ImBridgeProviderId }
  | { kind: "failed" };

/** What an Enable or Try again answered for a link still waiting: its binding, at that epoch, and why. */
export type ImBridgeWaitingAnswer = { bindingId: string; bindingEpoch: number; reason: string };

/**
 * The reason a row shows for a pending link: the one its last Enable answered while that binding and epoch are still
 * pending (the PUT's answer is more specific than the stored reason; peng 18656 #1, 18663 #5), else the stored one.
 */
export function imBridgePendingReason(link: ImBridgeLink, answer: ImBridgeWaitingAnswer | undefined): string | null {
  if (link.status === "pending" && answer && answer.bindingId === link.bindingId && answer.bindingEpoch === link.bindingEpoch) {
    return answer.reason;
  }
  return link.reason;
}

/** A link as its row reads it: a pending link carries its last Enable's reason (`imBridgePendingReason`). */
export function withImBridgeWaitingAnswer(link: ImBridgeLink, answer: ImBridgeWaitingAnswer | undefined): ImBridgeLink {
  const reason = imBridgePendingReason(link, answer);
  return reason === link.reason ? link : { ...link, reason };
}

/**
 * A row's changes through the channel endpoints. Enable and Try again send the same PUT again (idempotent; a waiting
 * link retries its first enable). Disconnect, Pause and Resume always name the link the person saw, by binding id and
 * epoch (Tenny). Every answer is followed by a fresh read (`onSettled`, true when it succeeded): the page shows the
 * stored state, never the change's own guess. A 409 `im_bridge_link_changed` is read again and said once; it is never
 * retried by itself. Each row is busy on its own while its change is out.
 */
export function useImBridgeLinkChanges(client: ImBridgesClient, onSettled: () => Promise<boolean>) {
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState<ImBridgeLinkChangeNotice | null>(null);
  const [waiting, setWaiting] = useState<ReadonlyMap<string, ImBridgeWaitingAnswer>>(() => new Map());
  const latest = useRef(0);

  /** Keeps what an Enable answered for a link still waiting (here, or in the channel's dialog), for its row. */
  const remember = useCallback((channelId: string, answer: ImBridgeChannelLinkResponse) => {
    const answered = answer.link;
    if (answer.outcome !== "waiting" || !answer.waitingReason || answer.waitingReason === "link_changed" || !answered) return;
    const entry = { bindingId: answered.bindingId, bindingEpoch: answered.bindingEpoch, reason: answer.waitingReason };
    setWaiting((shown) => new Map(shown).set(channelId, entry));
  }, []);

  const run = useCallback(async (change: ImBridgeLinkChange, link: ImBridgeLink): Promise<ImBridgeChannelLinkResponse | null> => {
    const channelId = link.raftChannelId;
    latest.current += 1;
    const mine = latest.current;
    setBusy((shown) => new Set(shown).add(channelId));
    setNotice(null);
    let said: ImBridgeLinkChangeNotice | null = null;
    let answer: ImBridgeChannelLinkResponse | null = null;
    try {
      const seen = { bindingId: link.bindingId, bindingEpoch: link.bindingEpoch };
      switch (change) {
        case "enable":
        case "retry": {
          answer = await client.link(channelId, { provider: link.provider, conversationId: link.remoteConversation.id });
          // Unless the link it answers for is syncing (Kirby ec102725: `link.status` wins), a changed link is said as one.
          if (answer.waitingReason === "link_changed" && answer.link?.status !== "syncing") said = { kind: "changed" };
          remember(channelId, answer);
          break;
        }
        case "pause":
          answer = await client.pause(channelId, seen);
          break;
        case "resume":
          answer = await client.resume(channelId, seen);
          break;
        case "disconnect":
          answer = await client.unlink(channelId, seen);
          break;
      }
    } catch (cause) {
      if (isImBridgeLinkChanged(cause)) said = { kind: "changed" };
      else if (isImBridgeConnectionRefusal(cause)) said = { kind: "connection", provider: link.provider };
      else said = { kind: "failed" };
    }
    const read = await onSettled();
    setBusy((shown) => {
      const next = new Set(shown);
      next.delete(channelId);
      return next;
    });
    if (!read) said = { kind: "unread", changed: said?.kind === "changed" };
    // Only the latest change speaks; an earlier one that ends later says nothing over it.
    if (latest.current === mine) setNotice(said);
    return answer;
  }, [client, onSettled, remember]);

  const dismiss = useCallback(() => setNotice(null), []);
  return { run, busy, notice, dismiss, waiting, remember };
}
