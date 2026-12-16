// Localization keys of every fixed phrase a notification banner carries
// (docs/contracts/notifications.md §1.5), each with its English template. The
// server renders the English text it always sends from the same template it
// sends the key with, so the fallback and the key cannot drift; clients
// translate the key from their own catalogs (web: the same ids in
// packages/web/src/i18n/messages; iOS / Android: their string tables, `{0}`,
// `{1}` = `%1$@`, `%2$@`).
//
// Args are positional strings: names (sender, channel, agent, server) and
// counts, never translated. A banner made only of names and punctuation
// (`#general`, `Alice: text`, `#12 Fix login`, `#general · Server`) has no key.

/**
 * The newest preview key set (contract §3.1): 1 and 2 are the redacted-preview
 * keys, 3 adds every other phrase, 4 the App permission update notice, 5
 * the Agent Lounge labels, 6 the notices that an Agent's MCP App or account was
 * revoked and that a person didn't share their account with it, 7 the App
 * removed-by-its-maker notice, 8 the notice that a shared MCP App connection
 * needs signing in again, 9 the title of the notice that an agent's migration
 * completed.
 */
export const NOTIFICATION_KEY_SET_LATEST = 9;

/** key -> English template and the key set (contract §3.1) that introduced it. */
export const NOTIFICATION_COPY = {
  // Redacted previews (key sets 1 and 2).
  "push.preview.hidden.title": { en: "Raft", keySet: 1 },
  "push.preview.hidden.message": { en: "You have a new message", keySet: 1 },
  "push.preview.hidden.mention": { en: "You were mentioned", keySet: 1 },
  "push.preview.sender_only.message": { en: "{0} sent a message", keySet: 1 },
  "push.preview.sender_only.mention": { en: "{0} mentioned you", keySet: 1 },
  "push.preview.sender_only.task": { en: "{0}: task update", keySet: 2 },
  "push.preview.sender_only.agent": { en: "{0} needs your attention", keySet: 2 },
  "push.preview.sender_only.reminder": { en: "{0}: reminder", keySet: 2 },
  "push.preview.sender_only.notice": { en: "{0}: new notice", keySet: 2 },
  "push.preview.hidden.task": { en: "You have a task update", keySet: 2 },
  "push.preview.hidden.agent": { en: "An agent needs your attention", keySet: 2 },
  "push.preview.hidden.reminder": { en: "A reminder is due", keySet: 2 },
  "push.preview.hidden.notice": { en: "You have a new notice", keySet: 2 },
  // Titles (where a tap lands).
  "push.title.dm": { en: "DM", keySet: 3 },
  "push.title.thread": { en: "Thread", keySet: 3 },
  "push.title.thread_in_dm": { en: "Thread in DM", keySet: 3 },
  "push.title.thread_in_channel": { en: "Thread in #{0}", keySet: 3 },
  "push.title.task": { en: "Task", keySet: 3 },
  "push.title.task_in_dm": { en: "Task in DM", keySet: 3 },
  "push.title.task_in_channel": { en: "Task in #{0}", keySet: 3 },
  "push.title.task_assigned": { en: "Assigned to you", keySet: 3 },
  "push.title.agent_action_required": { en: "{0} needs your attention", keySet: 3 },
  "push.title.reminder": { en: "Reminder", keySet: 3 },
  "push.title.agent_migration_review": { en: "Confirm moving {0} to the cloud", keySet: 3 },
  "push.title.test": { en: "Raft test notification", keySet: 3 },
  // Subtitles (context): only a DM context is words; a channel or server label is a name.
  "push.subtitle.dm": { en: "DM", keySet: 3 },
  "push.subtitle.dm_server": { en: "DM · {0}", keySet: 3 },
  // Bodies.
  "push.body.attachment": { en: "Sent an attachment", keySet: 3 },
  "push.body.attachments": { en: "Sent {0} attachments", keySet: 3 },
  "push.body.no_text": { en: "(no text)", keySet: 3 },
  "push.body.sender_attachment": { en: "{0}: Sent an attachment", keySet: 3 },
  "push.body.sender_attachments": { en: "{0}: Sent {1} attachments", keySet: 3 },
  "push.body.sender_no_text": { en: "{0}: (no text)", keySet: 3 },
  "push.body.agent_migration_review": {
    en: "{0} is paused until you confirm. Review which files come over before the window closes.",
    keySet: 3,
  },
  "push.body.test": { en: "If you can read this, notifications reach this device.", keySet: 3 },
  // An installed App waits for Approve update (services/appPermissionUpdateNotices.ts):
  // {0} the App, {1} the Server. The body names what is new, by kind.
  "push.title.app_permission_update": { en: "{0} has an update to approve on {1}", keySet: 4 },
  "push.body.app_permission_update.sign_in": {
    en: "It asks for new sign-in permissions. Approve the update or uninstall the App.",
    keySet: 4,
  },
  "push.body.app_permission_update.data": {
    en: "It asks for more access to data on this Server. Approve the update or uninstall the App.",
    keySet: 4,
  },
  "push.body.app_permission_update.sign_in_data": {
    en: "It asks for new sign-in permissions and more access to data on this Server. Approve the update or uninstall the App.",
    keySet: 4,
  },
  "push.body.app_permission_update.card_button": {
    en: "It changed the address its card buttons call. Approve the update or uninstall the App.",
    keySet: 4,
  },
  "push.body.app_permission_update.permissions_card_button": {
    en: "It asks for new permissions and changed the address its card buttons call. Approve the update or uninstall the App.",
    keySet: 4,
  },
  // An Agent Lounge is labelled by its agent's current name ({0}), never by its
  // reserved `_lounge-…` channel slug (the web's agent.lounge.title wording).
  "push.title.lounge": { en: "{0}’s Lounge", keySet: 5 },
  "push.title.thread_in_lounge": { en: "Thread in {0}’s Lounge", keySet: 5 },
  "push.title.task_in_lounge": { en: "Task in {0}’s Lounge", keySet: 5 },
  "push.subtitle.lounge": { en: "{0}’s Lounge", keySet: 5 },
  "push.subtitle.lounge_server": { en: "{0}’s Lounge · {1}", keySet: 5 },
  // An Agent's MCP App or a member's account it used was revoked by someone
  // other than its owner (the notice to the owner, managedMcpAccountNotices.ts).
  "push.title.mcp_agent_app_revoked": { en: "{0} can no longer use {1}", keySet: 6 },
  "push.body.mcp_agent_app_revoked": { en: "{0} turned off {1} for {2} on {3}.", keySet: 6 },
  "push.title.mcp_agent_account_revoked": { en: "{0} can no longer use {1}’s {2} account", keySet: 6 },
  "push.body.mcp_agent_account_revoked": { en: "{0} took it back on {1}. {2} uses the shared account, if there is one.", keySet: 6 },
  // A card asking a person for their own MCP account was answered "Not now" or "stop asking"
  // (the same words for both): the notice to the Agent's owner.
  "push.title.mcp_account_request_declined": { en: "{0} didn’t share their {1} account with {2}", keySet: 6 },
  "push.body.mcp_account_request_declined": { en: "{0} asked on {1} and won’t ask them again for now.", keySet: 6 },
  "push.body.mcp_agent_account_removed": { en: "{0} removed {1}’s {2} account on {3}. {4} uses the shared account, if there is one.", keySet: 6 },
  // An App's maker removed it from this Server (services/appRemovedByMakerNotice.ts,
  // #wg-apps-ux:#48): {0} the App. A fixed template, never the maker's own words.
  "push.title.app_removed_by_maker": { en: "{0} was removed by its maker", keySet: 7 },
  "push.body.app_removed_by_maker": {
    en: "It no longer has access to this server: its sign-ins, agent logins and bot have ended.",
    keySet: 7,
  },
  // A shared MCP App connection needs signing in again (services/managedMcpSignInNotice.ts,
  // #proj-apps:#146): to the people who can sign it in. {0} the App in the title; the body's {0}
  // the Server, {1} the App.
  "push.title.mcp_sign_in_again": { en: "Sign in to {0} again", keySet: 8 },
  "push.body.mcp_shared_sign_in_again": {
    en: "Agents on {0} can’t use {1} until someone signs in again: its sign-in was rejected. Settings › Apps › {1}.",
    keySet: 8,
  },
  // An agent's migration completed, to the person who started it, in their DM with the agent
  // (services/agentMigrationStarterNotice.ts, #triage:#830). {0} the agent.
  "push.title.agent_migration_completed": { en: "{0} finished moving", keySet: 9 },
} as const satisfies Record<string, { en: string; keySet: number }>;

