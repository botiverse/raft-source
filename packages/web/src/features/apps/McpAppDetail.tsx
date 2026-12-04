import { Button, ListRow, ListRowBody, ListRowGroup, ListRowTitle } from "@botiverse/raft-ui";
import { OAUTH_CLIENT_CATEGORIES, isAppWhenToUseTooLong } from "@botiverse/raft-shared";
import type { McpAppListItem } from "@botiverse/raft-shared";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useIntl } from "react-intl";
import { ConnectedAppLogo } from "../../components/settings/ConnectedAppLogo";
import { McpAppAgentsAttention } from "../../components/settings/mcpApps/McpAppAgentsAttention";
import { McpAppConnectionsSection } from "../../components/settings/mcpApps/McpAppConnectionsSection";
import { McpAppDangerZone } from "../../components/settings/mcpApps/McpAppDangerZone";
import { McpAppMemberAccounts } from "../../components/settings/mcpApps/McpAppMemberAccounts";
import { McpAppProfileSection } from "../../components/settings/mcpApps/McpAppProfileSection";
import { McpAppServerFacts, McpAppServerOverview } from "../../components/settings/mcpApps/McpAppServerSection";
import { useMcpAppView } from "../../components/settings/mcpApps/useMcpAppView";
import Banner from "../../components/ui/Banner";
import { ServerVouchMovedRow } from "./AppServerVouchSwitch";
import { ConnectedAppDetail } from "./connected-apps/ConnectedAppDetail";
import { ConnectedAppEditorSection } from "./connected-apps/ConnectedAppEditorSection";
import { ConnectedAppUrlLink } from "./connected-apps/ConnectedAppUrlLink";
import { canDeleteSourceOwnedConnectedApp } from "./connected-apps/connectedAppStatus";
import type { ConnectedAppCategory } from "./connected-apps/connectedAppTypes";
import { getDomainFromUrl } from "./connected-apps/getDomainFromUrl";
import { InstalledAppAgentAccess } from "./InstalledAppAgentAccess";
import type { AgentAccessRoutes } from "./InstalledAppAgentAccess";
import { isMcpAppTab, mcpAppTabsFor } from "./mcpAppTabs";
import type { McpAppTab } from "./mcpAppTabs";
import { McpAppServerInformation } from "./McpAppServerInformation";
import { McpAppTabsList } from "./McpAppTabsList";

/** The Overview's Edit: its form, whose Save sits in the detail's footer, outside it. */
const EDIT_FORM_ID = "mcp-app-edit-form";

function categoryOf(category: string | null | undefined): ConnectedAppCategory {
  return (OAUTH_CLIENT_CATEGORIES as readonly string[]).includes(category ?? "") ? category as ConnectedAppCategory : "Other";
}

/** Where focus goes once the next render lands: Edit's name field, Edit again, or the vouch's switch on Overview. */
type FocusTarget = "name" | "edit" | "vouch";

/**
 * An MCP App's details (#wg-apps-ux:#21, Kirby's design): the same container as every other App
 * (ConnectedAppDetail: on the Apps page the side panel with Expand and Close, covering the list
 * under 720px and on a phone; in Settings › Applications the centred dialog), with its tabs
 * (`mcpAppTabs.ts`).
 *
 * - Overview, in App detail v6's order with its 账号 first (cindyz, #wg-apps-ux:cb98f1eb): its head (name, when to
 *   use it, who makes it, its homepage; Edit for App managers at its end, top-aligned with the name), its
 *   description as body text (no heading), its Accounts (McpAppConnectionsSection: the accounts and Connect
 *   account; a member's own, McpAppMemberAccounts), who can use it (the summary and "Choose agents", with the
 *   server vouch at its head, as an App built here), its Tools with whether the server answers, its Basic
 *   information, and at the end Remove from {server} (added from Raft's list) or Delete (connected by its URL):
 *   McpAppDangerZone's rules. Edit turns the Overview into the editor's Profile and, for an App connected by its
 *   URL, its address and header names, saved together (Save in the footer).
 * - Sharing: Distribution; the vouch is set on Overview, and Sharing says so.
 *
 * Members (R15, while MCP App accounts are on) read Overview without Edit, who can use it or Remove, with their
 * own accounts: what the editor showed them. A member has one tab, so no tab row.
 */
