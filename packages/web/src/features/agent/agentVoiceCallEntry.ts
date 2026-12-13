// Agent voice calls (experimental Codex Realtime WebRTC, #oar-raft:#97): who
// sees a Call button. The flag (`codex_realtime_voice_v0`) is on, the viewer
// is a server owner/admin or the agent's creator (never a Guest), the agent is
// a non-deleted, non-stopped Codex agent on an online Computer advertising
// `codexRealtimeVoice`.
import { useCallback } from "react";
import { CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { useAuthStore } from "../../store/authStore";
import { useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { useServerStore } from "../../store/serverStore";
import { isMachineOffline, useMachineStore } from "../../store/machineStore";
import { useAgentVoiceCallStore } from "./agentVoiceCallStore";

export type CallableAgent = {
  id: string;
  name: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  deletedAt?: string | null;
  managedByAppInstallId?: string | null;
  /** "stopped": a person stopped it; no Call button. */
  status?: string | null;
  machineId?: string | null;
  /** Codex Realtime WebRTC requires a Codex runtime on a capable Computer. */
  runtime?: string | null;
  /** Used for experimental Codex Realtime voice gating (server owner/admin or agent creator). */
  creatorType?: "user" | "agent" | null;
  creatorId?: string | null;
};

/** Start a call to the agent (or bring the call on now forward); undefined where there is no Call button. */
export function useAgentVoiceCallAction(agent: CallableAgent | null | undefined): (() => void) | undefined {
  const codexRealtimeEnabled = useServerFeatureFlag(CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY).enabled;
  const serverId = useServerStore((s) => (s.current && s.current.role !== "guest" ? s.current.id : null));
  const viewerRole = useServerStore((s) => s.current?.role ?? null);
  const currentUserId = useAuthStore((s) => s.user?.id);
  const startCall = useAgentVoiceCallStore((s) => s.startCall);
  const computerOffline = useMachineStore((s) => isMachineOffline(s.machines, agent?.machineId));
  const codexRealtimeMachine = useMachineStore((s) => !!agent?.machineId && s.machines.some((m) => m.id === agent.machineId && m.codexRealtimeVoice === true));

  const baseEligible = !!serverId && !!agent && !agent.deletedAt && !agent.managedByAppInstallId
    && agent.status !== "stopped" && agent.machineId !== null && !computerOffline;
  const canInspectPrivate = viewerRole === "owner"
    || viewerRole === "admin"
    || Boolean(currentUserId && agent?.creatorType === "user" && agent?.creatorId === currentUserId);
  const codexRealtimeCallable = baseEligible
    && codexRealtimeEnabled
    && agent.runtime === "codex"
    && codexRealtimeMachine
    && canInspectPrivate;

  const id = agent?.id;
  const name = agent ? agent.displayName || agent.name : "";
  const avatarUrl = agent?.avatarUrl ?? null;
  const call = useCallback(() => {
    if (id && serverId && codexRealtimeCallable) startCall({ id, name, avatarUrl }, serverId, { transport: "codex_realtime" });
  }, [avatarUrl, codexRealtimeCallable, id, name, serverId, startCall]);
  return codexRealtimeCallable ? call : undefined;
}
