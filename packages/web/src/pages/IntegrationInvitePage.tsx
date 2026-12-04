import { effectiveAllowedOAuthScopes } from "@botiverse/raft-shared";
import type { AppAgentAccessMode } from "@botiverse/raft-shared";
import { AppSetupPanel, AppSetupRequirement } from "../components/integrations/AppSetup";
import { useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import { useNavigate, useParams } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { Button } from "@botiverse/raft-ui";
import api from "../api/client";
import { isSecondFactorStepUpCancelled, withSecondFactorStepUp } from "../components/settings/secondFactorStepUp";
import {
  APP_BOT_HANDLE_CONFLICT,
  ConnectedAppBotHandleConflictNotice,
  ConnectedAppBotInstallOption,
} from "../components/settings/ConnectedAppBot";
import type { AppBotOffer } from "../components/settings/ConnectedAppBot";
import Banner from "../components/ui/Banner";
import CenteredCardFrame from "../components/auth/CenteredCardFrame";
import { ConnectedAppLogo } from "../components/settings/ConnectedAppLogo";
import { ConnectedAppUrlLink } from "../features/apps/connected-apps/ConnectedAppUrlLink";
import { InstallAgentAccessChoice } from "../features/apps/InstallAgentAccessChoice";
import { revealAgentListOnOpen } from "../features/apps/agentListReveal";
import { installedAppDetailSearch } from "../features/apps/useAppBotLink";
import { AppPermissionSetList } from "../components/integrations/AppPermissionSetList";
import { AppPromptTextSection } from "../components/integrations/AppPromptText";
import {
  appPermissionsChangedCurrentSet,
  expectedAppPermissionsBody,
  isAppPermissionsChangedError,
  isExpectedPermissionsRequiredError,
} from "../lib/appPermissionExpectation";
import { appTextChangedCurrent, expectedTextRevisionBody, installEntryPromptText, readPromptTextRevisionId } from "../lib/appPromptText";
import { APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY, useServerFeatureFlag } from "../store/serverFeatureFlags";

type OAuthClientShareInvite = {
  client: {
    id: string;
    clientId: string;
    name: string;
    description: string | null;
    homepageUrl: string | null;
    returnUrl: string | null;
    allowedScopes: string[] | null;
    /** Data groups an install approves; absent on an older server. */
    appNotificationGroups?: string[];
    logoUrl: string | null;
    publisherName: string | null;
    sourceServerName: string | null;
    installedAt: string | null;
    setupUrl?: string | null;
    setupDescription?: string | null;
    whenToUse?: string | null;
    /** The text revision name / description / whenToUse are (app_prompt_text_consent); installing confirms it. */
    promptTextRevisionId?: string | null;
    /** The App's bot on the link's target Server, as the App lists carry it; absent when it ships none (or an older server). */
    bot?: AppBotOffer;
    /** Which agents the App suggests it opens to: "Who can use it" starts there. Absent from an older server. */
    agentAccessDefault?: AppAgentAccessMode;
  };
  link: {
    id: string;
    /** The slug the link was made for; absent from older servers. */
    targetServerSlug?: string | null;
    expiresAt: string | null;
  };
  /** The link's one target Server, which the viewer owns or administers. */
  manageableServers: Array<{
    id: string;
    name: string;
    slug: string;
    role: string;
    installedAt: string | null;
  }>;
  /** On the install's answer: app_bot_handle_conflict when the App installed but its bot didn't join. */
  warnings?: string[];
};

/**
 * The server's one answer for a link that can't install for this viewer
 * (unknown, revoked, used, expired, or for a Server they aren't in): never which.
 */
const PRIVATE_APP_INVITE_INVALID = "private_app_invite_invalid";
/** A member of the link's target Server without owner/admin: the server names that Server. */
const PRIVATE_APP_INVITE_ADMIN_REQUIRED = "private_app_invite_admin_required";

type InviteErrorBody = { code?: unknown; targetServer?: { name?: unknown } };

function inviteErrorBody(err: unknown): InviteErrorBody | undefined {
  return (err as { response?: { data?: InviteErrorBody } } | null)?.response?.data;
}

/** The localized explanation for the server's two invite refusals, or null for any other error. */
function inviteRefusalMessage(err: unknown, formatMessage: IntlShape["formatMessage"]): string | null {
  const body = inviteErrorBody(err);
  if (body?.code === PRIVATE_APP_INVITE_INVALID) {
    return formatMessage({ id: "pages.integrationInvite.inviteInvalid" });
  }
  if (body?.code === PRIVATE_APP_INVITE_ADMIN_REQUIRED && typeof body.targetServer?.name === "string") {
    return formatMessage({ id: "pages.integrationInvite.needTargetAdmin" }, { server: body.targetServer.name });
  }
  return null;
}

/** The homepage's host, as the App details' head shows it; null without one. */
function homepageDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).hostname;
  } catch {
    return raw;
  }
}

