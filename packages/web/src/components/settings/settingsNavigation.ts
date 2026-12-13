import {
  BadgeInfo,
  Bell,
  Building2,
  CreditCard,
  FlaskConical,
  Languages,
  Mic,
  ArrowLeftRight,
  Palette,
  Shield,
  Type,
  User,
  AppWindow,
  BellDot,
  KeyRound,
} from "lucide-react";
import { FeedbackIcon } from "@botiverse/ricons";
import type { ComponentType, SVGProps } from "react";
import type { MessageId } from "../../i18n/messages/en";
import type { ServerCapabilities, ServerRole } from "@botiverse/raft-shared";

const IM_BRIDGES_LABEL = "IM Bridges";
// The on-screen titles come from SETTINGS_TAB_TITLE_ID; these are the legacy English fields.
const THEME_LABEL = "Theme";
const SERVER_NOTIFICATIONS_LABEL = "Notifications";
const APP_AUTHORIZATIONS_LABEL = "App authorizations";
const VOICE_DICTATION_LABEL = "Voice dictation";

/** A lucide or raft-ui icon component. */
type SettingsTabIcon = ComponentType<SVGProps<SVGSVGElement>>;

export const SETTINGS_TABS = [
  { id: "account", label: "Account", title: "Account", icon: User },
  { id: "language-region", label: "Language & Region", title: "Language & Region", icon: Languages },
  { id: "appearance", label: "Appearance", title: "Appearance", icon: Type },
  { id: "notifications", label: "Notifications", title: "Notifications", icon: Bell },
  { id: "voice-dictation", label: VOICE_DICTATION_LABEL, title: VOICE_DICTATION_LABEL, icon: Mic },
  // The member's own settings in the current server (its theme, its mute).
  { id: "theme", label: THEME_LABEL, title: THEME_LABEL, icon: Palette },
  { id: "server-notifications", label: SERVER_NOTIFICATIONS_LABEL, title: SERVER_NOTIFICATIONS_LABEL, icon: BellDot },
  { id: "server", label: "Server Profile", title: "Server Profile", icon: Building2 },
  { id: "billing", label: "Plan & Billing", title: "Plan & Billing", icon: CreditCard },
  { id: "administration", label: "Administration", title: "Administration", icon: Shield },
  { id: "im-bridges", label: IM_BRIDGES_LABEL, title: IM_BRIDGES_LABEL, icon: ArrowLeftRight },
  // App authorizations, at /settings/app-authorizations: what the member gave Apps on this server,
  // the accounts they connected (RFC 087, Server flag `mcp_personal_accounts`) and their own link
  // previews. The id is the page's first name, kept for product events (SETTINGS_PAGE_TABS).
  { id: "authorized-accounts", label: APP_AUTHORIZATIONS_LABEL, title: APP_AUTHORIZATIONS_LABEL, icon: KeyRound },
  // Applications: no page any more (#wg-apps-ux:#32). Its slugs stay so old links resolve, and
  // SettingsRoute sends them to the Apps page (a guest's, to App authorizations).
  { id: "integrations", label: "Applications", title: "Applications", icon: AppWindow },
  { id: "labs", label: "Labs", title: "Labs", icon: FlaskConical },
  { id: "about", label: "About", title: "About", icon: BadgeInfo },
  { id: "feedback", label: "Feedback", title: "My Feedback", icon: FeedbackIcon },
] as const satisfies ReadonlyArray<{
  id: string;
  label: string;
  title: string;
  icon: SettingsTabIcon;
}>;

export type SettingsTabId = typeof SETTINGS_TABS[number]["id"];

export function canOpenSettingsTab(
  tab: SettingsTabId,
  capabilities: ServerCapabilities,
): boolean {
  if (tab === "billing") return capabilities.viewBilling;
  if (tab === "administration") {
    return capabilities.changeMemberRoles
      || capabilities.changeChannelVisibility
      || capabilities.inviteMembers
      || capabilities.editServerSettings;
  }
  return true;
}

/**
 * The server's Apps, MCP Apps included, and everything that manages or lists
 * them, are not for guests (no Apps page); a guest's own link previews are in
 * App authorizations.
 */
export function canViewServerApplications(role: ServerRole | null | undefined): boolean {
  return role !== "guest";
}

/**
 * Settings › App authorizations: every member of the server, a guest too (their
 * own link previews are there). Without a role (not a member) a link to it opens
 * Account.
 */
export function canViewAppAuthorizations(role: ServerRole | null | undefined): boolean {
  return role != null;
}

