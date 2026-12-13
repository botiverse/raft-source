import { TextLink } from "@botiverse/raft-ui";
import type { ReactNode } from "react";
import { useOpenAgentComputer } from "./useOpenAgentComputer";

/**
 * An agent's written-out status while its Computer is offline (#triage:#206)
 * or needs an update ("Computer update required"): the words open that
 * Computer, where the steps are (raft-design identity-and-presence, An agent
 * on an offline computer). Mounted only in those states, so surfaces rendered
 * outside a router otherwise never reach for navigation.
 * A link to more, not the muted kind: beside the grey status words it must
 * read as something to press (raft-design status.md, "Text links only in a
 * sentence"; Kirby, #triage:#710). raft-ui's TextLink has muted (its default)
 * and strong; strong is the one that stands apart from the grey.
 */
export function AgentComputerOfflineStatusLink({ agentId, className, testId, children }: {
  agentId: string;
  className?: string;
  testId?: string;
  children: ReactNode;
}) {
  const { open } = useOpenAgentComputer(agentId);
  if (!open) return <span className={className}>{children}</span>;
  return (
    <TextLink variant="strong" type="button" onClick={open} className={className} data-testid={testId}>
      {children}
    </TextLink>
  );
}
