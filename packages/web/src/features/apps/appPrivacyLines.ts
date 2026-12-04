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

/** Name and avatar first, then where you are, then what else; the order every App's card keeps. */
const SCOPE_ORDER: readonly RaftOAuthScope[] = ["profile", "identity", "email", "agent:read", "agent_computer:read", "app:read", "agent:event:write", "agent:notification:write", "agent:action_request:write", "agent:voice", "openid"];

/** Each installation data group as a line, typed from the groups; `agent_reminder_write` is the one that writes. */
const GROUP_LINE_ID: Record<AppNotificationGroup, MessageId> = {
  server: "apps.detail.privacy.group.server",
  agent: "apps.detail.privacy.group.agent",
  channel: "apps.detail.privacy.group.channel",
  computer: "apps.detail.privacy.group.computer",
  agent_reminder_write: "apps.detail.privacy.group.agentReminderWrite",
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
  const lines: AppPrivacyLine[] = [];
  const seenIds = new Set<MessageId>();
  const byOrder = (a: string, b: string) => rank(SCOPE_ORDER, a) - rank(SCOPE_ORDER, b);
  const add = (scope: string, awaitingApproval: boolean) => {
    if (!isRaftOAuthScope(scope)) {
      lines.push({ key: `scope:${scope}`, id: "apps.detail.privacy.other", name: scope, ...marked(awaitingApproval) });
      return;
    }
    const id = SCOPE_LINE_ID[scope];
    if (!id || seenIds.has(id)) return;
    seenIds.add(id);
    lines.push({ key: `scope:${scope}`, id, ...marked(awaitingApproval) });
  };
  [...approved].sort(byOrder).forEach((scope) => add(scope, false));
  [...new Set(added)].sort(byOrder).forEach((scope) => add(scope, true));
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
