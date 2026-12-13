import { APP_NOTIFICATION_GROUPS, isRaftOAuthScope } from "@botiverse/raft-shared";
import type { AppNotificationGroup, RaftOAuthScope } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";

/**
 * One line of the installed detail's "What it can see in Raft" card (App
 * detail v6): a message id, with the raw name of a permission this build has
 * no line for (`other`, never dropped), and whether an update still waits on
 * an admin to approve it.
 */
export type AppPrivacyLine = {
  key: string;
  id: MessageId;
  /** What the line does and doesn't let it do, beside the name (one row; it wraps under the name when narrow). */
  note?: MessageId;
  name?: string;
  awaitingApproval?: boolean;
};

/**
 * Each Raft login scope as a line a person reads (the design's: name and
 * avatar, which server, agents' names and avatars), typed from the scope
 * catalog so a new scope has to be given one. `openid` says only that someone
 * signed in, which every line already implies: it has none (null). The three
 * agent-messaging scopes say one thing.
 */
const SCOPE_LINE_ID: Record<RaftOAuthScope, MessageId | null> = {
  openid: null,
  profile: "apps.detail.privacy.scope.profile",
  identity: "apps.detail.privacy.scope.identity",
  email: "apps.detail.privacy.scope.email",
  "agent:read": "apps.detail.privacy.scope.agentRead",
  "agent_computer:read": "apps.detail.privacy.scope.agentComputerRead",
  "app:read": "apps.detail.privacy.scope.appRead",
  "agent:event:write": "apps.detail.privacy.scope.agentMessaging",
  "agent:notification:write": "apps.detail.privacy.scope.agentMessaging",
  "agent:action_request:write": "apps.detail.privacy.scope.agentActionRequest",
  "agent:voice": "apps.detail.privacy.scope.agentVoice",
};

/**
 * A scope whose name alone reads as more than it grants gets a note beside it: a bare ✓ on "Installed apps" reads as
 * "it can use my other Apps" (AppFather, #wg-apps-ux:66165e87 msg 3c7833c7). Every place that draws these lines says it.
 */
const SCOPE_NOTE_ID: Partial<Record<RaftOAuthScope, MessageId>> = {
  "app:read": "apps.detail.privacy.scope.appRead.note",
};

/** Name and avatar first, then where you are, then what else; the order every App's card keeps. */
const SCOPE_ORDER: readonly RaftOAuthScope[] = ["profile", "identity", "email", "agent:read", "agent_computer:read", "app:read", "agent:event:write", "agent:notification:write", "agent:action_request:write", "agent:voice", "openid"];

/** Each installation data group as a line, typed from the groups; `agent_reminder_write` and `bot_tasks` are the ones that write. */
const GROUP_LINE_ID: Record<AppNotificationGroup, MessageId> = {
  server: "apps.detail.privacy.group.server",
  agent: "apps.detail.privacy.group.agent",
  channel: "apps.detail.privacy.group.channel",
  computer: "apps.detail.privacy.group.computer",
  agent_reminder_write: "apps.detail.privacy.group.agentReminderWrite",
  server_admins: "apps.detail.privacy.group.serverAdmins",
  bot_tasks: "apps.detail.privacy.group.botTasks",
};

const isGroup = (group: string): group is AppNotificationGroup => (APP_NOTIFICATION_GROUPS as readonly string[]).includes(group);

/** A data group's name as the Privacy card says it (an update's review names groups the same way); null for one this build doesn't know. */
export function privacyGroupLineId(group: string): MessageId | null {
  return isGroup(group) ? GROUP_LINE_ID[group] : null;
}

function rank(order: readonly string[], value: string): number {
  const index = order.indexOf(value);
  return index === -1 ? order.length : index;
}

const marked = (awaitingApproval: boolean) => (awaitingApproval ? { awaitingApproval: true } : {});

/**
 * What an App sees of a person who signs in with Raft, from the login scopes
 * this Server approved for it and, while an update waits for approval, the
 * scopes it adds (marked): one line per thing, in a fixed order, the
 * agent-messaging scopes as one line; a scope this build doesn't know is a
 * line with its raw name. Messages and files are never among them (no login
 * scope reads them); the card says what reads them on lines of its own.
 */
export function appPrivacySeesLines(
  scopes: readonly string[],
  pending?: { requestedScopes: readonly string[] } | null,
): AppPrivacyLine[] {
  const approved = new Set(scopes);
  const added = pending ? pending.requestedScopes.filter((scope) => !approved.has(scope)) : [];
  const byOrder = (a: string, b: string) => rank(SCOPE_ORDER, a) - rank(SCOPE_ORDER, b);
  return scopeLines([
    ...[...approved].sort(byOrder).map((scope) => ({ scope, awaitingApproval: false })),
    ...[...new Set(added)].sort(byOrder).map((scope) => ({ scope, awaitingApproval: true })),
  ]);
}

/**
 * What a Login with Raft request asks for (its consent, #wg-apps-ux:#22): one line per scope in the order the
 * request lists them, as the server accepted it (not re-sorted), each once. A scope this build doesn't know is a line
 * of its own with its raw name, never dropped nor folded into another; the two agent-messaging scopes say one thing
 * (one line, where the first of them is); `openid` has none.
 */
export function appPrivacyRequestLines(scopes: readonly string[]): AppPrivacyLine[] {
  return scopeLines([...new Set(scopes)].map((scope) => ({ scope, awaitingApproval: false })));
}

/** The scopes' lines, in the order given: a known scope's line once (by its words), an unknown scope's by its raw name. */
function scopeLines(scopes: readonly { scope: string; awaitingApproval: boolean }[]): AppPrivacyLine[] {
  const lines: AppPrivacyLine[] = [];
  const seenIds = new Set<MessageId>();
  for (const { scope, awaitingApproval } of scopes) {
    if (!isRaftOAuthScope(scope)) {
      lines.push({ key: `scope:${scope}`, id: "apps.detail.privacy.other", name: scope, ...marked(awaitingApproval) });
      continue;
    }
    const id = SCOPE_LINE_ID[scope];
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const note = SCOPE_NOTE_ID[scope];
    lines.push({ key: `scope:${scope}`, id, ...(note ? { note } : {}), ...marked(awaitingApproval) });
  }
  return lines;
}

/**
 * What the App reads on its own, with no one signed in: the data groups this
 * Server approved for its installation, and, while an update waits for
 * approval, the groups it adds (marked). A group this build doesn't know is a
 * line with its raw name.
 */
export function appPrivacyReadsLines(
  approvedGroups: readonly string[],
  pending?: { requestedGroups: readonly string[] } | null,
): AppPrivacyLine[] {
  const approved = new Set(approvedGroups);
  const added = pending ? pending.requestedGroups.filter((group) => !approved.has(group)) : [];
  const line = (group: string, awaitingApproval: boolean): AppPrivacyLine => (isGroup(group)
    ? { key: `group:${group}`, id: GROUP_LINE_ID[group], ...marked(awaitingApproval) }
    : { key: `group:${group}`, id: "apps.detail.privacy.other", name: group, ...marked(awaitingApproval) });
  const byOrder = (a: string, b: string) => rank(APP_NOTIFICATION_GROUPS, a) - rank(APP_NOTIFICATION_GROUPS, b);
  return [
    ...[...approved].sort(byOrder).map((group) => line(group, false)),
    ...[...new Set(added)].sort(byOrder).map((group) => line(group, true)),
  ];
}
