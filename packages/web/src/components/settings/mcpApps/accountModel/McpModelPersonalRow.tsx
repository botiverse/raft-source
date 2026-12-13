import { Button, ListRow, ListRowBody, ListRowDescription, ListRowSubtitle, ListRowTitle } from "@botiverse/raft-ui";
import { LogIn, Trash2, UsersRound } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import type { MessageId } from "../../../../i18n/messages";
import AvatarSlot from "../../../ui/AvatarSlot";
import { mcpGivenAgentBlock } from "./mcpAccountModelApi";
import { mcpModelPersonName, mcpModelSignInAgainTestId } from "./mcpAccountModelView";
import type { McpModelAgentLookup } from "./mcpAccountModelView";
import type { McpModelGivenAgentBlock, McpModelPersonalAccount } from "./mcpAccountModelApi";
import { McpModelRowActions } from "./McpModelRowActions";
import type { McpModelRowAction } from "./McpModelRowActions";

/** What the line under a given Agent says for each reason it can't use the account. */
const BLOCK_MESSAGE: Record<McpModelGivenAgentBlock, MessageId> = {
  admin: "mcpModel.personal.disabledByAdmin",
  creator: "mcpModel.personal.disabledByCreator",
  other: "mcpModel.personal.unavailable",
};

/**
 * One Agent under an account (someone's own, or a named shared one): its face and name (as every list of Agents shows
 * them), why it can't use the account when it can't, and 「不用这个账号」 where the server says the viewer may.
 */
export function McpModelGivenAgentRow({
  accountId,
  agentId,
  name,
  avatarUrl,
  canTakeBack,
  note,
  noteState,
  noteTone = "warning",
  noteTestId,
  busy,
  onTakeBack,
}: {
  accountId: string;
  agentId: string;
  name: string;
  avatarUrl: string | null;
  canTakeBack: boolean;
  /** Why it can't use the account (null while it can), with its state and test hook. */
  note: string | null;
  noteState: string;
  /** The note's ink: warning for what keeps it from the account, muted for what is as designed. */
  noteTone?: "warning" | "muted";
  noteTestId: string;
  busy: boolean;
  onTakeBack: (accountId: string, agentId: string) => void;
}) {
  const { formatMessage } = useIntl();
  const handleTakeBack = useCallback(() => onTakeBack(accountId, agentId), [accountId, agentId, onTakeBack]);
  return (
    <ListRow variant="plain" interactive={false} attached data-testid="mcp-model-given-agent" data-agent-id={agentId}>
      <AvatarSlot context="list-row" type="agent" agentAvatarUrl={avatarUrl} />
      <ListRowBody>
        <ListRowTitle>{name}</ListRowTitle>
        {note ? (
          <ListRowDescription wrap className={noteTone === "warning" ? "text-warning-strong" : undefined} data-testid={noteTestId} data-state={noteState}>
            {note}
          </ListRowDescription>
        ) : null}
      </ListRowBody>
      {canTakeBack ? (
        <Button
          type="button"
          size="md"
          variant="outline"
          disabled={busy}
          onClick={handleTakeBack}
          aria-label={formatMessage({ id: "mcpModel.action.takeBackName" }, { agent: name })}
          data-testid={`mcp-model-take-back-${agentId}`}
        >
          {formatMessage({ id: "mcpModel.action.takeBack" })}
        </Button>
      ) : null}
    </ListRow>
  );
}

/**
 * A person's own account (spec §1): 「我的账号」 for the viewer's, else 「Bob 的账号」; the sign-in identity only when the
 * server sends it (the owner and admins); 「给了 Penny、Juno」 or 「还没给 Agent」, and 「· 登录过期」 when its sign-in ran
 * out. Every action is the server's: 选择 Agent (`canEdit`: which Agents),
 * 重新登录 (`canSignIn`; first when the sign-in ran out), 移除 (`canRemove`), and under someone else's account, for each
 * Agent the viewer may take it off (`canTakeBack`), 「不用这个账号」. An Agent that can't use the account (an admin cut it
 * off, its creator turned the App off, or a reason this build doesn't know) says so after its name.
 */
