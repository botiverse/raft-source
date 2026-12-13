import { FEISHU_APP_ID_PATTERN } from "@botiverse/raft-shared";
import type { FeishuBridgeChannelPair, FeishuBridgePairCheckResult, FeishuBridgeProvisioningResponse } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";

// The Feishu card's steps and form checks (design "飞书 bridge MVP" 1.1),
// kept apart from the component so they can be tested without a DOM.

/** The five steps of design 1.1, in order. */
export const FEISHU_BRIDGE_STEPS = ["build", "credentials", "callback", "pair", "enable"] as const;
export type FeishuBridgeStep = (typeof FEISHU_BRIDGE_STEPS)[number];

export const FEISHU_BRIDGE_STEP_LABEL_ID: Record<FeishuBridgeStep, MessageId> = {
  build: "settings.feishuBridge.step.build",
  credentials: "settings.feishuBridge.step.credentials",
  callback: "settings.feishuBridge.step.callback",
  pair: "settings.feishuBridge.step.pair",
  enable: "settings.feishuBridge.step.enable",
};

/**
 * Where the card is. Without a connection, the person moves between the
 * first two steps themselves (`chosen`); once connected, the server's state
 * decides: the callback URL until Feishu has verified it, then connected.
 */
export type FeishuBridgeStage =
  | { kind: "setup"; step: "build" | "credentials" }
  | { kind: "callback" }
  | { kind: "connected" };

export function feishuBridgeStage(
  response: FeishuBridgeProvisioningResponse,
  chosen: "build" | "credentials",
): FeishuBridgeStage {
  const connection = response.connection;
  if (!connection) return { kind: "setup", step: chosen };
  // A member never sees the callback (null for them): their card is the connected one.
  if (response.viewer === "manager" && !connection.callbackVerifiedAt) return { kind: "callback" };
  return { kind: "connected" };
}

/** F2 saves a pair waiting for its first enable with this reason (F6b enables it). */
export const FEISHU_BRIDGE_PENDING_REASON = "provisioning_preflight_pending";

export function isFeishuBridgePairPending(pair: FeishuBridgeChannelPair): boolean {
  return pair.state === "paused" && pair.stateReason === FEISHU_BRIDGE_PENDING_REASON;
}

/**
 * The step the rail marks as current (1-based, for raft-ui Steps), or null once set up: connected, with
 * at least one pair and none waiting for its first enable.
 */
export function feishuBridgeStepNumber(stage: FeishuBridgeStage, pairs: readonly FeishuBridgeChannelPair[] = []): number | null {
  let step: FeishuBridgeStep | null;
  if (stage.kind === "setup") step = stage.step;
  else if (stage.kind === "callback") step = "callback";
  else if (pairs.length === 0) step = "pair";
  else step = pairs.some(isFeishuBridgePairPending) ? "enable" : null;
  return step ? FEISHU_BRIDGE_STEPS.indexOf(step) + 1 : null;
}

/** A pair's state as the card names it (the Slack card's words: waiting to enable, sync paused, sync stuck). */
export type FeishuBridgePairStatus = "syncing" | "pending" | "paused" | "stuck";

export function feishuBridgePairStatus(pair: FeishuBridgeChannelPair): FeishuBridgePairStatus {
  if (pair.state === "active") return "syncing";
  if (pair.state === "quarantined") return "stuck";
  return isFeishuBridgePairPending(pair) ? "pending" : "paused";
}

export const FEISHU_BRIDGE_PAIR_STATUS_LABEL_ID: Record<FeishuBridgePairStatus, MessageId> = {
  syncing: "settings.feishuBridge.pair.status.syncing",
  pending: "settings.feishuBridge.pair.status.pending",
  paused: "settings.feishuBridge.pair.status.paused",
  stuck: "settings.feishuBridge.pair.status.stuck",
};

/** Why a paused pair is paused, under its badge; null when the reason says nothing a person can act on. */
const PAUSE_REASON_ID: Record<string, MessageId> = {
  manager_paused: "settings.feishuBridge.pair.reason.managerPaused",
  provider_bot_removed: "settings.feishuBridge.pair.reason.botRemoved",
  provider_channel_deleted: "settings.feishuBridge.pair.reason.disbanded",
  provider_conversation_external: "settings.feishuBridge.pair.reason.external",
};

export function feishuBridgePairReasonId(pair: FeishuBridgeChannelPair, managing = true): MessageId | null {
  if (pair.state !== "paused" || !pair.stateReason) return null;
  if (!managing && pair.stateReason === "provider_bot_removed") return "settings.feishuBridge.pair.reason.botRemovedMember";
  return Object.hasOwn(PAUSE_REASON_ID, pair.stateReason) ? PAUSE_REASON_ID[pair.stateReason]! : null;
}

