import { Button, ListRow, ListRowBody, ListRowChevron, ListRowDescription, ListRowTitle, Switch } from "@botiverse/raft-ui";
import { ChevronRight } from "lucide-react";
import { useCallback, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import { Link } from "react-router-dom";
import { mcpAppDetailSearch } from "../../../../features/apps/useAppDetailAddress";
import type { MessageId } from "../../../../i18n/messages";
import { useAuthStore } from "../../../../store/authStore";
import { useServerStore } from "../../../../store/serverStore";
import { ConnectedAppLogo } from "../../ConnectedAppLogo";
import { deleteMcpModelAgentExclusion, fetchMcpModelAgentApps, isMcpExclusionStale, putMcpModelAgentExclusion } from "./mcpAccountModelApi";
import type { McpModelAgentApp, McpModelAgentUses } from "./mcpAccountModelApi";
import { MCP_MODEL_ACCOUNT_PARAM, mcpModelPersonName, mcpModelSharedUsesText, mcpModelUsesNamedShared } from "./mcpAccountModelView";
import { useMcpModelRead } from "./useMcpModelRead";

/** Why an Agent can't use an App, in its row's words; a reason this build doesn't know reads 「用不了」. */
const NONE_LINE_IDS: Partial<Record<string, MessageId>> = {
  excluded: "mcpModel.agentApp.excluded",
  no_shared_account: "mcpModel.agentApp.noAccount",
  app_disabled: "mcpModel.agentApp.appDisabled",
};

/**
 * The account row an Agent's row points at: the default shared one (`shared`), a named shared one or a personal one by
 * id, or none (the section itself).
 */
function accountParamOf(uses: McpModelAgentUses): string | null {
  if (uses.kind === "shared") return mcpModelUsesNamedShared(uses) ? uses.accountId : "shared";
  if (uses.kind === "personal" && typeof uses.accountId === "string") return uses.accountId;
  return null;
}

/** Whether the App is off for the Agent by an exclusion (an admin's or its creator's). */
function isExcluded(uses: McpModelAgentUses): boolean {
  return uses.kind === "none" && uses.reason === "excluded";
}

/**
 * Which account the Agent uses, in its row's words: the default shared account 「用共享账号」, one it is named on by its
 * label 「用共享账号（ops@acme.com）」, or 「用共享账号（点名给它的）」 with no label to show (mcpModelSharedUsesText; an
 * admin's exclusion from the default doesn't stop it, so it reads as in use), an older pin (`legacyPin`) as the shared account. Off by an exclusion: its
 * creator's 「已关闭」 (`creatorOff`, else who set it); an admin's the viewer can't undo 「管理员不让 {agent} 用这个 App」.
 * Who set it is the App's own `creatorOff` / `adminExcluded` (round 2), else `setBy` (AppFather cd29b2a0), else
 * `uses.setBy`, as the switch reads `excluded`. A kind or reason this build doesn't know is said generally (「用不了」
 * for `none`, nothing for an unknown kind), never a crash.
 */
function agentAppLineOf(app: McpModelAgentApp, agentName: string, viewerUserId: string | null, intl: IntlShape): string | null {
  const { formatMessage } = intl;
  const { uses } = app;
  switch (uses.kind) {
    case "shared":
      return mcpModelSharedUsesText(uses, intl);
    case "personal":
      return uses.ownerUserId !== null && uses.ownerUserId === viewerUserId
        ? formatMessage({ id: "mcpModel.agentApp.usesMine" })
        : formatMessage({ id: "mcpModel.agentApp.usesOwner" }, { owner: mcpModelPersonName(uses.ownerDisplayName, intl) });
    case "none": {
      const setBy = app.creatorOff === true ? "creator" : app.adminExcluded === true ? "admin" : (app.setBy ?? uses.setBy);
      if (uses.reason === "excluded" && setBy === "creator") return formatMessage({ id: "mcpModel.agentApp.off" });
      if (uses.reason === "excluded" && setBy === "admin" && app.canUnexclude !== true) {
        return formatMessage({ id: "actionCard.mcpAccountRequest.notGiven.excludedByAdmin" }, { agent: agentName });
      }
      return formatMessage({ id: NONE_LINE_IDS[String(uses.reason)] ?? "mcpModel.agentApp.unavailable" });
    }
    case "no_sign_in":
      return formatMessage({ id: "mcpModel.agentApp.noSignIn" });
    default:
      return null;
  }
}

/**
 * One App on the Agent's 应用 (spec §3): its logo and name, which account the Agent uses, and 「›」 to that row. Where
 * the server lets the viewer turn the App off or on for this Agent (`canExclude` while on, `canUnexclude` while off:
 * an admin, or the Agent's creator), a switch (on: the Agent can use it) that acts at once and then re-reads; the
 * row is then display-only and 「›」 its own link.
 */
function McpModelAgentAppRow({ app, agentId, agentName, serverSlug, viewerUserId, onChanged }: {
  app: McpModelAgentApp;
  agentId: string;
  agentName: string;
  serverSlug: string | null;
  viewerUserId: string | null;
  onChanged: () => Promise<void>;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const { uses } = app;
  const name = app.app.name;
  const line = agentAppLineOf(app, agentName, viewerUserId, intl);
  const account = accountParamOf(uses);
  const search = `${mcpAppDetailSearch(app.appId)}${account ? `&${MCP_MODEL_ACCOUNT_PARAM}=${encodeURIComponent(account)}` : ""}`;
  const to = serverSlug ? `/s/${encodeURIComponent(serverSlug)}/apps${search}` : `/apps${search}`;
  const renderLink = useCallback((props: object) => <Link {...props} to={to} />, [to]);
  const on = !(app.excluded ?? isExcluded(uses));
  const switchable = on ? app.canExclude === true : app.canUnexclude === true;
  const [pending, setPending] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const handleSwitch = useCallback(async (next: boolean) => {
    setPending(next);
    setFailed(false);
    try {
      if (next) await deleteMcpModelAgentExclusion(app.appId, agentId);
      else await putMcpModelAgentExclusion(app.appId, agentId);
      // What it is now is the server's (an admin's exclusion may still hold): read it again, never inferred.
      await onChanged();
    } catch (error) {
      // Changed meanwhile (gone, already back on, or now an admin's): what holds now is the answer, not a failure.
      if (isMcpExclusionStale(error)) await onChanged();
      else setFailed(true);
    } finally {
      setPending(null);
    }
  }, [agentId, app.appId, onChanged]);
  const openLabel = formatMessage({ id: "mcpModel.agentApp.open" }, { app: name });
  const body = (
    <ListRowBody>
      <ListRowTitle>{name}</ListRowTitle>
      {line ? (
        <ListRowDescription wrap data-testid="mcp-model-agent-app-line">
          {line}
          {app.status === "needs_sign_in" ? <> · <span className="text-warning-strong">{formatMessage({ id: "mcpModel.status.needsSignIn" })}</span></> : null}
        </ListRowDescription>
      ) : null}
      {failed ? (
        <ListRowDescription wrap className="text-danger-strong" role="alert" data-testid="mcp-model-agent-app-failed">
          {formatMessage({ id: "mcpModel.saveFailed" })}
        </ListRowDescription>
      ) : null}
    </ListRowBody>
  );
  const logo = <ConnectedAppLogo name={name} logoUrl={app.app.logoUrl} seed={app.app.id} size="xs" />;
  if (!switchable) {
    return (
      <ListRow
        variant="plain"
        render={renderLink}
        aria-label={openLabel}
        className="@lg/agent-apps:col-span-full"
        data-testid={`mcp-model-agent-app-${app.appId}`}
        data-uses={String(uses.kind)}
      >
        {logo}
        {body}
        <ListRowChevron />
      </ListRow>
    );
  }
  return (
    <ListRow
      variant="plain"
      interactive={false}
      className="@lg/agent-apps:col-span-full"
      data-testid={`mcp-model-agent-app-${app.appId}`}
      data-uses={String(uses.kind)}
    >
      {logo}
      {body}
      <Switch
        checked={pending ?? on}
        disabled={pending !== null}
        onCheckedChange={handleSwitch}
        aria-label={formatMessage({ id: "mcpModel.agentApp.switch" }, { agent: agentName, app: name })}
        data-testid={`mcp-model-agent-app-switch-${app.appId}`}
      />
      <Button render={renderLink} nativeButton={false} role="link" variant="ghost" size="icon-md" aria-label={openLabel} data-testid={`mcp-model-agent-app-open-${app.appId}`}>
        <ChevronRight aria-hidden="true" />
      </Button>
    </ListRow>
  );
}

/**
 * The MCP Apps on an Agent's 应用 tab in the account model (spec §3): one row per App the viewer can see, saying which
 * account the Agent uses for it, each a link to that App's 账号 at the account's row; a switch only where the server
 * says the viewer may turn the App off or on for this Agent. No grant: an Agent's owner gives it their account from
 * the App (连接账号). Each App's name and logo are the answer's own (`app`). `fallback` (today's rows, with their
 * writes) shows only while the server says the model is off. A first read that failed says so with 重试 in their
 * place (as App detail's 账号 does), instead of the MCP rows going missing.
 */
export function McpModelAgentAppRows({ agentId, agentName, fallback }: {
  agentId: string;
  /** The Agent's name, for the switch's name and an admin's exclusion line. */
  agentName: string;
  fallback: ReactNode;
}) {
  const fetchApps = useCallback(() => fetchMcpModelAgentApps(agentId), [agentId]);
  const { read, reload } = useMcpModelRead(agentId, fetchApps);
  const serverSlug = useServerStore((state) => state.current?.slug ?? null);
  const viewerUserId = useAuthStore((state) => state.user?.id ?? null);
  const { formatMessage } = useIntl();
  if (read.mode === "off") return <>{fallback}</>;
  if (read.mode === "error") {
    return (
      <ListRow variant="plain" interactive={false} className="@lg/agent-apps:col-span-full" data-testid="mcp-model-agent-apps-load-failed">
        <ListRowBody>
          <ListRowDescription wrap>{formatMessage({ id: "agent.mcpApps.loadFailed" })}</ListRowDescription>
        </ListRowBody>
        <Button type="button" variant="outline" size="md" onClick={reload} data-testid="mcp-model-agent-apps-retry">
          {formatMessage({ id: "apps.retry" })}
        </Button>
      </ListRow>
    );
  }
  if (read.mode !== "ready") return null;
  return (
    <>
      {read.data.filter((app) => app.app && typeof app.app.name === "string").map((app) => (
        <McpModelAgentAppRow
          key={app.appId}
          app={app}
          agentId={agentId}
          agentName={agentName}
          serverSlug={serverSlug}
          viewerUserId={viewerUserId}
          onChanged={reload}
        />
      ))}
    </>
  );
}
