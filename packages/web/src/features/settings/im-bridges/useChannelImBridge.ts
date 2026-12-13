import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ImBridgeChannelStateResponse } from "@botiverse/raft-shared";
import type { ImBridgesClient } from "./imBridgesApi";

export type ChannelImBridgeState =
  | { kind: "loading" }
  | { kind: "ready"; channel: ImBridgeChannelStateResponse }
  | { kind: "failed" };

/**
 * One channel's IM bridge (`GET /api/channels/:id/im-bridge`): read when channel settings or its dialog opens and after
 * every change, never on a frequent path (it asks the IMs). Only the newest read's answer is shown. A failed refresh
 * keeps the last good one but is never taken for a fresh one: `reload` answers false and `stale` stays on until a read
 * succeeds, so the surface says so and holds its actions (peng 18663 #3). `enabled` false reads nothing (the flag is off, or the channel can't have one).
 * The caller keys its surface by the channel, so another channel's state is never shown for this one.
 * `readKey` names what the answer depends on beyond the channel (channel settings: the IMs on for the server). When it
 * or `enabled` changes, the shown answer is dropped (back to loading, so no action of the old read stays clickable)
 * and the channel is read again; an older read still in flight is never shown (peng #87).
 */
export function useChannelImBridge(client: ImBridgesClient, channelId: string | null, enabled = true, readKey = "") {
  // What is asked now. A new object whenever the channel, the gate or the IMs on change, even back to an earlier set
  // (Slack only → Slack and Feishu → Slack only is a new ask): an answer is shown only for the ask it was read for.
  const ask = useMemo(() => ({ client, channelId, enabled, readKey }), [client, channelId, enabled, readKey]);
  const askRef = useRef(ask);
  const [shown, setShown] = useState<{ for: typeof ask; state: ChannelImBridgeState; stale: boolean }>(() => ({ for: ask, state: LOADING, stale: false }));
  const started = useRef(0);

  /**
   * Reads now for what is asked now (never for what was asked when the caller was made: an action's late callback
   * reads for the current ask and its answer shows; peng #87). The channel as read, or null when the read failed or
   * was overtaken by a newer one.
   */
  const readNow = useCallback(async (): Promise<ImBridgeChannelStateResponse | null> => {
    const asked = askRef.current;
    if (!asked.channelId || !asked.enabled) {
      // Nothing to read: forget the last answer, so turning back on shows nothing of it until a new read answers.
      setShown((current) => (current.for === asked ? current : { for: asked, state: LOADING, stale: false }));
      return null;
    }
    started.current += 1;
    const mine = started.current;
    try {
      const channel = await asked.client.channelState(asked.channelId);
      if (started.current !== mine) return null;
      setShown({ for: asked, state: { kind: "ready", channel }, stale: false });
      return channel;
    } catch {
      if (started.current === mine) {
        setShown((current) => ({
          for: asked,
          state: current.for === asked && current.state.kind === "ready" ? current.state : { kind: "failed" },
          stale: true,
        }));
      }
      return null;
    }
  }, []);
  const read = useCallback(async (): Promise<boolean> => {
    const asked = askRef.current;
    const channel = await readNow();
    return !asked.channelId || !asked.enabled || channel !== null;
  }, [readNow]);

  useEffect(() => {
    // A new ask: a read still in flight for an earlier one is never shown.
    askRef.current = ask;
    started.current += 1;
    void read();
  }, [ask, read]);

  // Until a read for what is asked now answers, nothing of an older answer (and none of its actions) is shown.
  const current = shown.for === ask;
  return { state: current ? shown.state : LOADING, stale: current && shown.stale, reload: read, readNow };
}

const LOADING: ChannelImBridgeState = { kind: "loading" };
