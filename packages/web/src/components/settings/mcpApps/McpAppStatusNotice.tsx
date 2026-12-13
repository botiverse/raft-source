import { Button, Text, helperText } from "@botiverse/raft-ui";
import { useCallback } from "react";
import type { RefObject } from "react";
import { useIntl } from "react-intl";
import { currentTimeMs } from "@botiverse/raft-shared";
import Banner from "../../ui/Banner";
import { MCP_APP_REASON_COPY, MCP_APP_REASON_STEP_LABEL } from "../../../features/apps/mcpAppStatusReason";
import type { McpAppReasonStep } from "../../../features/apps/mcpAppStatusReason";
import type { MessageId } from "../../../i18n/messages";
import { formatRelativeTime } from "../../../utils/relativeTime";
import { mcpAppHealthReason } from "./mcpAppApi";
import type { McpAppView } from "./mcpAppApi";
import { useRecheckFocusHandoff } from "./useRecheckFocusHandoff";

const CHECKED_AT_FORMAT = { dateStyle: "medium", timeStyle: "short" } as const;

/** A server clock a little ahead of this one's reads as just now, never "in 1 minute". */
function notInFuture(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) || ms <= currentTimeMs() ? iso : new Date(currentTimeMs()).toISOString();
}

/**
 * What the notice says under a reason about the App's account, for this viewer: who can fix it and that agents
 * can't use it until then (R38), and the viewer's own step, if any.
 */
function accountReasonOf(view: McpAppView, canManage: boolean): { body: MessageId; step: McpAppReasonStep | null } | null {
  const reason = mcpAppHealthReason(view);
  if (reason === null || !MCP_APP_REASON_COPY[reason].needsAccount) return null;
  if (canManage) {
    if (reason === "needs_api_key") return { body: "settings.mcpApp.notice.managerKey", step: "addKey" };
    return reason === "sign_in_expired"
      ? { body: "settings.mcpApp.notice.managerSignInAgain", step: "signInAgain" }
      : { body: "settings.mcpApp.notice.managerSignIn", step: "signIn" };
  }
  // A member sees only their own accounts: one whose sign-in ran out is theirs to sign in again.
  if (reason === "sign_in_expired" && view.connections.some((connection) => connection.ownerKind === "personal" && connection.status === "expired")) {
    return { body: "settings.mcpApp.notice.memberOwnExpired", step: "signInAgain" };
  }
  if (reason === "needs_api_key") return { body: "settings.mcpApp.server.reasonMemberApiKey", step: null };
  return {
    body: view.server.authKind === "oauth" && view.membersCanConnect === true
      ? "settings.mcpApp.server.reasonMemberOwnAccount"
      : "settings.mcpApp.server.reasonMemberSignIn",
    step: null,
  };
}

/**
 * Why an MCP App can't be used now, at the top of its details (#wg-apps-ux:#58 mcp-10; the design's F1 `app-linear`,
 * R38): the status in a word, who can fix it and that agents can't use it until then, and the viewer's step at its
 * end. An account to sign in or a key to add: the step starts it with Accounts' own flow (Connect account, the
 * account's Sign in again, the key; McpAccountSteps), else brings Accounts into view (#proj-workspace:#507); once it
 * worked and the notice goes, focus goes to Accounts' heading. A server that
 * doesn't answer: Check again (App managers), with the server's own error and when it was tried under it. Nothing
 * when the App can be used, is turned off, or isn't checked yet.
 */
