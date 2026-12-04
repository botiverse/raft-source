// App access notices (#proj-apps:#110): an agent is told when a person
// approves or denies its own access request to an App, or turns its access
// to an App off, as a `system.app-access-notices` notification whose payload
// is `{ app_event: { ...notice, app: "app-access-notices", kind:
// "app_access" } }` (AppAccessAgentNotice, the schema register.ts registers)
// and whose summary is formatAppAccessNoticeSummary's line (Sage's text).
//
// - Who: the agent whose access changed, an ordinary agent of the server
//   the change was made on. Never a personal assistant, an App's bot or a
//   deleted agent (checked again by the delivery guard below).
// - What: the change core tells of (FirstPartyApp.agentAppAccess), only real
//   ones (a pending request resolved; an agent on before and off after; core
//   compares inside the change's transaction). A request denied by turning
//   access off is that turn-off; an uninstall and Raft's own changes tell
//   nothing (core never calls for them). A denied request is
//   `more_access_denied` when the agent keeps the access it already had
//   (naming the scopes it asked for beyond it), else `request_denied`.
// - Who did it: "your owner" when it was the agent's own owner, else "an
//   owner/admin". Never a person's id or name in the notice.
// - Where: one inbox item per agent and App,
//   `app:system.app-access-notices/app/<client key>`. A newer change takes
//   the item's unread notice back before its own is queued, so only the
//   latest stands (turn-offs one after another: one notice, at the last
//   one's time).
// - Never a wake: queued inbox-only (queueInboxOnly, `delivery: "inbox"`). Where the agent
//   couldn't list it (inbox items off for its server, or its CLI can't list
//   app items) core queues nothing: the notice is dropped, recorded as the
//   trace event `server.app-access-notices.notice_dropped` with the reason.
// - Switch: `app_access_notices_v0` on the agent's own server. Off: nothing
//   is queued, and the delivery guard stops what was queued before.
// - Only while it still holds: the delivery guard lists a notice only while
//   the agent's access is still what the notice says (approved or a denial
//   of more: still on; turned off or denied with no access: still off).
//
// No table of ours: what is unread is the agent event queue's own state
// (core's notice outbox). Every read and write goes through the executor
// core hands in, inside the change's transaction.
import {
  APP_ACCESS_NOTICE_KIND,
  APP_ACCESS_NOTICE_TTL_MS,
  APP_ACCESS_NOTICES_APP_ID,
  APP_ACCESS_NOTICES_FEATURE_FLAG_KEY,
  appAccessNoticeAppName,
  appAccessNoticeObjectRef,
  appAccessAgentNoticeSchema,
  formatAppAccessNoticeSummary,
  type AppAccessAgentNotice,
  type AppAccessNoticeChange,
  type ServerId,
} from "@botiverse/raft-shared";
import { liveAgentKinds } from "../../platform/actors";
import { agentsWithAppAccess } from "../../platform/agentAppAccess";
import type { AppAgentAccessChange, AppAgentAccessChangeContext, AppNoticeEvent, AppNoticeQueueInput } from "../../platform/apps";
import type { DatabaseExecutor } from "../../platform/db";
import { appEnabledOn } from "../../platform/flags";
import { countAppOperation, recordAppEvent } from "../../platform/tracing";

/** The outbox `key` of every notice: one per agent and App (`objectRef`), whatever the change. */
export const APP_ACCESS_NOTICE_KEY = "access";

/** The trace event of a notice nobody could see, so none was queued. */
export const APP_ACCESS_NOTICE_DROPPED_EVENT = `server.${APP_ACCESS_NOTICES_APP_ID}.notice_dropped`;

/** The servers of these that have the notices on, read now through `executor`. */
async function serversOn(serverIds: readonly ServerId[], executor?: DatabaseExecutor): Promise<Set<ServerId>> {
  const distinct = [...new Set(serverIds)];
  const answers = await appEnabledOn(distinct, APP_ACCESS_NOTICES_FEATURE_FLAG_KEY, { executor });
  return new Set(distinct.filter((_, index) => answers[index]));
}

/** The notice's kind of change: a denied request split by whether the agent keeps the access it had. */
function noticeChange(change: AppAgentAccessChange): AppAccessNoticeChange {
  if (change.change === "request_denied" && change.accessOn) return "more_access_denied";
  return change.change;
}

/** Whether a notice of this kind still holds with the agent's access as it is now. */
function stillHolds(change: AppAccessNoticeChange, accessOn: boolean): boolean {
  return change === "request_approved" || change === "more_access_denied" ? accessOn : !accessOn;
}