/**
 * App authorizations' Connected accounts (RFC 087, Q5): every non-guest member
 * while the Server flag `mcp_personal_accounts` is on. A guest has no MCP Apps
 * (canViewServerApplications); with the flag off the page has only the link
 * previews.
 */
export function canViewAuthorizedAccounts(role: ServerRole | null | undefined, personalAccountsFlag: boolean): boolean {
  return personalAccountsFlag && role != null && canViewServerApplications(role);
}

export const SETTINGS_LABEL_BY_ID: Record<SettingsTabId, string> = Object.fromEntries(
  SETTINGS_TABS.map((tab) => [tab.id, tab.title]),
) as Record<SettingsTabId, string>;

// react-intl message ids for the settings panel HEADER titles. Pure id mapping
// over the `settings.tabs.*` catalog — the copy itself lives in
// `i18n/messages/{en,zh-cn}.ts` (source #3874 b41c72b4f).
//
// Total, not Partial. A Partial map here sat behind a silent `?:` fallback to
// the English `label` field, so a tab with no id compiled and rendered English
// with nothing going red — the defect @Wug blocked in #5858, and it had already
// happened: `about` was missing from this map, so zh users saw 关于 in the
// sidebar and "About" in the panel header. Making the map total moves that
// from "nobody noticed" to "does not compile". `billing`'s header reads
// "Plan & Billing" (billingHeader) while its sidebar label is "Billing".
export const SETTINGS_TAB_TITLE_ID: Record<SettingsTabId, MessageId> = {
  about: "settings.tabs.about",
  account: "settings.tabs.account",
  "language-region": "settings.tabs.languageRegion",
  appearance: "settings.tabs.appearance",
  notifications: "settings.tabs.notifications",
  "voice-dictation": "settings.tabs.voiceDictation",
  theme: "settings.tabs.theme",
  "server-notifications": "settings.tabs.notifications",
  server: "settings.tabs.server",
  labs: "settings.tabs.labs",
  billing: "settings.tabs.billingHeader",
  administration: "settings.tabs.administration",
  "im-bridges": "settings.tabs.imBridges",
  "authorized-accounts": "settings.tabs.appAuthorizations",
  integrations: "settings.tabs.integrations",
  feedback: "settings.about.feedbackWorkspaceTitle",
};

export const SETTINGS_ICON_BY_ID: Record<SettingsTabId, SettingsTabIcon> = Object.fromEntries(
  SETTINGS_TABS.map((tab) => [tab.id, tab.icon]),
) as Record<SettingsTabId, SettingsTabIcon>;

const SETTINGS_ROUTE_ALIASES: Readonly<Record<string, SettingsTabId>> = {
  applications: "integrations",
  // MCP Apps are Applications; the retired MCP Servers page's links land there.
  mcp: "integrations",
  "mcp-servers": "integrations",
  browser: "notifications",
  labs: "labs",
  moderation: "administration",
  "server-labs": "labs",
  "app-authorizations": "authorized-accounts",
};

export function settingsTabIdForRouteSlug(slug: string | undefined): SettingsTabId | null {
  if (!slug) return null;
  const alias = SETTINGS_ROUTE_ALIASES[slug];
  if (alias) return alias;
  return SETTINGS_TABS.some((candidate) => candidate.id === slug)
    ? slug as SettingsTabId
    : null;
}

export function settingsRouteSlugForTab(tab: SettingsTabId): string {
  if (tab === "integrations") return "applications";
  if (tab === "authorized-accounts") return "app-authorizations";
  return tab;
}

/** A settings slug that names Applications (its own, or an old alias of it). */
export function isSettingsApplicationsSlug(slug: string | undefined): boolean {
  return settingsTabIdForRouteSlug(slug) === "integrations";
}

/** Old settings slugs, each redirected to its tab's own; `authorized-accounts` is App authorizations' first one. */
const LEGACY_SETTINGS_SLUGS: ReadonlySet<string> = new Set(["integrations", "browser", "moderation", "mcp", "mcp-servers", "authorized-accounts"]);

export function legacySettingsRouteRedirectSlug(slug: string | undefined): string | null {
  if (!slug || !LEGACY_SETTINGS_SLUGS.has(slug)) return null;
  const tab = settingsTabIdForRouteSlug(slug);
  return tab ? settingsRouteSlugForTab(tab) : null;
}

export function normalizeSettingsTab(tab: string | undefined): SettingsTabId {
  return settingsTabIdForRouteSlug(tab) ?? "account";
}
