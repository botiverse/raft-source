import type { ImBridgeLink, ImBridgeProviderId } from "@botiverse/raft-shared";
import type { MessageId } from "../../../i18n/messages";

// What one linked channel's row says and offers (v3 design §1.6, §7; Kirby ec102725, 1e17a477; AppFather bfae94ef;
// peng 278673bf): the row follows `link.status` first, and a reason code only picks the sentence and the next step
// while the link is not syncing. Reason codes are mapped here, on the client; an unknown waiting code reads as
// "try again" (group 1), an unknown pause reason as "other" (warning, Resume where the provider pauses one link).
// Pure, so the Settings list, channel settings and the dialogs all say the same thing.

/** The one next step a row offers (its button). */
export type ImBridgeLinkAction =
  /** The same PUT again (idempotent): a link saved and waiting for its first enable. */
  | "enable"
  /** The same PUT again, after something that may pass by itself. */
  | "retry"
  /** The provider's connection page, where its status block says what to do. */
  | "openConnection"
  /** Choose another conversation (the channel's IM bridge dialog). */
  | "change"
  /** Take the link down. */
  | "disconnect"
  /** POST resume (only where the provider pauses one link). */
  | "resume";

export type ImBridgeReasonId = MessageId;

export interface ImBridgeLinkDisplay {
  /** Null while syncing: a normal row carries no badge. */
  badge: { labelId: MessageId; variant: "warning" | "muted" } | null;
  /** The sentence under the row; filled with `{provider}`, `{remote}`, `{remoteQ}`. */
  reasonId: ImBridgeReasonId | null;
  action: ImBridgeLinkAction | null;
  /** A member reads "· An owner or admin can fix it" after the reason (never on an owner's own pause). */
  needsManager: boolean;
}

export interface ImBridgeWaitingDisplay {
  /** v3 §1.6: 1 try again, 2 the connection needs attention, 3 a step in the IM, 4 can't link, 5 other. */
  group: 1 | 2 | 3 | 4 | 5;
  reasonId: ImBridgeReasonId | null;
  action: ImBridgeLinkAction;
}

const CONNECTION_NEEDS_ATTENTION: ImBridgeWaitingDisplay = {
  group: 2,
  reasonId: "settings.imBridges.reason.connectionNeedsAttention",
  action: "openConnection",
};

const TRY_AGAIN: ImBridgeWaitingDisplay = { group: 1, reasonId: "settings.imBridges.reason.tryAgain", action: "retry" };

/** Group 2: the connection must be fixed first (`feishu_group_msg_statement_required`: AppFather c651a785). */
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  "provider_needs_attention",
  "im_bridge_provider_needs_attention",
  "preflight_oauth",
  "preflight_endpoint",
  "preflight_scope",
  "callback_unverified",
  "feishu_group_msg_statement_required",
]);

/** Group 5: saved and only waiting for its enable; no reason is shown, the row's own Enable is the step. */
const ENABLE_ONLY_CODES: ReadonlySet<string> = new Set([
  "preflight_pending",
  "provisioning_preflight_pending",
  "provisioning_preflight_passed",
]);

/**
 * A waiting link's code (a PUT's `waitingReason`, or a pending link's stored `reason`) as its group, sentence and
 * button. `link_changed` is not shown: the caller reads the link again (v3 4.5).
 */
export function imBridgeWaitingDisplay(code: string | null): ImBridgeWaitingDisplay {
  if (code === null || ENABLE_ONLY_CODES.has(code)) return { group: 5, reasonId: null, action: "enable" };
  if (CONNECTION_CODES.has(code)) return CONNECTION_NEEDS_ATTENTION;
  if (code === "preflight_audience") return { group: 3, reasonId: "settings.imBridges.reason.slackAppNotInChannel", action: "retry" };
  if (code === "bot_not_in_chat" || code === "feishu_bot_not_in_chat") {
    return { group: 3, reasonId: "settings.imBridges.reason.feishuBotNotInGroup", action: "enable" };
  }
  if (code === "external" || code === "feishu_chat_external") {
    return { group: 4, reasonId: "settings.imBridges.reason.external", action: "change" };
  }
  if (code === "channel_unavailable" || code === "channel_archived") {
    return { group: 4, reasonId: "settings.imBridges.reason.channelUnavailable", action: "disconnect" };
  }
  // Group 1 (authorization_unverified, unverified, membership_unverified, outbound_unavailable,
  // pair_check_rate_limited, provider_unavailable, not_enabled) and any code added later.
  return TRY_AGAIN;
}