/** The notice of one change: facts only, the actor as "your owner" or "an owner/admin". */
export function appAccessNoticeOf(change: AppAgentAccessChange): AppAccessAgentNotice {
  const kind = noticeChange(change);
  return {
    change: kind,
    integration: { id: change.integration.id, key: change.integration.key, name: appAccessNoticeAppName(change.integration.name) },
    server: { slug: change.serverSlug },
    by: change.byAgentOwner ? "your_owner" : "owner_or_admin",
    at: change.at.toISOString(),
    ...(kind === "more_access_denied" && change.requestedScopes?.length ? { scopes: [...change.requestedScopes] } : {}),
  };
}

/**
 * Core's agentAppAccess.changed: the changes of one transaction, written
 * inside it (`executor`, a savepoint of its own). For each agent the
 * notices are on for: the App's unread notice taken back, then the new ones
 * queued inbox-only as one batch; a drop recorded with why.
 */
export async function noticeAgentAppAccessChanges(
  changes: readonly AppAgentAccessChange[],
  { executor, noticeOutbox }: AppAgentAccessChangeContext,
): Promise<void> {
  if (changes.length === 0) return;
  const on = await serversOn(changes.map((change) => change.serverId), executor);
  if (on.size === 0) return;
  const agents = await liveAgentKinds(changes.map((change) => change.agentId), { executor });
  const queued: Array<{ change: AppAgentAccessChange; input: AppNoticeQueueInput }> = [];
  for (const change of changes) {
    if (!on.has(change.serverId)) continue;
    const agent = agents.get(change.agentId);
    if (!agent || agent.kind !== "agent" || agent.serverId !== change.serverId) {
      countAppOperation(APP_ACCESS_NOTICES_APP_ID, "notice", "skipped_agent");
      continue;
    }
    const notice = appAccessNoticeOf(change);
    const objectRef = appAccessNoticeObjectRef(change.integration);
    // Only the latest change stands: the App's unread notice goes first.
    await noticeOutbox.withdrawUnread(executor, { agentId: change.agentId, objectRef, key: APP_ACCESS_NOTICE_KEY, now: change.at });
    queued.push({
      change,
      input: {
        serverId: change.serverId,
        agentId: change.agentId,
        summary: formatAppAccessNoticeSummary(notice),
        kind: APP_ACCESS_NOTICE_KIND,
        event: notice,
        ttlMs: APP_ACCESS_NOTICE_TTL_MS,
        now: change.at,
        objectRef,
        key: APP_ACCESS_NOTICE_KEY,
      },
    });
  }
  if (queued.length === 0) return;
  const answers = await noticeOutbox.queueInboxOnly(executor, queued.map((entry) => entry.input));
  for (const [index, answer] of answers.entries()) {
    if (answer.dropped) {
      recordAppEvent(APP_ACCESS_NOTICE_DROPPED_EVENT, { reason: answer.dropped, change: queued[index]!.change.change });
      countAppOperation(APP_ACCESS_NOTICES_APP_ID, "notice", `dropped_${answer.dropped}`);
    } else {
      countAppOperation(APP_ACCESS_NOTICES_APP_ID, "notice", "queued");
    }
  }
}

/** The notice an event carries, or null when it doesn't parse. */
function noticeOfPayload(payload: Record<string, unknown>): AppAccessAgentNotice | null {
  const parsed = appAccessAgentNoticeSchema.safeParse(payload.app_event);
  return parsed.success ? parsed.data : null;
}

/**
 * The delivery guard (agentNotice.deliverable), run by core before every
 * hand-over, listing or re-read of a notice: only while the notices are on
 * for the agent's own server, the agent is still an ordinary agent of it
 * (not deleted, not a personal assistant or an App's bot), and its access to
 * the App is still what the notice says (stillHolds). One flag answer and one
 * access read per server, however many notices.
 */
export async function appAccessNoticeDeliveryVerdicts(events: readonly AppNoticeEvent[]): Promise<Map<string, boolean>> {
  const agents = await liveAgentKinds(events.map((event) => event.agentId));
  const on = await serversOn([...agents.values()].map((agent) => agent.serverId));
  const verdicts = new Map<string, boolean>();
  const byServer = new Map<ServerId, Array<{ id: string; agentId: string; notice: AppAccessAgentNotice }>>();
  for (const event of events) {
    verdicts.set(event.id, false);
    const agent = agents.get(event.agentId);
    const notice = noticeOfPayload(event.payload);
    if (!agent || agent.kind !== "agent" || agent.serverId !== event.serverId || !on.has(agent.serverId) || !notice) continue;
    const group = byServer.get(agent.serverId) ?? [];
    group.push({ id: event.id, agentId: event.agentId, notice });
    byServer.set(agent.serverId, group);
  }
  for (const [serverId, group] of byServer) {
    const access = await agentsWithAppAccess(serverId, group.map((entry) => entry.notice.integration.id));
    for (const entry of group) {
      verdicts.set(entry.id, stillHolds(entry.notice.change, access.get(entry.notice.integration.id)?.has(entry.agentId) === true));
    }
  }
  return verdicts;
}