export function McpAppDetail({
  appId,
  listItem,
  tab,
  onTabChange,
  canManage,
  serverName,
  onClose,
  onChanged,
  onDeleted,
}: {
  appId: string;
  /** The App as the list has it: the head while its view is read. */
  listItem: McpAppListItem | null;
  tab: McpAppTab;
  onTabChange: (tab: McpAppTab) => void;
  canManage: boolean;
  serverName: string;
  onClose: () => void;
  /** The App changed: the caller reads its list again. */
  onChanged: () => void;
  /** The App was removed or deleted: the details close. */
  onDeleted: () => void;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const accountsTitleId = useId();
  const state = useMcpAppView({ appId, canManage, onChanged });
  const { view, loadingView, error, resetDrafts, save } = state;
  // Edit is for this App only: another opened in the same details starts on its Overview.
  const [editingFor, setEditingFor] = useState<string | null>(null);
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const vouchRef = useRef<HTMLButtonElement>(null);
  const tabs = mcpAppTabsFor(canManage);
  // The page opens only a tab the viewer has (useAppDetailFromAddress); Overview for anything else.
  const shownTab: McpAppTab = tabs.includes(tab) ? tab : "overview";
  // Its drafts stay while another tab is shown; the form and its Save are Overview's.
  const editing = canManage && editingFor === appId && view !== null && shownTab === "overview";
  // Focus follows Edit, Cancel, Save and Go to Overview into what they show (raft-design Focus: where the action led).
  useLayoutEffect(() => {
    if (!focusTarget) return;
    const target = focusTarget === "name" ? nameRef.current : focusTarget === "edit" ? editRef.current : vouchRef.current;
    if (!target) return;
    target.focus();
    setFocusTarget(null);
  }, [editing, focusTarget, shownTab, view]);

  const name = view?.profile.name ?? listItem?.name ?? "";
  const logoUrl = view?.profile.logoUrl ?? listItem?.logoUrl ?? null;
  const homepageUrl = view?.profile.homepageUrl ?? listItem?.homepageUrl ?? null;
  const homepageDomain = getDomainFromUrl(homepageUrl);
  const source = view?.source ?? listItem?.source ?? null;
  const developer = source?.publisherName
    || formatMessage({ id: source?.maintainedByRaft ? "settings.connectedApps.mcp.maintainedByRaft" : "settings.connectedApps.mcp.custom" });

  const handleTabChange = useCallback((value: string) => {
    if (isMcpAppTab(value) && tabs.includes(value)) onTabChange(value);
  }, [onTabChange, tabs]);
  const handleEdit = useCallback(() => {
    setEditingFor(appId);
    setFocusTarget("name");
  }, [appId]);
  const handleCancelEdit = useCallback(() => {
    resetDrafts();
    setEditingFor(null);
    setFocusTarget("edit");
  }, [resetDrafts]);
  const handleSave = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (!(await save())) return;
    setEditingFor(null);
    setFocusTarget("edit");
  }, [save]);
  const handleGoToOverview = useCallback(() => {
    onTabChange("overview");
    setFocusTarget("vouch");
  }, [onTabChange]);
  const routes = useMemo((): AgentAccessRoutes => ({
    switchPath: (agentId: string) => `/mcp/agents/${agentId}/assignments/${appId}`,
    vouchPath: `/mcp/apps/${appId}/server-vouch`,
    requests: false,
  }), [appId]);
  const record = useMemo(() => ({ appType: "server_local" as const, installationId: null, serverVouched: view?.serverVouched === true }), [view?.serverVouched]);

  const tabsProp = useMemo(() => (tabs.length > 1
    ? { value: shownTab, onValueChange: handleTabChange, list: <McpAppTabsList appName={name} tabs={tabs} /> }
    : undefined), [handleTabChange, name, shownTab, tabs]);
  const edit = canManage && view && shownTab === "overview" && !editing ? (
    // An App manager's way to its profile (D22 keeps an App built here's on its App info tab; an MCP App has no
    // fourth tab): the Overview becomes its form, saved from the footer.
    <Button ref={editRef} type="button" variant="outline" size="md" className="shrink-0" onClick={handleEdit} data-testid="mcp-app-edit">
      {formatMessage({ id: "settings.common.edit" })}
    </Button>
  ) : null;
  const footerActions = editing ? (
    <>
      <Button type="button" variant="ghost" size="lg" onClick={handleCancelEdit} data-testid="mcp-app-edit-cancel">
        {formatMessage({ id: "settings.common.cancel" })}
      </Button>
      <Button
        type="submit" form={EDIT_FORM_ID} variant="accent" size="lg" data-testid="mcp-app-save"
        disabled={state.saving || isAppWhenToUseTooLong(state.profile.whenToUse)}
      >
        {formatMessage({ id: state.saving ? "settings.common.saving" : "settings.common.save" })}
      </Button>
    </>
  ) : null;

  const serverFacts = view ? (
    <McpAppServerFacts
      view={view}
      endpointUrl={state.endpointUrl}
      onEndpointUrlChange={state.setEndpointUrl}
      headerNames={state.editHeaderNames}
      onHeaderNamesChange={state.setEditHeaderNames}
      canManage={canManage}
      editing={editing}
      onRefresh={state.handleRefresh}
      refreshing={state.refreshing}
    />
  ) : null;

  const body = (() => {
    if (!view) {
      return loadingView ? <div className="py-4 text-callout text-foreground">{formatMessage({ id: "common.loadingLabel" })}</div> : null;
    }
    if (shownTab === "sharing") {
      // Who it reaches, as one card of rows (K5, #wg-apps-ux:#31): no "Distribution" heading over the tab's only
      // content, and no greyed-out Request publishing (an MCP App can't be published yet: not shown, not explained).
      return (
        <ListRowGroup data-testid="mcp-app-sharing">
          <ListRow variant="plain" interactive={false} data-testid="mcp-app-sharing-scope" data-publish-status={view.distribution.publishStatus}>
            <ListRowBody>
              <ListRowTitle>{formatMessage({ id: "apps.detail.mcp.sharing.serverOnly" }, { server: serverName })}</ListRowTitle>
            </ListRowBody>
          </ListRow>
          {/* Owners and admins: whether every agent here can use it is set beside the agents, on Overview. */}
          <ServerVouchMovedRow onOpenDetails={handleGoToOverview} text="apps.detail.mcp.vouchOnOverview" button="apps.detail.mcp.goToOverview" />
        </ListRowGroup>
      );
    }
    if (editing) {
      return (
        <form id={EDIT_FORM_ID} onSubmit={handleSave} className="flex flex-col gap-5 *:shrink-0" data-testid="mcp-app-edit-form">
          <ConnectedAppEditorSection
            sectionId="profile"
            title={formatMessage({ id: "settings.connectedApps.section.profile" })}
            status={formatMessage({ id: state.profile.name.trim() && state.profile.description.trim()
              ? "settings.connectedApps.editor.status.complete"
              : "settings.connectedApps.editor.status.needsDetails" })}
          >
            <McpAppProfileSection
              profile={state.profile}
              onChange={state.handleProfileChange}
              logoUrl={view.profile.logoUrl}
              seed={view.id}
              disabled={false}
              logo={state.logoControls}
              nameRef={nameRef}
            />
          </ConnectedAppEditorSection>
          <ConnectedAppEditorSection
            sectionId="mcp_server"
            title={formatMessage({ id: "settings.mcpApp.section.mcpServer" })}
            status={formatMessage({ id: view.server.health.status === "reachable"
              ? "settings.mcpApp.server.healthReachable"
              : view.server.health.status === "unreachable" ? "settings.mcpApp.server.healthUnreachable" : "settings.mcpApp.server.healthUnknown" })}
          >
            {serverFacts}
          </ConnectedAppEditorSection>
        </form>
      );
    }
    // What it is, right under the head as body text with no heading, at every size: the panel reads on its own (a
    // maximised panel or a phone hides the list's card). Not when it only repeats the head's when-to-use line.
    const description = view.profile.description?.trim() ?? "";
    const showsDescription = description !== "" && description !== (view.profile.whenToUse?.trim() ?? "");
    return (
      <>
        {showsDescription ? (
          <p className="break-words text-callout text-foreground" data-testid="mcp-app-description">{description}</p>
        ) : null}
        {/* v6's 账号 first (cindyz, 2026-11-27, #wg-apps-ux:cb98f1eb: who it is used as, then what it can do): the
            accounts and Connect account for an App manager, a member's own; no Accounts tab. An App with no sign-in has
            none. */}
        {view.server.authKind !== "none" ? (
          <section aria-labelledby={accountsTitleId} className="stack-y-3" data-testid="mcp-app-accounts-section">
            <h3 id={accountsTitleId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "settings.mcpApp.section.accounts" })}</h3>
            {canManage
              ? <McpAppConnectionsSection view={view} canManage={canManage} onReload={state.reloadView} />
              : <McpAppMemberAccounts view={view} onReload={state.reloadView} />}
          </section>
        ) : null}
        {/* Which agents may use it and the server vouch: what the accounts don't set (v6 draws neither for an MCP
            App), kept under them. */}
        {canManage && view.sections.includes("agents") ? (
          <div className="stack-y-2">
            <InstalledAppAgentAccess
              appId={view.id}
              appName={view.profile.name}
              record={record}
              access={view.agentAccess}
              serverName={serverName}
              onChanged={state.reloadView}
              routes={routes}
              usageLine="apps.detail.usage.mcpAgents"
              vouchSwitchRef={vouchRef}
            />
            <McpAppAgentsAttention view={view} />
          </div>
        ) : null}
        {/* What it can do (v6's 工具): whether its server answers, and its tools (#wg-apps-ux:#23), after its accounts
            and who may use it. Edit keeps the server's facts as fields (serverFacts). */}
        <McpAppServerOverview view={view} canManage={canManage} onRefresh={state.handleRefresh} refreshing={state.refreshing} />
        {/* v6's Basic information for a connected service: where it connects (the address, sign-in, transport). */}
        <McpAppServerInformation view={view} canManage={canManage} category={categoryOf(view.profile.category)} />
        {/* Where a Raft App's Remove is: the end of the details. An App connected by its URL keeps Delete. */}
        {canManage && view.sections.includes("danger") && canDeleteSourceOwnedConnectedApp(view.distribution.publishStatus) ? (
          <McpAppDangerZone view={view} onDeleted={onDeleted} />
        ) : null}
      </>
    );
  })();

  return (
    <ConnectedAppDetail
      appKey={appId}
      title={name}
      logoUrl={logoUrl}
      logoSeed={appId}
      labelledBy={titleId}
      onClose={onClose}
      closeLabel={formatMessage({ id: "settings.connectedApps.closeAppDetail" })}
      identity={(
        <div className="flex min-w-0 items-start gap-3">
          <ConnectedAppLogo name={name} logoUrl={logoUrl} seed={appId} size="lg" />
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="break-words text-headline text-foreground">{name}</h2>
            {view?.profile.whenToUse ? (
              <div className="mt-0.5 break-words text-callout text-foreground" data-testid="mcp-app-tagline">{view.profile.whenToUse}</div>
            ) : null}
            <div className="mt-0.5 text-footnote text-foreground" data-testid="mcp-app-developer">{developer}</div>
            <ConnectedAppUrlLink url={homepageUrl} label={homepageDomain} className="mt-1" />
          </div>
          {/* Edit at the head's end, top-aligned with the name (as Accounts' Connect account), not under the link. */}
          {edit}
        </div>
      )}
      tabs={tabsProp}
      footerActions={footerActions}
    >
      <div className="flex flex-col gap-5 *:shrink-0" data-testid="mcp-app-detail" data-tab={shownTab}>
        {error ? <Banner intent="warning" density="sm" data-testid="mcp-app-error">{error}</Banner> : null}
        {body}
      </div>
    </ConnectedAppDetail>
  );
}