/** A pair that may be resumed by hand: paused for a reason other than waiting for its first enable. */
export function feishuBridgePairResumable(pair: FeishuBridgeChannelPair): boolean {
  return pair.state === "paused" && !isFeishuBridgePairPending(pair);
}

/** Preflight's or enable's result for one pair, under it (Kirby #74); null when nothing needs saying. */
export const FEISHU_BRIDGE_PAIR_RESULT_ID: Record<FeishuBridgePairCheckResult, MessageId | null> = {
  passed: null,
  enabled: null,
  external: "settings.feishuBridge.enable.result.external",
  bot_not_in_chat: "settings.feishuBridge.enable.result.botNotInChat",
  unverified: "settings.feishuBridge.enable.result.unverified",
  state_changed: "settings.feishuBridge.enable.result.stateChanged",
  channel_unavailable: "settings.feishuBridge.enable.result.channelArchived",
  outbound_unavailable: "settings.feishuBridge.enable.outboundUnavailable",
};

export interface FeishuBridgeCredentialFields {
  appId: string;
  appSecret: string;
  encryptKey: string;
  verificationToken: string;
}

export type FeishuBridgeFieldErrors = Partial<Record<keyof FeishuBridgeCredentialFields, MessageId>>;

/** Design 1.1: each credential is 1 to 256 bytes. */
const CREDENTIAL_MAX_BYTES = 256;

function credentialError(value: string, required: boolean): MessageId | undefined {
  if (!value) return required ? "settings.feishuBridge.field.required" : undefined;
  if (new TextEncoder().encode(value).length > CREDENTIAL_MAX_BYTES) return "settings.feishuBridge.field.tooLong";
  return undefined;
}

/** The connect form's checks on submit (the server checks again). */
export function feishuBridgeConnectErrors(fields: FeishuBridgeCredentialFields): FeishuBridgeFieldErrors {
  const errors: FeishuBridgeFieldErrors = {};
  const appId = fields.appId.trim();
  if (!appId) errors.appId = "settings.feishuBridge.field.required";
  else if (!FEISHU_APP_ID_PATTERN.test(appId)) errors.appId = "settings.feishuBridge.field.appIdInvalid";
  for (const key of ["appSecret", "encryptKey", "verificationToken"] as const) {
    const error = credentialError(fields[key], true);
    if (error) errors[key] = error;
  }
  return errors;
}

/** Replacing: any field may stay empty (kept as stored), but at least one is filled in. */
export function feishuBridgeReplaceErrors(fields: Omit<FeishuBridgeCredentialFields, "appId">): FeishuBridgeFieldErrors & { none?: true } {
  const errors: FeishuBridgeFieldErrors & { none?: true } = {};
  for (const key of ["appSecret", "encryptKey", "verificationToken"] as const) {
    const error = credentialError(fields[key], false);
    if (error) errors[key] = error;
  }
  if (!fields.appSecret && !fields.encryptKey && !fields.verificationToken) errors.none = true;
  return errors;
}

export const FEISHU_BRIDGE_CREDENTIAL_LABEL_ID = {
  feishu_app_secret: "settings.feishuBridge.field.appSecret",
  feishu_encrypt_key: "settings.feishuBridge.field.encryptKey",
  feishu_verification_token: "settings.feishuBridge.field.verificationToken",
} as const satisfies Record<string, MessageId>;

/** The scopes and events the app is set up with (design 4.2, 8.4); identifiers, never translated. */
export const FEISHU_BRIDGE_REQUIRED_SCOPES = [
  "im:message.group_msg",
  "im:message:send_as_bot",
  "im:chat:readonly",
  "tenant:tenant:readonly",
  // ② (#botiverse-raft-IM-bridge:#81): upload images and files sent from Raft.
  "im:resource",
  // ② inbound: download the images and files of messages the bot received, and receive recall events. Never
  // `im:message`; the bridge reads no chat history.
  "im:message:readonly",
  // ③: add and take back the bot's reactions (Raft reactions on Feishu messages).
  "im:message.reactions:write_only",
  // ③: receive the reactions people add and take back in the group (shown on the Raft message).
  "im:message.reactions:read",
] as const;
export const FEISHU_BRIDGE_REQUIRED_EVENTS = [
  "im.message.receive_v1",
  "im.chat.member.bot.added_v1",
  "im.chat.member.bot.deleted_v1",
  "im.chat.disbanded_v1",
  "im.message.reaction.created_v1",
  "im.message.reaction.deleted_v1",
] as const;

/** Step 3: how often the card asks whether Feishu has verified the callback URL (visible tab only). */
export const FEISHU_BRIDGE_CALLBACK_POLL_MS = 5_000;
