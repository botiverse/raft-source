import { Badge, Button, ListRow, ListRowBody, ListRowDescription, ListRowSubtitle, ListRowTitle } from "@botiverse/raft-ui";
import { KeyRound, LogIn, Star, Trash2, UsersRound } from "lucide-react";
import { useMemo } from "react";
import { useIntl } from "react-intl";
import type { MessageId } from "../../../../i18n/messages";
import { mcpSharedAgentBlock } from "./mcpAccountModelApi";
import type { McpModelAccountsView, McpModelSharedAccount, McpModelSharedAgentBlock } from "./mcpAccountModelApi";
import { mcpModelReachText, mcpModelSharedAccountName, mcpModelSharedAccounts, mcpModelSharedRowDescription, mcpModelSignInAgainTestId } from "./mcpAccountModelView";
import type { McpModelAgentLookup } from "./mcpAccountModelView";
import { McpModelGivenAgentRow } from "./McpModelPersonalRow";
import { McpModelRowActions } from "./McpModelRowActions";
import type { McpModelRowAction } from "./McpModelRowActions";

/**
 * Who it reaches: 「全部 Agent」 or 「全部 Agent，除了 Rex、Iris」 (the exclusions, by name). The no-sign-in App's one
 * row (spec §1 last point).
 */
export function McpModelReach({ excludedAgentIds, nameOf }: { excludedAgentIds: readonly string[]; nameOf: (agentId: string) => string }) {
  const intl = useIntl();
  return <>{mcpModelReachText(excludedAgentIds, nameOf, intl)}</>;
}

/** What the line under a named Agent says for each reason it can't use the shared account. */
const SHARED_BLOCK_MESSAGE: Record<McpModelSharedAgentBlock, MessageId> = {
  creator: "mcpModel.shared.agentCreatorOff",
  personal: "mcpModel.shared.agentUsesPersonal",
  other: "mcpModel.personal.unavailable",
};

/**
 * The App has no shared account yet (spec §1): the row stays, saying so, with 连接 for whoever may connect one.
 */
export function McpModelSharedNoneRow({ view, appName, busy, onConnect }: {
  view: Pick<McpModelAccountsView, "can">;
  appName: string;
  busy: boolean;
  onConnect: () => void;
}) {
  const { formatMessage } = useIntl();
  return (
    <ListRow variant="plain" interactive={false} data-testid="mcp-model-shared-row" data-state="none">
      <ListRowBody>
        <ListRowTitle>{formatMessage({ id: "mcpModel.shared.title" })}</ListRowTitle>
        <ListRowDescription wrap data-testid="mcp-model-shared-none">
          {formatMessage({ id: "mcpModel.shared.none" })} · {formatMessage({ id: "mcpModel.shared.noneReach" }, { app: appName })}
        </ListRowDescription>
      </ListRowBody>
      {view.can.connectShared ? (
        <Button type="button" size="md" variant="outline" disabled={busy} onClick={onConnect} data-testid="mcp-model-shared-connect">
          {formatMessage({ id: "mcpModel.action.connectShared" })}
        </Button>
      ) : null}
    </ListRow>
  );
}

/**
 * One of the App's shared accounts (spec §1, round 2: the default first, then the named ones oldest first): 「共享账号」
 * with its sign-in identity (an OAuth one's label, which the server sends everyone; an API key has none to show), 「默认」
 * on the default, who uses it (the default: everyone but the excluded; a named one: 「只给 Rex、Iris」, 「，还有 N 个你看
 * 不到的」, or 「还没给任何 Agent」), and 「· 登录过期」 when its sign-in ran out. Under a named one, each Agent that can't
 * use it says why, and each the viewer may take off it (`canTakeOff`, an Agent's creator who can't edit the list) has
 * 「不用这个账号」.
 *
 * Its actions are the server's: 选择 Agent (the default: which Agents are excluded, `can.manageExclusions`; a named one:
 * which Agents are named, `canEditAgents`), 设为默认 (`canMakeDefault`), 重新登录 (`canSignIn`; first when the sign-in
 * ran out), 替换共享账号 for an API key (`can.connectShared`: a new key for this account), 移除 (`canRemove`). The default
 * keeps its test ids as before; a named one's carry its account id.
 */