export function McpAppStatusNotice({
  view,
  canManage,
  onAccountStep,
  onRefresh,
  refreshing,
  statusAfterRecheckRef,
  accountsAfterStepRef,
}: {
  view: McpAppView;
  canManage: boolean;
  /** Starts the viewer's step in the App's Accounts (McpAppDetail), in the click. */
  onAccountStep: (step: McpAppReasonStep) => void;
  onRefresh: () => void;
  refreshing: boolean;
  /** Check again passed and the notice went away: focus goes to the Tools' status line, which reads the new status. */
  statusAfterRecheckRef: RefObject<HTMLElement | null>;
  /** The step worked and the notice went away under focus: focus goes to Accounts' heading, where the account now is. */
  accountsAfterStepRef: RefObject<HTMLElement | null>;
}) {
  const { formatMessage, formatDate, locale } = useIntl();
  const reason = mcpAppHealthReason(view);
  const unreachable = reason === "unreachable";
  const showsRecheck = canManage && unreachable;
  const { noteRecheckFocused, noteRecheckBlurred } = useRecheckFocusHandoff<HTMLDivElement>(showsRecheck, statusAfterRecheckRef);
  const account = accountReasonOf(view, canManage);
  const step = account?.step ?? null;
  const { noteRecheckFocused: noteStepFocused, noteRecheckBlurred: noteStepBlurred } = useRecheckFocusHandoff<HTMLElement>(step !== null, accountsAfterStepRef);
  const handleStep = useCallback(() => {
    if (step) onAccountStep(step);
  }, [onAccountStep, step]);
  const { health } = view.server;

  if (account && reason) {
    return (
      <div data-testid="mcp-app-status-notice" data-reason={reason}>
        <Banner
          intent={reason === "sign_in_expired" ? "warning" : "info"}
          density="sm"
          live={false}
          title={formatMessage({ id: MCP_APP_REASON_COPY[reason].status })}
          data-testid="mcp-app-sign-in-first"
          data-reason={reason}
          actions={account.step ? (
            <Button
              type="button"
              variant="outline"
              size="md"
              onClick={handleStep}
              onFocus={noteStepFocused}
              onBlur={noteStepBlurred}
              data-testid="mcp-app-status-notice-step"
            >
              {formatMessage({ id: MCP_APP_REASON_STEP_LABEL[account.step] })}
            </Button>
          ) : undefined}
        >
          {helperText(formatMessage({ id: account.body }, { app: view.profile.name }), { why: "recovery", about: "mcp app" })}
        </Banner>
      </div>
    );
  }
  if (!unreachable) return null;
  const checkedAt = health.checkedAt ? (
    <time dateTime={health.checkedAt} title={formatDate(health.checkedAt, CHECKED_AT_FORMAT)} data-testid="mcp-app-health-checked-at">
      {formatMessage({ id: "settings.mcpApp.server.checkedAt" }, { when: formatRelativeTime(notInFuture(health.checkedAt), locale) ?? "" })}
      <span className="sr-only"> {formatDate(health.checkedAt, CHECKED_AT_FORMAT)}</span>
    </time>
  ) : null;
  return (
    <div data-testid="mcp-app-status-notice" data-reason={reason}>
      <Banner
        intent="warning"
        density="sm"
        live={false}
        title={formatMessage({ id: MCP_APP_REASON_COPY.unreachable.status })}
        actions={showsRecheck ? (
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={onRefresh}
            onFocus={noteRecheckFocused}
            onBlur={noteRecheckBlurred}
            loading={refreshing}
            loadingLabel={formatMessage({ id: "statusLine.checking" })}
            data-testid="mcp-app-health-recheck"
          >
            {formatMessage({ id: "statusLine.recheck" })}
          </Button>
        ) : undefined}
        data-testid="mcp-app-unreachable"
      >
        {helperText(
          formatMessage({ id: canManage ? "settings.mcpApp.server.unreachableManager" : "settings.mcpApp.server.unreachableMember" }),
          { why: "recovery", about: "mcp server" },
        )}
      </Banner>
      {health.error || checkedAt ? (
        // The server's own words (often a network error, in English) and when it was last tried: data, for whoever
        // fixes it.
        <Text.Sans size="small" variant="note" render={<p />} className="mt-2 flex flex-wrap gap-x-2 break-all" data-testid="mcp-app-health-error">
          {health.error ? <span className="font-mono text-mono-meta">{health.error}</span> : null}
          {checkedAt}
        </Text.Sans>
      ) : null}
    </div>
  );
}
