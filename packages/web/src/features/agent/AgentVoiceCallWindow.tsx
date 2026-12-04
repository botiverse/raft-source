// Raft voice calls (#wg-runtime-form:#22): the call window's host, mounted
// once at the app root (App.tsx), so the call and its window stay while the
// person moves around the app. Nothing while there is no call.
import { lazy, Suspense } from "react";
import { loadedModule } from "../../boot/sharedModule";
import { loadAgentVoiceCallCard } from "./agentVoiceCallCardChunk";
import { useAgentVoiceCallStore } from "./agentVoiceCallStore";

const LazyAgentVoiceCallCard = lazy(loadAgentVoiceCallCard);

export function AgentVoiceCallWindow() {
  const call = useAgentVoiceCallStore((s) => s.call);
  if (!call) return null;
  const Card = loadedModule(loadAgentVoiceCallCard)?.default ?? LazyAgentVoiceCallCard;
  return (
    <Suspense fallback={null}>
      <Card call={call} />
    </Suspense>
  );
}
