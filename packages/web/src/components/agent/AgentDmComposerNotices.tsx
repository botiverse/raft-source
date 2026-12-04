import type { Agent } from "../../store/agentStore";
import { AgentRuntimeRetiredNotice } from "./AgentRuntimeRetiredNotice";
import HostedCindyFailedBanner from "./HostedCindyFailedBanner";

/**
 * The notices about the agent itself above its DM's composer: a hosted Cindy
 * that could not start, and a retired runtime (what is sent here waits unread
 * until its runtime is switched). Each renders nothing when it does not apply.
 */
export function AgentDmComposerNotices({ agent }: { agent: Agent }) {
  return (
    <>
      <HostedCindyFailedBanner agent={agent} />
      <AgentRuntimeRetiredNotice agentId={agent.id} />
    </>
  );
}
