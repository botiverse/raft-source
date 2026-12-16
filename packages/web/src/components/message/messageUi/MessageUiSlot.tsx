import { lazy, Suspense } from "react";
import { MESSAGE_GEN_UI_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { loadedModule } from "../../../boot/sharedModule";
import { useAuthStore } from "../../../store/authStore";
import { readServerFeatureFlag, useServerFeatureFlag } from "../../../store/serverFeatureFlags";
import { useServerStore } from "../../../store/serverStore";
import { loadMessageUiBody } from "./messageUiBodyChunk";
import { MessageUiFrame } from "./MessageUiFrame";
import { MessageUiNotice } from "./MessageUiNotice";
import { watchMessageUiPrefetch } from "./messageUiPrefetch";
import { readMessageUi } from "./messageUiRead";

const LazyMessageUiBody = lazy(loadMessageUiBody);

// With the flag on, the view's chunk is fetched after the first screen, so it
// is usually in before a message with a view is drawn (messageUiPrefetch.ts).
watchMessageUiPrefetch();

/**
 * What goes under the text of a message that carries a generated view
 * (docs/contracts/message-gen-ui.md). MessageItem mounts it for such a
 * message only, after the message's text, which is drawn as any message's.
 *
 * `message_gen_ui_v0` is read for the reader's Server and is the kill switch.
 * Off, or not answered yet: nothing here, so the message is its text exactly
 * as before, the metadata isn't read and the view's chunk isn't asked for.
 * On, while the view's chunk is still coming: Raft's frame with its line and
 * an empty box, so the view arrives inside a frame already on screen and
 * only the box grows.
 * A view on screen goes away when the flag turns off: the flag's live value
 * is read beside the hook, which alone would keep a mounted consumer on
 * across a re-read (serverFeatureFlags.ts, "never tears down UI in use").
 */
export function MessageUiSlot({ messageId, actionMetadata, agentName }: { messageId: string; actionMetadata: unknown; agentName: string }) {
  const serverId = useServerStore((state) => state.current?.id ?? null);
  const viewerId = useAuthStore((state) => state.user?.id ?? null);
  const enabled = useServerFeatureFlag(MESSAGE_GEN_UI_FEATURE_FLAG_KEY).enabled && readServerFeatureFlag(serverId, MESSAGE_GEN_UI_FEATURE_FLAG_KEY);
  const messageUi = enabled ? readMessageUi(actionMetadata) : null;
  if (!messageUi) return null;
  if (messageUi.kind === "unsupported") return <MessageUiNotice kind="unsupported" />;
  const Body = loadedModule(loadMessageUiBody)?.default ?? LazyMessageUiBody;
  return (
    <Suspense
      fallback={
        <MessageUiFrame agentName={agentName} source={messageUi.metadata.source}>
          <div className="h-24" aria-busy="true" data-message-ui-loading="" />
        </MessageUiFrame>
      }
    >
      <Body messageId={messageId} metadata={messageUi.metadata} agentName={agentName} viewerId={viewerId} />
    </Suspense>
  );
}
