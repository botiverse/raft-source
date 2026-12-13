import { Panel, ScrollArea, Spinner } from "@botiverse/raft-ui";
import { useEffect, useMemo } from "react";
import type { ReactNode } from "react";
import { useServerStore } from "../../store/serverStore";
import { CurrentServerNotificationsCard } from "./notifications/NotificationSettingsSection";
import { useMobileBack } from "../../hooks/useAppNavigate";
import ServerThemeSection from "./ServerThemeSection";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { useIntl } from "react-intl";
import PanelHeader from "../ui/PanelHeader";
import { SettingsSubPageTitle } from "./SettingsSubPageTitle";
import IMBridgesSettingsSection from "./IMBridgesSettingsSection";
import { useIMBridgesSurfaceGate } from "./useIMBridgesSurfaceGate";
import { useChannelStore } from "../../store/channelStore";
import { hasChatSurfaces } from "../../embed";
import { useServerFeatureFlag, VOICE_DICTATION_FEATURE_FLAG_KEY } from "../../store/serverFeatureFlags";
import { isImBridgeProviderId } from "@botiverse/raft-shared";
import { imBridgeProviderDefinition } from "../../features/settings/im-bridges/imBridgeProviderDefinitions";
import { canUseComposerVoiceDictation } from "../../features/composer/voiceDictationGate";
import {
  SETTINGS_TAB_TITLE_ID,
  canOpenSettingsTab,
  canViewAppAuthorizations,
  normalizeSettingsTab,
} from "./settingsNavigation";
import { LazyAboutFeedbackPanel } from "./LazyAboutFeedbackDialog";
import { ServerTabContent } from "../../features/settings/server/ServerTabContent";
import { AdministrationTabContent } from "../../features/settings/administration/AdministrationTabContent";
import { AccountSection } from "../../features/settings/account/AccountSection";
import { DeleteAccountPage } from "../../features/settings/account/DeleteAccountPage";
import { useParams } from "react-router-dom";
import { useScrollToSettingsSection } from "../../features/settings/shared/useScrollToSettingsSection";
import { useSettingsSearchLifetime } from "../../features/settings/search/settingsSearchStore";
import { NotificationsTabContent } from "../../features/settings/notifications/NotificationsTabContent";
import { VoiceDictationTabContent } from "../../features/settings/voice-dictation/VoiceDictationTabContent";
import type { PublicTranslationSettingsContext } from "../../features/settings/language-region/publicTranslationSettingsContext";
import { LanguageRegionSection } from "../../features/settings/language-region/LanguageRegionSection";
import { LabsTabContent } from "../../features/settings/labs/LabsTabContent";
import { BillingTabContent } from "../../features/settings/billing/BillingTabContent";
import { AppearanceSection } from "../../features/settings/appearance/AppearanceSection";
import { AboutSection } from "../../features/settings/about/AboutSection";
import { AppAuthorizationsTab } from "../../features/settings/appAuthorizations/AppAuthorizationsTab";

