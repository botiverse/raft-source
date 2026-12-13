import { MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY, asServerId } from "@botiverse/raft-shared";
import { z } from "zod";
import type { FirstPartyApp } from "../../platform/apps";
import { currentConversationNoticeRecipients } from "../../platform/conversations";
import { appEnabled } from "../../platform/flags";
import { messageChangeSummaryText } from "./summaryText";

const notice = z.object({
  channelId: z.string().uuid(),
  messageId: z.string().uuid(),
  change: z.enum(["edited", "deleted"]),
  // A rendered action may name another conversation (forward destination or
  // task board). Losing access to it must also veto a buffered notice.
  actionChannelIds: z.array(z.string().uuid()),
});

export const messageChangeNoticesApp: FirstPartyApp = {
  id: "message-change-notices",
  flag: MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY,
  systemApp: "system.message-change-notices",
  objectKinds: [],
  agentNotice: {
    kinds: ["message-change"],
    schema: notice,
    routeToRelatedConversation: true,
    // formatMessageChangeNotice: a fixed template whose slots are closed values (a handle, a short
    // message id, a target, a UTC time, a task ref, a reminder id, a Worker's name).
    multiLineSummary: true,
    // The same text, rebuilt from what the event stored (queueMessageChangeNotices), with every later line marked as Raft's own.
    summaryText: messageChangeSummaryText,
    async deliverable(events) {
      const allowed = new Map<string, boolean>();
      const on = new Map<string, boolean>();
      const checks = new Map<string, { serverId: string; channelId: string; agents: Set<string> }>();
      const required = new Map<string, string[]>();
      for (const event of events) {
        const payload = notice.safeParse(event.payload.app_event);
        if (!payload.success) continue;
        if (!on.has(event.serverId)) on.set(event.serverId, await appEnabled(asServerId(event.serverId), MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY));
        if (!on.get(event.serverId)) continue;
        const keys = [];
        for (const channelId of new Set([payload.data.channelId, ...payload.data.actionChannelIds])) {
          const key = `${event.serverId}:${channelId}`;
          const check = checks.get(key) ?? { serverId: event.serverId, channelId, agents: new Set<string>() };
          check.agents.add(event.agentId);
          checks.set(key, check);
          keys.push(key);
        }
        required.set(event.id, keys);
      }
      const access = new Map<string, Set<string>>();
      for (const [key, check] of checks) {
        access.set(key, await currentConversationNoticeRecipients(check.serverId, check.channelId, [...check.agents]));
      }
      for (const event of events) {
        allowed.set(event.id, required.get(event.id)?.every(key => access.get(key)?.has(event.agentId)) === true);
      }
      return allowed;
    },
  },
};
