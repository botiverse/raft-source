import { useIntl } from "react-intl";
import { TriangleAlert } from "lucide-react";
import {
  Button,
  ListRow,
  ListRowBody,
  ListRowDescription,
  ListRowGroup,
  ListRowIcon,
  ListRowTitle,
} from "@botiverse/raft-ui";
import type { MessageId } from "../../i18n/messages";
import SectionHeader from "../ui/SectionHeader";

/** The Feishu scopes the status block explains: what goes missing without each (Kirby). */
const SCOPE_CONSEQUENCE_ID = {
  "im:resource": "settings.imBridges.status.scope.resource",
  "im:message:readonly": "settings.imBridges.status.scope.messageReadonly",
  "im:chat:readonly": "settings.imBridges.status.scope.chatReadonly",
} as const satisfies Record<string, MessageId>;
type ExplainedScope = keyof typeof SCOPE_CONSEQUENCE_ID;
const isExplainedScope = (scope: string): scope is ExplainedScope => Object.hasOwn(SCOPE_CONSEQUENCE_ID, scope);

/**
 * A Feishu connection's Status (v3 §2.1): the one place on its page that says what is
 * wrong with it, one row per problem, each with what happened and how to fix it. The App Secret Feishu no longer
 * accepts (Replace credentials); the permissions the app lacks, as one row (how many, what each one's absence does,
 * then the fix once); and files from the last 7 days that never reached Feishu (their messages went without them).
 * The problem is the installation's, never an open form's. A member reads the problems they can know (the refused
 * secret, a missing permission the overview reports) with "· An owner or admin can fix it" and no buttons; the
 * permission details and the files are for owners and admins. When the details can't be read, a problem the overview
 * knows stays, said with Try again. With nothing wrong there is no block (the API has no "last checked" time).
 */
export function FeishuBridgeStatus({
  manager,
  reauthRequired,
  canReplace,
  missingScopes,
  unsentFiles,
  notesFailed,
  permissionMissing,
  busy,
  onReplaceCredentials,
  onReadAgain,
}: {
  /** An owner or admin managing the connection: the details and the buttons. */
  manager: boolean;
  /** The installation needs its App Secret again (its state, not the Replace form's). */
  reauthRequired: boolean;
  /** Replace credentials can be offered (its form isn't open already). */
  canReplace: boolean;
  missingScopes: readonly string[];
  unsentFiles: number;
  /** The details (permissions, files) couldn't be read. */
  notesFailed: boolean;
  /** The overview says the app lacks a permission. */
  permissionMissing: boolean;
  busy: boolean;
  onReplaceCredentials: () => void;
  onReadAgain: () => void;
}) {
  const { formatMessage } = useIntl();
  const withSuffix = (reason: string) => manager
    ? reason
    : formatMessage(
      { id: "settings.imBridges.reason.withSuffix" },
      { reason: reason.replace(/[.。]$/u, ""), suffix: formatMessage({ id: "settings.imBridges.reason.managerCanFix" }) },
    );
  // While the secret is refused nothing syncs, so a missing permission isn't the problem yet (as the banners did).
  const scopes = reauthRequired ? [] : missingScopes.filter(isExplainedScope);
  // The details couldn't be read (a manager: Try again, even with an earlier answer still shown), or a member when
  // the overview reports a missing permission.
  const scopesUnread = !reauthRequired && (manager ? notesFailed : scopes.length === 0 && permissionMissing);
  if (!reauthRequired && scopes.length === 0 && !scopesUnread && unsentFiles === 0) return null;
  const icon = <ListRowIcon className="text-warning-strong"><TriangleAlert /></ListRowIcon>;
  return (
    <section className="stack-y-3" aria-labelledby="feishu-bridge-status" data-testid="feishu-bridge-status">
      <SectionHeader label={<span id="feishu-bridge-status">{formatMessage({ id: "settings.imBridges.status.title" })}</span>} />
      <ListRowGroup>
        {reauthRequired && (
          <ListRow variant="plain" interactive={false} className="items-start" data-testid="feishu-bridge-reauth">
            {icon}
            <ListRowBody>
              <ListRowTitle>{formatMessage({ id: "settings.feishuBridge.reauth.title" })}</ListRowTitle>
              <ListRowDescription wrap>
                {manager
                  ? formatMessage({ id: "settings.feishuBridge.reauth.body" })
                  : withSuffix(formatMessage({ id: "settings.imBridges.status.notSyncing" }))}
              </ListRowDescription>
            </ListRowBody>
            {manager && canReplace && (
              <Button size="md" variant="outline" className="shrink-0" disabled={busy} onClick={onReplaceCredentials}>
                {formatMessage({ id: "settings.feishuBridge.replace.open" })}
              </Button>
            )}
          </ListRow>
        )}
        {scopes.length > 0 && (
          <ListRow variant="plain" interactive={false} className="items-start" data-testid="feishu-bridge-missing-scopes">
            {icon}
            <ListRowBody>
              <ListRowTitle>{formatMessage({ id: "settings.imBridges.status.missingScopes.title" }, { count: scopes.length })}</ListRowTitle>
              <ul className="stack-y-1">
                {scopes.map((scope) => (
                  <li key={scope} data-testid={`feishu-bridge-missing-scope-${scope}`}>
                    <ListRowDescription wrap>
                      {formatMessage({ id: "settings.imBridges.status.scope.line" }, { scope, consequence: formatMessage({ id: SCOPE_CONSEQUENCE_ID[scope] }) })}
                    </ListRowDescription>
                  </li>
                ))}
              </ul>
              <ListRowDescription wrap>{formatMessage({ id: "settings.imBridges.status.missingScopes.fix" })}</ListRowDescription>
            </ListRowBody>
          </ListRow>
        )}
        {scopesUnread && (
          <ListRow variant="plain" interactive={false} className="items-start" data-testid="feishu-bridge-missing-scopes-unread">
            {icon}
            <ListRowBody>
              <ListRowTitle>
                {formatMessage({ id: permissionMissing && scopes.length === 0 ? "settings.feishuBridge.missingScope.title" : "settings.imBridges.status.checkFailed" })}
              </ListRowTitle>
              <ListRowDescription wrap>
                {manager
                  ? formatMessage({ id: "settings.imBridges.status.detailsUnread" })
                  : withSuffix(formatMessage({ id: "settings.imBridges.status.stillSyncs" }))}
              </ListRowDescription>
            </ListRowBody>
            {manager && (
              <Button size="md" variant="outline" className="shrink-0" onClick={onReadAgain}>
                {formatMessage({ id: "settings.imBridges.retry" })}
              </Button>
            )}
          </ListRow>
        )}
        {unsentFiles > 0 && (
          <ListRow variant="plain" interactive={false} className="items-start" data-testid="feishu-bridge-unsent-files">
            {icon}
            <ListRowBody>
              <ListRowTitle>{formatMessage({ id: "settings.feishuBridge.unsentFiles.title" })}</ListRowTitle>
              <ListRowDescription wrap>{formatMessage({ id: "settings.feishuBridge.unsentFiles.body" }, { count: unsentFiles })}</ListRowDescription>
            </ListRowBody>
          </ListRow>
        )}
      </ListRowGroup>
    </section>
  );
}
