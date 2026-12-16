import { AppSetupFields, AppSetupPanel } from "../../components/integrations/AppSetup";
import { AppWhenToUseField } from "../../components/settings/AppWhenToUseField";
import {
  Checkbox,
  Textarea,
  Button,
  Input,
  ScrollArea,
  Select,
  SelectContent,
  SelectIcon,
  SelectList,
  SelectTrigger,
  SelectValue,
  Separator,
  Text,
  TextLink,
  helperText,
} from "@botiverse/raft-ui";
import { Fragment, useCallback, useState, useEffect, useEffectEvent, useMemo, useRef } from "react";
import type { ChangeEvent, FormEvent, ReactNode } from "react";
import { Link as RouterLink, useLocation } from "react-router-dom";
import { notifyAppPermissionUpdatesChanged } from "../../components/layout/useAppPermissionUpdates";
import {
  AlertTriangle,
  Trash2,
  Upload,
  Blocks,
  RefreshCw,
  AppWindow,
} from "lucide-react";
import {
  normalizeAppSetupUrl,
  isAppWhenToUseTooLong,
  APP_WHEN_TO_USE_MAX_CODE_POINTS,
  effectiveAllowedOAuthScopes,
} from "@botiverse/raft-shared";
import type {
  MarketplaceMcpListing,
  McpAppListItem,
  McpAppListResponse,
} from "@botiverse/raft-shared";
import { useServerStore } from "../../store/serverStore";
import { useMobileBack } from "../../hooks/useAppNavigate";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import ConfirmDialog from "../../components/ConfirmDialog";
import Banner from "../../components/ui/Banner";
import { FormDialog } from "../../components/ui/FormDialog";
import { DialogCommit } from "../../components/ui/NarrowDialog";
import api from "../../api/client";
import { appPermissionsChangedCurrentSet, expectedAppPermissionsBody, isAppPermissionsChangedError, isExpectedPermissionsRequiredError } from "../../lib/appPermissionExpectation";
import { useIntl } from "react-intl";
import PanelHeader from "../../components/ui/PanelHeader";
import { RowExpandAction } from "../../components/layout/RowExpandAction";
import { CONVERSATION } from "../../components/layout/rowPlan";
import SectionHeader from "../../components/ui/SectionHeader";
import FormField from "../../components/ui/FormField";
import { ConnectedAppLogo } from "../../components/settings/ConnectedAppLogo";
import { AppNavigationBarIconField } from "./AppNavigationBarIconField";
import {
  DEFAULT_DECLARED_OAUTH_SCOPES,
  editorAllowedScopesToSave,
  normalizeDeclaredOAuthScopes,
} from "../../lib/oauthScopePresentation";
import type { RaftOAuthScopeId } from "../../lib/oauthScopePresentation";
import { MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, useServerFeatureFlag } from "../../store/serverFeatureFlags";
import {
  appTextChangedCurrent,
  clientPromptTextPath,
  expectedTextRevisionBody,
  readClientPromptTextState,
} from "../../lib/appPromptText";
import type { AppPromptTextFields } from "../../lib/appPromptText";
import { readMarketplaceRecords } from "../../lib/marketplaceRecords";
import { LinkPreviewAppSwitch } from "../../components/settings/LinkPreviewConsents";
import { DeveloperPromptTextPanel } from "../../components/settings/AppPromptTextPanels";
import type { ConnectedAppsTab } from "../../components/settings/SettingsSegmentedControls";
import {
  ConnectedAppsErrorBanner,
  CONNECTED_APPS_ERROR_FORM,
  CONNECTED_APPS_ERROR_LISTING,
  CONNECTED_APPS_ERROR_PAGE,
  getConnectedAppsErrorSurface,
} from "../../components/settings/connectedAppsErrorSurface";
import { isSecondFactorStepUpCancelled, withSecondFactorStepUp } from "../../components/settings/secondFactorStepUp";
import {
  ConnectedAppBotLinkNotInstalledNotice,
  ConnectedAppBotRemoveDialog,
  ConnectedAppBotRow,
  APP_BOT_HANDLE_CONFLICT,
} from "../../components/settings/ConnectedAppBot";
import type { AppBotOffer } from "../../components/settings/ConnectedAppBot";
import { useProfileStore } from "../../store/profileStore";
import { RegisterAppMenu } from "../../components/settings/mcpApps/RegisterAppMenu";
import { ShareLinkInstallDialog } from "./ShareLinkInstallDialog";
import { BuildYourOwnDialog } from "./BuildYourOwnDialog";
import { AppsToolbar } from "../../components/apps/AppsToolbar";
import { AppsNoMatchState } from "../../components/apps/AppsListParts";
import { AppsRecommendedSection } from "../../components/apps/AppsRecommendedSection";
import { appRecommendations } from "../../components/apps/appsRecommendations";
import { DEFAULT_APPS_FILTERS, hasActiveAppsFilters } from "../../components/apps/appsFilters";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import type { AppsFilters } from "../../components/apps/appsFilters";
import EmptyState from "../../components/ui/EmptyState";
import { PagePullToRefreshIndicator } from "../../components/ui/PagePullToRefreshIndicator";
import { usePagePullToRefresh } from "../../hooks/usePagePullToRefresh";
import {
  DeveloperAppNotifications,
  DeveloperAppPermissions,
  DeveloperAppSourceInstallation,
  InstalledAppNotifications,
} from "../../components/settings/AppNotificationsControls";
import type {
  AppNotificationSelection,
  AppNotificationsDeveloperState,
  AppNotificationsInstallationState,
} from "../../components/settings/AppNotificationsControls";
import { renderSelectItems } from "../settings/shared/renderSelectItems";
import type { MarketplaceOAuthClientRecord, OAuthClientRecord } from "./connected-apps/oauthClientRecords";
import type { ConnectedAppCategory, ConnectedAppListing, InstalledConnectedApp, ServerRegisteredApp } from "./connected-apps/connectedAppTypes";
import {
  canDeleteSourceOwnedConnectedApp,
  canEditSourceOwnedConnectedApp,
  canRequestOfflineSourceOwnedConnectedApp,
  connectedAppDistributionStatus,
} from "./connected-apps/connectedAppStatus";
import { CONNECTED_APP_CATEGORY_LABEL_ID, CONNECTED_APP_PUBLISH_CATEGORY_OPTIONS } from "./connected-apps/connectedAppCatalog";
import { getDomainFromUrl } from "./connected-apps/getDomainFromUrl";
import {
  isMarketplaceTabClient,
  mapClientToMarketplaceApp,
  mapClientToRegisteredApp,
  mcpAppAsConnectedApp,
  renderMarketplaceText,
} from "./connected-apps/connectedAppMapping";
import { AppNotificationsLabel } from "./connected-apps/AppNotificationsLabel";
import { ConnectedAppEditorSection } from "./connected-apps/ConnectedAppEditorSection";
import { ConnectedAppLinkPreviewReadOnlyBanner } from "./connected-apps/ConnectedAppLinkPreviewReadOnlyBanner";
import { OwnAppLinkPreviewsSection } from "./connected-apps/OwnAppLinkPreviewsSection";
import { ConnectedAppCardButtonsSection, InstalledAppCardButtons, MemberCardButtonsRow } from "./connected-apps/ConnectedAppCardButtonsSection";
import { useInstalledAppDetail } from "./useInstalledAppDetail";
import { ConnectedAppUrlLink } from "./connected-apps/ConnectedAppUrlLink";
import { DeclaredScopesPicker } from "./connected-apps/DeclaredScopesPicker";
import { ConnectedAppDetail } from "./connected-apps/ConnectedAppDetail";
import { AppDetailHostContext, useAppDetailPlacement } from "./connected-apps/appDetailHost";
import { InstalledAppInformation, InstalledAppIntro, InstalledAppPrivacy } from "./InstalledAppPrivacy";
import { AppPrivacySection, AppProfileFields, AppSummaryField } from "./AppProfileFields";
import { AppRemoveDialog } from "./AppRemoveDialog";
import { AppRemoveSection } from "./AppRemoveSection";
import { appRemoveLines, cardButtonsRespond } from "./appRemoveLines";
import { appProfileChanges, appProfileDraft, useAppProfileDraft } from "./appProfileDraft";
import type { InstalledAppAccess } from "./InstalledAppPrivacy";
import { ConnectedAppAgentToolsRow, ConnectedAppInRaftGroup, ConnectedAppInRaftSection } from "./connected-apps/ConnectedAppInRaftSection";
import { InstalledAppAgentAccess } from "./InstalledAppAgentAccess";
import { useMarketplaceListingsTotal } from "./useMarketplaceListingsTotal";
import { useAppBotLink } from "./useAppBotLink";
import { useInstalledAppBot } from "./useInstalledAppBot";
import { useMarketplaceBotHint } from "./useMarketplaceBotHint";
import { useOwnServerCardButtons } from "./useOwnServerCardButtons";
import { useAppPrivateNetworkAccess } from "./useAppPrivateNetworkAccess";
import { AppPrivateNetworkSection } from "./AppPrivateNetworkSection";
import { AppServerVouchSwitch } from "./AppServerVouchSwitch";
import { InstalledAppsSkeleton } from "./InstalledAppsSkeleton";
import { APPS_SCOPE_PARAM, appsScopeFromTab } from "./appsScope";
import { useAppsScopeLink } from "./useAppsScopeLink";
import { appMakerNames, buildYoursApps, filterYoursApps } from "./yoursApps";
import { raftAppOrigin } from "./appView";
import { builtHereSource } from "./appCardSource";
import { YoursAppsList } from "./YoursAppsList";
import { DiscoverAppsList } from "./DiscoverAppsList";
import { DiscoverServiceDetail } from "./DiscoverServiceDetail";
import { MarketplaceInstallConfirm } from "./MarketplaceInstallConfirm";
import { MarketplaceListingDetail } from "./MarketplaceListingDetail";
import { useMcpAppDetails } from "./useMcpAppDetails";
import { useMcpAccountModelFlag } from "../../components/settings/mcpApps/accountModel/useMcpModelRead";
import { useDiscoverDetail } from "./useDiscoverDetail";
import type { ListingDialogKind } from "./useDiscoverDetail";
import { useAppDetailFromAddress, useOpenAppDetail } from "./useOpenAppDetail";
import type { OpenAppDetail } from "./useOpenAppDetail";
import { useAuthStore } from "../../store/authStore";
import { ClientSecretReveal } from "./ClientSecretReveal";
import { AppEditorShareRows } from "./AppEditorShareRows";
import { OwnAppSharing } from "./OwnAppSharing";
import { OwnAppRedirectUrlsSection } from "./AppReturnUrlFields";
import { useReturnUrlRows } from "./ownAppReturnUrls";
import { AppClientSecretField, AppClientSecretRow, AppDeleteRow, AppRequestOfflineRow } from "./AppEditorLifecycleRows";
import { AppClientIdField } from "./AppClientIdField";
import { OwnAppAdvancedSection } from "./OwnAppAdvancedSection";
import { OwnAppPermissionsChecklist } from "./OwnAppPermissionsChecklist";
import { ownAppCheckedPermissionCount } from "./ownAppPermissionLines";
import { OwnAppTabsList } from "./OwnAppTabsList";
import { isOwnAppTab, ownAppNotice, ownAppSharingLine, ownAppTabSaves } from "./ownAppTabs";
import type { OwnAppTab } from "./ownAppTabs";

const NO_MCP_APPS: readonly McpAppListItem[] = [];

/** The form an App built here's tabs edit (D22): its Save sits in the detail's footer, outside the form. */
const OWN_APP_FORM_ID = "connected-app-own-form";

/**
 * The server's Apps in two scopes: Yours (every App this Server has: Raft
 * Apps installed here, connected services, and Apps built here) and Discover
 * (the Marketplace's listings).
 * `page` is the Apps page (/apps): its own head, the scope and its toolbar
 * with Add App at its end, and a scrolling list with pull to refresh on a phone.
 * `settings` is the same content inside Settings › Applications, which only
 * the native host shell's embedded settings page and a direct render still
 * open (the route sends everyone else to /apps).
 */
