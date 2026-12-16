import { MESSAGE_GEN_UI_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { prefetchAfterFirstScreen } from "../../../boot/appChunkLoading";
import { readServerFeatureFlag, subscribeServerFeatureFlags } from "../../../store/serverFeatureFlags";
import { useServerStore } from "../../../store/serverStore";
import { loadMessageUiBody } from "./messageUiBodyChunk";

let watching = false;
let asked = false;

function prefetchWhenOn(): void {
  if (asked) return;
  if (!readServerFeatureFlag(useServerStore.getState().current?.id ?? null, MESSAGE_GEN_UI_FEATURE_FLAG_KEY)) return;
  asked = true;
  prefetchAfterFirstScreen(loadMessageUiBody);
}

/**
 * The view's chunk, fetched in the background once the first screen is done,
 * for a reader whose Server has `message_gen_ui_v0` on: the first message
 * with a view is then usually drawn with its view, not as its text with the
 * view put in under it a moment later (which pushes the timeline down). With
 * the flag off, or not answered, nobody downloads the chunk. Asked once: the
 * module stays in for every Server the reader opens after.
 */
export function watchMessageUiPrefetch(): void {
  if (watching) return;
  watching = true;
  subscribeServerFeatureFlags(prefetchWhenOn);
  useServerStore.subscribe(prefetchWhenOn);
  prefetchWhenOn();
}

/** Test seam. */
export function __resetMessageUiPrefetchForTest(): void {
  asked = false;
}