/** Pauses the IM side caused that a person fixes on the connection (credentials, the install). */
const CONNECTION_PAUSE_REASONS: ReadonlySet<string> = new Set([
  "provider_tokens_revoked",
  "provider_credentials_invalid",
  "provider_uninstalled",
  "provider_reauthorized_review_required",
]);

function pausedDisplay(
  reason: string | null,
  provider: ImBridgeProviderId,
  pausable: boolean,
): ImBridgeLinkDisplay {
  const warning = { labelId: "settings.imBridges.link.paused" as const, variant: "warning" as const };
  if (reason === "manager_paused") {
    // Not a fault and nothing to do: grey, no next step (Resume is in the row's menu and the dialog).
    return { badge: { labelId: "settings.imBridges.link.paused", variant: "muted" }, reasonId: "settings.imBridges.reason.managerPaused", action: null, needsManager: false };
  }
  if (reason === "provider_bot_removed") {
    return provider === "slack"
      // Slack's pair resumes by itself once the app is back in the channel (lifecycle events and the recovery pass).
      ? { badge: warning, reasonId: "settings.imBridges.reason.slackAppRemoved", action: "openConnection", needsManager: true }
      : { badge: warning, reasonId: "settings.imBridges.reason.feishuBotRemoved", action: pausable ? "resume" : "openConnection", needsManager: true };
  }
  if (reason === "provider_channel_deleted") {
    return {
      badge: warning,
      reasonId: provider === "slack" ? "settings.imBridges.reason.slackChannelDeleted" : "settings.imBridges.reason.feishuGroupDisbanded",
      action: "change",
      needsManager: true,
    };
  }
  if (reason === "provider_channel_archived") {
    return { badge: warning, reasonId: "settings.imBridges.reason.slackChannelArchived", action: "change", needsManager: true };
  }
  if (reason === "provider_conversation_external") {
    return { badge: warning, reasonId: "settings.imBridges.reason.external", action: "change", needsManager: true };
  }
  if (reason !== null && CONNECTION_PAUSE_REASONS.has(reason)) {
    return { badge: warning, reasonId: CONNECTION_NEEDS_ATTENTION.reasonId, action: "openConnection", needsManager: true };
  }
  // Any other reason (operator_paused, privacy_changed_reconfirmation_required, later ones): no reason text; Resume
  // where one link can be resumed, otherwise the connection (peng 278673bf).
  return { badge: warning, reasonId: null, action: pausable ? "resume" : "openConnection", needsManager: true };
}

/**
 * One link's row. `pausable`: the provider's `capabilities.pausable` (Resume is offered only then).
 */
export function imBridgeLinkDisplay(
  link: Pick<ImBridgeLink, "provider" | "status" | "reason">,
  options: { pausable: boolean },
): ImBridgeLinkDisplay {
  switch (link.status) {
    case "syncing":
      return { badge: null, reasonId: null, action: null, needsManager: false };
    case "pending": {
      const waiting = imBridgeWaitingDisplay(link.reason);
      return {
        badge: { labelId: "settings.imBridges.link.pending", variant: "warning" },
        reasonId: waiting.reasonId,
        action: waiting.action,
        needsManager: true,
      };
    }
    case "paused":
      return pausedDisplay(link.reason, link.provider, options.pausable);
    case "stuck":
      return {
        badge: { labelId: "settings.imBridges.link.stuck", variant: "warning" },
        reasonId: "settings.imBridges.reason.stuck",
        action: "openConnection",
        needsManager: true,
      };
  }
}

/** The button's words for an action. */
/**
 * A part of a provider's connection page a link can open at (its URL hash): the Feishu group_msg statement, which
 * Confirm access goes to (Kirby, peng #87). The section scrolls to it and focuses its title once it is drawn.
 */
export type ImBridgeConnectionSection = "groupMsgStatement";
export const IM_BRIDGE_CONNECTION_SECTION_ANCHORS: Record<ImBridgeConnectionSection, string> = {
  groupMsgStatement: "im-bridge-feishu-statement",
};

/** The connection page's path under Settings › IM bridges, at `section` when given. */
export function imBridgeConnectionPath(provider: string, section?: ImBridgeConnectionSection): string {
  return section ? `${provider}#${IM_BRIDGE_CONNECTION_SECTION_ANCHORS[section]}` : provider;
}

export const IM_BRIDGE_LINK_ACTION_LABEL_ID: Record<ImBridgeLinkAction, MessageId> = {
  enable: "settings.imBridges.action.enable",
  retry: "settings.imBridges.action.retry",
  openConnection: "settings.imBridges.action.openConnection",
  change: "settings.imBridges.action.change",
  disconnect: "settings.imBridges.action.disconnect",
  resume: "settings.imBridges.action.resume",
};
