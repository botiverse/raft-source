import { useCallback, useState } from "react";
import type { FormEvent } from "react";
import { TextLink } from "@botiverse/raft-ui";
import { deferredDialog } from "../../boot/deferredUi";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { runtimeAuthClient } from "../../utils/runtimeAuthClient";
import { useAgentRuntimeSignInView } from "../machine/useAgentRuntimeSignInView";

const RuntimeSignInDialog = deferredDialog(() =>
  import("../../features/computer/RuntimeSignInDialog").then((mod) => ({ default: mod.RuntimeSignInDialog })),
);

function stopSubmit(event: FormEvent) {
  event.stopPropagation();
}

export function FailedTurnSignInButton({
  agentId,
  machineId,
  runtimeId,
  label,
  className,
  onAfterAction,
}: {
  agentId: string;
  machineId: string | null;
  runtimeId: string | null;
  label: string;
  className: string;
  onAfterAction?: () => void;
}) {
  const nav = useAppNavigate();
  const { serverId, authRuntime, offered } = useAgentRuntimeSignInView(
    machineId,
    runtimeId ?? "",
    Boolean(machineId && runtimeId),
    runtimeAuthClient,
  );
  const [signingIn, setSigningIn] = useState(false);

  const handleClick = useCallback(() => {
    if (offered && authRuntime && serverId && machineId && runtimeId) {
      setSigningIn(true);
    } else {
      onAfterAction?.();
      nav.toAgentRuntimeSettings(agentId);
    }
  }, [agentId, authRuntime, machineId, nav, offered, onAfterAction, runtimeId, serverId]);

  const handleClose = useCallback(() => {
    setSigningIn(false);
    onAfterAction?.();
  }, [onAfterAction]);

  return (
    <>
      <TextLink
        type="button"
        variant="strong"
        data-testid={`failed-turn-action-sign-in-${agentId}`}
        onClick={handleClick}
        className={className}
      >
        {label}
      </TextLink>
      {signingIn && authRuntime && serverId && machineId && runtimeId ? (
        <div className="contents" onSubmit={stopSubmit}>
          <RuntimeSignInDialog
            serverId={serverId}
            machineId={machineId}
            runtimeId={runtimeId}
            runtime={authRuntime}
            client={runtimeAuthClient}
            onClose={handleClose}
          />
        </div>
      ) : null}
    </>
  );
}
