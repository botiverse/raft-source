import { Button, FormSection, ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowSubtitle, ListRowTitle } from "@botiverse/raft-ui";
import { useCallback, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Link } from "react-router-dom";
import ConfirmDialog from "../../../components/ConfirmDialog";
import Banner from "../../../components/ui/Banner";
import { ConnectedAppLogo } from "../../../components/settings/ConnectedAppLogo";
import { deleteMcpModelAccount, fetchMcpModelAccounts, fetchMcpModelMyAccounts } from "../../../components/settings/mcpApps/accountModel/mcpAccountModelApi";
import type { McpModelAccountsView, McpModelMyAccount } from "../../../components/settings/mcpApps/accountModel/mcpAccountModelApi";
import { MCP_MODEL_ACCOUNT_PARAM, mcpModelAfterRemoval, mcpModelAgentLookup } from "../../../components/settings/mcpApps/accountModel/mcpAccountModelView";
import { useMcpModelRead } from "../../../components/settings/mcpApps/accountModel/useMcpModelRead";
import { mcpAppErrorMessage } from "../../../components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../../../store/agentStore";
import { useServerStore } from "../../../store/serverStore";
import { mcpAppDetailSearch } from "../../apps/useAppDetailAddress";

/** 收回 being confirmed: the account, and once read, the App's accounts (where its Agents go next). */
interface Revoking {
  account: McpModelMyAccount;
  /** null while it is read; `failed`: the confirmation says only who has it now. */
  appView: McpModelAccountsView | null | "failed";
}

/** One of the viewer's own accounts: the App, its sign-in identity, which Agents have it, 改 and 收回. */
function McpModelMyAccountRow({ account, serverSlug, nameOf, onRevoke }: {
  account: McpModelMyAccount;
  serverSlug: string | null;
  nameOf: (agentId: string) => string;
  onRevoke: (account: McpModelMyAccount) => void;
}) {
  const { formatMessage, formatList } = useIntl();
  const handleRevoke = useCallback(() => onRevoke(account), [account, onRevoke]);
  // 改 is the App's own 账号, at this account's row: which Agents it goes to is changed there (and only there).
  const search = `${mcpAppDetailSearch(account.app.id)}&${MCP_MODEL_ACCOUNT_PARAM}=${encodeURIComponent(account.accountId)}`;
  const to = serverSlug ? `/s/${encodeURIComponent(serverSlug)}/apps${search}` : `/apps${search}`;
  const renderLink = useCallback((props: object) => <Link {...props} to={to} />, [to]);
  const label = account.label?.trim() || null;
  return (
    <ListRow variant="plain" interactive={false} data-testid="mcp-model-my-account" data-account-id={account.accountId}>
      <ConnectedAppLogo name={account.app.name} logoUrl={account.app.logoUrl} seed={account.app.id} size="xs" />
      <ListRowBody>
        <ListRowTitle>{account.app.name}</ListRowTitle>
        {label ? <ListRowSubtitle>{label}</ListRowSubtitle> : null}
        <ListRowDescription wrap data-testid="mcp-model-my-account-agents">
          {account.agentIds.length > 0
            ? formatMessage({ id: "mcpModel.personal.givenTo" }, { names: formatList(account.agentIds.map(nameOf), { type: "conjunction" }) })
            : formatMessage({ id: "mcpModel.personal.givenToNone" })}
          {account.status === "needs_sign_in" ? <> · <span className="text-warning-strong">{formatMessage({ id: "mcpModel.status.needsSignIn" })}</span></> : null}
        </ListRowDescription>
      </ListRowBody>
      <div className="flex shrink-0 items-center gap-1">
        <Button render={renderLink} nativeButton={false} role="link" variant="outline" size="md" aria-label={formatMessage({ id: "mcpModel.action.editName" }, { account: account.app.name })} data-testid={`mcp-model-my-account-edit-${account.accountId}`}>
          {formatMessage({ id: "mcpModel.action.edit" })}
        </Button>
        <Button type="button" variant="ghost" size="md" onClick={handleRevoke} aria-label={formatMessage({ id: "mcpModel.my.revokeName" }, { app: account.app.name })} data-testid={`mcp-model-my-account-revoke-${account.accountId}`}>
          {formatMessage({ id: "mcpModel.my.revoke" })}
        </Button>
      </div>
    </ListRow>
  );
}

/**
 * Settings › 我授权的账号 in the account model (spec §4): the viewer's own accounts, one row each (the App, its sign-in
 * identity, 「给了 Penny、Juno」), 改 (the App's 账号 at that row) and 收回 (taken off every Agent and removed; the
 * confirmation says where the Agents go: the shared account, or nowhere). None: the section isn't drawn, so nor is
 * anything while they are read (most people have none: what is drawn then never changes). `fallback`
 * (today's Connected accounts) shows only while the server says the model is off.
 */
