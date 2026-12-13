import { useCallback, useEffect, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { isImBridgeProviderId } from "@botiverse/raft-shared";

import { useServerPermissions } from "../../hooks/useServerPermissions";
import { useChannelStore } from "../../store/channelStore";
import { useServerStore } from "../../store/serverStore";
import { ImBridgeConnectionPage } from "../../features/settings/im-bridges/ImBridgeConnectionPage";
import type { ImBridgeShownChange } from "../../features/settings/im-bridges/ImBridgeConnectionPage";
import { ImBridgesOverviewPage } from "../../features/settings/im-bridges/ImBridgesOverviewPage";
import { imBridgesClient } from "../../features/settings/im-bridges/imBridgesApi";
import Banner from "../ui/Banner";
import { FeishuBridgeCard } from "./FeishuBridgeCard";
import SlackBridgeSetupWizard from "./SlackBridgeSetupWizard";
import { feishuBridgeProvisioningClient } from "./feishuBridgeProvisioningApi";
import type { FeishuBridgeProvisioningClient } from "./feishuBridgeProvisioningApi";
import type { IMBridgeProvider } from "./imBridgeProviders";
import { useIMBridgesSurfaceGate } from "./useIMBridgesSurfaceGate";
import type { SlackBridgeProvisioningProvider } from "./slackBridgeProvisioning";
import { slackBridgeProvisioningProvider } from "./slackBridgeProvisioningApi";
import { readSlackOAuthReturnError, stripSlackOAuthReturnParams } from "./slackOAuthReturn";
import type { SlackOAuthReturnError } from "./slackOAuthReturn";

export function SlackBridgeProviderCard({
  canManage,
  provisioning,
  oauthReturnError,
}: {
  canManage: boolean;
  provisioning: SlackBridgeProvisioningProvider;
  oauthReturnError: SlackOAuthReturnError | null;
}) {
  const { formatMessage } = useIntl();

  return (
    <div className="stack-y-4" data-testid="im-bridges-provider-slack">
      {oauthReturnError && (
        <Banner
          intent="warning"
          density="lg"
          withIcon
          title={formatMessage({ id: "settings.slackBridge.oauthReturn.title" })}
          data-testid="slack-oauth-return-error"
        >
          {formatMessage({ id: oauthReturnError.messageId }, { code: oauthReturnError.code })}
        </Banner>
      )}

      <SlackBridgeSetupWizard canManage={canManage} provider={provisioning} />
    </div>
  );
}

/**
 * The Feishu card, drawn afresh for each server: switching servers drops its
 * forms and any read still in flight for the server left behind.
 */
export function FeishuBridgeProviderCard({ canManage, client, onShownChange, healthReason = null }: {
  canManage: boolean;
  client: FeishuBridgeProvisioningClient;
  onShownChange?: ImBridgeShownChange;
  /** The overview's health reason for the connection (`permission_missing`, …), for the Status block. */
  healthReason?: string | null;
}) {
  const serverId = useServerStore((state) => state.current?.id ?? null);
  const storedChannels = useChannelStore((state) => state.channels);
  // A pair can use a public or private channel of this server that isn't archived (F2 checks again).
  const channels = useMemo(() => storedChannels
    .filter((channel) => (channel.type === "channel" || channel.type === "private") && !channel.archivedAt
      && (!channel.serverId || channel.serverId === serverId))
    .map((channel) => ({ id: channel.id, name: channel.name })), [serverId, storedChannels]);
  return (
    <div data-testid="im-bridges-provider-feishu">
      <FeishuBridgeCard key={serverId ?? "none"} canManage={canManage} client={client} channels={channels} onShownChange={onShownChange} healthReason={healthReason} />
    </div>
  );
}

export default function IMBridgesSettingsSection() {
  const { capabilities } = useServerPermissions();
  const imBridges = useIMBridgesSurfaceGate();
  const subPage = useParams()["*"] ?? "";
  const location = useLocation();
  const navigate = useNavigate();
  // Read once on arrival from Slack, then drop the params so a refresh or a
  // shared link does not replay the failure.
  const [oauthReturnError] = useState(() => readSlackOAuthReturnError(location.search));
  useEffect(() => {
    if (!readSlackOAuthReturnError(location.search)) return;
    navigate(
      { pathname: location.pathname, search: stripSlackOAuthReturnParams(location.search), hash: location.hash },
      { replace: true },
    );
  }, [location.hash, location.pathname, location.search, navigate]);

  // Feature-flag reads are server-scoped and fail closed while unresolved.
  // The route remains addressable for deep links, but must not expose a
  // provider setup surface without an explicit server allow rule: only the
  // providers whose own flag is on get a card.
  if (!imBridges.enabled) return null;

  return (
    <IMBridgesPages
      canManage={capabilities.manageIntegrations}
      providers={imBridges.providers}
      oauthReturnError={oauthReturnError}
      subPage={subPage}
    />
  );
}

/**
 * Settings › IM bridges (design v3 §1, §2): the overview, or a connection's sub-page at
 * `/settings/im-bridges/<provider>`, which hosts that provider's card. An address for a provider this page doesn't
 * know, or whose flag is off (Feishu's in production), shows the overview.
 */
function IMBridgesPages({
  canManage,
  providers,
  oauthReturnError,
  subPage,
}: {
  canManage: boolean;
  /** The providers whose own flag is on: only these get a connection page (peng 18656 #5). */
  providers: readonly IMBridgeProvider[];
  oauthReturnError: SlackOAuthReturnError | null;
  subPage: string;
}) {
  const serverId = useServerStore((state) => state.current?.id ?? null);
  const serverSlug = useServerStore((state) => state.current?.slug ?? null);
  const navigate = useNavigate();
  const provider = isImBridgeProviderId(subPage) && providers.includes(subPage) ? subPage : null;
  // Slack's connect and authorize from the chooser, as its wizard does it (connect, then leave for Slack's OAuth).
  const connectSlack = useCallback(async () => {
    try {
      const connected = await slackBridgeProvisioningProvider.connect();
      if (connected.snapshot.stage === "oauth") {
        const result = await slackBridgeProvisioningProvider.beginOAuth();
        if (result.kind === "redirect") {
          window.location.assign(result.url);
          return true;
        }
      }
      // Already past authorization: its page says where it stands.
      if (serverSlug) navigate(`/s/${serverSlug}/settings/im-bridges/slack`);
      return true;
    } catch {
      return false;
    }
  }, [navigate, serverSlug]);

  // The provider's own section on its connection page (its card, moved here unchanged).
  const slackSection = useCallback(() => (
    <SlackBridgeProviderCard canManage={canManage} provisioning={slackBridgeProvisioningProvider} oauthReturnError={oauthReturnError} />
  ), [canManage, oauthReturnError]);
  const feishuSection = useCallback((onShownChange: ImBridgeShownChange, healthReason: string | null) => (
    <FeishuBridgeProviderCard
      canManage={canManage}
      client={feishuBridgeProvisioningClient}
      onShownChange={onShownChange}
      healthReason={healthReason}
    />
  ), [canManage]);

  if (!serverSlug) return null;
  if (provider) {
    return (
      <ImBridgeConnectionPage
        key={`${serverId ?? "none"}:${provider}`}
        provider={provider}
        client={imBridgesClient}
        connectionSection={provider === "slack" ? slackSection : feishuSection}
      />
    );
  }
  return (
    <ImBridgesOverviewPage
      key={serverId ?? "none"}
      client={imBridgesClient}
      serverSlug={serverSlug}
      oauthReturnError={oauthReturnError}
      onConnectSlack={connectSlack}
    />
  );
}