export function IntegrationsSection({ variant = "settings" }: { variant?: "page" | "settings" } = {}) {
  const { formatMessage } = useIntl();
  const current = useServerStore((s) => s.current);
  const { capabilities } = useServerPermissions();
  const canManage = capabilities.manageIntegrations;
  // MCP App accounts (RFC 087, R15): a member opens an MCP App's detail, read-only but for their own
  // accounts. Off: only App managers open it, as before.
  const mcpPersonalAccounts = useServerFeatureFlag(MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY);
  // The account model (#wg-apps-ux:#61) shows every member the App's accounts too.
  const mcpAccountModel = useMcpAccountModelFlag();
  const canOpenMcpApps = mcpPersonalAccounts.enabled || mcpAccountModel || canManage;
  // Self-built apps whose agent prompt text this Server hasn't confirmed, by
  // app row id. Marketplace rows carry their own promptTextConfirmationRequired.
  const [textConfirmationByClientId, setTextConfirmationByClientId] = useState<Record<string, boolean>>({});
  const connectedAppsLabel = formatMessage({ id: "settings.connectedApps.label" });

  const location = useLocation();
  // Yours first: the Apps that wait for an owner or admin are there. A link
  // may name the scope (`?tab=`), by its name or an old tab's: read here for
  // the first paint, then used once and removed (`useAppsScopeLink`).
  const [chosenTab, setActiveTab] = useState<ConnectedAppsTab>(() => appsScopeFromTab(new URLSearchParams(location.search).get(APPS_SCOPE_PARAM)) ?? "yours");
  // Members have no Discover (R15): their page is Yours alone, read-only,
  // whatever a link (`?tab=discover`) or an earlier choice named.
  const activeTab: ConnectedAppsTab = canManage ? chosenTab : "yours";
  const [filters, setFilters] = useState<AppsFilters>(DEFAULT_APPS_FILTERS);
  // Add › Install from a share link: its dialog, over the page.
  const [shareLinkOpen, setShareLinkOpen] = useState(false);
  const openShareLink = useCallback(() => setShareLinkOpen(true), []);
  const closeShareLink = useCallback(() => setShareLinkOpen(false), []);
  // Add app › Build your own (#wg-apps-ux:#54).
  const [buildOpen, setBuildOpen] = useState(false);
  const openBuild = useCallback(() => setBuildOpen(true), []);
  const closeBuild = useCallback(() => setBuildOpen(false), []);
  const marketplaceQuery = useDebouncedValue(filters.search.trim(), 300);
  // Bumped after an install, so the Marketplace's rows say Installed.
  const [marketplaceReloadKey, setMarketplaceReloadKey] = useState(0);
  // The first load of this server's Apps failed: a Retry, not an empty list.
  const [loadFailed, setLoadFailed] = useState(false);
  // The App whose details are open (one at a time) and its address on the Apps page (useOpenAppDetail).
  const {
    openDetail, setOpenDetail, listingDialog, setListingDialog, openAppKey, addressed,
    detailTarget, detailKey, openAddress, closeAddress, leaveAddress, closeDetail, leaveDetail,
  } = useOpenAppDetail(variant);
  const selectedListing = listingDialog?.listing ?? null;
  const installedDetail = openDetail?.kind === "installed" ? openDetail : null;
  // The open installed App's installation as Approve update last read it: what its Privacy card lists.
  const [installedAccess, setInstalledAccess] = useState<{ appId: string; access: InstalledAppAccess } | null>(null);
  // An App built here, for the people who can change it: the tab its detail shows (D22), for this opening only;
  // and the opening whose tabs the editor's form was filled for (the first time a tab after Overview opens).
  const [ownTab, setOwnTab] = useState<{ detail: OpenAppDetail; tab: OwnAppTab } | null>(null);
  const [inlineFilledFor, setInlineFilledFor] = useState<OpenAppDetail | null>(null);
  // A changed card-button endpoint is approved in Approve update and shown in
  // the Card buttons section (RFC 076 §17): an approve that re-allowed it reads
  // Card buttons again, and an allow or withdraw there reads Approve update
  // again, each in place.
  const [installedReads, setInstalledReads] = useState({ permissions: 0, cardButtons: 0 });
  const [marketplaceClients, setMarketplaceClients] = useState<MarketplaceOAuthClientRecord[]>([]);
  const [clients, setClients] = useState<OAuthClientRecord[]>([]);
  // MCP Apps come from their own list; a failure there must not take the OAuth Apps down with it.
  const [mcpApps, setMcpApps] = useState<McpAppListItem[]>([]);
  const [mcpAppsError, setMcpAppsError] = useState(false);
  // Read once (or failed): an MCP App's address opens only then.
  const [mcpAppsLoaded, setMcpAppsLoaded] = useState(false);
  // This server's Apps have been read once: until then the lists show stand-in rows, not an empty state.
  const [loaded, setLoaded] = useState(false);
  const loadedOnce = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [logoUploading, setLogoUploading] = useState(false);
  const [error, setError] = useState("");
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [createdSecretClientId, setCreatedSecretClientId] = useState<string | null>(null);
  const [secretCopied, setSecretCopied] = useState(false);
  const [showRegisterDrawer, setShowRegisterDrawer] = useState(false);
  const [editingClient, setEditingClient] = useState<OAuthClientRecord | null>(null);
  const [savingClientId, setSavingClientId] = useState<string | null>(null);
  const [regeneratingClientId, setRegeneratingClientId] = useState<string | null>(null);
  const [regenerateSecretTarget, setRegenerateSecretTarget] = useState<OAuthClientRecord | null>(null);
  const [deleteClientTarget, setDeleteClientTarget] = useState<ServerRegisteredApp | null>(null);
  const [offlineRequestTarget, setOfflineRequestTarget] = useState<ServerRegisteredApp | null>(null);
  const [marketplaceUninstallTarget, setMarketplaceUninstallTarget] = useState<InstalledConnectedApp | ConnectedAppListing | null>(null);
  const [clientName, setClientName] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientDescription, setClientDescription] = useState("");
  const [clientWhenToUse, setClientWhenToUse] = useState("");
  const [clientHomepageUrl, setClientHomepageUrl] = useState("");
  const { draft: clientProfile, setDraft: setClientProfile, errors: clientProfileErrors, invalid: clientProfileInvalid } = useAppProfileDraft(formatMessage);
  // The return URLs (#17632): a new App's form its one; a saved App's (its tab, or the dialog) the list (OwnAppRedirectUrlsSection).
  const returnUrls = useReturnUrlRows(); const { first: clientReturnUrl, fill: fillReturnUrls, edit: returnUrlEdit, check: checkReturnUrls, showRefusal: showReturnUrlRefusal } = returnUrls;
  const [clientAgentManifestUrl, setClientAgentManifestUrl] = useState("");
  const [clientSetupRequired, setClientSetupRequired] = useState(false);
  const [clientSetupUrl, setClientSetupUrl] = useState("");
  const [clientSetupDescription, setClientSetupDescription] = useState("");
  const [clientAllowedScopes, setClientAllowedScopes] = useState<RaftOAuthScopeId[]>([...DEFAULT_DECLARED_OAUTH_SCOPES]);
  const [appNotificationSelection, setAppNotificationSelection] = useState<AppNotificationSelection>({ groups: [], events: [] });
  const [appNotificationState, setAppNotificationState] = useState<AppNotificationsDeveloperState | null>(null);
  const [appNotificationLoading, setAppNotificationLoading] = useState(false);
  const [appNotificationConfigurationOpen, setAppNotificationConfigurationOpen] = useState(false);
  const [clientCategory, setClientCategory] = useState<ConnectedAppCategory>("Other");
  const [clientEnableBot, setClientEnableBot] = useState(false);
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const secretCopyResetRef = useRef<number | null>(null);

  const serverId = current?.id;
  const load = useCallback(async () => {
    if (!serverId) return;
    setError("");
    setLoadFailed(false);
    try {
      const [clientsRes, nextMarketplaceClients] = await Promise.all([
        api.get("/integrations/clients"),
        // Through the cache the install card's dialog reads too (always a new read here).
        readMarketplaceRecords({ fresh: true }),
      ]);
      setClients(clientsRes.data);
      setMarketplaceClients(nextMarketplaceClients);
      // Keep an open detail modal in sync with the reloaded rows — e.g. a
      // permission-update approve must drop the pending badge instead of
      // showing a stale snapshot of the pre-review listing.
      setListingDialog((open) => {
        if (!open) return open;
        const fresh = nextMarketplaceClients
          .map((client) => mapClientToMarketplaceApp(client, formatMessage))
          .find((app) => app.id === open.listing.id || app.clientId === open.listing.clientId);
        return fresh ? { ...open, listing: fresh } : null;
      });
      // A change reloads the Marketplace's rows; not the first load, whose reads started with the page (a re-read came late, #triage:#741).
      if (loadedOnce.current) setMarketplaceReloadKey((key) => key + 1); else loadedOnce.current = true;
      setLoaded(true);
    } catch {
      setLoadFailed(true);
    }
  }, [formatMessage, serverId, setListingDialog]);

  const loadMcpApps = useCallback(async () => {
    if (!serverId) return;
    try {
      const { data } = await api.get<McpAppListResponse>("/mcp/apps");
      setMcpApps(Array.isArray(data?.apps) ? data.apps : []);
      setMcpAppsError(false);
    } catch {
      setMcpApps([]);
      setMcpAppsError(true);
    } finally {
      setMcpAppsLoaded(true);
    }
  }, [serverId]);

  // Load once per server; a locale switch (new `formatMessage`) must not refetch.
  const loadForServer = useEffectEvent(load);
  const loadMcpAppsForServer = useEffectEvent(loadMcpApps);
  useEffect(() => {
    void loadForServer();
    void loadMcpAppsForServer();
  }, [serverId]);

  useAppsScopeLink(setActiveTab);

  // Yours' "Needs confirmation" mark. Marketplace apps read it
  // from their GET /integrations/marketplace row; editable (self-built) apps,
  // which that list doesn't carry, from their own prompt-text state.
  useEffect(() => {
    if (activeTab !== "yours") return;
    let cancelled = false;
    const editableIds = clients
      .filter((client) => client.appType === "server_local" || (client.appType === "third_party_global" && canEditSourceOwnedConnectedApp(client.publishStatus)))
      .map((client) => client.id);
    const reads = editableIds.map(async (id): Promise<[string, boolean]> => {
      const { data } = await api.get(clientPromptTextPath(id));
      return [id, readClientPromptTextState(data)?.localConfirmationRequired === true];
    });
    void Promise.allSettled(reads).then((results) => {
      if (cancelled) return;
      const next: Record<string, boolean> = {};
      for (const result of results) {
        if (result.status === "fulfilled") next[result.value[0]] = result.value[1];
      }
      setTextConfirmationByClientId(next);
    });
    return () => {
      cancelled = true;
    };
  }, [activeTab, clients]);

  useEffect(() => {
    return () => {
      if (secretCopyResetRef.current) {
        window.clearTimeout(secretCopyResetRef.current);
      }
    };
  }, []);

  const resetForm = useCallback(() => {
    setClientName("");
    setClientId("");
    setClientDescription("");
    setClientWhenToUse("");
    setClientHomepageUrl("");
    setClientProfile(appProfileDraft(null));
    fillReturnUrls(null);
    setClientAgentManifestUrl("");
    setClientSetupRequired(false); setClientSetupUrl(""); setClientSetupDescription("");
    setClientAllowedScopes([...DEFAULT_DECLARED_OAUTH_SCOPES]);
    setAppNotificationSelection({ groups: [], events: [] });
    setAppNotificationState(null);
    setAppNotificationLoading(false);
    setAppNotificationConfigurationOpen(false);
    setClientCategory("Other");
    setClientEnableBot(false);
  }, [fillReturnUrls, setClientProfile]);

  const loadAppNotificationState = useCallback(async (clientId: string) => {
    setAppNotificationLoading(true);
    try {
      const { data } = await api.get(`/integrations/clients/${clientId}/app-notifications`);
      if (
        !data
        || typeof data !== "object"
        || Array.isArray(data)
        || !Array.isArray(data.current_groups)
        || !Array.isArray(data.current_events)
      ) {
        throw new Error("Invalid App Notifications settings response");
      }
      setAppNotificationState(data);
      setAppNotificationConfigurationOpen(!!data.webhook?.enabled);
      const requested = data.pending_revision ?? {
        groups: data.current_groups,
        events: data.current_events,
      };
      setAppNotificationSelection({ groups: requested.groups, events: requested.events });
    } catch (err: unknown) {
      const axiosErr = err as { response?: { data?: { error?: string } } };
      setError(axiosErr.response?.data?.error || formatMessage({ id: "settings.connectedApps.failedLoadAppNotifications" }));
    } finally {
      setAppNotificationLoading(false);
    }
  }, [formatMessage]);

  // RFC 084 §3: a listed, official or in-review App's client ID goes through review.
  const clientKeyEditable = editingClient !== null
    && !editingClient.official
    && (editingClient.publishStatus === "private" || editingClient.publishStatus === "rejected");

  // The editor's form from the App's record: the editor dialog's, or an App built here's tabs'.
  const fillEditor = useCallback((client: OAuthClientRecord) => {
    setEditingClient(client);
    setClientName(client.name);
    setClientId(client.clientId);
    setClientDescription(client.description ?? "");
    setClientWhenToUse(client.whenToUse ?? "");
    setClientHomepageUrl(client.homepageUrl ?? "");
    setClientProfile(appProfileDraft(client));
    fillReturnUrls(client);
    setClientAgentManifestUrl(client.agentManifestUrl ?? "");
    setClientSetupRequired(Boolean(client.setupUrl)); setClientSetupUrl(client.setupUrl ?? ""); setClientSetupDescription(client.setupDescription ?? "");
    setClientAllowedScopes(normalizeDeclaredOAuthScopes(client.allowedScopes));
    setAppNotificationSelection({ groups: [], events: [] });
    setAppNotificationState(null);
    setAppNotificationConfigurationOpen(false);
    setClientCategory(client.category);
    setClientEnableBot(client.enableBot === true);
    setSecretCopied(false);
    void loadAppNotificationState(client.id);
  }, [fillReturnUrls, loadAppNotificationState, setClientProfile]);
  const beginEditClient = useCallback((client: OAuthClientRecord) => {
    fillEditor(client);
    if (createdSecretClientId !== client.id) {
      setCreatedSecret(null);
      setCreatedSecretClientId(null);
    }
    setError("");
    setShowRegisterDrawer(true);
  }, [createdSecretClientId, fillEditor]);

  const closeRegisterDrawer = useCallback(() => {
    setShowRegisterDrawer(false);
    setEditingClient(null);
    setError("");
    resetForm();
  }, [resetForm]);

  // Mutation responses that are not install-joined (regenerate-secret,
  // share-link, publish/offline requests) must not erase the editor's
  // install state: an undefined botGrant means "this response didn't carry
  // the join", while an explicit value (PATCH is install-joined) wins.
  const applyUpdatedClient = useCallback((client: OAuthClientRecord) => {
    const mergeInstallState = (previous: OAuthClientRecord): OAuthClientRecord => ({
      ...(client.botGrant === undefined
        ? { ...client, installationId: previous.installationId, installStatus: previous.installStatus, botGrant: previous.botGrant, bot: previous.bot }
        : client),
      // Only GET /integrations/clients carries it, and no edit here changes it.
      linkPreviewReadOnly: previous.linkPreviewReadOnly,
      official: previous.official,
      // A response without the vouch (logo, share links) changed nothing about it.
      ...(client.serverVouched === undefined ? { serverVouched: previous.serverVouched, serverVouchedAt: previous.serverVouchedAt } : {}),
    });
    setClients((items) => items.map((item) => item.id === client.id ? mergeInstallState(item) : item));
    setEditingClient((currentClient) => currentClient?.id === client.id ? mergeInstallState(currentClient) : currentClient);
  }, []);

  const handleBotChanged = useCallback((clientRowId: string, bot: AppBotOffer) => {
    const withBot = <T extends OAuthClientRecord>(client: T): T => (client.id === clientRowId ? { ...client, bot } : client);
    setMarketplaceClients((items) => items.map(withBot));
    setClients((items) => items.map(withBot));
    void load();
  }, [load]);
  const {
    botBusyClientId, botRemoveTarget, setBotRemoveTarget, handleInstalledBotAction, handleCloseBotRemove, handleConfirmBotRemove,
  } = useInstalledAppBot({ setError, onBotChanged: handleBotChanged });
  const openProfile = useProfileStore((s) => s.openProfile);

  const handleEnableBotCheckedChange = useCallback((checked: boolean | "indeterminate") => {
    setClientEnableBot(checked === true);
  }, []);

  const saveAppNotificationPermissions = useCallback(async (clientRowId: string) => {
    await api.put(`/integrations/clients/${clientRowId}/app-notifications/permissions`, {
      groups: appNotificationSelection.groups,
      events: appNotificationSelection.events,
    });
  }, [appNotificationSelection]);

  const appNotificationRequestChanged = useCallback(() => {
    if (!appNotificationState) return appNotificationSelection.groups.length > 0 || appNotificationSelection.events.length > 0;
    const requested = appNotificationState.pending_revision ?? {
      groups: appNotificationState.current_groups,
      events: appNotificationState.current_events,
    };
    return requested.groups.join("\0") !== appNotificationSelection.groups.join("\0")
      || requested.events.join("\0") !== appNotificationSelection.events.join("\0");
  }, [appNotificationSelection, appNotificationState]);

  // Saves an App built here (the editor edits one; new Apps come from Build your own, #wg-apps-ux:#54).
  const handleSaveClient = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (!serverId || !editingClient || clientProfileInvalid) return; // An invalid profile field says what to change under it.
    if (isAppWhenToUseTooLong(clientWhenToUse)) {
      setError(formatMessage({ id: "settings.connectedApps.whenToUseTooLong" }, { limit: APP_WHEN_TO_USE_MAX_CODE_POINTS }));
      return;
    }
    if (clientSetupRequired) {
      try { if (!normalizeAppSetupUrl(clientSetupUrl)) throw new Error("missing setup URL"); }
      catch { setError(formatMessage({ id: "appSetup.invalidUrl" })); return; }
    }
    if (!checkReturnUrls()) { setError(formatMessage({ id: "apps.detail.own.redirects.fixFirst" })); return; } // And under its URL.
    setSubmitting(true);
    setSavingClientId(editingClient.id);
    setError("");
    try {
      const { data } = await api.patch(`/integrations/clients/${editingClient.id}`, {
        name: clientName,
        description: clientDescription || null,
        whenToUse: clientWhenToUse || null,
        homepageUrl: clientHomepageUrl || null, ...appProfileChanges(clientProfile, editingClient),
        ...returnUrlEdit(true), // The whole list.
        agentManifestUrl: clientAgentManifestUrl || null,
        setupUrl: clientSetupRequired ? clientSetupUrl : null,
        setupDescription: clientSetupRequired ? clientSetupDescription : null,
        allowedScopes: editorAllowedScopesToSave(clientAllowedScopes, editingClient.allowedScopes),
        category: clientCategory,
        enableBot: clientEnableBot,
        // A new client id for an unpublished App (RFC 084); unchanged it does nothing on the server.
        // Left empty, the App keeps the id it has.
        ...(clientKeyEditable && clientId.trim() ? { clientId: clientId.trim() } : {}),
      });
      applyUpdatedClient(data); fillReturnUrls(data); // The list as the server stored it (canonical, no empty boxes).
      const notificationsChanged = appNotificationState && appNotificationRequestChanged();
      if (notificationsChanged) await saveAppNotificationPermissions(editingClient.id);
      // The dialog closes; an App built here's tab stays, its form now what was saved.
      if (showRegisterDrawer) closeRegisterDrawer();
      else if (notificationsChanged) void loadAppNotificationState(editingClient.id);
    } catch (err: any) {
      if (showReturnUrlRefusal(err)) { setError(formatMessage({ id: "apps.detail.own.redirects.fixFirst" })); return; } // And on its URL.
      setError(err.response?.data?.error || formatMessage({ id: "settings.connectedApps.failedUpdateApp" }));
    } finally {
      setSubmitting(false);
      setSavingClientId(null);
    }
  }, [
    appNotificationRequestChanged,
    appNotificationState,
    applyUpdatedClient,
    clientKeyEditable,
    clientAgentManifestUrl,
    clientSetupRequired, clientSetupUrl, clientSetupDescription,
    clientAllowedScopes,
    clientCategory,
    clientDescription,
    clientEnableBot,
    clientHomepageUrl,
    clientId,
    clientName, clientProfile, clientProfileInvalid,
    checkReturnUrls, fillReturnUrls, returnUrlEdit, showReturnUrlRefusal,
    clientWhenToUse,
    closeRegisterDrawer,
    editingClient,
    formatMessage,
    loadAppNotificationState,
    saveAppNotificationPermissions,
    serverId, showRegisterDrawer,
  ]);

  const handleCopyCreatedSecret = useCallback(async () => {
    if (!createdSecret) return;
    setError("");
    try {
      await navigator.clipboard.writeText(createdSecret);
      setSecretCopied(true);
      if (secretCopyResetRef.current) {
        window.clearTimeout(secretCopyResetRef.current);
      }
      secretCopyResetRef.current = window.setTimeout(() => {
        setSecretCopied(false);
        secretCopyResetRef.current = null;
      }, 1500);
    } catch (err: any) {
      setError(err?.message || formatMessage({ id: "settings.connectedApps.failedCopySecret" }));
    }
  }, [createdSecret, formatMessage]);

  const handleRegenerateClientSecret = useCallback(async (client: OAuthClientRecord) => {
    setRegeneratingClientId(client.id);
    setError("");
    try {
      const { data } = await withSecondFactorStepUp(() => api.post(`/integrations/clients/${client.id}/regenerate-secret`), "secret");
      applyUpdatedClient(data.client);
      setCreatedSecret(data.clientSecret);
      setCreatedSecretClientId(data.client.id);
      setSecretCopied(false);
    } catch (err: unknown) {
      if (isSecondFactorStepUpCancelled(err)) return;
      const axiosErr = err as { response?: { data?: { error?: string } } };
      setError(axiosErr.response?.data?.error || formatMessage({ id: "settings.connectedApps.regenerateSecretFailed" }));
      throw err;
    } finally {
      setRegeneratingClientId(null);
    }
  }, [applyUpdatedClient, formatMessage]);

  const handleLogoFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!editingClient || !file) return;
    setLogoUploading(true);
    setError("");
    try {
      const formData = new FormData();
      formData.append("logo", file);
      const { data } = await api.post(`/integrations/clients/${editingClient.id}/logo`, formData);
      applyUpdatedClient(data);
    } catch (err: any) {
      setError(err.response?.data?.error || formatMessage({ id: "settings.connectedApps.failedUploadLogo" }));
    } finally {
      setLogoUploading(false);
      event.target.value = "";
    }
  };

  const handleClearLogo = useCallback(async () => {
    if (!editingClient) return;
    setLogoUploading(true);
    setError("");
    try {
      const { data } = await api.delete(`/integrations/clients/${editingClient.id}/logo`);
      applyUpdatedClient(data);
    } catch (err: any) {
      setError(err.response?.data?.error || formatMessage({ id: "settings.connectedApps.failedResetLogo" }));
    } finally {
      setLogoUploading(false);
    }
  }, [applyUpdatedClient, editingClient, formatMessage]);

  const editingClientId = editingClient?.id;
  const deletedAppDetailOpen = installedDetail?.app.id;
  const handleDeleteClient = useCallback(async (client: ServerRegisteredApp) => {
    await api.delete(`/integrations/clients/${client.id}`);
    setClients((items) => items.filter((item) => item.id !== client.id));
    if (editingClientId === client.id) {
      closeRegisterDrawer();
    }
    // Deleted from its own detail's Sharing tab: the detail closes with it.
    if (deletedAppDetailOpen === client.id) {
      closeDetail();
      void load();
    }
  }, [closeDetail, closeRegisterDrawer, deletedAppDetailOpen, editingClientId, load]);

  const handleRequestPublish = useCallback(async (client: ServerRegisteredApp) => {
    if (isAppWhenToUseTooLong(clientWhenToUse)) {
      setError(formatMessage({ id: "settings.connectedApps.whenToUseTooLong" }, { limit: APP_WHEN_TO_USE_MAX_CODE_POINTS }));
      return;
    }
    if (!checkReturnUrls()) { setError(formatMessage({ id: "apps.detail.own.redirects.fixFirst" })); return; } // Saved first, as the form has them.
    setSavingClientId(client.id);
    setError("");
    try {
      await api.patch(`/integrations/clients/${client.id}`, {
        name: clientName,
        description: clientDescription || null,
        whenToUse: clientWhenToUse || null,
        homepageUrl: clientHomepageUrl || null, ...appProfileChanges(clientProfile, client),
        ...returnUrlEdit(true),
        agentManifestUrl: clientAgentManifestUrl || null,
        allowedScopes: editorAllowedScopesToSave(clientAllowedScopes, client.allowedScopes),
        category: clientCategory,
        enableBot: clientEnableBot,
      });
      const { data } = await api.post(`/integrations/clients/${client.id}/request-publish`);
      applyUpdatedClient(data);
    } catch (err: any) {
      setError(showReturnUrlRefusal(err) ? formatMessage({ id: "apps.detail.own.redirects.fixFirst" }) : err.response?.data?.error || formatMessage({ id: "settings.connectedApps.failedRequestPublish" }));
    } finally {
      setSavingClientId(null);
    }
  }, [
    applyUpdatedClient,
    clientAgentManifestUrl,
    clientAllowedScopes,
    clientCategory,
    clientEnableBot,
    clientDescription,
    clientHomepageUrl,
    clientName, clientProfile,
    checkReturnUrls, returnUrlEdit, showReturnUrlRefusal,
    clientWhenToUse,
    formatMessage,
  ]);

  // A publish request still waiting for review can be withdrawn: the app goes
  // back to private and keeps its registration, credentials and installs.
  const handleWithdrawPublish = useCallback(async (client: ServerRegisteredApp) => {
    setSavingClientId(client.id);
    setError("");
    try {
      const { data } = await api.post(`/integrations/clients/${client.id}/withdraw-publish`);
      applyUpdatedClient(data);
    } catch (err: unknown) {
      const axiosErr = err as { response?: { data?: { error?: string } } };
      setError(axiosErr.response?.data?.error || formatMessage({ id: "settings.connectedApps.editor.withdrawPublishFailed" }));
    } finally {
      setSavingClientId(null);
    }
  }, [applyUpdatedClient, formatMessage]);

  const handleRequestOffline = useCallback(async (client: ServerRegisteredApp) => {
    setSavingClientId(client.id);
    setError("");
    try {
      const { data } = await api.post(`/integrations/clients/${client.id}/request-unpublish`);
      applyUpdatedClient(data);
      setOfflineRequestTarget(null);
    } catch (err: unknown) {
      const axiosErr = err as { response?: { data?: { error?: string } } };
      setError(axiosErr.response?.data?.error || formatMessage({ id: "settings.connectedApps.marketplaceReviewFailed" }));
    } finally {
      setSavingClientId(null);
    }
  }, [applyUpdatedClient, formatMessage]);

  // f4: "Also add @bot" in the install dialog, checked for each App opened.
  const [installBotChoice, setInstallBotChoice] = useState<{ listingId: string; checked: boolean } | null>(null);
  const installWithBot = useCallback(
    (listingId: string) => (installBotChoice?.listingId === listingId ? installBotChoice.checked : true),
    [installBotChoice],
  );
  const handleInstallMarketplaceApp = useCallback(async (listing: ConnectedAppListing, agentAccess?: ConnectedAppListing["agentAccessDefault"]) => {
    setSavingClientId(listing.id);
    setError("");
    try {
      // Approving an app needs a sign-in that passed the second step: "Verify it's you", then once more.
      const { data } = await withSecondFactorStepUp(() => api.post<{ warnings?: string[] } | undefined>(
        `/integrations/marketplace/${listing.id}/install`,
        {
          ...expectedAppPermissionsBody(effectiveAllowedOAuthScopes(listing.allowedScopes), listing.appNotificationGroups),
          // Installing also confirms the agent prompt text shown in the detail.
          ...expectedTextRevisionBody(listing.promptTextRevisionId),
          // Unchecked declines the bot here ("revoked"), so this Server isn't asked again.
          ...(listing.bot ? { bot: installWithBot(listing.id) } : {}), ...(agentAccess ? { agentAccess } : {}),
        },
      ), "appAccess");
      // Its setup step is in its details (with their address); with none, or added for selected agents (below), it closes.
      // On the Apps page that is its installed detail (#wg-apps-ux:#24), whose banner has the setup step.
      if (listing.setupUrl && agentAccess !== "selected" && !addressed) {
        setListingDialog({ kind: "detail", listing: { ...listing, installed: true } });
      } else {
        closeDetail();
      }
      await load();
      if (agentAccess === "selected" || (listing.setupUrl && addressed)) openAddress({ kind: "installed", id: listing.id }); // On its agent list (#proj-apps:#102).
      // The install went through; only the bot didn't join (its handle is taken).
      if (listing.bot && data?.warnings?.includes(APP_BOT_HANDLE_CONFLICT)) {
        setError(formatMessage({ id: "settings.connectedApps.appIdentity.handleConflict" }, { handle: listing.bot.handle }));
      }
    } catch (err: any) {
      // "Verify it's you" closed: nothing was installed, nothing to report.
      if (isSecondFactorStepUpCancelled(err)) return;
      if (isAppPermissionsChangedError(err)) {
        // The 409 carries the app's current set (and its current text): show
        // it in place, so the next click sends what the admin now sees.
        // Without them, load() refreshes the open listing.
        const set = appPermissionsChangedCurrentSet(err);
        const text = appTextChangedCurrent(err, listing.promptTextRevisionId);
        const record = marketplaceClients.find((client) => client.id === listing.id);
        if (record && set && (!text || text.fields)) {
          const next: MarketplaceOAuthClientRecord = {
            ...record,
            allowedScopes: set.scopes,
            appNotificationGroups: set.groups as MarketplaceOAuthClientRecord["appNotificationGroups"],
            ...(text?.fields ? { ...text.fields, promptTextRevisionId: text.revisionId } : {}),
          };
          setMarketplaceClients((items) => items.map((client) => (client.id === next.id ? next : client)));
          setListingDialog((open) => (open?.listing.id === next.id
            ? { ...open, listing: { ...mapClientToMarketplaceApp(next, formatMessage), installed: open.listing.installed } }
            : open));
        } else {
          await load();
        }
        // Nothing was added: say what changed, so the list above is read again
        // before the next Add (the confirmation's standing line no longer explains this case).
        setError(text
          ? formatMessage({ id: "appPromptText.textChanged" })
          : formatMessage({ id: "apps.detail.addPermissionsChanged" }, { app: listing.name }));
        return;
      }
      if (isExpectedPermissionsRequiredError(err)) {
        setError(formatMessage({ id: "appPermissionSet.reloadRequired" }));
        return;
      }
      setError(err.response?.data?.error || formatMessage({ id: "settings.connectedApps.failedInstall" }));
    } finally {
      setSavingClientId(null);
    }
  }, [addressed, closeDetail, openAddress, formatMessage, installWithBot, load, marketplaceClients, setListingDialog]);

  const handleUninstallMarketplaceApp = useCallback(async (app: InstalledConnectedApp | ConnectedAppListing) => {
    setSavingClientId(app.id);
    setError("");
    try {
      await api.delete(`/integrations/marketplace/${app.id}/install`);
      // Asked from its details (installed, or its listing): they close with the App gone.
      closeDetail();
      setMarketplaceUninstallTarget(null);
      await load();
    } catch (err: any) {
      setError(err.response?.data?.error || formatMessage({ id: "settings.connectedApps.failedUninstall" }));
    } finally {
      setSavingClientId(null);
    }
  }, [closeDetail, formatMessage, load]);

  const registeredApps = clients.map(mapClientToRegisteredApp);
  const editableSourceOwnedClientIds = new Set(registeredApps
    .filter((app) => app.appType === "server_local" || (app.appType === "third_party_global" && canEditSourceOwnedConnectedApp(app.status)))
    .map((app) => app.id));
  // This Server's own Apps it has an installation of (GET /integrations/clients
  // joins it), the same rule as another Server's App with an installedAt.
  const ownAppsInstalledHere = new Set(clients.filter((client) => client.installationId).map((client) => client.id));
  // Every App this Server uses or builds, as an installed-app entry: what the
  // installed detail (permissions, the App's bot) opens on.
  const connectedAppEntries: InstalledConnectedApp[] = [
    ...marketplaceClients.filter((app) => app.installedAt && !editableSourceOwnedClientIds.has(app.id)).map((app) => ({
      id: app.id,
      clientId: app.clientId,
      name: renderMarketplaceText("app_name", app.name),
      developer: renderMarketplaceText("developer_name", app.publisherServerName ?? app.publisherName ?? formatMessage({ id: "settings.connectedApps.thirdPartyDeveloper" })),
      description: renderMarketplaceText("description", app.description),
      homepageUrl: app.homepageUrl,
      setupUrl: app.setupUrl, setupDescription: app.setupDescription,
      homepageDomain: getDomainFromUrl(app.homepageUrl),
      callbackDomain: getDomainFromUrl(app.returnUrl),
      logoUrl: app.logoUrl,
      defaultLogoSeed: app.clientId,
      origin: "marketplace" as const,
      privateShared: app.privateShared,
      editable: false,
      official: app.official,
      category: app.category,
      publishStatus: app.publishStatus ?? null,
      allowedScopes: app.allowedScopes,
      promptTextConfirmationRequired: app.promptTextConfirmationRequired === true,
      permissionApprovalRequired: app.permissionApprovalRequired === true,
      needsAdminReview: app.needsAdminReview === true,
      bot: app.bot,
      agentAccess: app.agentAccess,
      whenToUse: app.whenToUse ? renderMarketplaceText("when_to_use", app.whenToUse) : null,
      dataAccessSummary: app.dataAccessSummary ? renderMarketplaceText("data_access", app.dataAccessSummary) : null, privacyPolicyUrl: app.privacyPolicyUrl, supportUrl: app.supportUrl, examples: app.examples?.map((example) => renderMarketplaceText("example", example)),
      updatedAt: app.updatedAt,
    })),
    ...registeredApps.filter((app) => editableSourceOwnedClientIds.has(app.id)).map((app) => ({
      id: app.id,
      clientId: app.clientId,
      name: app.name,
      developer: current?.name || formatMessage({ id: "settings.connectedApps.thisServer" }),
      description: app.description,
      homepageUrl: app.homepageUrl,
      setupUrl: app.setupUrl, setupDescription: app.setupDescription,
      homepageDomain: getDomainFromUrl(app.homepageUrl),
      callbackDomain: getDomainFromUrl(app.returnUrl),
      logoUrl: app.logoUrl,
      defaultLogoSeed: app.defaultLogoSeed,
      origin: "private" as const,
      privateShared: false,
      editable: true,
      official: false,
      category: app.category,
      publishStatus: app.status,
      allowedScopes: app.allowedScopes,
      sourceClientId: app.id,
      promptTextConfirmationRequired: textConfirmationByClientId[app.id] === true,
      // This Server's own installation of its App: the same list row (and
      // the same rule as the notice count) as another Server's App.
      permissionApprovalRequired: marketplaceClients.some((client) => client.id === app.id && client.permissionApprovalRequired === true),
      installedHere: ownAppsInstalledHere.has(app.id),
      needsAdminReview: app.needsAdminReview === true
        || marketplaceClients.some((client) => client.id === app.id && client.needsAdminReview === true),
      bot: app.bot,
      agentAccess: app.agentAccess,
      whenToUse: app.whenToUse,
      dataAccessSummary: app.dataAccessSummary, privacyPolicyUrl: app.privacyPolicyUrl, supportUrl: app.supportUrl, examples: app.examples,
      updatedAt: app.updatedAt,
    })),
  ];
  // What is installed here (Apps v4 D3): another Server's App, or one built
  // here once this Server has installed it. These open the installed detail.
  const installedApps = connectedAppEntries.filter((app) => !app.editable || app.installedHere === true);
  const permissionUpdatesCount = installedApps.filter((app) => app.permissionApprovalRequired).length;
  // The open installed App: as it opened, or, for an App built here, as the list now has it (a save on its tabs shows at once).
  const openedApp = installedDetail?.app ?? null;
  const selectedInstalledApp = openedApp?.editable ? connectedAppEntries.find((app) => app.id === openedApp.id) ?? openedApp : openedApp;
  // An App built here, opened by someone who can change it (as the old Edit): its editor is on its tabs (D22).
  const ownEditClient = canManage && selectedInstalledApp?.editable
    ? clients.find((client) => client.id === (selectedInstalledApp.sourceClientId ?? selectedInstalledApp.id)) ?? null
    : null;
  // Its form is filled from the App's record when a tab after Overview first opens (Overview reads nothing more), for
  // this opening; while the editor dialog has the form (a new App), or once it closed, the detail is on Overview.
  const inlineEditing = ownEditClient !== null && !showRegisterDrawer && inlineFilledFor === installedDetail && editingClient?.id === ownEditClient.id;
  const shownOwnTab: OwnAppTab = inlineEditing && ownTab && ownTab.detail === installedDetail ? ownTab.tab : "overview";
  // Card buttons (RFC 076 §17, #proj-apps:#73), read while the editor is open; the installed App's page has its own.
  const cardButtons = useOwnServerCardButtons((showRegisterDrawer || inlineEditing) && editingClient ? editingClient.id : null);
  const cardButtonsShown = !!cardButtons.view;
  // Private network access (#proj-apps:#169), read again when what decides it changes (its manifest URL, its sharing).
  const privateNetwork = useAppPrivateNetworkAccess((showRegisterDrawer || inlineEditing) && editingClient ? editingClient.id : null, editingClient ? [editingClient.appType, editingClient.publishStatus, editingClient.agentManifestUrl, editingClient.homepageUrl, editingClient.returnUrl].join("|") : undefined);
  // Yours: every App this Server has, once each (today's Installed and
  // Developer lists merged), those that need someone first.
  const appViewContext = useMemo(() => ({ serverId, canManage }), [canManage, serverId]);
  const yoursApps = buildYoursApps({
    installedApps,
    appEntries: connectedAppEntries,
    serviceItems: mcpApps,
    serviceRow: (app) => mcpAppAsConnectedApp(app, formatMessage),
    registeredApps,
    clients,
    marketplaceClients,
    context: appViewContext,
  });
  const filteredYoursApps = filterYoursApps(yoursApps, filters.search, filters.origin);
  // "Built in-house · by": from the Server's people already read, no request of its own.
  const members = useServerStore((s) => s.members);
  const makerNames = useMemo(() => appMakerNames(members), [members]);
  const yoursCount = yoursApps.length;
  // The connected services are part of Yours' count once they are read (or known to be none for this viewer).
  const yoursServicesKnown = canOpenMcpApps ? mcpAppsLoaded || mcpAppsError : mcpPersonalAccounts.resolved;
  // Every segment of the scope carries its count (Raft DS › Page structure): Discover's is its listings' total, read on the Apps page only, for the people who have Discover.
  const marketplaceTotal = useMarketplaceListingsTotal(marketplaceReloadKey, variant === "page" && canManage);
  // "Recommended for {server}": at the top of the page's Discover (members have none), unfiltered, once loaded.
  const showRecommendations = variant === "page" && activeTab === "discover" && !hasActiveAppsFilters(filters, "discover") && loaded && !loadFailed;
  const recommendations = useMemo(
    () => (showRecommendations ? appRecommendations(marketplaceClients, serverId) : []),
    [marketplaceClients, serverId, showRecommendations],
  );
  // A member's page has Yours alone: the toolbar then draws no scope switch.
  const connectedAppsTabOptions = useMemo(() => [
    { value: "yours" as const, label: formatMessage({ id: "apps.scope.yours" }), count: yoursCount, testId: "connected-apps-tab-yours", countTestId: "connected-apps-tab-yours-count" },
    ...(canManage
      ? [{ value: "discover" as const, label: formatMessage({ id: "apps.scope.discover" }), count: marketplaceTotal, testId: "connected-apps-tab-discover", countTestId: "connected-apps-tab-discover-count" }]
      : []),
  ], [canManage, formatMessage, marketplaceTotal, yoursCount]);
  const publishCategoryItems = useMemo(() => CONNECTED_APP_PUBLISH_CATEGORY_OPTIONS.map((option) => ({
    value: option.value,
    label: formatMessage({ id: CONNECTED_APP_CATEGORY_LABEL_ID[option.value] }),
  })), [formatMessage]);
  const connectedAppsErrorSurface = getConnectedAppsErrorSurface(
    error,
    selectedListing,
    showRegisterDrawer,
    deleteClientTarget,
    offlineRequestTarget,
    marketplaceUninstallTarget,
  );
  const clientSecretReveal = createdSecret ? <ClientSecretReveal secret={createdSecret} copied={secretCopied} onCopy={handleCopyCreatedSecret} /> : null;

  const profileStatus = formatMessage({ id: clientName.trim() && clientDescription.trim() && clientHomepageUrl.trim()
    ? "settings.connectedApps.editor.status.complete"
    : "settings.connectedApps.editor.status.needsDetails" });
  const loginStatus = formatMessage({ id: clientReturnUrl.trim()
    ? "settings.connectedApps.editor.status.oauthReady"
    : "settings.connectedApps.editor.status.loginOptional" });
  // On an App built here's tabs every checked line counts (the fixed sign-in lines, the scopes it adds, the data groups).
  const appPermissionsStatus = formatMessage({ id: "settings.connectedApps.appPermissions.selectionCount" }, { count: inlineEditing ? ownAppCheckedPermissionCount(clientAllowedScopes, appNotificationSelection.groups) : appNotificationSelection.groups.length });
  const notificationsStatus = appNotificationLoading
    ? formatMessage({ id: "common.loadingLabel" })
    : formatMessage({ id: appNotificationState?.webhook?.enabled
        ? "settings.connectedApps.editor.status.enabled"
        : appNotificationConfigurationOpen
          ? "settings.connectedApps.editor.status.setup"
          : "settings.connectedApps.editor.status.off" });
  const distributionStatus = formatMessage({ id: connectedAppDistributionStatus(editingClient?.publishStatus ?? null) });
  // The editor's section list, in the order the sections are drawn (a new
  // app's form stops before Distribution and the Danger zone).
  const appEditorSections = useMemo(() => [
    { id: "connected-app-editor-profile", label: formatMessage({ id: "settings.connectedApps.section.profile" }) },
    { id: "connected-app-editor-privacy", label: formatMessage({ id: "settings.connectedApps.section.privacy" }) },
    { id: "connected-app-editor-login", label: formatMessage({ id: "settings.connectedApps.section.loginWithRaft" }) },
    ...(editingClient ? [{ id: "connected-app-editor-redirects", label: formatMessage({ id: "apps.detail.own.redirects.title" }) }] : []),
    { id: "connected-app-editor-setup", label: formatMessage({ id: "appSetup.title" }) },
    { id: "connected-app-editor-permissions", label: formatMessage({ id: "settings.connectedApps.section.appPermissions" }) },
    { id: "connected-app-editor-notifications", label: formatMessage({ id: "settings.connectedApps.section.webhook" }) },
    ...(editingClient
      ? [
        ...(privateNetwork.view ? [{ id: "connected-app-editor-private-network", label: formatMessage({ id: "settings.connectedApps.privateNetwork.title" }) }] : []),
        ...(cardButtonsShown ? [{ id: "connected-app-editor-card-buttons", label: formatMessage({ id: "settings.connectedApps.cardButtons.title" }) }] : []),
        { id: "connected-app-editor-distribution", label: formatMessage({ id: "settings.connectedApps.section.distribution" }) },
        { id: "connected-app-editor-danger", label: formatMessage({ id: "settings.connectedApps.section.dangerZone" }) },
      ]
      : []),
  ], [cardButtonsShown, editingClient, formatMessage, privateNetwork.view]);
  const handleFiltersChange = useCallback((patch: Partial<AppsFilters>) => setFilters((current) => ({ ...current, ...patch })), []);
  const clearFilters = useCallback(() => setFilters(DEFAULT_APPS_FILTERS), []);
  // The bot add link (?app_bot=) opens the same detail, marked as opened from the link, at the App's own address
  // in place of the link's (useAppBotLink).
  const showAppBotLinkTarget = useCallback((app: InstalledConnectedApp | undefined) => {
    setActiveTab("yours");
    clearFilters();
    setError("");
    if (app) {
      setOpenDetail({ kind: "installed", app, fromLink: true });
      if (addressed) openAddress({ kind: "installed", id: app.id }, { replace: true });
    } else {
      closeDetail();
    }
  }, [addressed, clearFilters, closeDetail, openAddress, setOpenDetail]);
  // A card (or a step that names an App): its detail, at its address. `replace`: a link opened it. `tab`: an App
  // built here opens on that tab for someone who can change it (D22).
  const openInstalledApp = useCallback((app: InstalledConnectedApp, { replace = false, tab }: { replace?: boolean; tab?: OwnAppTab } = {}) => {
    setError("");
    const detail: OpenAppDetail = { kind: "installed", app, fromLink: false };
    setOpenDetail(detail);
    const client = tab && canManage && app.editable ? clients.find((record) => record.id === (app.sourceClientId ?? app.id)) : undefined;
    if (tab && client) {
      fillEditor(client);
      setInlineFilledFor(detail);
    }
    setOwnTab(tab && client ? { detail, tab } : null);
    if (addressed) openAddress({ kind: "installed", id: app.id }, { replace });
  }, [addressed, canManage, clients, fillEditor, openAddress, setOpenDetail]);
  const handleOpenInstalledApp = useCallback((app: InstalledConnectedApp) => openInstalledApp(app), [openInstalledApp]);
  const botLink = useAppBotLink({ loaded, installedApps, show: showAppBotLinkTarget, addressed, closeDetail: leaveDetail });
  // And the first waiting app's review, as its card's button: switching to the list alone did nothing there (#triage:#156).
  // From the notification's link (?permission_updates=1) the App's address takes the link's place.
  const showPermissionUpdates = useCallback((fromLink: boolean) => {
    setActiveTab("yours");
    clearFilters();
    const waiting = installedApps.find((app) => app.permissionApprovalRequired);
    if (waiting) openInstalledApp(waiting, { replace: fromLink });
  }, [clearFilters, installedApps, openInstalledApp]);
  const handleShowPermissionUpdates = useCallback(() => showPermissionUpdates(false), [showPermissionUpdates]);
  const handleBrowseMarketplace = useCallback(() => {
    setActiveTab("discover");
    clearFilters();
  }, [clearFilters]);
  const handleTabChange = useCallback((value: ConnectedAppsTab) => setActiveTab(value), []);
  const retryLoad = useCallback(() => { void load(); void loadMcpApps(); }, [load, loadMcpApps]);
  // A notification link is a navigation event (again once loaded: the waiting app is known then); later choices stay local.
  const showPermissionUpdatesFromLink = useCallback(() => showPermissionUpdates(true), [showPermissionUpdates]);
  const openPermissionUpdatesFromLocation = useEffectEvent(showPermissionUpdatesFromLink);
  useEffect(() => {
    if (new URLSearchParams(location.search).get("permission_updates") === "1") openPermissionUpdatesFromLocation();
  }, [location.search, loaded]);
  // Back, Forward, a reload or a link: the address's App opens (on Yours for an installed one).
  const showLinkedApp = useCallback(() => {
    setActiveTab("yours");
    clearFilters();
    setError("");
  }, [clearFilters]);
  const linkedListings = useMemo(() => (serverId
    ? marketplaceClients.filter((app) => isMarketplaceTabClient(app, serverId)).map((client) => mapClientToMarketplaceApp(client, formatMessage))
    : []), [formatMessage, marketplaceClients, serverId]);
  useAppDetailFromAddress({
    state: { openDetail, setOpenDetail, addressed, detailTarget, detailKey, leaveAddress, openAddress },
    loaded, installedApps, listings: linkedListings, onInstalledShown: showLinkedApp, onListingShown: setError,
    // A viewer who can't open MCP Apps (a member with the flag off, once that is known) has none: a link leaves.
    services: canOpenMcpApps ? (mcpAppsLoaded ? mcpApps : null) : mcpPersonalAccounts.resolved ? NO_MCP_APPS : null, canManageServices: canManage,
  });
  const handleInstalledAccessState = useCallback((state: AppNotificationsInstallationState, appId: string) => {
    setInstalledAccess({
      appId,
      access: {
        approvedScopes: state.approved_scopes ?? [],
        approvedGroups: state.approved_groups ?? [],
        pendingGroups: state.approval_required ? state.requested_groups ?? [] : null,
        pendingScopes: state.approval_required ? state.requested_scopes ?? [] : null,
      },
    });
  }, []);
  const handleInstalledApprovalUpdated = useCallback(async ({ actionEndpoint }: { actionEndpoint: boolean }) => {
    if (actionEndpoint) setInstalledReads((reads) => ({ ...reads, cardButtons: reads.cardButtons + 1 }));
    notifyAppPermissionUpdatesChanged(serverId);
    await load();
  }, [load, serverId]);
  // The server's allow and withdraw announce permission-updates:changed themselves (the notice reads on it).
  const handleInstalledCardButtonsChanged = useCallback(() => {
    setInstalledReads((reads) => ({ ...reads, permissions: reads.permissions + 1 }));
    void load();
  }, [load]);
  // A card's Review: today's review of what waits. A permission update, and
  // another Server's App's agent text, are approved in the installed detail;
  // the agent text of an App built here is confirmed on its detail's Profile tab (its editor's Profile).
  const handleReviewInstalledApp = useCallback((app: InstalledConnectedApp) => {
    openInstalledApp(app, app.editable && !app.permissionApprovalRequired && app.promptTextConfirmationRequired ? { tab: "profile" } : {});
  }, [openInstalledApp]);
  // An App built here's tabs (D22): Overview again (its editor's "Open details"), or another tab, for this opening.
  const handleShowOwnOverview = useCallback(() => setOwnTab(null), []);
  const handleOwnTabChange = useCallback((tab: string) => {
    if (!installedDetail || !ownEditClient || !isOwnAppTab(tab)) return;
    if (tab !== "overview" && !inlineEditing) {
      fillEditor(ownEditClient);
      setInlineFilledFor(installedDetail);
    }
    setOwnTab({ detail: installedDetail, tab });
  }, [fillEditor, inlineEditing, installedDetail, ownEditClient]);
  const ownAppName = ownEditClient ? selectedInstalledApp?.name ?? "" : null;
  const ownTabs = useMemo(() => (ownAppName === null ? undefined : { value: shownOwnTab, onValueChange: handleOwnTabChange, list: <OwnAppTabsList appName={ownAppName} /> }), [handleOwnTabChange, ownAppName, shownOwnTab]);
  // Its Cards and links tab turns its buttons on or off: Overview's Card buttons row and Approve update read again.
  const handleOwnCardButtonsChanged = useCallback(() => {
    setInstalledReads((reads) => ({ permissions: reads.permissions + 1, cardButtons: reads.cardButtons + 1 }));
    void load();
  }, [load]);
  const { allow: allowCardButtons, withdraw: withdrawCardButtons } = cardButtons;
  const handleOwnCardButtonsAllow = useCallback(async (actionEndpoint: string) => {
    const outcome = await allowCardButtons(actionEndpoint);
    handleOwnCardButtonsChanged();
    return outcome;
  }, [allowCardButtons, handleOwnCardButtonsChanged]);
  const handleOwnCardButtonsWithdraw = useCallback(async () => {
    await withdrawCardButtons();
    handleOwnCardButtonsChanged();
  }, [handleOwnCardButtonsChanged, withdrawCardButtons]);
  const viewerId = useAuthStore((s) => s.user?.id ?? null);
  const handleRequestMarketplaceUninstall = useCallback((app: InstalledConnectedApp | ConnectedAppListing) => {
    setError("");
    setMarketplaceUninstallTarget(app);
  }, []);
  // Uninstall left the card: the installed detail of another Server's App offers it.
  const handleRequestUninstallSelectedInstalledApp = useCallback(() => {
    if (selectedInstalledApp) handleRequestMarketplaceUninstall(selectedInstalledApp);
  }, [handleRequestMarketplaceUninstall, selectedInstalledApp]);
  // The open installed App's bot and agent access, read live from the lists
  // (not the snapshot taken when the modal opened), so an add or a removal shows at once.
  const selectedInstalledAppId = selectedInstalledApp?.id ?? null;
  const selectedInstalledEntry = selectedInstalledAppId
    ? connectedAppEntries.find((app) => app.id === selectedInstalledAppId) ?? null
    : null;
  const selectedInstalledBot = selectedInstalledEntry?.bot ?? null;
  // The account the open App posts as, while it is added or offered (its Privacy card says what it reads).
  const selectedSenderHandle = selectedInstalledBot && selectedInstalledBot.grant !== "revoked" ? selectedInstalledBot.handle : null;
  const selectedSender = useMemo(() => (selectedSenderHandle ? { handle: selectedSenderHandle } : null), [selectedSenderHandle]);
  // The open App's Card buttons row's read (owners and admins), here so Remove says its cards stop only while its buttons answer.
  const selectedCardButtons = useOwnServerCardButtons(canManage ? selectedInstalledAppId : null, { installed: true, reloadToken: installedReads.cardButtons });
  const selectedCardsRespond = cardButtonsRespond(selectedCardButtons.view);
  const { detail: memberDetail, access: memberAccess } = useInstalledAppDetail(canManage ? null : selectedInstalledAppId);
  // The open App's record (who can use it reads it), and who makes it, under its name (App detail v6): an App built
  // here as its card says it ("Built in-house · by jzm"), another's by its developer ("By Botiverse").
  const selectedInstalledRecord = selectedInstalledAppId ? [...clients, ...marketplaceClients].find((record) => record.id === selectedInstalledAppId) : undefined;
  const selectedBuiltHere = selectedInstalledRecord ? raftAppOrigin(selectedInstalledRecord, serverId) === "internal" : selectedInstalledApp?.editable === true;
  const selectedMakerName = selectedBuiltHere && selectedInstalledRecord ? makerNames.get(selectedInstalledRecord.createdByUserId) ?? null : null;
  const selectedInstalledMaker = !selectedInstalledApp ? null
    : selectedBuiltHere ? builtHereSource(selectedMakerName, formatMessage)
    : formatMessage({ id: "apps.detail.byDeveloper" }, { developer: selectedInstalledApp.developer });
  // What removing it does (Remove's confirmation), from its live entry: its account while added, its agent text, who can use it.
  const uninstallLines = (target: InstalledConnectedApp | ConnectedAppListing) => {
    const entry = connectedAppEntries.find((app) => app.id === target.id);
    const bot = entry?.bot ?? target.bot;
    return appRemoveLines({
      cardsRespond: target.id === selectedInstalledAppId && selectedCardsRespond, botHandle: bot?.grant === "granted" ? bot.handle : null,
      whenToUse: entry?.whenToUse ?? ("promptTextFields" in target ? target.promptTextFields.whenToUse : null), agentAccess: entry?.agentAccess,
      official: target.official, privacySection: formatMessage({ id: "apps.detail.privacy.title" }),
    });
  };
  const handleAddSelectedBot = useCallback(() => {
    if (selectedInstalledAppId && selectedInstalledBot) void handleInstalledBotAction(selectedInstalledAppId, selectedInstalledBot, "grant");
  }, [handleInstalledBotAction, selectedInstalledAppId, selectedInstalledBot]);
  const handleDeclineSelectedBot = useCallback(() => {
    if (selectedInstalledAppId && selectedInstalledBot) void handleInstalledBotAction(selectedInstalledAppId, selectedInstalledBot, "revoke");
  }, [handleInstalledBotAction, selectedInstalledAppId, selectedInstalledBot]);
  const handleRequestRemoveSelectedBot = useCallback(() => {
    if (selectedInstalledApp && selectedInstalledBot) {
      setBotRemoveTarget({ clientId: selectedInstalledApp.id, appName: selectedInstalledApp.name, bot: selectedInstalledBot });
    }
  }, [selectedInstalledApp, selectedInstalledBot, setBotRemoveTarget]);
  // The profile writes its own address next: the App's leaves in place, so the two writes don't race a Back.
  const handleViewBotProfile = useCallback((agentId: string) => {
    leaveDetail();
    openProfile("agent", agentId);
  }, [leaveDetail, openProfile]);
  // f5: the editor's hint goes to where every Server adds the bot: this App's
  // installed detail (also for an App built here and not yet installed, which
  // adding the bot installs), or Yours when it has no entry.
  // The entries are rebuilt every render; the click reads the latest ones.
  const installedAppsRef = useRef<InstalledConnectedApp[]>([]);
  useEffect(() => {
    installedAppsRef.current = connectedAppEntries;
  });
  const editingClientRowId = editingClient?.id ?? null;
  const handleOpenBotFromEditor = useCallback(() => {
    const entry = editingClientRowId ? installedAppsRef.current.find((app) => app.id === editingClientRowId) : undefined;
    closeRegisterDrawer();
    setActiveTab("yours");
    clearFilters();
    if (entry) openInstalledApp(entry);
  }, [clearFilters, closeRegisterDrawer, editingClientRowId, openInstalledApp]);
  const selectedListingId = selectedListing?.id ?? null;
  const renderUndecidedBotHint = useMarketplaceBotHint({
    installedApps, serverName: current?.name ?? "", canManage, botBusyClientId, onAdd: handleInstalledBotAction,
  });
  const handleInstallBotCheckedChange = useCallback((checked: boolean) => {
    if (selectedListingId) setInstallBotChoice({ listingId: selectedListingId, checked });
  }, [selectedListingId]);
  const handleMarketplaceChanged = useCallback(() => setMarketplaceReloadKey((key) => key + 1), []);
  const handleShowYours = useCallback(() => setActiveTab("yours"), []);
  const mcp = useMcpAppDetails({
    canManage, canOpen: canOpenMcpApps, openDetail, setOpenDetail, addressed, openAddress, closeDetail, apps: mcpApps,
    reloadApps: loadMcpApps, onChanged: handleMarketplaceChanged, onError: setError, onShowYours: handleShowYours, personalAccounts: mcpPersonalAccounts.enabled,
  });
  // A listing's details have its address; the install confirmation a card's Add opens is a decision, with none.
  const handleOpenMarketplaceListing = useCallback((listing: ConnectedAppListing, kind: ListingDialogKind) => {
    setError("");
    setListingDialog({ kind, listing });
    if (addressed && kind === "detail") openAddress({ kind: "marketplace", id: listing.id });
  }, [addressed, openAddress, setListingDialog]);
  // A Raft App this Server has, opened from Discover: its installed detail, the page its Yours card opens (#wg-apps-ux:#24).
  const openInstalledRecord = useCallback((record: MarketplaceOAuthClientRecord) => {
    const entry = installedApps.find((app) => app.id === record.id);
    if (!entry) return false;
    openInstalledApp(entry);
    return true;
  }, [installedApps, openInstalledApp]);
  const toMarketplaceListing = useCallback((record: MarketplaceOAuthClientRecord) => mapClientToMarketplaceApp(record, formatMessage), [formatMessage]);
  // A connected service's listing: the one open detail too, its entry pushed so Back closes it (no address of its own).
  const discoverService = openDetail?.kind === "service" ? openDetail.listing : null;
  const showDiscoverService = useCallback((listing: MarketplaceMcpListing | null) => {
    if (listing) {
      setOpenDetail({ kind: "service", listing });
      if (addressed) openAddress({ kind: "service" });
      return;
    }
    setOpenDetail((current) => (current?.kind === "service" ? null : current));
    if (addressed) closeAddress();
  }, [addressed, closeAddress, openAddress, setOpenDetail]);
  const discover = useDiscoverDetail({
    canManage,
    service: discoverService,
    showService: showDiscoverService,
    serviceItems: mcpApps,
    toListing: toMarketplaceListing,
    openListing: handleOpenMarketplaceListing,
    openInstalled: openInstalledRecord,
    openService: mcp.openApp,
    // A connected service's Add (its card's or its listing's details'): the add dialog, which asks the account first (v33 B1 add-notion).
    addService: mcp.startAddingListing,
  });
  const handleRequestUninstallSelectedListing = useCallback(() => {
    if (selectedListing) handleRequestMarketplaceUninstall(selectedListing);
  }, [handleRequestMarketplaceUninstall, selectedListing]);
  const handleInstallSelectedListing = useCallback((agentAccess?: ConnectedAppListing["agentAccessDefault"]) => {
    if (selectedListing) void handleInstallMarketplaceApp(selectedListing, typeof agentAccess === "string" ? agentAccess : undefined);
  }, [handleInstallMarketplaceApp, selectedListing]);
  // The add confirmation: a card's Add opens it alone; the details' Add opens it over them, and Cancel goes back.
  const listingConfirmOpen = selectedListing !== null && canManage && !selectedListing.installed
    && (listingDialog?.kind === "confirm" || listingDialog?.confirming === true);
  const handleConfirmSelectedListing = useCallback(() => {
    setError("");
    setListingDialog((open) => (open?.kind === "detail" ? { ...open, confirming: true } : open));
  }, [setListingDialog]);
  const handleCancelListingConfirm = useCallback(() => {
    if (listingDialog?.kind !== "detail") {
      closeDetail();
      return;
    }
    setError("");
    setListingDialog((open) => (open ? { ...open, confirming: false } : open));
  }, [closeDetail, listingDialog?.kind, setListingDialog]);
  const handlePickLogo = useCallback(() => logoInputRef.current?.click(), []);
  const handleClientNameChange = useCallback((event: ChangeEvent<HTMLInputElement>) => setClientName(event.target.value), []);
  const handleClientHomepageUrlChange = useCallback((event: ChangeEvent<HTMLInputElement>) => setClientHomepageUrl(event.target.value), []);
  const handleClientCategoryChange = useCallback((value: string | null) => {
    if (value == null) return;
    setClientCategory(value as ConnectedAppCategory);
  }, []);
  const handleClientDescriptionChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => setClientDescription(event.target.value), []);
  const handleClientWhenToUseChange = useCallback((event: ChangeEvent<HTMLInputElement>) => setClientWhenToUse(event.target.value), []);
  const handleClientIdChange = useCallback((event: ChangeEvent<HTMLInputElement>) => setClientId(event.target.value), []);
  const handleClientSetupUrlChange = useCallback((event: ChangeEvent<HTMLInputElement>) => setClientSetupUrl(event.target.value), []);
  const handleClientSetupDescriptionChange = useCallback((event: ChangeEvent<HTMLInputElement>) => setClientSetupDescription(event.target.value), []);
  const handleClientAgentManifestUrlChange = useCallback((event: ChangeEvent<HTMLInputElement>) => setClientAgentManifestUrl(event.target.value), []);
  const handleAppNotificationStateChange = useCallback((next: AppNotificationsDeveloperState) => {
    setAppNotificationState(next);
    const requested = next.pending_revision ?? { groups: next.current_groups, events: next.current_events };
    setAppNotificationSelection({ groups: requested.groups, events: requested.events });
  }, []);
  // The confirmed text is what agents get now: drop the list's mark without a reload.
  const handlePromptTextConfirmed = useCallback((clientRowId: string) => {
    setTextConfirmationByClientId((current) => ({ ...current, [clientRowId]: false }));
  }, []);
  // Under the viewer's own switch: where all their Apps' link previews are (Settings › App authorizations).
  const appAuthorizationsPath = current?.slug ? `/s/${encodeURIComponent(current.slug)}/settings/app-authorizations` : null;
  const renderYourLinkPreviewsGroup = useCallback((row: ReactNode) => (
    <ConnectedAppInRaftGroup
      who="you"
      note={appAuthorizationsPath ? (
        <Text.Sans size="small" variant="note" render={<p />} data-testid="connected-app-link-previews-all">
          {formatMessage({ id: "apps.detail.inRaft.linkPreviews.allApps" }, {
            link: (chunks: ReactNode) => <TextLink key="app-authorizations" render={<RouterLink to={appAuthorizationsPath} />}>{chunks}</TextLink>,
          })}
        </Text.Sans>
      ) : undefined}
    >
      {row}
    </ConnectedAppInRaftGroup>
  ), [appAuthorizationsPath, formatMessage]);
  // A published app's text under Raft review is what the developer last
  // saved: the form edits from it, so saving again doesn't put back the live text.
  const handlePendingPromptText = useCallback((fields: AppPromptTextFields) => {
    setClientName(fields.name);
    setClientDescription(fields.description ?? "");
    setClientWhenToUse(fields.whenToUse ?? "");
  }, []);
  const handleRequestPublishEditingClient = useCallback(() => {
    if (editingClient) void handleRequestPublish(mapClientToRegisteredApp(editingClient));
  }, [editingClient, handleRequestPublish]);
  const handleRequestRegenerateSecret = useCallback(() => setRegenerateSecretTarget(editingClient), [editingClient]);
  const handleWithdrawPublishEditingClient = useCallback(() => {
    if (editingClient) void handleWithdrawPublish(mapClientToRegisteredApp(editingClient));
  }, [editingClient, handleWithdrawPublish]);

  const handleRequestOfflineEditingClient = useCallback(() => {
    if (editingClient) setOfflineRequestTarget(mapClientToRegisteredApp(editingClient));
  }, [editingClient]);
  const handleRequestDeleteEditingClient = useCallback(() => {
    if (editingClient) setDeleteClientTarget(mapClientToRegisteredApp(editingClient));
  }, [editingClient]);
  const handleCloseDeleteClient = useCallback(() => setDeleteClientTarget(null), []);
  const handleConfirmDeleteClient = useCallback(
    () => (deleteClientTarget ? handleDeleteClient(deleteClientTarget) : undefined),
    [deleteClientTarget, handleDeleteClient],
  );
  const handleCloseRegenerateSecret = useCallback(() => setRegenerateSecretTarget(null), []);
  const handleConfirmRegenerateSecret = useCallback(
    () => (regenerateSecretTarget ? handleRegenerateClientSecret(regenerateSecretTarget) : undefined),
    [handleRegenerateClientSecret, regenerateSecretTarget],
  );
  const handleCloseOfflineRequest = useCallback(() => setOfflineRequestTarget(null), []);
  const handleConfirmOfflineRequest = useCallback(
    () => (offlineRequestTarget ? handleRequestOffline(offlineRequestTarget) : undefined),
    [handleRequestOffline, offlineRequestTarget],
  );
  const handleCloseMarketplaceUninstall = useCallback(() => setMarketplaceUninstallTarget(null), []);
  const handleConfirmMarketplaceUninstall = useCallback(
    () => (marketplaceUninstallTarget ? handleUninstallMarketplaceApp(marketplaceUninstallTarget) : undefined),
    [handleUninstallMarketplaceApp, marketplaceUninstallTarget],
  );

  // The Apps page scrolls its list under the pinned tabs and toolbar; on a
  // phone a pull reloads it (a snapshot page: Raft DS › Navigation › Refreshing).
  const appsScrollRef = useRef<HTMLDivElement>(null);
  const refreshApps = useCallback(() => Promise.all([load(), loadMcpApps()]), [load, loadMcpApps]);
  const appsPull = usePagePullToRefresh(appsScrollRef, { onRefresh: refreshApps, disabled: variant !== "page" || !serverId });
  const onAppsMobileBack = useMobileBack(current?.slug ? `/s/${current.slug}` : "/");
  const appsMobileBackProps = useMemo(
    () => ({ "data-testid": "apps-mobile-back", title: formatMessage({ id: "common.announcement.back" }) }),
    [formatMessage],
  );

  // The page's details: a column of the row beside its list, or over it where the region is too narrow (App detail
  // v6; appDetailHost). Closing them gives focus back to what opened them, else to the App's card, else the list.
  const detailPlacement = useAppDetailPlacement();
  const appsListRef = useRef<HTMLDivElement>(null);
  const detailFallbackFocus = useCallback((appKey: string) => {
    const list = appsListRef.current;
    const card = list
      ? Array.from(list.querySelectorAll<HTMLElement>("[data-app-key]")).find((element) => element.dataset.appKey === appKey)
      : undefined;
    return [card?.querySelector<HTMLElement>("[data-app-card-open]") ?? null, list];
  }, []);
  const detailHost = useMemo(() => ({ placement: detailPlacement, fallbackFocus: detailFallbackFocus }), [detailFallbackFocus, detailPlacement]);

  if (!current) return null;
  const selectedListingBotHint = selectedListing ? renderUndecidedBotHint(selectedListing.id) : null;

  // App Notifications settings are for owners and admins (the server refuses
  // anyone else), so a member's detail neither shows nor requests them.
  const installedPermissions = selectedInstalledApp && canManage ? (
    <InstalledAppNotifications
      clientId={selectedInstalledApp.id} app={selectedInstalledApp}
      reloadToken={installedReads.permissions}
      service={selectedInstalledApp.clientId}
      canManage={canManage}
      onError={setError}
      onApprovalUpdated={handleInstalledApprovalUpdated}
      presentation="review"
      onState={handleInstalledAccessState}
    />
  ) : null;

  const pageTitle = formatMessage({ id: "apps.page.title" });
  const addAppMenu = canManage ? (
    <RegisterAppMenu
      inToolbar={variant === "page"}
      onExplore={handleBrowseMarketplace}
      onInstallFromShareLink={openShareLink}
      onBuild={openBuild}
      onRegisterMcpServer={mcp.startCreating}
    />
  ) : undefined;
  const toolbar = (
    // The tabs are the toolbar's scope, at its start (Raft DS › The toolbar over a list).
    <AppsToolbar
      tab={activeTab}
      tabs={connectedAppsTabOptions}
      onTabChange={handleTabChange}
      filters={filters}
      onChange={handleFiltersChange}
      onClearAll={clearFilters}
      // The page's Add App ends its toolbar; Settings keeps it in the section header.
      addApp={variant === "page" ? addAppMenu : undefined}
      variant={variant}
    />
  );
  // A failed load is a Retry, never an empty list (Raft DS › Feedback).
  const loadFailedBanner = (
    <Banner
      intent="warning"
      density="sm"
      live={false}
      data-testid="apps-load-failed"
      actions={(
        <Button type="button" variant="outline" size="md" onClick={retryLoad}>
          <RefreshCw size={16} />
          {formatMessage({ id: "apps.retry" })}
        </Button>
      )}
    >
      {formatMessage({ id: "settings.connectedApps.failedLoad" })}
    </Banner>
  );
  const yoursList = (
    <div className="stack-y-2" data-testid="connected-apps-yours-tab">
      {loadFailed ? loadFailedBanner
        : !loaded ? <InstalledAppsSkeleton />
        : yoursCount === 0 ? (
          <EmptyState
            className="py-10"
            icon={<Blocks size={36} />}
            title={formatMessage({ id: "apps.yours.emptyTitle" })}
            // A member's line says who adds apps (audience); a manager's restated the action below it.
            description={canManage ? undefined : helperText(formatMessage({ id: "apps.yours.emptyDescriptionMember" }), { why: "audience", about: "apps" })}
            action={canManage ? (
              <Button type="button" variant="default" size="md" onClick={handleBrowseMarketplace} data-testid="apps-browse-discover">
                {formatMessage({ id: "apps.yours.browseDiscover" })}
              </Button>
            ) : undefined}
            data-testid="apps-yours-empty"
          />
        )
        : filteredYoursApps.length === 0 ? (
          <AppsNoMatchState title={formatMessage({ id: "apps.yours.noMatch" })} scope="yours" filters={filters} onClearAll={clearFilters} />
        ) : (
          <YoursAppsList
            apps={filteredYoursApps}
            canManage={canManage}
            canOpenServices={canOpenMcpApps}
            makerNames={makerNames}
            openAppKey={openAppKey}
            onOpenInstalled={handleOpenInstalledApp}
            onReviewInstalled={handleReviewInstalledApp}
            onOpenService={mcp.openApp}
            onOpenServiceAccounts={mcp.openApp}
            onEditBuilt={beginEditClient}
          />
        )}
      {mcpAppsError ? <Banner intent="warning" density="sm">{formatMessage({ id: "settings.connectedApps.mcp.loadFailed" })}</Banner> : null}
      {/* Each person's own link previews are in Settings › App authorizations (its toolbar links there), not here (#wg-apps-ux:#32). */}
    </div>
  );
  const body = (
    <>
      {permissionUpdatesCount > 0 ? (
        <Banner
          intent="warning" density="sm" live={false}
          data-testid="connected-apps-permission-updates"
          actions={<Button type="button" variant="outline" size="md" onClick={handleShowPermissionUpdates}>
            {formatMessage({ id: "settings.connectedApps.viewPermissionUpdates" })}
          </Button>}
        >
          {formatMessage({ id: canManage
            ? "settings.connectedApps.permissionUpdatesSummary"
            : "settings.connectedApps.permissionUpdatesMemberSummary" }, { count: permissionUpdatesCount })}
        </Banner>
      ) : null}

      <ConnectedAppsErrorBanner surface={connectedAppsErrorSurface} target={CONNECTED_APPS_ERROR_PAGE} error={error} />

      {botLink.notInstalled ? <ConnectedAppBotLinkNotInstalledNotice onClose={botLink.dismissNotInstalled} /> : null}

      {/* An App built here's new secret shows on its Login and permissions tab while that is open. */}
      {canManage && !showRegisterDrawer && !(inlineEditing && createdSecretClientId === editingClient?.id) && clientSecretReveal}

      {activeTab === "yours" ? yoursList : null}
      {activeTab === "discover" ? (
        <div data-testid="connected-apps-marketplace-tab">
          <AppsRecommendedSection recommendations={recommendations} context={appViewContext} serverName={current.name} onOpen={discover.openRecord} onAdd={discover.addRecord} openAppKey={openAppKey}>
            <DiscoverAppsList
              filters={filters}
              query={marketplaceQuery}
              context={appViewContext}
              reloadKey={marketplaceReloadKey}
              onOpen={discover.open}
              onAdd={canManage ? discover.add : undefined}
              openAppKey={openAppKey}
              onClearFilters={clearFilters}
            />
          </AppsRecommendedSection>
          {/* Under the Marketplace whatever it shows, as in Settings. */}
          <div className="mt-3 text-center text-footnote text-foreground-muted">
            {formatMessage({ id: "settings.connectedApps.reviewNote" })}
          </div>
        </div>
      ) : null}
    </>
  );
  // The App editor's sections: in its dialog (a new App, or one built here and not installed here), or, for one
  // built here and installed here, on its detail's tabs, split by topic (D22, ownAppTabs.ts). Rows of the dialog's
  // Distribution and Danger zone go to other tabs there.
  const editorVouchSwitch = editingClient ? (
    <AppServerVouchSwitch client={editingClient} onUpdated={applyUpdatedClient} onError={setError} onOpenDetails={inlineEditing ? handleShowOwnOverview : handleOpenBotFromEditor} />
  ) : null;
  // The editor dialog's Danger zone (an App built here's tabs: AppClientSecretField under Sign-in and permissions).
  const editorSecretRow = editingClient ? (
    <AppClientSecretRow disabled={submitting} regenerating={regeneratingClientId === editingClient.id} onRegenerate={handleRequestRegenerateSecret} />
  ) : null;
  const editorOfflineRow = editingClient && canRequestOfflineSourceOwnedConnectedApp(editingClient.publishStatus)
    ? <AppRequestOfflineRow onRequest={handleRequestOfflineEditingClient} /> : null;
  const editorDeleteRow = editingClient && canDeleteSourceOwnedConnectedApp(editingClient.publishStatus)
    ? <AppDeleteRow onDelete={handleRequestDeleteEditingClient} /> : null;
  const editorClientIdField = (
    <AppClientIdField value={clientId} onChange={handleClientIdChange} keyState={clientKeyEditable ? "editable" : "locked"} copyValue={inlineEditing ? editingClient?.clientId ?? null : null} />
  );
  const editorProfileSection = (
    <ConnectedAppEditorSection
      sectionId="profile"
      title={formatMessage({ id: "settings.connectedApps.section.profile" })}
      titleHidden={inlineEditing} // On an App built here's Listing tab the tab names it: its status alone shows.
      status={profileStatus}
    >
    {editingClient ? (
      <DeveloperPromptTextPanel
        key={editingClient.id}
        clientId={editingClient.id}
        service={editingClient.clientId}
        published={editingClient.publishStatus === "published" || editingClient.publishStatus === "unpublish_requested"}
        canManage={canManage}
        onPendingText={handlePendingPromptText}
        onConfirmed={handlePromptTextConfirmed}
      />
    ) : null}
    <FormField
      label={formatMessage({ id: "settings.connectedApps.logoLabel" })}
    >
      <div className="flex items-center gap-4">
        <ConnectedAppLogo
          name={clientName || editingClient?.name || "App"}
          logoUrl={editingClient?.logoUrl}
          seed={clientId || editingClient?.clientId || "new-app"}
          size="lg"
        />
        {editingClient && (
          <div className="flex flex-wrap gap-2">
            <input
              ref={logoInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"
              className="hidden"
              onChange={handleLogoFileChange}
            />
            <Button type="button" onClick={handlePickLogo} disabled={logoUploading} size="md">
              <Upload size={16} />
              {logoUploading ? formatMessage({ id: "settings.connectedApps.uploading" }) : editingClient.logoUrl ? formatMessage({ id: "settings.connectedApps.change" }) : formatMessage({ id: "settings.connectedApps.upload" })}
            </Button>
            {editingClient.logoUrl && (
              <Button type="button" variant="ghost" onClick={handleClearLogo} disabled={logoUploading} size="md">
                {formatMessage({ id: "settings.connectedApps.reset" })}
              </Button>
            )}
          </div>
        )}
      </div>
    </FormField>
    <AppNavigationBarIconField client={editingClient} name={clientName} onUpdated={applyUpdatedClient} />
    <FormField label={formatMessage({ id: "settings.connectedApps.appNameLabel" })} hint={helperText(formatMessage({ id: "settings.connectedApps.shownOnCardAndPage" }), { why: "audience", about: "app name" })}>
      <Input
        type="text"
        value={clientName}
        onChange={handleClientNameChange}
        className="w-full"
        placeholder={formatMessage({ id: "settings.connectedApps.appNamePlaceholder" })}
        required
      />
    </FormField>
    <div className="grid gap-3 sm:grid-cols-2">
      <FormField label={formatMessage({ id: "settings.connectedApps.homepageUrlFieldLabel" })} hint={helperText(formatMessage({ id: "settings.connectedApps.shownUnderBasicInfo" }), { why: "audience", about: "homepage" })}>
        <Input
          type="url"
          value={clientHomepageUrl}
          onChange={handleClientHomepageUrlChange}
          className="w-full"
          render={<input placeholder="https://example.com" />}
        />
      </FormField>
      <FormField label={formatMessage({ id: "settings.connectedApps.categoryLabel" })} hint={helperText(formatMessage({ id: "settings.connectedApps.shownUnderBasicInfo" }), { why: "audience", about: "category" })}>
        <Select
          value={clientCategory}
          onValueChange={handleClientCategoryChange}
          items={publishCategoryItems}
        >
          <SelectTrigger className="w-full" aria-label={formatMessage({ id: "settings.connectedApps.appCategoryAriaLabel" })}>
            <SelectValue placeholder={formatMessage({ id: "settings.connectedApps.categoryLabel" })} />
            <SelectIcon />
          </SelectTrigger>
          <SelectContent>
            <SelectList>{renderSelectItems(publishCategoryItems)}</SelectList>
          </SelectContent>
        </Select>
      </FormField>
    </div>
    <AppSummaryField draft={clientProfile} errors={clientProfileErrors} onChange={setClientProfile} />
    <FormField label={formatMessage({ id: "settings.connectedApps.fullDescriptionLabel" })} hint={helperText(formatMessage({ id: "settings.connectedApps.fullDescriptionHint" }), { why: "audience", about: "description" })}>
      <Textarea
        value={clientDescription}
        onChange={handleClientDescriptionChange}
        rows={3}
        placeholder={formatMessage({ id: "settings.connectedApps.descriptionPlaceholder" })}
        className="resize-none"
      />
    </FormField>
    {/* On an App built here's tabs the Client ID is under Sign-in and permissions, with its secret. */}
    {inlineEditing ? null : editorClientIdField}
    <AppWhenToUseField value={clientWhenToUse} onChange={handleClientWhenToUseChange} />
    <AppProfileFields draft={clientProfile} errors={clientProfileErrors} onChange={setClientProfile} />
    {/* On an App built here's tabs it is under Cards and links. */}
    {!inlineEditing && editingClient?.linkPreviewReadOnly ? <ConnectedAppLinkPreviewReadOnlyBanner /> : null}
    </ConnectedAppEditorSection>
  );
  const editorPrivacySection = <AppPrivacySection draft={clientProfile} errors={clientProfileErrors} onChange={setClientProfile} />;
  // An App built here's tabs keep these under Advanced (OwnAppAdvancedSection); the dialog, in their sections.
  const editorManifestField = (
    <FormField label={formatMessage({ id: "settings.connectedApps.agentManifestLabel" })} optional>
      <Input type="url" value={clientAgentManifestUrl} onChange={handleClientAgentManifestUrlChange} className="w-full" render={<input placeholder="https://example.com/.well-known/raft-agent-manifest.json" />} />
    </FormField>
  );
  const editorBotIdentity = (
    <>
      <label className={`flex items-start gap-3 ${submitting ? "opacity-60" : ""}`}>
        <Checkbox checked={clientEnableBot} disabled={submitting} onCheckedChange={handleEnableBotCheckedChange} className="mt-0.5" data-testid="connected-app-enable-bot" />
        <span className="min-w-0">
          <span className="block text-subhead font-semibold text-foreground">{formatMessage({ id: "settings.connectedApps.enableAppIdentityLabel" })}</span>
          <span className="mt-0.5 block text-caption text-foreground-muted">
            {formatMessage({ id: "settings.connectedApps.enableAppIdentityDescription" })}
          </span>
        </span>
      </label>
      {/* The bot joins a Server from that Server's installed-app detail,
          this one included (f5): the editor only says where. */}
      {editingClient?.enableBot && clientEnableBot && editingClient.bot ? (
        <p className="mt-2 pl-8 text-footnote text-foreground-muted" data-testid="connected-app-bot-editor-hint">
          {formatMessage({ id: "settings.connectedApps.appIdentity.editorHint" }, {
            handle: editingClient.bot.handle,
            link: (chunks: ReactNode[]) => (
              <TextLink key="installed-apps" variant="strong" onClick={inlineEditing ? handleShowOwnOverview : handleOpenBotFromEditor}>{chunks}</TextLink>
            ),
          })}
        </p>
      ) : null}
    </>
  );
  const editorLoginSection = (
    <ConnectedAppEditorSection
      sectionId="login"
      title={formatMessage({ id: "settings.connectedApps.section.loginWithRaft" })}
      description={helperText(formatMessage({ id: "settings.connectedApps.editor.loginDescription" }), { why: "audience", about: "Login with Raft" })}
      status={loginStatus}
    >
    {/* An App built here's tabs: its Client ID and client secret first (v33 E2 app-ff-signin; the dialog: secret in the Danger zone). */}
    {inlineEditing ? editorClientIdField : null}
    {inlineEditing && editingClient ? <AppClientSecretField disabled={submitting} regenerating={regeneratingClientId === editingClient.id} onRegenerate={handleRequestRegenerateSecret} /> : null}
    {inlineEditing && createdSecretClientId === editingClient?.id ? clientSecretReveal : null}
    {inlineEditing ? null : editorManifestField}
    {/* On an App built here's tabs the scopes are lines of its Permissions checklist. */}
    {inlineEditing ? null : <DeclaredScopesPicker value={clientAllowedScopes} onChange={setClientAllowedScopes} />}
    </ConnectedAppEditorSection>
  );
  const editorSetupSection = (
    <ConnectedAppEditorSection sectionId="setup" title={formatMessage({ id: "appSetup.title" })} description={helperText(formatMessage({ id: "appSetup.editorHint" }), { why: "audience", about: "installation setup" })} status={formatMessage({ id: clientSetupRequired ? "appSetup.requiredAfterInstall" : "appSetup.notRequired" })}>
      <AppSetupFields required={clientSetupRequired} url={clientSetupUrl} description={clientSetupDescription} onRequiredChange={setClientSetupRequired} onUrlChange={handleClientSetupUrlChange} onDescriptionChange={handleClientSetupDescriptionChange} />
    </ConnectedAppEditorSection>
  );
  const editorPermissionsSection = (
    <ConnectedAppEditorSection
      sectionId="permissions"
      title={formatMessage({ id: inlineEditing ? "apps.detail.own.permissions.title" : "settings.connectedApps.section.appPermissions" })}
      description={inlineEditing
        ? helperText(formatMessage({ id: "apps.detail.own.permissions.description" }), { why: "consequence", about: "app permissions" })
        : helperText(formatMessage({ id: "settings.connectedApps.appPermissions.description" }), { why: "audience", about: "app permissions" })}
      status={appPermissionsStatus}
    >
      {inlineEditing ? (
        <OwnAppPermissionsChecklist scopes={clientAllowedScopes} onScopesChange={setClientAllowedScopes} groups={appNotificationSelection} onGroupsChange={setAppNotificationSelection} state={appNotificationState} groupsDisabled={appNotificationLoading || appNotificationState === null} />
      ) : (
        <DeveloperAppPermissions clientId={editingClient?.id ?? null} value={appNotificationSelection} onChange={setAppNotificationSelection} state={appNotificationState} loading={appNotificationLoading} />
      )}
      {inlineEditing ? null : <><Separator className="my-3" />{editorBotIdentity}</>}
      {/* Which agents may use it (the dialog: in Distribution). */}
      {inlineEditing ? editorVouchSwitch : null}
    </ConnectedAppEditorSection>
  );
  const editorNotificationsSection = (
    <ConnectedAppEditorSection
      sectionId="notifications"
      title={<AppNotificationsLabel />}
      status={notificationsStatus}
    >
    <DeveloperAppNotifications
      embedded
      clientId={editingClient?.id ?? null}
      value={appNotificationSelection}
      onChange={setAppNotificationSelection}
      state={appNotificationState}
      loading={appNotificationLoading}
      onConfigurationOpenChange={setAppNotificationConfigurationOpen}
      onStateChange={handleAppNotificationStateChange}
      onError={setError}
    />
    </ConnectedAppEditorSection>
  );
  const editorCardButtonsSection = editingClient && cardButtons.view ? (
    <ConnectedAppCardButtonsSection
      read={cardButtons.view}
      appName={editingClient.name}
      serverName={current?.name ?? ""}
      onAllow={inlineEditing ? handleOwnCardButtonsAllow : cardButtons.allow}
      onWithdraw={inlineEditing ? handleOwnCardButtonsWithdraw : cardButtons.withdraw}
    />
  ) : null;
  // Acts at once, not with Save: the access tab of an App built here (beside its manifest URL and who may use it), and the dialog.
  const editorPrivateNetworkSection = privateNetwork.view ? <AppPrivateNetworkSection view={privateNetwork.view} onAllow={privateNetwork.allow} onRemove={privateNetwork.remove} /> : null;
  // Sharing, publishing and the app's lifecycle act on a saved app; a new app's form stops at what can be filled in
  // now (the Webhook section says that it waits for the save).
  const ShareRows = inlineEditing ? OwnAppSharing : AppEditorShareRows; // An App built here's tab: Who can install it.
  const editorDistributionSection = editingClient ? (
    <ConnectedAppEditorSection
      sectionId="distribution"
      title={formatMessage({ id: "settings.connectedApps.section.distribution" })}
      // On an App built here's Sharing tab the tab names it: no second heading (K5, #wg-apps-ux:#31); its status stays.
      titleHidden={inlineEditing}
      status={distributionStatus}
    >
      {inlineEditing ? null : editorVouchSwitch}
      <ShareRows
        client={editingClient}
        saving={savingClientId === editingClient.id}
        publishDisabled={isAppWhenToUseTooLong(clientWhenToUse) || clientProfileInvalid}
        onWithdrawPublish={handleWithdrawPublishEditingClient}
        onRequestPublish={handleRequestPublishEditingClient}
        onClientUpdated={applyUpdatedClient}
        onError={setError}
      />
    </ConnectedAppEditorSection>
  ) : null;
  const editorDangerSection = editingClient && (!inlineEditing || editorOfflineRow || editorDeleteRow) ? (
    <ConnectedAppEditorSection
      sectionId="danger"
      title={formatMessage({ id: "settings.connectedApps.section.dangerZone" })}
      status={formatMessage({ id: "settings.connectedApps.editor.dangerStatusRestricted" })}
    >
      {inlineEditing ? null : editorSecretRow}
      {editorOfflineRow}
      {editorDeleteRow}
    </ConnectedAppEditorSection>
  ) : null;
  // An App built here's tabs after Overview: the editor's form (its Save in the detail's footer), as its tab has it.
  const ownTabBody = inlineEditing && editingClient ? (
    <form id={OWN_APP_FORM_ID} onSubmit={handleSaveClient} className="flex flex-col gap-5" data-testid="connected-app-own-tab-body" data-tab={shownOwnTab}>
      {error ? <Banner intent="warning" density="sm">{error}</Banner> : null}
      {shownOwnTab === "profile" ? <>{editorProfileSection}{editorPrivacySection}</> : null}
      {/* v33 E2 app-ff-signin: Sign in with Raft, then Permissions; what it doesn't draw under Advanced, closed (build-12). */}
      {shownOwnTab === "access" ? (
        <>
          {editorLoginSection}<OwnAppRedirectUrlsSection rows={returnUrls} />{editorPermissionsSection}{editorPrivateNetworkSection}
          <OwnAppAdvancedSection>{editorManifestField}{editorSetupSection}<DeveloperAppSourceInstallation state={appNotificationState} /><div>{editorBotIdentity}</div>{editorNotificationsSection}</OwnAppAdvancedSection>
        </>
      ) : null}
      {shownOwnTab === "cards" ? (
        <>
          {cardButtons.linkPreviews ? <OwnAppLinkPreviewsSection registration={cardButtons.linkPreviews} /> : null}
          {editorCardButtonsSection}
          {editingClient.linkPreviewReadOnly ? <ConnectedAppLinkPreviewReadOnlyBanner /> : null}
          {cardButtons.settled && !cardButtons.view && !cardButtons.linkPreviews && !editingClient.linkPreviewReadOnly ? (
            <Text.Sans size="small" render={<p />} data-testid="connected-app-own-cards-none">{formatMessage({ id: "apps.detail.own.cards.none" })}</Text.Sans>
          ) : null}
        </>
      ) : null}
      {shownOwnTab === "sharing" ? <>{editorDistributionSection}{editorDangerSection}</> : null}
    </form>
  ) : null;
  const dialogs = (
    <>
      {shareLinkOpen ? <ShareLinkInstallDialog onClose={closeShareLink} /> : null}
      {buildOpen ? <BuildYourOwnDialog onClose={closeBuild} /> : null}
      {selectedInstalledApp && (
        <ConnectedAppDetail
          appKey={selectedInstalledApp.id}
          title={selectedInstalledApp.name}
          logoUrl={selectedInstalledApp.logoUrl}
          logoSeed={selectedInstalledApp.defaultLogoSeed}
          labelledBy="connected-app-installed-title"
          // An App built here's tabs after Overview are forms: no head of the App again over them (v33 E2).
          identityShown={shownOwnTab === "overview"}
          onClose={closeDetail}
          closeLabel={formatMessage({ id: "settings.connectedApps.closeInstalledAppDetail" })} navigationBarPlace
          identity={(
              <div className="flex min-w-0 items-start gap-3">
                <ConnectedAppLogo name={selectedInstalledApp.name} logoUrl={selectedInstalledApp.logoUrl} seed={selectedInstalledApp.defaultLogoSeed} size="lg" />
                <div className="min-w-0">
                  {/* No "Installed app" eyebrow over the name (App detail v6: the head says what it is). */}
                  <div id="connected-app-installed-title" className="break-words text-headline text-foreground">{selectedInstalledApp.name}</div>
                  {/* The App's one line on when to use it, as its tagline (App detail v6). */}
                  {selectedInstalledApp.whenToUse ? (
                    <div className="mt-0.5 break-words text-callout text-foreground" data-testid="connected-app-installed-tagline">{selectedInstalledApp.whenToUse}</div>
                  ) : null}
                  <div className="mt-0.5 text-footnote text-foreground-muted" data-testid="connected-app-installed-maker">{selectedInstalledMaker}</div>
                </div>
              </div>
          )}
          // The card shows no address: the App's homepage is here, as "Open hands.build ↗" (App detail v6).
          actions={selectedInstalledApp.homepageUrl && selectedInstalledApp.homepageDomain ? (
            <ConnectedAppUrlLink
              variant="button"
              url={selectedInstalledApp.homepageUrl}
              label={formatMessage({ id: "apps.detail.openWebsite" }, { site: selectedInstalledApp.homepageDomain })}
              testId="connected-app-installed-open-website"
            />
          ) : undefined}
          // An App built here, for someone who can change it (D22): who made it and who sees the tabs, then the tabs;
          // a tab that edits it ends with Save.
          notice={ownEditClient ? ownAppNotice(formatMessage, {
            you: ownEditClient.createdByUserId === viewerId,
            name: makerNames.get(ownEditClient.createdByUserId) ?? null,
          }) : undefined}
          tabs={ownTabs}
          footerActions={inlineEditing && ownAppTabSaves(shownOwnTab) ? (
            <Button
              type="submit" form={OWN_APP_FORM_ID} variant="accent" size="lg" data-testid="connected-app-own-save"
              disabled={isAppWhenToUseTooLong(clientWhenToUse) || clientProfileInvalid || submitting || appNotificationLoading || savingClientId === editingClient?.id}
            >
              {formatMessage({ id: submitting ? "settings.common.saving" : "settings.common.save" })}
            </Button>
          ) : null}
        >
          {/* Keyed by the App: another App opened in the same panel starts afresh (a row's answer, a read in flight). */}
          <Fragment key={selectedInstalledApp.id}>
            {/* Overview: the detail everyone reads; the tabs after it, an App built here's editor (D22). */}
            {shownOwnTab !== "overview" ? ownTabBody : (
              <>
              {error ? <Banner intent="warning" density="sm">{error}</Banner> : null}
              {/* What waits on an admin first: an update to approve (or agent text to confirm; its banner opens the review), then setup on the App's site (App detail v6). */}
              {installedPermissions}
              {selectedInstalledApp.setupUrl && serverId ? <AppSetupPanel clientId={selectedInstalledApp.id} serverId={serverId} presentation="banner" /> : null}
              {/* The intro and, beside it, the App's example requests ("Try it"). */}
              <InstalledAppIntro description={selectedInstalledApp.description} examples={selectedInstalledApp.examples} />
              {/* The page's body: one row per thing the App adds to Raft, grouped by who decides. */}
              <ConnectedAppInRaftSection>
                <ConnectedAppInRaftGroup who="server">
                  {selectedInstalledBot ? (
                    <ConnectedAppBotRow
                      appName={selectedInstalledApp.name}
                      bot={selectedInstalledBot}
                      canManage={canManage}
                      busy={botBusyClientId === selectedInstalledApp.id}
                      onAdd={handleAddSelectedBot}
                      onDecline={handleDeclineSelectedBot}
                      onRequestRemove={handleRequestRemoveSelectedBot}
                      onViewProfile={handleViewBotProfile}
                      {...(installedDetail?.fromLink ? { addLink: botLink.addLink } : {})}
                    />
                  ) : null}
                  {!canManage && memberDetail ? <MemberCardButtonsRow appName={selectedInstalledApp.name} cardButtons={memberDetail.card_buttons} linkPreviews={memberDetail.link_previews !== null} /> : null}
                  <InstalledAppCardButtons
                    appId={canManage ? selectedInstalledApp.id : null}
                    appName={selectedInstalledApp.name}
                    serverName={current.name}
                    reloadToken={installedReads.cardButtons}
                    onChanged={handleInstalledCardButtonsChanged}
                    read={selectedCardButtons}
                  />
                  <ConnectedAppAgentToolsRow appName={selectedInstalledApp.name} />
                </ConnectedAppInRaftGroup>
                <LinkPreviewAppSwitch appId={selectedInstalledApp.id} appName={selectedInstalledApp.name} frame={renderYourLinkPreviewsGroup} registered={memberDetail?.link_previews ?? null} />
              </ConnectedAppInRaftSection>
              <InstalledAppAgentAccess appId={selectedInstalledApp.id} appName={selectedInstalledApp.name} record={selectedInstalledRecord} access={selectedInstalledEntry?.agentAccess} serverName={current.name} onChanged={load} />
              {/* What it can see (from the installation Approve update reads) and what it says it keeps; then the facts. */}
              <InstalledAppPrivacy
                canManage={canManage} accessForEveryone={!canManage}
                access={canManage ? (installedAccess?.appId === selectedInstalledApp.id ? installedAccess.access : null) : memberAccess}
                developer={selectedInstalledApp.developer}
                dataAccessSummary={selectedInstalledApp.dataAccessSummary ?? null} privacyPolicyUrl={selectedInstalledApp.privacyPolicyUrl}
                // The account it posts as reads where it is (its Bot row added, or offered and not yet decided).
                sender={selectedSender}
              />
              <InstalledAppInformation
                developer={selectedInstalledApp.developer}
                homepageUrl={selectedInstalledApp.homepageUrl}
                homepageDomain={selectedInstalledApp.homepageDomain} privacyPolicyUrl={selectedInstalledApp.privacyPolicyUrl} supportUrl={selectedInstalledApp.supportUrl}
                category={selectedInstalledApp.category}
                // An App built here says who can install it (App detail v6): to those who manage it, whichever of the three
                // its record says (ownAppSharingLine, as its Sharing tab); to anyone else, only that it is for this Server alone.
                sharing={ownEditClient
                  ? ownAppSharingLine(formatMessage, ownEditClient)
                  : selectedBuiltHere && selectedInstalledRecord?.appType === "server_local" ? formatMessage({ id: "apps.detail.sharing.serverOnly" }) : null}
                updatedAt={selectedInstalledApp.updatedAt ?? null}
              />
              {/* Another Server's App: Remove from this Server (an App built here is deleted on its Sharing tab). */}
              {canManage && !selectedInstalledApp.editable ? (
                <AppRemoveSection appName={selectedInstalledApp.name} serverName={current.name} cardsRespond={selectedCardsRespond} busy={savingClientId === selectedInstalledApp.id} testId="connected-app-installed-uninstall" onRemove={handleRequestUninstallSelectedInstalledApp} />
              ) : null}
              </>
            )}
          </Fragment>
        </ConnectedAppDetail>
      )}
      {/* Its details; a card's confirmation that no longer applies (not a manager's, or added meanwhile) reads as them. */}
      {selectedListing && (listingDialog?.kind === "detail" || !listingConfirmOpen) ? (
        <MarketplaceListingDetail
          listing={selectedListing}
          canManage={canManage}
          serverId={serverId}
          serverName={current.name}
          saving={savingClientId === selectedListing.id}
          // While its add confirmation is open over it, a refusal shows there.
          errorBanner={listingConfirmOpen ? null : <ConnectedAppsErrorBanner surface={connectedAppsErrorSurface} target={CONNECTED_APPS_ERROR_LISTING} error={error} />}
          botHint={selectedListingBotHint}
          installWithBot={installWithBot(selectedListing.id)}
          onClose={closeDetail}
          onAdd={handleConfirmSelectedListing}
          onRequestUninstall={handleRequestUninstallSelectedListing}
          onBotCheckedChange={handleInstallBotCheckedChange}
        />
      ) : null}
      {/* One add confirmation, from a card's Add (alone) or the details' Add (over them; #wg-apps-ux:#24). */}
      {selectedListing && listingConfirmOpen ? (
        <MarketplaceInstallConfirm
          listing={selectedListing}
          serverName={current.name}
          saving={savingClientId === selectedListing.id}
          errorBanner={<ConnectedAppsErrorBanner surface={connectedAppsErrorSurface} target={CONNECTED_APPS_ERROR_LISTING} error={error} />}
          installWithBot={installWithBot(selectedListing.id)}
          onBotCheckedChange={handleInstallBotCheckedChange}
          onCancel={handleCancelListingConfirm}
          onConfirm={handleInstallSelectedListing}
        />
      ) : null}
      {discover.service ? (
        <DiscoverServiceDetail
          listing={discover.service}
          context={appViewContext}
          onAdd={canManage ? discover.addOpenService : undefined}
          onClose={discover.closeService}
        />
      ) : null}

      {mcp.render(current.name)}

      {canManage && showRegisterDrawer && editingClient && (
        <FormDialog
          testId="connected-app-editor"
          bodyTestId="connected-app-editor-content"
          navTestId="connected-app-editor-nav"
          navLabel={formatMessage({ id: "settings.connectedApps.appEditorSectionsAriaLabel" })}
          sections={appEditorSections}
          title={formatMessage({ id: "settings.connectedApps.editTitle" }, { name: editingClient.name })}
          closeLabel={formatMessage({ id: "settings.connectedApps.closeAppForm" })}
          onClose={closeRegisterDrawer}
          narrow="sheet"
          onSubmit={handleSaveClient}
          notice={error || createdSecret ? (
            <>
              <ConnectedAppsErrorBanner surface={connectedAppsErrorSurface} target={CONNECTED_APPS_ERROR_FORM} error={error} />
              {clientSecretReveal}
            </>
          ) : null}
          footer={(
            <>
              <Button type="button" variant="ghost" size="lg" onClick={closeRegisterDrawer}>
                {formatMessage({ id: "settings.common.cancel" })}
              </Button>
              <DialogCommit>
                {(inHead) => (
                  <Button
                    type="submit"
                    variant="accent"
                    size={inHead ? "md" : "lg"}
                    disabled={isAppWhenToUseTooLong(clientWhenToUse) || clientProfileInvalid || submitting || appNotificationLoading || savingClientId === editingClient?.id}
                  >
                    {submitting ? formatMessage({ id: "settings.common.saving" }) : formatMessage({ id: "settings.common.save" })}
                  </Button>
                )}
              </DialogCommit>
            </>
          )}
        >
            {editorProfileSection}{editorPrivacySection}
            {editorLoginSection}{editingClient ? <OwnAppRedirectUrlsSection rows={returnUrls} /> : null}
            {editorSetupSection}
            {editorPermissionsSection}
            {editorNotificationsSection}
            {editorPrivateNetworkSection}
            {editorCardButtonsSection}
            {editorDistributionSection}
            {editorDangerSection}
        </FormDialog>
      )}

      {canManage && deleteClientTarget && (
        <ConfirmDialog
          chromeLocale="active"
          title={formatMessage({ id: "settings.connectedApps.deleteAppTitle" }, { name: deleteClientTarget.name })}
          message={(
            <>
              {formatMessage({ id: "settings.connectedApps.deleteAppMessagePrefix" })}
              <code className="rounded-sticker bg-fill-muted px-1 font-mono text-mono-code text-foreground">{deleteClientTarget.clientId}</code>
              {formatMessage({ id: "settings.connectedApps.deleteAppMessageSuffix" })}
            </>
          )}
          confirmLabel={formatMessage({ id: "settings.connectedApps.deleteApp" })}
          loadingLabel={formatMessage({ id: "settings.connectedApps.deleting" })}
          confirmIcon={<Trash2 size={14} />}
          confirmTestId="connected-app-delete-confirm-button"
          layer={showRegisterDrawer || selectedInstalledApp ? 1 : undefined}
          onClose={handleCloseDeleteClient}
          onConfirm={handleConfirmDeleteClient}
        />
      )}

      {canManage && regenerateSecretTarget && (
        <ConfirmDialog
          title={formatMessage(
            { id: "settings.connectedApps.editor.regenerateSecretConfirmTitle" },
            { name: regenerateSecretTarget.name },
          )}
          message={formatMessage(
            { id: "settings.connectedApps.editor.regenerateSecretConfirmMessage" },
            {
              clientId: regenerateSecretTarget.clientId,
              code: (chunks) => <code key="client-id" className="rounded-sticker bg-fill-muted px-1 font-mono text-mono-code text-foreground">{chunks}</code>,
            },
          )}
          confirmLabel={formatMessage({ id: "settings.connectedApps.editor.regenerateSecretConfirmLabel" })}
          loadingLabel={formatMessage({ id: "settings.connectedApps.editor.regeneratingClientSecret" })}
          confirmIcon={<AlertTriangle size={14} />}
          confirmVariant="warning"
          confirmTestId="connected-app-regenerate-secret-confirm-button"
          layer={1}
          onClose={handleCloseRegenerateSecret}
          onConfirm={handleConfirmRegenerateSecret}
        />
      )}

      {canManage && offlineRequestTarget && (
        <ConfirmDialog
          title={formatMessage(
            { id: "settings.connectedApps.editor.requestOfflineConfirmTitle" },
            { name: offlineRequestTarget.name },
          )}
          message={formatMessage(
            { id: "settings.connectedApps.editor.requestOfflineConfirmMessage" },
            {
              clientId: offlineRequestTarget.clientId,
              code: (chunks) => <code key="client-id" className="rounded-sticker bg-fill-muted px-1 font-mono text-mono-code text-foreground">{chunks}</code>,
            },
          )}
          confirmLabel={formatMessage({ id: "settings.connectedApps.editor.requestOfflineConfirm" })}
          loadingLabel={formatMessage({ id: "settings.connectedApps.editor.requestOfflineConfirmLoading" })}
          confirmIcon={<Upload size={14} className="rotate-180" />}
          confirmVariant="warning"
          layer={showRegisterDrawer || selectedInstalledApp ? 1 : undefined}
          onClose={handleCloseOfflineRequest}
          onConfirm={handleConfirmOfflineRequest}
        />
      )}

      {canManage && botRemoveTarget ? (
        <ConnectedAppBotRemoveDialog
          appName={botRemoveTarget.appName}
          handle={botRemoveTarget.bot.handle}
          onConfirm={handleConfirmBotRemove}
          onClose={handleCloseBotRemove}
        />
      ) : null}
      {canManage && marketplaceUninstallTarget && (
        <AppRemoveDialog
          appName={marketplaceUninstallTarget.name}
          logoUrl={marketplaceUninstallTarget.logoUrl}
          logoSeed={marketplaceUninstallTarget.defaultLogoSeed}
          serverName={current.name}
          lines={uninstallLines(marketplaceUninstallTarget)}
          confirmTestId="connected-app-uninstall-confirm-button"
          layer={selectedListing?.id === marketplaceUninstallTarget.id || selectedInstalledApp?.id === marketplaceUninstallTarget.id ? 1 : undefined}
          onClose={handleCloseMarketplaceUninstall}
          onConfirm={handleConfirmMarketplaceUninstall}
        />
      )}
    </>
  );

  if (variant === "page") {
    // Raft DS › Page structure: the head (the title alone), the toolbar (the
    // tabs its scope, Add App at its end) drawn at once and pinned; only the
    // list scrolls. On a phone it is a pushed page with Back.
    // An App's details are a column of the row beside the list (ConnectedAppDetail, rowPlan APPS_PAGE_APP): the list
    // is the row's conversation, its content kept at 360 and clipped (fading at its edge) when the row narrows it,
    // down to a 160px strip while the details are expanded; its head has the row's Expand too. Where the region is too
    // narrow for both, the details cover the list, which stays mounted (its scroll and filters kept) but out of reach.
    const listingDetailOpen = selectedListing !== null && !(listingDialog?.kind === "confirm" && canManage && !selectedListing.installed);
    const detailOpen = selectedInstalledApp !== null || listingDetailOpen || discover.service !== null || mcp.shown !== null;
    const covered = detailOpen && detailPlacement.mode === "cover";
    return (
      <div className="relative flex min-h-0 min-w-0 flex-1 bg-layer-canvas text-foreground" data-testid="apps-page">
        <div
          ref={appsListRef}
          className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
          // Focus's last place when the details close and nothing else takes it (a link opened them, and the App's card isn't shown).
          tabIndex={-1}
          inert={covered}
          aria-hidden={covered ? true : undefined}
          data-testid="apps-page-list"
        >
          <PanelHeader
            title={pageTitle}
            // How many Apps this Server has once they are read: Yours' count (v33 A1 "Apps 9").
            titleSuffix={loaded && !loadFailed && yoursServicesKnown ? <Text.Mono size="meta" variant="note" className="ml-2 shrink-0" render={<span />} data-testid="apps-page-count">{yoursCount}</Text.Mono> : undefined}
            onMobileBack={onAppsMobileBack}
            mobileBackProps={appsMobileBackProps}
            // The list's Expand, a column of the row like the details beside it (shown only while they are).
            actions={<RowExpandAction region={CONVERSATION} testId="apps-page-list-expand" />}
          />
          <div className="shrink-0">
            {toolbar}
          </div>
          <ScrollArea ref={appsScrollRef} className="min-h-0 flex-1" contentClassName="px-4 py-4 safe-bottom md:px-(--surface-inset)" data-testid="apps-page-scroller">
            <PagePullToRefreshIndicator pull={appsPull} />
            <div className="stack-y-4" data-testid="connected-apps-v3-section">
              {body}
            </div>
          </ScrollArea>
        </div>
        <AppDetailHostContext.Provider value={detailHost}>{dialogs}</AppDetailHostContext.Provider>
      </div>
    );
  }

  return (
    <div className="mb-6 stack-y-4" data-testid="connected-apps-v3-section">
      <SectionHeader icon={<AppWindow size={16} />} label={connectedAppsLabel} action={addAppMenu} />
      <div>
        {toolbar}
      </div>
      {body}
      {dialogs}
    </div>
  );
}