export function McpModelSharedRow({
  account,
  view,
  appName,
  lookup,
  busy,
  onEditExclusions,
  onEditNamed,
  onMakeDefault,
  onSignIn,
  onReplace,
  onRemove,
  onTakeOff,
}: {
  account: McpModelSharedAccount;
  view: Pick<McpModelAccountsView, "authMode" | "can" | "excludedAgentIds" | "shared" | "sharedAccounts">;
  appName: string;
  lookup: McpModelAgentLookup;
  busy: boolean;
  onEditExclusions: () => void;
  onEditNamed: (account: McpModelSharedAccount) => void;
  onMakeDefault: (account: McpModelSharedAccount) => void;
  onSignIn: (accountId: string) => void;
  /** An API-key App's 替换共享账号: the connect dialog, for a new key on this account. */
  onReplace: (accountId: string) => void;
  onRemove: (account: McpModelSharedAccount) => void;
  onTakeOff: (accountId: string, agentId: string) => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const title = formatMessage({ id: "mcpModel.shared.title" });
  const expired = account.status === "needs_sign_in";
  const oauth = view.authMode === "oauth";
  // An API key's account shows as 「共享账号」 alone: nothing is derived from the key.
  const label = oauth ? account.label?.trim() || null : null;
  const suffix = account.isDefault ? "" : `-${account.accountId}`;
  const nameOf = (agentId: string) => lookup(agentId).name;
  const accounts = mcpModelSharedAccounts(view);
  // What tells it apart from the App's other shared accounts: its label where that is its own, else its description.
  const { name: accountName, labeled } = mcpModelSharedAccountName(account, accounts, view.authMode, nameOf, intl);
  const alone = accounts.length <= 1;
  const actions = useMemo((): McpModelRowAction[] => {
    const canEdit = account.isDefault ? view.can.manageExclusions : account.canEditAgents;
    const edit: McpModelRowAction | null = canEdit ? {
      key: "edit",
      label: formatMessage({ id: "mcpModel.action.chooseAgents" }),
      // The App's only shared account needs no telling apart.
      ariaLabel: account.isDefault && alone
        ? formatMessage({ id: "mcpModel.action.chooseAgentsShared" }, { app: appName })
        : formatMessage({ id: labeled ? "mcpModel.action.chooseAgentsNamed" : "mcpModel.action.chooseAgentsDescribed" }, { app: appName, account: accountName }),
      icon: <UsersRound aria-hidden="true" />,
      onSelect: account.isDefault ? onEditExclusions : () => onEditNamed(account),
      testId: `mcp-model-shared-edit${suffix}`,
    } : null;
    const makeDefault: McpModelRowAction | null = !account.isDefault && account.canMakeDefault ? {
      key: "make-default",
      label: formatMessage({ id: "mcpModel.action.makeDefault" }),
      icon: <Star aria-hidden="true" />,
      onSelect: () => onMakeDefault(account),
      testId: `mcp-model-shared-make-default${suffix}`,
    } : null;
    const signIn: McpModelRowAction | null = account.canSignIn && oauth ? {
      key: "sign-in",
      label: formatMessage({ id: "mcpModel.action.signInAgain" }),
      icon: <LogIn aria-hidden="true" />,
      onSelect: () => onSignIn(account.accountId),
      testId: mcpModelSignInAgainTestId(account),
    } : null;
    const replace: McpModelRowAction | null = view.authMode === "headers" && view.can.connectShared ? {
      key: "replace",
      label: formatMessage({ id: "mcpModel.connect.replaceShared" }),
      icon: <KeyRound aria-hidden="true" />,
      onSelect: () => onReplace(account.accountId),
      testId: `mcp-model-shared-replace${suffix}`,
    } : null;
    const remove: McpModelRowAction | null = account.canRemove ? {
      key: "remove",
      label: formatMessage({ id: "mcpModel.action.remove" }),
      icon: <Trash2 aria-hidden="true" />,
      onSelect: () => onRemove(account),
      testId: `mcp-model-shared-remove${suffix}`,
    } : null;
    // A sign-in that ran out puts 重新登录 first, for whoever may sign in again.
    return (expired ? [signIn, edit, makeDefault, replace, remove] : [edit, makeDefault, signIn, replace, remove])
      .filter((action): action is McpModelRowAction => action !== null);
  }, [account, accountName, alone, appName, expired, formatMessage, labeled, oauth, onEditExclusions, onEditNamed, onMakeDefault, onRemove, onReplace, onSignIn, suffix, view.authMode, view.can.connectShared, view.can.manageExclusions]);

  // Under a named account: each Agent that can't use it, and each its creator may take off it (an admin edits the list).
  const listed = account.isDefault
    ? []
    : account.agents.filter((agent) => mcpSharedAgentBlock(agent) !== null || (agent.canTakeOff && !account.canEditAgents));

  return (
    <>
      <ListRow
        variant="plain"
        interactive={false}
        data-testid="mcp-model-shared-row"
        data-state={account.status}
        data-account-id={account.accountId}
        data-default={account.isDefault ? "true" : undefined}
      >
        <ListRowBody>
          <span className="flex min-w-0 items-center gap-2">
            <ListRowTitle className="flex-initial">{title}</ListRowTitle>
            {account.isDefault ? (
              <Badge appearance="outline" className="shrink-0" data-testid="mcp-model-shared-default">
                {formatMessage({ id: "mcpModel.shared.default" })}
              </Badge>
            ) : null}
          </span>
          {label ? <ListRowSubtitle data-testid="mcp-model-shared-label">{label}</ListRowSubtitle> : null}
          <ListRowDescription wrap data-testid="mcp-model-shared-reach">
            {mcpModelSharedRowDescription(account, view.excludedAgentIds, nameOf, intl)}
            {expired ? <> · <span className="text-warning-strong" data-testid="mcp-model-shared-expired">{formatMessage({ id: "mcpModel.status.needsSignIn" })}</span></> : null}
          </ListRowDescription>
        </ListRowBody>
        <McpModelRowActions accountName={accountName} actions={actions} busy={busy} />
      </ListRow>
      {listed.map((agent) => {
        const block = mcpSharedAgentBlock(agent);
        return (
          <McpModelGivenAgentRow
            key={agent.agentId}
            accountId={account.accountId}
            agentId={agent.agentId}
            name={nameOf(agent.agentId)}
            avatarUrl={lookup(agent.agentId).avatarUrl}
            canTakeBack={agent.canTakeOff && !account.canEditAgents}
            note={block ? formatMessage({ id: SHARED_BLOCK_MESSAGE[block] }) : null}
            noteState={block ?? "active"}
            // Only a creator turning the App off is a problem to see; an Agent on its own account is as designed.
            noteTone={block === "creator" ? "warning" : "muted"}
            noteTestId="mcp-model-named-agent-blocked"
            busy={busy}
            onTakeBack={onTakeOff}
          />
        );
      })}
    </>
  );
}
