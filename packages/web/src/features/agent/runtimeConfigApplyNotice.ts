import { toast } from "@botiverse/raft-ui";
import type { IntlShape } from "react-intl";
import type { AgentConfigApply } from "../../store/agentStore";

/**
 * Reconciler step 11c + #proj-runtime:#80 + #proj-runtime:#101: what a saved
 * runtime config change tells the person (converged to 3 user-facing tiers):
 * - `applied` / `restarted` (active agent): running agent applied/restarted
 *   immediately — single-line confirmation toast with no subtitle or manual
 *   restart button.
 * - `when_idle`: older Computer without `agent:config-interrupt-v1` while busy
 *   — saved title + subtitle saying it applies after the current message and
 *   inviting a Raft Computer update for instant switching.
 * - `saved` (or inactive agent): stopped agent or temporarily offline machine
 *   whose config applies on next start/reconnect — single-line saved toast.
 */
export function announceRuntimeConfigApply({ configApply, agentActive, agentName, newSession = false, formatMessage }: {
  configApply: AgentConfigApply | undefined;
  agentActive: boolean;
  agentName: string;
  newSession?: boolean;
  formatMessage: IntlShape["formatMessage"];
}): void {
  if (configApply === "applied" || configApply === "restarted") {
    const title = formatMessage(
      { id: agentActive ? "agent.detail.runtimeConfigAppliedTitle" : "agent.detail.runtimeConfigSavedTitle" },
      { name: agentName },
    );
    toast.success(title);
    return;
  }
  if (configApply === "saved") {
    const title = formatMessage({ id: "agent.detail.runtimeConfigSavedTitle" }, { name: agentName });
    toast.success(title);
    return;
  }
  if (configApply !== "when_idle") return;
  const title = formatMessage({ id: "agent.detail.runtimeConfigSavedTitle" }, { name: agentName });
  const description = formatMessage({
    id: newSession ? "agent.detail.runtimeConfigNewSessionWhenIdle" : "agent.detail.runtimeConfigAppliesWhenIdle",
  });
  toast.success(title, { description });
}