export type NotificationCopyKey = keyof typeof NOTIFICATION_COPY;

/** A fixed phrase: its key and positional args. */
export interface NotificationCopy {
  key: NotificationCopyKey;
  args: string[];
}

export function isNotificationCopyKey(value: unknown): value is NotificationCopyKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(NOTIFICATION_COPY, value);
}

/** The English text of a key: `{n}` replaced by `args[n]` in one pass (an arg is never read as a placeholder). */
export function formatNotificationCopy(key: NotificationCopyKey, args: readonly string[] = []): string {
  return NOTIFICATION_COPY[key].en.replace(/\{(\d+)\}/g, (_, index: string) => args[Number(index)] ?? "");
}

/** Whether an app of preview key set `keySet` ships `key` (contract §3.1); an unknown key never. */
export function notificationCopyKeyInSet(key: string, keySet: number): boolean {
  return isNotificationCopyKey(key) && NOTIFICATION_COPY[key].keySet <= keySet;
}

/**
 * Keys of the fixed phrases in one notification's title / subtitle / body,
 * next to the English text (envelope and mobile socket `localization`, FCM
 * data `titleKey` ..., APNs `title-loc-key` ...). Absent parts are plain text.
 * `bodyArgs` is always set with `bodyKey` (as before key set 3); title and
 * subtitle args are omitted when empty.
 */
export interface NotificationLocalization {
  titleKey?: string;
  titleArgs?: string[];
  subtitleKey?: string;
  subtitleArgs?: string[];
  bodyKey?: string;
  bodyArgs?: string[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Reads a `localization` object off a payload (malformed parts dropped); null when nothing is left. */
export function parseNotificationLocalization(value: unknown): NotificationLocalization | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const out: NotificationLocalization = {};
  for (const part of ["title", "subtitle", "body"] as const) {
    const key = input[`${part}Key`];
    if (typeof key !== "string" || !key) continue;
    const args = input[`${part}Args`];
    out[`${part}Key`] = key;
    out[`${part}Args`] = isStringArray(args) ? args : [];
  }
  return out.titleKey || out.subtitleKey || out.bodyKey ? out : null;
}
