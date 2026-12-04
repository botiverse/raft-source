import { Suspense } from "react";
import { lazyDeferred } from "../boot/deferredUi";
import { useMyAssistant } from "./assistantClient";
import { useOtterShown } from "./assistantOtterState";

const LazyAssistantOtterAnchor = lazyDeferred(() => import("./AssistantOtter").then((mod) => ({ default: mod.AssistantOtterAnchor })));
const LazyAssistantPageOtter = lazyDeferred(() => import("./AssistantOtter").then((mod) => ({ default: mod.AssistantPageOtter })));

export function DeferredAssistantOtterAnchor(props: {
  hostId: string;
  channelId: string | null;
  threadParentMessageId?: string | null;
  threadParentText?: string | null;
  scale?: 1 | 0.8;
  fallback?: boolean;
}) {
  const mine = useMyAssistant();
  const assistant = mine.status === "ready" ? mine.assistant : null;
  const dmChannelId = assistant?.dmChannelId ?? null;
  const shown = useOtterShown();
  if (!shown || assistant === null || dmChannelId === null || props.channelId === dmChannelId) return null;
  return (
    <Suspense fallback={null}>
      <LazyAssistantOtterAnchor {...props} />
    </Suspense>
  );
}

export function DeferredAssistantPageOtter() {
  const mine = useMyAssistant();
  const assistant = mine.status === "ready" ? mine.assistant : null;
  const dmChannelId = assistant?.dmChannelId ?? null;
  const shown = useOtterShown();
  if (!shown || assistant === null || dmChannelId === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyAssistantPageOtter />
    </Suspense>
  );
}
