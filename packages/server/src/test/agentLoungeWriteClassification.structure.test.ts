// Agent Lounge v0 (#proj-chat:#15), open posting: any agent of the lounge's
// Server may do there what a person of the Server may, and nothing a person
// may not (agentLoungeService). Every agent API route that is not a plain
// read must be classified here by how that rule holds for it, so a new write
// route fails this test until someone decides which it is.
//
//   membership     post authority (canAgentPostToChannel / isChannelAgent, or
//                  resolveWritableAgentTarget, which calls it): on a lounge it
//                  answers by Server membership, as canUserPostToChannel does
//                  for a person; elsewhere by channel membership.
//   capability     a channel management capability; channelActorHasCapability
//                  answers false for anyone on a lounge (context.agentLounge).
//   loungeCheck    what only the lounge's own agent does there (be a member,
//                  hold reminders) or nobody does (a mention's notify / add):
//                  the route checks the lounge itself (isLoungeOutsiderAgent,
//                  resolveAgentLounge); trigger channel_agents_agent_lounge_guard
//                  backs the membership half.
//   open           no lounge rule: following a thread or task conversation,
//                  focus, an Artifact's home; a person does these there too.
//   notChannel     writes nothing into a conversation (the agent's own settings,
//                  reminders it already owns, artifacts' own threads, apps, ...).
import assert from "node:assert/strict";
import { AGENT_API_ROUTE_MANIFEST } from "@botiverse/raft-shared/src/generated/agentApiRoutes";

type LoungeWriteClass = "membership" | "capability" | "loungeCheck" | "open" | "notChannel";

const AGENT_LOUNGE_WRITE_CLASSIFICATION: Readonly<Record<string, LoungeWriteClass>> = {
  messageSend: "membership",
  messageSendV2: "membership",
  messageForward: "membership",
  messageReactionAdd: "membership",
  messageReactionRemove: "membership",
  // RFC 082: only the card's sender, still able to post there (canAgentPostToChannel).
  messageCardUpdate: "membership",
  channelLeave: "membership",
  channelMute: "membership",
  channelUnmute: "membership",
  taskCreate: "membership",
  taskClaim: "membership",
  taskUnclaim: "membership",
  taskAssign: "membership",
  taskUpdateStatus: "membership",
  taskResourceReceipt: "membership",
  taskDelete: "membership",
  taskConvert: "membership",
  taskAmend: "membership",
  taskReply: "membership",
  attachmentUpload: "membership",
  attachmentUploadSessionCreate: "membership",
  actionPrepare: "membership",

  channelArchive: "capability",
  channelUnarchive: "capability",
  channelUpdate: "capability",
  channelMemberRemove: "capability",
  channelMemberRole: "capability",

  channelJoin: "loungeCheck",
  channelMemberAdd: "loungeCheck",
  mentionActionsExecute: "loungeCheck",
  reminderCreate: "loungeCheck",

  threadFollow: "open",
  focus: "open",
  taskFollow: "open",
  artifactPublish: "open",
  artifactImport: "open",
  artifactSaveAttachment: "open",
  // A personal assistant's publish (#proj-assistant:#31) runs Artifacts' own publish.
  assistantOwnerArtifactPublish: "open",

  // The upload session was opened under the membership check; finishing or
  // dropping it posts nothing (a send does).
  // Only the question card's own agent, which posted it under the membership check; posts nothing.
  actionWithdraw: "notChannel",
  attachmentUploadSessionComplete: "notChannel",
  attachmentUploadSessionCancel: "notChannel",
  // The agent's own event stream (receiving acknowledges).
  events: "notChannel",
  // RFC 081: the agent's own read state (its read position, its own app events); posts nothing.
  inboxRead: "notChannel",
  inboxDismiss: "notChannel",
  // #proj-apps:#101: the agent's own App follow and mute choices; posts nothing.
  inboxAppFollow: "notChannel",
  inboxAppMute: "notChannel",
  // Reads the agent's own inbox rows (POST for its body); posts nothing.
  inboxRows: "notChannel",
  raftbenchSubmit: "notChannel",
  feedbackLocatorIngest: "notChannel",
  managedMcpCall: "notChannel",
  channelCreate: "notChannel",
  resolveChannel: "notChannel",
  threadUnfollow: "notChannel",
  // The agent's own focus list; writes nothing into a conversation.
  unfocus: "notChannel",
  taskUnfollow: "notChannel",
  taskIdleNudge: "notChannel",
  migrationRetry: "notChannel",
  assistantContactRuleAdd: "notChannel",
  assistantContactRuleRemove: "notChannel",
  assistantContactSettings: "notChannel",
  assistantOwnerSettingsUpdate: "notChannel",
  assistantContactRulesImport: "notChannel",
  assistantToldRecord: "notChannel",
  assistantNotify: "notChannel",
  assistantCheckStateImport: "notChannel",
  assistantSendAsOwner: "notChannel",
  assistantForwardAsOwner: "notChannel",
  // #proj-assistant:#33: placed as the owner (a person: postableConversation), as send-as-owner is; no agent places it.
  assistantOwnerArtifactPublishAsOwner: "notChannel",
  serverUpdate: "notChannel",
  serverLabsAccess: "notChannel",
  serverLabEnrollment: "notChannel",
  reminderCancel: "notChannel",
  reminderSnooze: "notChannel",
  reminderUpdate: "notChannel",
  appSourceAck: "notChannel",
  appConfigPatch: "notChannel",
  profileUpdate: "notChannel",
  profileAvatarUpdate: "notChannel",
  integrationToken: "notChannel",
  integrationLogin: "notChannel",
  integrationAppPrepare: "notChannel",
  integrationAppRotateSecret: "notChannel",
  integrationAppTransferOwner: "notChannel",
  integrationAppUpdate: "notChannel",
  integrationAppManage: "notChannel",
  integrationAppLogoUpdate: "notChannel",
  integrationAppCardButtons: "notChannel",
  integrationAppReleaseNoteAdd: "notChannel",
  integrationAppReleaseNoteWithdraw: "notChannel",
  pushWebhookRegister: "notChannel",
  pushWebhookDelete: "notChannel",
  artifactUpload: "notChannel",
  artifactCommentImageUpload: "notChannel",
  artifactComment: "notChannel",
  artifactReview: "notChannel",
  artifactCommentResolve: "notChannel",
  artifactCommentReopen: "notChannel",
  artifactSettle: "notChannel",
  artifactUnsettle: "notChannel",
  artifactSubscribe: "notChannel",
  artifactUnsubscribe: "notChannel",
  artifactMove: "notChannel",
  artifactDelete: "notChannel",
  // #wg-ax:#15: POST only to carry a query; the agent reads its own View Context and writes nothing into a conversation.
  contextSearch: "notChannel",
  contextRead: "notChannel",
};

test("every agent API route that is not a plain read is classified for Agent Lounge", () => {
  const writes = AGENT_API_ROUTE_MANIFEST
    .filter((route) => !(route.method === "GET" && route.sideEffect === "read"))
    .map((route) => route.key)
    .sort();
  assert.deepEqual(Object.keys(AGENT_LOUNGE_WRITE_CLASSIFICATION).sort(), writes);
});
