import type { RuntimeFormV2OptionSourceReason, runtimeFormV2SourceStatus } from "@botiverse/raft-runtime-form";
import { getRuntimeDisplayName } from "@botiverse/raft-shared";
import { Spinner } from "@botiverse/raft-ui";
import { lazy, Suspense, useCallback, useContext } from "react";
import { useIntl } from "react-intl";
import { FieldAction } from "./RuntimeConfigFields";
import { withInlineActionTail } from "./inlineActionTail";
// Loaded only when an upgrade is evaluated against the server/Computer: it
// reaches the API client and the auth store, which this line (also rendered in
// plain node tests) must not load.
const RuntimeFormV2OutdatedUpgrade = lazy(() => import("./RuntimeFormV2OutdatedUpgrade").then((m) => ({ default: m.RuntimeFormV2OutdatedUpgrade })));
import { RuntimeUpgradeTargetContext } from "../../features/computer/runtimeUpgradeTarget";
import { joinLocalizedSentences } from "../../features/computer/runtimeModelUpgradeHint";
import type { RuntimeModelUpgradeHint } from "../../features/computer/runtimeModelUpgradeHint";

/** `option_source.status` reasons → copy; an unknown reason gets the generic line. */
const RUNTIME_FORM_V2_SOURCE_REASON_MESSAGE = {
  probe_timeout: "agent.runtimeFormV2.sourceStatus.probeTimeout",
  probe_failed: "agent.runtimeFormV2.sourceStatus.probeFailed",
  missing_config: "agent.runtimeFormV2.sourceStatus.missingConfig",
  no_models: "agent.runtimeFormV2.sourceStatus.noModels",
  unsupported: "agent.runtimeFormV2.sourceStatus.unsupported",
  machine_offline: "agent.runtimeFormV2.sourceStatus.machineOffline",
  not_signed_in: "agent.runtimeFormV2.sourceStatus.notSignedIn",
  runtime_outdated: "agent.runtimeFormV2.sourceStatus.runtimeOutdated",
} as const satisfies Record<RuntimeFormV2OptionSourceReason, string>;

const RUNTIME_OUTDATED_HINT: RuntimeModelUpgradeHint = { kind: "runtime_outdated", tone: "danger" };

type RuntimeFormV2SourceStatusInfo = NonNullable<ReturnType<typeof runtimeFormV2SourceStatus>>;

/**
 * Single left-aligned message line under a source-bound field (e.g. Model):
 *  - non-live source status (`option_source.status`), with inline Retry / spinner;
 *  - runtime CLI upgrade hints (`runtime_outdated` in danger tone, or live-list
 *    `unavailable_models` / OAR `suggested_version` in muted tone) with inline
 *    Upgrade / spinner / outcome / Retry (or owner guidance when the viewer
 *    cannot upgrade).
 */
export function RuntimeFormV2SourceStatusLine({
  status,
  upgradeHint = null,
  runtimeId,
  sourceId,
  testId,
  onRetrySource,
  retrying,
}: {
  status: RuntimeFormV2SourceStatusInfo | null;
  upgradeHint?: RuntimeModelUpgradeHint | null;
  runtimeId?: string;
  sourceId: string;
  testId: string;
  onRetrySource?: (sourceId: string, options?: { force?: boolean }) => void;
  retrying: boolean;
}) {
  const { formatMessage } = useIntl();
  const upgradeTarget = useContext(RuntimeUpgradeTargetContext);
  // When the previous probe timed out at the server wait budget (`stale` or
  // `probe_timeout`), the Computer kept running it: retrying without `?refresh=1`
  // picks up the finished result or joins the in-flight probe instead of
  // discarding it and looping (#proj-runtime:#157).
  const handleRetry = useCallback(
    () => onRetrySource?.(sourceId, { force: !(status?.stale || status?.reason === "probe_timeout") }),
    [onRetrySource, sourceId, status?.reason, status?.stale],
  );

  const effectiveHint: RuntimeModelUpgradeHint | null =
    upgradeHint ?? (status?.reason === "runtime_outdated" && !status.stale ? RUNTIME_OUTDATED_HINT : null);
  const effectiveRuntimeId = runtimeId ?? upgradeTarget?.runtimeId ?? "";
  const runtimeName = effectiveRuntimeId ? getRuntimeDisplayName(effectiveRuntimeId) : "";

  const retryAction = status?.retryable && onRetrySource ? (
    retrying ? (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap" role="status" data-testid={`${testId}-retrying`}>
        <Spinner size="xs" aria-hidden="true" />
        <span>{formatMessage({ id: "agent.runtimeFormV2.retrying" })}</span>
      </span>
    ) : (
      <FieldAction
        tone="link"
        type="button"
        onClick={handleRetry}
        data-testid={`${testId}-retry`}
      >
        {formatMessage({ id: "agent.runtimeFormV2.retry" })}
      </FieldAction>
    )
  ) : null;

  const fallbackLine = (() => {
    if (status) {
      const reasonId = status.reason && status.reason in RUNTIME_FORM_V2_SOURCE_REASON_MESSAGE
        ? RUNTIME_FORM_V2_SOURCE_REASON_MESSAGE[status.reason as keyof typeof RUNTIME_FORM_V2_SOURCE_REASON_MESSAGE]
        : "agent.runtimeFormV2.sourceStatus.unknown";
      return (
        <p>
          {withInlineActionTail(
            status.stale ? formatMessage({ id: "agent.runtimeFormV2.sourceStatus.stale" }) : (
              status.status === "fallback"
                ? joinLocalizedSentences(
                    formatMessage({ id: reasonId }),
                    formatMessage({ id: "agent.runtimeFormV2.sourceStatus.fallback" }),
                  )
                : formatMessage({ id: reasonId })
            ),
            retryAction,
          )}
        </p>
      );
    }
    if (effectiveHint?.kind === "unavailable_models") {
      const sentence = formatMessage(
        { id: "agent.runtimeFormV2.upgradeHint.unavailableModels" },
        { count: effectiveHint.count, runtime: runtimeName },
      );
      const guidance = formatMessage({ id: "agent.runtimeFormV2.upgradeHint.updateOnComputer" });
      return <p>{joinLocalizedSentences(sentence, guidance)}</p>;
    }
    if (effectiveHint?.kind === "suggested_version") {
      const sentence = formatMessage(
        { id: "agent.runtimeFormV2.upgradeHint.olderVersion" },
        { runtime: runtimeName },
      );
      const guidance = formatMessage({ id: "agent.runtimeFormV2.upgradeHint.updateOnComputer" });
      return <p>{joinLocalizedSentences(sentence, guidance)}</p>;
    }
    return null;
  })();

  if (!fallbackLine) return null;

  const isDanger = effectiveHint?.tone === "danger";
  const toneClass = isDanger ? "text-danger-strong" : "text-foreground-muted";

  return (
    <div
      className={`mt-1.5 text-caption ${toneClass}`}
      data-testid={`${testId}-status`}
      data-source-status={status?.status}
      data-source-state={status?.stale ? "stale" : undefined}
      data-upgrade-hint={effectiveHint?.kind}
    >
      {effectiveHint && upgradeTarget ? (
        <Suspense fallback={fallbackLine}>
          <RuntimeFormV2OutdatedUpgrade
            target={upgradeTarget}
            hint={effectiveHint}
            sourceId={sourceId}
            hasFallback={status?.status === "fallback"}
            onRetrySource={onRetrySource}
            retrying={retrying}
          >
            {fallbackLine}
          </RuntimeFormV2OutdatedUpgrade>
        </Suspense>
      ) : fallbackLine}
    </div>
  );
}
