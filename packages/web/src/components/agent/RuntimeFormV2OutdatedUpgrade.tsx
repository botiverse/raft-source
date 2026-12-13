import { getRuntimeDisplayName, runtimeAuthRuntimeFor } from "@botiverse/raft-shared";
import { Spinner } from "@botiverse/raft-ui";
import { useCallback } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { FieldAction } from "./RuntimeConfigFields";
import { withInlineActionTail } from "./inlineActionTail";
import { runtimeUpgradeCopy } from "../../features/computer/runtimeUpgradeOutcomeCopy";
import type { RuntimeUpgradeState } from "../../features/computer/runtimeUpgradeOutcomeCopy";
import {
  isRuntimeUpgradeSuccess,
  joinLocalizedSentences,
  runtimeModelUpgradeFailureCopy,
} from "../../features/computer/runtimeModelUpgradeHint";
import type { RuntimeModelUpgradeHint } from "../../features/computer/runtimeModelUpgradeHint";
import { useOfferedRuntimeUpgrade } from "../../features/computer/useRuntimeUpgrade";
import type { RuntimeUpgradeTarget } from "../../features/computer/runtimeUpgradeTarget";
import { runtimeAuthClient } from "../../utils/runtimeAuthClient";
import { useRuntimeAuthView } from "../machine/useRuntimeAuthView";

/**
 * Inline upgrade row for the model field's status line across all three
 * priority tiers:
 *  1. `runtime_outdated` (danger tone)
 *  2. `unavailable_models` (muted tone, Layer 1)
 *  3. `suggested_version` (muted tone, Layer 2)
 *
 * When Upgrade is offered to this viewer on this Computer, the message ends
 * with an inline `Upgrade` action that runs in place (`Upgrading…`), refreshes
 * the model list automatically on success, and reports specific failure reasons
 * inline with `Retry` where retrying can help. When the viewer cannot manage
 * this Computer, the action is replaced with owner guidance.
 */
export function RuntimeFormV2OutdatedUpgrade({
  target,
  hint,
  sourceId,
  hasFallback,
  onRetrySource,
  retrying,
  children,
}: {
  target: RuntimeUpgradeTarget;
  hint: RuntimeModelUpgradeHint;
  sourceId: string;
  hasFallback: boolean;
  onRetrySource?: (sourceId: string, options?: { force?: boolean }) => void;
  retrying: boolean;
  children: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const client = target.client ?? runtimeAuthClient;
  const runtime = runtimeAuthRuntimeFor(target.runtimeId);
  const canReadAuth = runtime !== null && target.canManage !== false;
  const { view } = useRuntimeAuthView(client, target.serverId, target.machineId, canReadAuth);
  const handleUpgradeSettled = useCallback((settled: RuntimeUpgradeState) => {
    if (isRuntimeUpgradeSuccess(settled)) onRetrySource?.(sourceId);
  }, [onRetrySource, sourceId]);
  const upgrade = useOfferedRuntimeUpgrade(client, target.serverId, target.machineId, runtime, view, handleUpgradeSettled);

  const runtimeName = getRuntimeDisplayName(target.runtimeId);
  const baseSentence = (() => {
    switch (hint.kind) {
      case "runtime_outdated":
        return formatMessage(
          {
            id: hasFallback
              ? "agent.runtimeFormV2.sourceStatus.runtimeOutdatedNamedFallback"
              : "agent.runtimeFormV2.sourceStatus.runtimeOutdatedNamed",
          },
          { runtime: runtimeName },
        );
      case "unavailable_models":
        return formatMessage(
          { id: "agent.runtimeFormV2.upgradeHint.unavailableModels" },
          { count: hint.count, runtime: runtimeName },
        );
      case "suggested_version":
        return formatMessage(
          { id: "agent.runtimeFormV2.upgradeHint.olderVersion" },
          { runtime: runtimeName },
        );
    }
  })();

  const viewerCannotUpgrade = target.canManage === false || (view !== null && !view.canAct);
  if (viewerCannotUpgrade) {
    const ownerGuidance = formatMessage({ id: "agent.runtimeFormV2.upgradeHint.ownerCanUpgrade" });
    return (
      <p data-testid="runtime-upgrade-no-permission">
        {joinLocalizedSentences(baseSentence, ownerGuidance)}
      </p>
    );
  }

  if (!upgrade) return children;

  if (upgrade.state.kind === "running") {
    return (
      <p className="inline-flex items-center gap-1.5" role="status" data-testid="runtime-upgrade-running">
        <Spinner size="xs" aria-hidden="true" />
        <span>{formatMessage({ id: "machine.runtimeUpgrade.running" })}</span>
      </p>
    );
  }

  if (isRuntimeUpgradeSuccess(upgrade.state)) {
    if (retrying) {
      return (
        <p className="inline-flex items-center gap-1.5" role="status" data-testid="runtime-upgrade-refreshing">
          <Spinner size="xs" aria-hidden="true" />
          <span>{formatMessage({ id: "agent.runtimeFormV2.refreshingList" })}</span>
        </p>
      );
    }
    const successCopy = runtimeUpgradeCopy(upgrade.state);
    if (successCopy) {
      return (
        <p role="status" data-testid="runtime-upgrade-outcome">
          {formatMessage({ id: successCopy.id }, { runtime: runtimeName, ...successCopy.values })}
        </p>
      );
    }
  }

  const failure = runtimeModelUpgradeFailureCopy(upgrade.state);
  if (failure) {
    const failureText = formatMessage({ id: failure.id }, { runtime: runtimeName });
    const retryAction = failure.retryable && upgrade.offered ? (
      <FieldAction
        tone="link"
        type="button"
        onClick={upgrade.onUpgrade}
        data-testid="runtime-upgrade-action"
      >
        {formatMessage({ id: "agent.runtimeFormV2.retry" })}
      </FieldAction>
    ) : null;
    return (
      <p role="status" data-testid="runtime-upgrade-outcome">
        {withInlineActionTail(failureText, retryAction)}
      </p>
    );
  }

  return (
    <p>
      {withInlineActionTail(
        baseSentence,
        <FieldAction
          tone="link"
          type="button"
          onClick={upgrade.onUpgrade}
          data-testid="runtime-upgrade-action"
        >
          {formatMessage({ id: "machine.runtimeUpgrade.action" })}
        </FieldAction>,
      )}
    </p>
  );
}
