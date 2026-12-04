import type { ReactNode } from "react";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { useIntl } from "react-intl";
import { SLACK_BRIDGE_PREFLIGHT_CHECK_IDS } from "@botiverse/raft-shared";
import { Badge, Button } from "@botiverse/raft-ui";
import type { MessageId } from "../../i18n/messages";
import Banner from "../ui/Banner";
import type { SlackBridgePreflightCheckId, SlackBridgeSetupSnapshot } from "./slackBridgeProvisioning";

// The Slack bridge wizard's preflight results and the re-authorize notice,
// moved here unchanged from SlackBridgeSetupWizard.tsx (#587 site 12 split).

/** Raft Design System status chips: ok is lime, a problem is orange, neutral or unknown is stone. */
export type StatusBadgeVariant = "success" | "warning" | "muted";

const PREFLIGHT_LABEL_ID: Record<SlackBridgePreflightCheckId, MessageId> = {
  oauth: "settings.slackBridge.preflight.oauth",
  endpoint: "settings.slackBridge.preflight.endpoint",
  scope: "settings.slackBridge.preflight.scope",
  audience: "settings.slackBridge.preflight.audience",
};

const PREFLIGHT_STATE_ID: Record<"passed" | "failed" | "unverified", MessageId> = {
  passed: "settings.slackBridge.check.passed",
  failed: "settings.slackBridge.check.failed",
  unverified: "settings.slackBridge.check.unverified",
};

const PREFLIGHT_STATE_BADGE_VARIANT: Record<"passed" | "failed" | "unverified", StatusBadgeVariant> = {
  passed: "success",
  failed: "warning",
  unverified: "muted",
};

/**
 * A connection authorized before Raft recorded who authorized it cannot prove
 * that its private channels are visible to that person, so their pairs stop
 * verifying (Channel audience fails) and retrying cannot help. Say so where the
 * failure shows, with the one action that fixes it.
 */
export function AuthorizerMissingNotice({ canReauthorize, busy, onReauthorize }: {
  canReauthorize: boolean;
  busy: boolean;
  onReauthorize: () => void;
}) {
  const { formatMessage } = useIntl();
  return (
    <Banner
      intent="warning"
      density="sm"
      withIcon
      title={formatMessage({ id: "settings.slackBridge.authorizerMissingTitle" })}
      actions={canReauthorize ? (
        <Button size="md" variant="default" disabled={busy} onClick={onReauthorize} data-testid="slack-bridge-authorizer-missing-reauthorize">
          {formatMessage({ id: "settings.slackBridge.reauthorize" })}
        </Button>
      ) : undefined}
      data-testid="slack-bridge-authorizer-missing"
    >
      {formatMessage({ id: canReauthorize
        ? "settings.slackBridge.authorizerMissingDescription"
        : "settings.slackBridge.authorizerMissingReadOnly" })}
    </Banner>
  );
}

export function PreflightResults({
  preflight,
  passed,
  failureMessageId = "settings.slackBridge.preflightNotPassed",
  failureAction,
}: {
  preflight: NonNullable<SlackBridgeSetupSnapshot["preflight"]>;
  passed: boolean;
  failureMessageId?: MessageId;
  /** Check again for a bridge already in use (#587 site 12). */
  failureAction?: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const checks = new Map(preflight.checks.map((check) => [check.id, check.state]));
  return (
    <div className="mt-3 stack-y-3">
      {passed ? (
        <Banner intent="success" density="sm" role="status" icon={<CheckCircle2 size={16} />}>
          {formatMessage({ id: "settings.slackBridge.preflightPassed" })}
        </Banner>
      ) : (
        <Banner intent="warning" density="sm" icon={<AlertTriangle size={16} />} actions={failureAction}>
          {formatMessage({ id: failureMessageId })}
        </Banner>
      )}
      <ul className="grid gap-2 sm:grid-cols-2">
        {SLACK_BRIDGE_PREFLIGHT_CHECK_IDS.map((checkId) => {
          const state = checks.get(checkId) ?? "unverified";
          return (
            <li key={checkId} className="flex min-h-11 items-center justify-between gap-3 rounded-control border border-line-hairline px-3 py-2">
              <span className="min-w-0 text-callout font-semibold text-foreground">{formatMessage({ id: PREFLIGHT_LABEL_ID[checkId] })}</span>
              <Badge appearance="soft" variant={PREFLIGHT_STATE_BADGE_VARIANT[state]}>
                {formatMessage({ id: PREFLIGHT_STATE_ID[state] })}
              </Badge>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