export function SettingsPanel({
  tab: tabProp,
  accountInitialError,
  accountPasswordChangeIntent = false,
  showAboutWorkspace = true,
  publicTranslationContext,
  publicSurface = false,
}: {
  tab?: string;
  accountInitialError?: string;
  accountPasswordChangeIntent?: boolean;
  showAboutWorkspace?: boolean;
  publicTranslationContext?: PublicTranslationSettingsContext;
  /** Rendered inside the public server page (anonymous or nonmember). */
  publicSurface?: boolean;
}) {
  const { formatMessage } = useIntl();
  // A host-shell embed skips the chat startup loads, and the channel list is one
  // of them. Two sections here read it (system channels, archived channels), so
  // settings asks for it itself there.
  const settingsServerId = useServerStore((s) => s.current?.id ?? null);
  useEffect(() => {
    if (!hasChatSurfaces() && settingsServerId) void useChannelStore.getState().loadChannels();
  }, [settingsServerId]);
  const requestedSettingsTab = normalizeSettingsTab(tabProp);
  // IM bridges shows when any provider's flag is on for this server.
  const imBridgesGate = useIMBridgesSurfaceGate();
  const voiceDictationGate = useServerFeatureFlag(VOICE_DICTATION_FEATURE_FLAG_KEY);
  const { capabilities, role } = useServerPermissions();
  const voiceDictationAllowed = canUseComposerVoiceDictation({
    flagEnabled: voiceDictationGate.enabled,
    serverRole: role,
  });
  // A gated tab opened directly (a link, the App's embed) waits for its flag
  // instead of showing Account until it arrives and then switching
  // (#triage:#166). Only a flag that is off falls back to Account. App
  // authorizations doesn't wait: it is everyone's (its link previews), and the
  // accounts its flags add come below them, so they move nothing (#proj-raft-ui:#351).
  const gatedTabPending = (requestedSettingsTab === "im-bridges" && !imBridgesGate.resolved)
    || (requestedSettingsTab === "voice-dictation" && !publicSurface && role !== "guest" && !voiceDictationGate.resolved);
  const gatedTabClosed = (requestedSettingsTab === "im-bridges" && !imBridgesGate.enabled)
    || (requestedSettingsTab === "authorized-accounts" && !canViewAppAuthorizations(role))
    || (requestedSettingsTab === "voice-dictation" && (publicSurface || !voiceDictationAllowed));
  const settingsTab = gatedTabPending
    ? requestedSettingsTab
    : gatedTabClosed || !canOpenSettingsTab(requestedSettingsTab, capabilities)
    ? "account"
    : requestedSettingsTab;
  // Every tab title maps through the catalog — and now the type says so, so the
  // claim cannot go stale again. It had: `about` was absent, and this fallback
  // silently rendered the English `label`.
  // Account › Delete Account (/settings/account/delete) is Account's level-2
  // page: its own title, and back goes to Account.
  const subPage = useParams()["*"];
  const deleteAccount = settingsTab === "account" && subPage === "delete";
  // IM bridges › <provider>: a connection's page, back to IM bridges. Only for a provider that is on: an address for
  // one that is off (Feishu's in production) shows the overview, titled as such.
  const imBridgeConnection = settingsTab === "im-bridges" && isImBridgeProviderId(subPage) && imBridgesGate.providers.includes(subPage)
    ? subPage
    : null;
  const activeLabel = formatMessage({
    id: deleteAccount
      ? "accountDeletion.action"
      : imBridgeConnection ? imBridgeProviderDefinition(imBridgeConnection).nameId : SETTINGS_TAB_TITLE_ID[settingsTab],
  });
  const serverSlug = useServerStore((s) => s.current?.slug);
  useScrollToSettingsSection();
  // A phone's settings page keeps Search settings' query for Back to the results.
  useSettingsSearchLifetime(serverSlug);
  // Mobile back: Settings sub-pages (account / browser / server) are
  // level-2 views inside the Settings tab. Per iOS NavigationView model
  // (@stdrc 2026-04-30 #proj-uiux:c8711d2a), every level-2+ view must
  // cover the tab bar and show a top-left back button — so we pop back
  // to the Settings tab home here.
  const onMobileBack = useMobileBack(serverSlug
    ? `/s/${serverSlug}/settings${deleteAccount ? "/account" : imBridgeConnection ? "/im-bridges" : ""}`
    : "/");
  // embed=1: the mobile app renders this tab inside an in-app WebView with its
  // own native header (Administration/Billing pattern, botiverse/mobile#868).
  // Drop the panel header so the page isn't double-chromed; content only.
  const embedded = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("embed") === "1";
  const headerContainerProps = useMemo(() => ({
    "data-testid": "settings-panel-header",
    "data-slock-settings-tab": settingsTab,
  }), [settingsTab]);
  const mobileBackProps = useMemo(
    () => ({ "data-testid": "settings-mobile-back", title: formatMessage({ id: "settings.tabs.back" }) }),
    [formatMessage],
  );

  return (
    // One seam between two regions: the settings list beside this panel
    // already draws it, so the frame is inset and draws none of its own.
    // Settings content sits on paper.
    <Panel edge="inset" className="flex min-h-0 flex-1 flex-col bg-layer-canvas text-foreground" data-testid="settings-panel-frame">
      {!embedded && settingsTab !== "feedback" && (
        <PanelHeader
          title={activeLabel}
          titleSlot={deleteAccount && serverSlug ? (
            <SettingsSubPageTitle
              tabLabel={formatMessage({ id: "settings.tabs.account" })}
              tabHref={`/s/${serverSlug}/settings/account`}
              title={activeLabel}
            />
          ) : imBridgeConnection && serverSlug ? (
            <SettingsSubPageTitle
              tabLabel={formatMessage({ id: "settings.tabs.imBridges" })}
              tabHref={`/s/${serverSlug}/settings/im-bridges`}
              title={activeLabel}
            />
          ) : undefined}
          containerProps={headerContainerProps}
          onMobileBack={onMobileBack}
          mobileBackProps={mobileBackProps}
        />
      )}

      {/* Content: Feedback fills the panel and scrolls itself; every other
          tab scrolls in a raft-ui ScrollArea, padded inside it so the
          scrollbar stays at the panel's edge. */}
      <SettingsContentFrame feedback={settingsTab === "feedback"}>
        {gatedTabPending && (
          <div aria-busy="true" className="flex min-h-40 items-center justify-center" data-testid="settings-tab-pending">
            <Spinner size="md" aria-label={formatMessage({ id: "common.loading" })} />
          </div>
        )}
        {deleteAccount && <DeleteAccountPage />}
        {settingsTab === "account" && !deleteAccount && (
          <AccountSection
            initialError={accountInitialError}
            passwordChangeIntent={accountPasswordChangeIntent}
          />
        )}
        {settingsTab === "language-region" && <LanguageRegionSection publicContext={publicTranslationContext} />}
        {settingsTab === "appearance" && <AppearanceSection publicSurface={publicSurface} />}
        {settingsTab === "notifications" && <NotificationsTabContent />}
        {settingsTab === "voice-dictation" && !gatedTabPending && <VoiceDictationTabContent />}
        {settingsTab === "theme" && <ServerThemeSection />}
        {settingsTab === "server-notifications" && <CurrentServerNotificationsCard />}
        {settingsTab === "server" && <ServerTabContent />}
        {settingsTab === "labs" && <LabsTabContent />}
        {settingsTab === "billing" && <BillingTabContent />}
        {settingsTab === "administration" && <AdministrationTabContent />}
        {settingsTab === "im-bridges" && !gatedTabPending && <IMBridgesSettingsSection />}
        {settingsTab === "authorized-accounts" && !gatedTabPending && <AppAuthorizationsTab />}
        {/* No Applications tab: the server's Apps are on the Apps page and each person's link previews
            in App authorizations (#wg-apps-ux:#32); SettingsRoute sends its links there. */}
        {settingsTab === "about" && <AboutSection showWorkspace={showAboutWorkspace} />}
        {settingsTab === "feedback" && <LazyAboutFeedbackPanel />}
      </SettingsContentFrame>
    </Panel>
  );
}

function SettingsContentFrame({ feedback, children }: { feedback: boolean; children: ReactNode }) {
  if (feedback) return <div className="min-h-0 flex-1 bg-layer-canvas">{children}</div>;
  return (
    <ScrollArea
      className="flex-1 bg-layer-canvas text-foreground"
      contentClassName="px-4 py-4 mobile-nav-clearance md:px-(--surface-inset) md:pointer-fine:pt-(--page-top) md:pointer-fine:pb-(--page-inset)"
    >
      {children}
    </ScrollArea>
  );
}