export function McpModelPersonalRow({
  account,
  appName,
  oauth,
  lookup,
  busy,
  onEdit,
  onSignIn,
  onRemove,
  onTakeBack,
}: {
  account: McpModelPersonalAccount;
  appName: string;
  oauth: boolean;
  lookup: McpModelAgentLookup;
  busy: boolean;
  onEdit: (account: McpModelPersonalAccount) => void;
  onSignIn: (accountId: string) => void;
  onRemove: (account: McpModelPersonalAccount) => void;
  onTakeBack: (accountId: string, agentId: string) => void;
}) {
  const intl = useIntl();
  const { formatMessage, formatList } = intl;
  const ownerName = mcpModelPersonName(account.owner.displayName, intl);
  const title = account.isMine
    ? formatMessage({ id: "mcpModel.personal.mine" })
    : formatMessage({ id: "mcpModel.personal.owner" }, { owner: ownerName });
  const nameOf = useCallback((agentId: string) => lookup(agentId).name, [lookup]);
  const expired = account.status === "needs_sign_in";
  const names = useCallback((ids: readonly string[]) => formatList(ids.map(nameOf), { type: "conjunction" }), [formatList, nameOf]);

  const actions = useMemo((): McpModelRowAction[] => {
    const edit: McpModelRowAction | null = account.canEdit ? {
      key: "edit",
      label: formatMessage({ id: "mcpModel.action.chooseAgents" }),
      ariaLabel: account.isMine
        ? formatMessage({ id: "mcpModel.action.chooseAgentsMine" }, { app: appName })
        : formatMessage({ id: "mcpModel.action.chooseAgentsOwner" }, { app: appName, owner: ownerName }),
      icon: <UsersRound aria-hidden="true" />,
      onSelect: () => onEdit(account),
      testId: `mcp-model-personal-edit-${account.accountId}`,
    } : null;
    const signIn: McpModelRowAction | null = account.canSignIn && oauth ? {
      key: "sign-in",
      label: formatMessage({ id: "mcpModel.action.signInAgain" }),
      icon: <LogIn aria-hidden="true" />,
      onSelect: () => onSignIn(account.accountId),
      testId: mcpModelSignInAgainTestId(account),
    } : null;
    const remove: McpModelRowAction | null = account.canRemove ? {
      key: "remove",
      label: formatMessage({ id: "mcpModel.action.remove" }),
      icon: <Trash2 aria-hidden="true" />,
      onSelect: () => onRemove(account),
      testId: `mcp-model-personal-remove-${account.accountId}`,
    } : null;
    return (expired ? [signIn, edit, remove] : [edit, signIn, remove]).filter((action): action is McpModelRowAction => action !== null);
  }, [account, appName, expired, formatMessage, oauth, onEdit, onRemove, onSignIn, ownerName]);

  // Under someone else's account: each Agent the viewer may take it off, or one that can't use it. Under the viewer's
  // own, 选择 Agent covers its Agents; only one that can't use it is listed.
  const listed = account.agents.filter((agent) => mcpGivenAgentBlock(agent) !== null || (!account.isMine && agent.canTakeBack));
  const agentIds = account.agents.map((agent) => agent.agentId);
  const label = account.label?.trim() || null;

  return (
    <>
      <ListRow
        variant="plain"
        interactive={false}
        data-testid="mcp-model-personal-row"
        data-account-id={account.accountId}
        data-mine={account.isMine ? "true" : undefined}
        data-state={account.status}
      >
        <ListRowBody>
          <ListRowTitle>{title}</ListRowTitle>
          {label ? <ListRowSubtitle data-testid="mcp-model-personal-label">{label}</ListRowSubtitle> : null}
          <ListRowDescription wrap data-testid="mcp-model-personal-agents">
            {agentIds.length > 0
              ? formatMessage({ id: "mcpModel.personal.givenTo" }, { names: names(agentIds) })
              : formatMessage({ id: "mcpModel.personal.givenToNone" })}
            {expired ? <> · <span className="text-warning-strong" data-testid="mcp-model-personal-expired">{formatMessage({ id: "mcpModel.status.needsSignIn" })}</span></> : null}
          </ListRowDescription>
        </ListRowBody>
        <McpModelRowActions accountName={title} actions={actions} busy={busy} />
      </ListRow>
      {listed.map((agent) => {
        const block = mcpGivenAgentBlock(agent);
        return (
          <McpModelGivenAgentRow
            key={agent.agentId}
            accountId={account.accountId}
            agentId={agent.agentId}
            name={nameOf(agent.agentId)}
            avatarUrl={lookup(agent.agentId).avatarUrl}
            canTakeBack={!account.isMine && agent.canTakeBack}
            note={block ? formatMessage({ id: BLOCK_MESSAGE[block] }) : null}
            noteState={block ?? "active"}
            noteTestId={block === "admin" ? "mcp-model-disabled-by-admin" : "mcp-model-given-agent-blocked"}
            busy={busy}
            onTakeBack={onTakeBack}
          />
        );
      })}
    </>
  );
}