export default function IntegrationInvitePage() {
  const { formatDate, formatMessage } = useIntl();
  const { token = "" } = useParams();
  const navigate = useNavigate();
  const [invite, setInvite] = useState<OAuthClientShareInvite | null>(null);
  const [selectedServerId, setSelectedServerId] = useState("");
  const [loading, setLoading] = useState(true);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState("");
  const [installed, setInstalled] = useState(false);
  // f4: "Also add @bot", checked by default; unchecked declines the bot for this Server.
  const [installWithBot, setInstallWithBot] = useState(true);
  // The handle of a bot the install couldn't add (taken on the Server).
  const [botConflictHandle, setBotConflictHandle] = useState<string | null>(null);
  // "Who can use it", as Discover's Add: null until the admin picks, so it reads the App's suggestion.
  const [agentAccess, setAgentAccess] = useState<AppAgentAccessMode | null>(null);

  // Effect Event: the fetch re-runs only when the token changes, while still
  // reading the current formatMessage for its fallback copy.
  const loadInvite = useEffectEvent(async () => {
    setLoading(true);
    setError("");
    try {
      const { data } = await api.get(`/integration-invites/${encodeURIComponent(token)}`);
      setInvite(data);
      // A link installs on one Server: the server sends only that one.
      const target = (data as OAuthClientShareInvite).manageableServers[0];
      setSelectedServerId(target?.id ?? "");
      setInstalled(Boolean(target?.installedAt));
    } catch (err: any) {
      setError(inviteRefusalMessage(err, formatMessage)
        ?? (err.response?.data?.error || formatMessage({ id: "pages.integrationInvite.inviteNotFound" })));
    } finally {
      setLoading(false);
    }
  });

  useEffect(() => {
    void loadInvite();
  }, [token]);

  const selectedServer = invite?.manageableServers.find((server) => server.id === selectedServerId) ?? null;
  // The app's whole declared set, unfiltered: what the list shows is what the
  // install sends as expected_scopes / expected_groups.
  const installScopes = useMemo(() => effectiveAllowedOAuthScopes(invite?.client.allowedScopes), [invite?.client.allowedScopes]);
  const installGroups = useMemo(() => invite?.client.appNotificationGroups ?? [], [invite?.client.appNotificationGroups]);
  // The flag of the Server picked as the install target.
  const promptTextConsent = useServerFeatureFlag(APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY, { serverId: selectedServerId || null }).enabled;
  const shownTextRevisionId = promptTextConsent && invite ? readPromptTextRevisionId(invite.client) : null;
  const shownText = shownTextRevisionId && invite ? installEntryPromptText(invite.client) : null;
  // As the marketplace install: offered for an App that ships a bot. Not
  // offered, the install sends no `bot`.
  const offeredBot = invite?.client.bot ?? null;
  const botChoice = offeredBot ? installWithBot : undefined;
  // Offered when the server says what the App suggests (an older server doesn't: the install sends none).
  const suggestedAgentAccess = invite?.client.agentAccessDefault ?? null;
  const agentAccessChoice = suggestedAgentAccess ? agentAccess ?? suggestedAgentAccess : undefined;
  const appRowId = invite?.client.id;
  const install = useCallback(async () => {
    if (!selectedServerId) return;
    setInstalling(true);
    setError("");
    setBotConflictHandle(null);
    try {
      // Sends back exactly the set listed below; the server records it only
      // while it still equals the app's declaration.
      // Two-step verification on: a sign-in that passed it (approver check).
      const { data } = await withSecondFactorStepUp(() => api.post<OAuthClientShareInvite>(`/integration-invites/${encodeURIComponent(token)}/install`, {
        serverId: selectedServerId,
        ...expectedAppPermissionsBody(installScopes, installGroups),
        ...expectedTextRevisionBody(shownTextRevisionId),
        // Unchecked declines the bot here ("revoked"), so this Server isn't asked again.
        ...(botChoice !== undefined ? { bot: botChoice } : {}),
        ...(agentAccessChoice !== undefined ? { agentAccess: agentAccessChoice } : {}),
      }), "appAccess");
      // Added for selected agents: its details open on the agent list (as Discover's Add).
      if (agentAccessChoice === "selected" && appRowId) revealAgentListOnOpen(appRowId);
      setInvite(data);
      setInstalled(true);
      // The install went through; only the bot didn't join (its handle is taken).
      const handle = data.client?.bot?.handle ?? offeredBot?.handle;
      if (botChoice && handle && data.warnings?.includes(APP_BOT_HANDLE_CONFLICT)) {
        setBotConflictHandle(handle);
      }
    } catch (err: any) {
      // Closing "Verify it's you" cancels: nothing to report.
      if (isSecondFactorStepUpCancelled(err)) return;
      if (isAppPermissionsChangedError(err)) {
        // Show the app's current set and text in place, so the next click
        // sends what the admin now sees. The response carries both.
        const current = appPermissionsChangedCurrentSet(err);
        const text = shownTextRevisionId ? appTextChangedCurrent(err, shownTextRevisionId) : null;
        setInvite((value) => value && {
          ...value,
          client: {
            ...value.client,
            ...(current ? { allowedScopes: current.scopes, appNotificationGroups: current.groups } : {}),
            ...(text ? { promptTextRevisionId: text.revisionId, ...(text.fields ?? {}) } : {}),
          },
        });
        setError(formatMessage({ id: text ? "appPromptText.textChanged" : "pages.integrationInvite.permissionsChanged" }));
        return;
      }
      if (isExpectedPermissionsRequiredError(err)) {
        setError(formatMessage({ id: "appPermissionSet.reloadRequired" }));
        return;
      }
      const refusal = inviteRefusalMessage(err, formatMessage);
      if (refusal) {
        // Used, revoked or expired since the page loaded, or not this person's
        // to install: nothing left to install here.
        setInvite(null);
        setError(refusal);
        return;
      }
      setError(err.response?.data?.error || formatMessage({ id: "pages.integrationInvite.installFailed" }));
    } finally {
      setInstalling(false);
    }
  }, [agentAccessChoice, appRowId, botChoice, formatMessage, installGroups, installScopes, offeredBot?.handle, selectedServerId, shownTextRevisionId, token]);
  const handleInstallClick = useCallback(() => {
    void install();
  }, [install]);
  const selectedServerSlug = selectedServer?.slug;
  // The App's details on that Server's Apps page (`?installed_app=<app id>`).
  const openInstalledApp = useCallback(() => {
    if (!selectedServerSlug || !appRowId) return;
    navigate(`/s/${selectedServerSlug}/apps${installedAppDetailSearch(appRowId)}`);
  }, [appRowId, navigate, selectedServerSlug]);

  const sharedBy = invite ? formatMessage(
    { id: invite.client.sourceServerName ? "pages.integrationInvite.sharedBy" : "pages.integrationInvite.sharedByNoSource" },
    {
      app: invite.client.name,
      publisher: invite.client.publisherName ?? formatMessage({ id: "pages.integrationInvite.sharedBySomeone" }),
      sourceServer: invite.client.sourceServerName ?? "",
    },
  ) : null;
  const expiresAt = invite?.link.expiresAt ?? null;

  return (
    // The brand frame the other signed-in invite pages use (ExternalInvitePage): its scroller is the page's.
    <CenteredCardFrame maxWidthClass="max-w-xl">
      <div className="stack-y-6 font-sans text-foreground" data-testid="integration-invite-page">
        {loading ? (
          <p className="py-12 text-center text-callout text-foreground-muted">{formatMessage({ id: "pages.integrationInvite.loading" })}</p>
        ) : error && !invite ? (
          <>
            <h1 className="text-title text-foreground">{formatMessage({ id: "pages.integrationInvite.title" })}</h1>
            <Banner intent="warning">{error}</Banner>
          </>
        ) : invite ? (
          <>
            {/* The head (App detail v6): the App, who shared it with you and from where. Its homepage is the
                one address shown; the client ID and the callback are the developer's, not the admin's. */}
            <header className="stack-y-4">
              <div className="flex min-w-0 items-start gap-3">
                <ConnectedAppLogo name={invite.client.name} logoUrl={invite.client.logoUrl} seed={invite.client.id} size="lg" />
                <div className="min-w-0">
                  <h1 className="break-words text-title text-foreground">{invite.client.name}</h1>
                  <ConnectedAppUrlLink url={invite.client.homepageUrl} label={homepageDomain(invite.client.homepageUrl)} className="mt-1" />
                </div>
              </div>
              <p className="break-words text-body text-foreground" data-testid="integration-invite-shared-by">{sharedBy}</p>
              {invite.client.description ? (
                <p className="break-words text-callout text-foreground-muted">{invite.client.description}</p>
              ) : null}
            </header>

            {error ? <Banner intent="warning">{error}</Banner> : null}
            {botConflictHandle ? <ConnectedAppBotHandleConflictNotice handle={botConflictHandle} /> : null}
            {installed && selectedServer ? (
              <Banner intent="success">
                {formatMessage({ id: "pages.integrationInvite.installedBanner" }, { app: invite.client.name, server: selectedServer.name })}
              </Banner>
            ) : null}

            {invite.client.setupUrl ? installed && selectedServerId
              ? <AppSetupPanel clientId={invite.client.id} serverId={selectedServerId} />
              : <AppSetupRequirement url={invite.client.setupUrl} description={invite.client.setupDescription} /> : null}

            {!selectedServer ? (
              <Banner intent="warning">{formatMessage({ id: "pages.integrationInvite.needAdmin" })}</Banner>
            ) : installed ? (
              // Added: the step after is the App's own details on that Server's Apps page.
              <div>
                <Button type="button" onClick={openInstalledApp} size="lg" variant="outline" className="w-full sm:w-auto" data-testid="integration-invite-view-app">
                  {formatMessage({ id: "pages.integrationInvite.viewApp" }, { app: invite.client.name })}
                  {/* The Apps page is inside Raft: an arrow, never ↗. */}
                  <ArrowRight data-icon="inline-end" aria-hidden="true" />
                </Button>
              </div>
            ) : (
              <>
                {/* What adding approves, flat on the page: the permissions, the bot, who can use it, the agent text. */}
                <section className="stack-y-2" data-testid="integration-invite-approves">
                  <h2 className="text-subhead font-semibold text-foreground">
                    {formatMessage({ id: "pages.integrationInvite.installCommitPermissions" }, { server: selectedServer.name })}
                  </h2>
                  <AppPermissionSetList scopes={installScopes} groups={installGroups} />
                </section>
                {offeredBot ? (
                  <ConnectedAppBotInstallOption
                    appName={invite.client.name}
                    bot={offeredBot}
                    serverName={selectedServer.name}
                    checked={installWithBot}
                    disabled={installing}
                    onCheckedChange={setInstallWithBot}
                  />
                ) : null}
                {suggestedAgentAccess ? (
                  <InstallAgentAccessChoice
                    appName={invite.client.name}
                    value={agentAccess ?? suggestedAgentAccess}
                    suggested={suggestedAgentAccess}
                    disabled={installing}
                    onChange={setAgentAccess}
                  />
                ) : null}
                {shownText ? <AppPromptTextSection fields={shownText} service={invite.client.clientId} /> : null}

                {/* The one step: Add {App}, then what the link allows. */}
                <div className="stack-y-2" data-testid="integration-invite-target">
                  <Button
                    type="button"
                    onClick={handleInstallClick}
                    disabled={installing || !selectedServerId}
                    loading={installing}
                    size="lg"
                    variant="accent"
                    className="w-full sm:w-auto"
                    data-testid="integration-invite-add"
                  >
                    {formatMessage({ id: "pages.integrationInvite.addApp" }, { app: invite.client.name })}
                  </Button>
                  <p className="text-footnote text-foreground-muted">
                    {expiresAt
                      ? formatMessage({ id: "pages.integrationInvite.singleUseNoteExpires" }, {
                        server: selectedServer.name,
                        date: formatDate(expiresAt, { year: "numeric", month: "long", day: "numeric" }),
                      })
                      : formatMessage({ id: "pages.integrationInvite.singleUseNote" }, { server: selectedServer.name })}
                  </p>
                </div>
              </>
            )}
          </>
        ) : null}
      </div>
    </CenteredCardFrame>
  );
}
