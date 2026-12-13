import type { IntlShape } from "react-intl";
import type { MessageId } from "../../i18n/messages";
import type { OAuthClientRecord } from "./connected-apps/oauthClientRecords";
import type { DetailNotice } from "./connected-apps/ConnectedAppDetail";
import { ownAppInstallTier } from "./useOwnAppShareLinks";

/**
 * An App built here, opened by someone who can change it (owners and admins,
 * as the old Edit; App detail v6, D22): Overview is the detail everyone
 * reads; the other tabs are the App editor's sections, split by topic, in
 * the panel (no separate editor):
 * - `profile`: the editor's Profile (logo, name, homepage, category,
 *   description, client ID, when to use, the profile fields, the agent text);
 * - `access`: Login with Raft (and the client secret), its Redirect URLs, Setup after install,
 *   App permissions (with the App's own account, and which agents may use it),
 *   App Notifications;
 * - `cards`: Card buttons and the link-preview version note;
 * - `sharing`: Who can install it (OwnAppSharing: only here, share links and
 *   the table of them, Marketplace publishing) and the Danger zone's
 *   lifecycle rows (take it off the Marketplace, delete).
 */
export const OWN_APP_TABS = ["overview", "profile", "access", "cards", "sharing"] as const;
export type OwnAppTab = typeof OWN_APP_TABS[number];

/** A tab's value as the Tabs report it. */
export function isOwnAppTab(value: string): value is OwnAppTab {
  return (OWN_APP_TABS as readonly string[]).includes(value);
}

/** The tabs that send the editor's form: Save ends them. The others act at once. */
export function ownAppTabSaves(tab: OwnAppTab): boolean {
  return tab === "profile" || tab === "access";
}

/**
 * The notice over the tabs: who made the App and that the tabs after
 * Overview are theirs and the admins'. The maker by name while they are a
 * member, "you" for the maker themself, else no name.
 */
export function ownAppNotice(formatMessage: IntlShape["formatMessage"], maker: { you: boolean; name: string | null }): DetailNotice {
  const title = formatMessage({ id: "apps.detail.own.notice.title" });
  const body = maker.you
    ? formatMessage({ id: "apps.detail.own.notice.bodyYou" })
    : maker.name
      ? formatMessage({ id: "apps.detail.own.notice.body" }, { maker: maker.name })
      : formatMessage({ id: "apps.detail.own.notice.bodyNoMaker" });
  // One line of text for the panel's notice, joined as the language joins sentences.
  return { title, body, text: formatMessage({ id: "apps.detail.own.notice.line" }, { title, body }), testId: "connected-app-own-notice" };
}

/**
 * Who can install an App built here, as its Basic information says it (v6
 * 17-own-expand, "Sharing"), the answer its Sharing tab has chosen
 * (`ownAppInstallTier`): a server_local App only here; one listed, in review
 * or with a publish or unpublish request open everyone, through the
 * Marketplace; otherwise the Servers its share links name (its first link
 * made it a privately shared App; Sharing's Only this server turns it back,
 * slock #17634).
 */
export function ownAppSharingId(record: Pick<OAuthClientRecord, "appType" | "publishStatus">): MessageId {
  const tier = ownAppInstallTier(record);
  if (tier === "marketplace") return "apps.detail.own.sharing.marketplace";
  return tier === "server" ? "apps.detail.sharing.serverOnly" : "apps.detail.own.sharing.links";
}

/** Basic information's Sharing line: the answer, and while a publish request or review is open, that it waits (as Sharing's status). */
export function ownAppSharingLine(formatMessage: IntlShape["formatMessage"], record: Pick<OAuthClientRecord, "appType" | "publishStatus">): string {
  const tier = formatMessage({ id: ownAppSharingId(record) });
  if (record.publishStatus !== "publish_requested" && record.publishStatus !== "in_review") return tier;
  return formatMessage({ id: "apps.detail.own.sharing.withState" }, { tier, state: formatMessage({ id: "settings.connectedApps.editor.distribution.reviewPending" }) });
}