export function McpModelMyAccounts({ fallback }: { fallback: ReactNode }) {
  const intl = useIntl();
  const { formatMessage, formatList } = intl;
  const serverSlug = useServerStore((state) => state.current?.slug ?? null);
  const serverId = useServerStore((state) => state.current?.id ?? "");
  // Read again for another server: the viewer's accounts are per server.
  const { read, reload } = useMcpModelRead(serverId, fetchMcpModelMyAccounts);
  const storeAgents = useAgentStore((state) => state.agents);
  const lookup = useMemo(() => mcpModelAgentLookup(storeAgents), [storeAgents]);
  const nameOf = useCallback((agentId: string) => lookup(agentId).name, [lookup]);
  const [revoking, setRevoking] = useState<Revoking | null>(null);

  const handleRevoke = useCallback((account: McpModelMyAccount) => {
    setRevoking({ account, appView: null });
    // Where its Agents go next is the App's to say: read it for the confirmation; without it the confirmation says less.
    fetchMcpModelAccounts(account.app.id)
      .then((appView) => setRevoking((current) => (current?.account.accountId === account.accountId ? { account, appView } : current)))
      .catch(() => setRevoking((current) => (current?.account.accountId === account.accountId ? { account, appView: "failed" } : current)));
  }, []);
  const closeRevoke = useCallback(() => setRevoking(null), []);
  const confirmRevoke = useCallback(async () => {
    if (!revoking) return;
    try {
      await deleteMcpModelAccount(revoking.account.accountId);
    } catch (revokeError) {
      throw new Error(mcpAppErrorMessage(revokeError, formatMessage));
    }
    await reload();
  }, [formatMessage, reload, revoking]);
  const handleRetry = useCallback(() => { void reload(); }, [reload]);

  if (read.mode === "off") return <>{fallback}</>;
  if (read.mode === "loading") {
    return (
      <div aria-busy="true" className="sr-only" data-accounts-pending="" data-testid="mcp-model-my-accounts-loading">
        {formatMessage({ id: "common.loading" })}
      </div>
    );
  }
  if (read.mode === "error") {
    return (
      <Banner
        intent="warning"
        density="sm"
        live={false}
        data-testid="mcp-model-my-accounts-failed"
        actions={<Button type="button" variant="outline" size="md" onClick={handleRetry}>{formatMessage({ id: "apps.retry" })}</Button>}
      >
        {formatMessage({ id: "settings.authorizedAccounts.loadFailed" })}
      </Banner>
    );
  }
  if (read.data.length === 0) return null;

  const revokeLines = (() => {
    if (!revoking?.appView) return "";
    const names = (ids: readonly string[]) => formatList(ids.map(nameOf), { type: "conjunction" });
    if (revoking.appView === "failed") {
      return revoking.account.agentIds.length > 0 ? formatMessage({ id: "mcpModel.personal.givenTo" }, { names: names(revoking.account.agentIds) }) : "";
    }
    const { toShared, toNone } = mcpModelAfterRemoval(revoking.appView, revoking.account.agentIds);
    return [
      toShared.length > 0 ? formatMessage({ id: "mcpModel.remove.toShared" }, { names: names(toShared) }) : "",
      toNone.length > 0 ? formatMessage({ id: "mcpModel.remove.toNone" }, { names: names(toNone), app: revoking.account.app.name }) : "",
    ].filter(Boolean).join(" ");
  })();

  return (
    <FormSection id="mcp-model-my-accounts" title={formatMessage({ id: "mcpModel.my.title" })} data-testid="mcp-model-my-accounts">
      <ListRowGroup>
        {read.data.map((account) => (
          <McpModelMyAccountRow key={account.accountId} account={account} serverSlug={serverSlug} nameOf={nameOf} onRevoke={handleRevoke} />
        ))}
      </ListRowGroup>
      {revoking ? (
        <ConfirmDialog
          title={formatMessage({ id: "mcpModel.my.revokeTitle" }, { app: revoking.account.app.name })}
          message={revokeLines || (revoking.account.agentIds.length === 0 ? formatMessage({ id: "mcpModel.remove.noAgents" }) : formatMessage({ id: "common.loading" }))}
          confirmLabel={formatMessage({ id: "mcpModel.my.revoke" })}
          confirmTestId="mcp-model-my-account-revoke-confirm"
          initialFocus="cancel"
          size="sm"
          onConfirm={confirmRevoke}
          onClose={closeRevoke}
        />
      ) : null}
    </FormSection>
  );
}
