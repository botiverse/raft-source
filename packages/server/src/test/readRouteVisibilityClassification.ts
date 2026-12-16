// Read-route visibility classification: every GET route registered by createApp(), exactly once.
// Enforced by readRouteVisibilityClassification.structure.test.ts from runtime route registration
// (routeRegistrationCapture.ts with { methods: "read" }), like routeAuthorityClassification.ts for writes.
//
// Entries:
//   unified          - decides visibility through services/visibilityService (canView / visibleRootChannelIds /
//                      visibleConversationSql)
//   legacy:<check>   - returns conversation-homed objects (messages, threads, channels, attachments, tasks,
//                      reactions, members of a channel, saved messages, inbox, ...) through an older check, named
//                      after the function that decides; this list is the migration backlog
//   none             - returns no conversation-homed objects
//
// Visibility is not the archived filter: whether a route lists archived conversations stays its own choice.

import { appAgentApiRoutesOf, firstPartyAppAgentApis } from "@botiverse/raft-shared";

export type ReadRouteVisibilityEntry = "unified" | `legacy:${string}` | "none";

export type ReadRouteClassification = { route: string; entry: ReadRouteVisibilityEntry; reason: string };

/**
 * The exact number of legacy entries: a ratchet. Lower it in the same change that migrates a route to the
 * unified entry (or proves it returns no conversation objects). Never raise it to admit a new legacy read;
 * a new read route uses the unified entry.
 */
// -5: the personal assistant's owner reads (removed; they answer 410 assistant_removed, labelled `none` below).
export const MAX_LEGACY_READ_ROUTES = 76;

/**
 * The exact number of `none` entries, pinned so a new `none` label (a claim that a read returns no
 * conversation objects) shows up in diff review rather than slipping in with a new route.
 */
// +1: GET /internal/agent-api/prepare-action/operations (RFC 085 `raft action prepare --list`: the list's own docs, no conversation objects).
// +1: GET /api/me/sessions (the caller's own sign-ins, services/mySessions.ts).
// +1: GET /api/me/sessions/disconnect-preview (what the caller's own security action would disconnect, services/securityRevokePreview.ts).
// -5: the /api/provider-connections reads (saved providers removed with provider_connections_v0).
// +4: the data export reads (routes/dataExports.ts, #triage:#512): the caller's own export rows only.
// +2: GET /api/servers/:id/data-exports/summary (counts only, owner) and /data-export-settings (one switch).
// +1: GET /api/servers/:id/machines/:machineId/proc-jobs (a Computer's raft proc job names and states; docs/contracts/proc-jobs.md).
// +1: GET /api/servers/:id/machines/:machineId/computer-checks (what developer tools a Computer has; docs/contracts/computer-checks.md).
// +1: GET /api/auth/app-login/step-up/requests/:id (the app step-up page: app name, action, masked account).
// +1: GET /api/mcp/apps/:appId/account-agents (RFC 087 web picker candidate agents: external-channel yes/no, personal grant owner display name, admin shared pin; no conversation objects).
// +1: GET /api/app-installation/agents/:agentId/status (#proj-stamp:#133 witnessed agent liveness check: returns only { active: boolean }, no conversation objects).
// +1: GET /api/billing/pricing (task #proj-commercial:#35: which Pro price list, { pricing } only, any member).
// +1: GET /api/servers/:id/machines/:machineId/handover (#599 PR B: a Computer's pending handover, its designee's name and what the viewer may do; viewMachines; no conversation objects).
// +1: GET /api/app-installation/agents/:agentId (#proj-stamp:#150 one directory Agent and its live Server role; no conversation objects).
// +2: GET /api/oauth/account-logins/:sub and its OIDC scoped-mount registration (#proj-apps:#98: an account-mode App's check of one person's login: id, slug, name, role per Server; no conversation objects).
// +1: GET /api/integrations/app-origins (the origins of the Apps installed here the viewer can use, for Raft Desktop App tabs; no conversation objects).
// +1: GET /api/integrations/installs/:installId/agent-access (#proj-apps:#102: which agents a range change turns on or off, by id; owner/admin; no conversation objects).
// +4: GET /api/integrations/clients/:clientId/release-notes, GET /api/integrations/marketplace/:clientId/release-notes,
// GET /internal/agent-api/integrations/app/release-notes and GET /internal/agent-api/integrations/release-notes
// (#proj-apps:#111: an App's release notes, its developers' and its readers'; no conversation objects).
// +1: GET /api/me/badge (#proj-notification:#9: the caller's own badge counts and read revisions per server, a person's session only; no conversation objects).
// +1: GET /api/integrations/clients/:clientId/installed-detail (#wg-apps-ux:#43: an installed App's card-button state, link-preview origin and the reader's own answer, approved scopes and groups; members; no conversation objects).
// +1: GET /api/app-installation/members (#proj-apps:#137: who holds owner or admin on the installation's Server, `role` plus `sub` or `member_ref` only, behind the installer-approved server_admins group; no conversation objects).
// +1: GET /api/agents/:id/migration-targets (#wg-agent-migration:#36: the Computers an agent can move to and why not, behind the start's own gate; no conversation objects).
// +1: GET /api/agents/:id/screen (docs/contracts/agent-screen.md: a Bottega agent's last screen, the activity log's gate; no conversation objects).
// +1: GET /api/mcp/account-requests/:messageId (#wg-apps-ux:#49 item 4: the addressee's own view of a card asking them for their own MCP account; anyone else 404; no conversation objects).
// +2: GET /api/oauth/agent-events and its OIDC scoped-mount registration (#proj-apps:#140: an App's receipt of its own agent event: id, externalEventId, payloadHash, times, objectRef, delivery; uniform 404; no conversation objects).
// +1: GET /api/im-bridges/slack/provisioning (the Slack bridge's provisioning state under its /api/im-bridges/slack alias; same handler as GET /api/slack-bridge/provisioning; no conversation objects).
// +2: GET /api/im-bridges/feishu/provisioning and GET /api/im-bridges/feishu/provisioning/chats (the Feishu bridge's settings state and the bot's Feishu groups, #botiverse-raft-IM-bridge:#70; no conversation objects).
// +1: GET /api/voice/dictation/dictionary (#wg-live:#47: the caller's own personal voice dictation dictionary, settings, and limits; no conversation objects).
// +1: GET /internal/computer/agent-migrations/by-id/:migrationId/resumable/target-key (#wg-agent-migration:#35: the source reads the target's X25519 public key; Computer principal, transport token; no conversation objects).
// +1: GET /api/agents/:id/failed-turns/:turnId/detail (#proj-runtime:#139: manager-only scrubbed diagnostic error detail for a failed agent turn; same server + editAgents/creator/owner; no conversation objects).
// +1: GET /api/im-bridges/feishu/provisioning/deliveries (F5b, #botiverse-raft-IM-bridge:#73: the Feishu pair queues' heads waiting on a person, owner or admin only; ids, kinds and reason codes, no conversation objects).
// +1: GET /api/mcp/oauth/launch/:launchToken (#proj-desktop:#63: a desktop app MCP sign-in's one-time redirect to its provider authorization URL, by a random token, pending attempts only; no conversation objects).
// +1: GET /api/im-bridges/feishu/provisioning/outbound-notes (② #botiverse-raft-IM-bridge:#81: the Feishu connection's missing scopes and recent messages sent without some files, owner or admin only; channel ids, delivery ids and counts, no conversation objects).
// +3: GET /api/mcp/apps/:appId/accounts, GET /api/mcp/me/accounts and GET /api/mcp/agents/:agentId/apps (#wg-apps-ux:#61 account model, flag mcp_account_model: accounts, agent ids the viewer can find, per-role labels; no conversation objects).
// +3: GET /api/servers/:id/agent-state-history/grants, GET /api/servers/:id/agent-state-history/reads and
// GET /internal/agent-api/agents/:name/state-history (#wg-rbac:#142: per-pair state-history grants, their read log,
// and another agent's states and times under a grant; agent ids, names and times, no conversation objects).
// +1: GET /api/client-config returns evaluated feature flags and trace rates.
// -3: GET /api/servers/:id/assistant, …/setting-changes and …/wechat/status (the personal assistant, removed).
// +3: the personal assistant's removed agent API reads (owner-resolve, forward-targets, owner-settings) stay `none`;
// +6: its other removed agent API reads (owner inbox, messages, artifact, activity, contact rules, told) are `none` now:
// every one answers 410 assistant_removed and returns nothing.
// +1: GET /api/voice/live/health (#wg-live:#67: unauthenticated internal voice dictation codec/readiness probe; returns { ok, codecs, streams, dictation }, no conversation objects).
// -4: GET /api/agents/:id/voice-settings, …/voice-questions, and GET /api/oauth|oidc/:server/api/oauth/agents/:agentId/voice/operations/:operationId (#wg-live:#68: holt-live voice calls & OAuth side-ask retired).
// +1: GET /api/im-bridges (#botiverse-raft-IM-bridge:#87: every IM bridge provider's flag, the caller's role and connection summary, and the links each provider's own read shows the caller; channel ids and IM conversation ids, no conversation objects).
// +2: GET /api/channels/:id/im-bridge and GET /api/channels/:id/im-bridge/conversations (#botiverse-raft-IM-bridge:#87: one channel's IM link and each provider's usability for it, and a provider's conversations it could link to, owner or admin only; behind canUserAccessChannel; ids, names and states, no conversation objects).
// +1: GET /internal/agent-api/server/create-choices (#triage:#821: the runtimes, Computer names and descriptions and model ids a new agent could use, by the agent's own role; no conversation objects).
// +2: GET /internal/agent-api/ui/guide (#proj-chat:#74: the guide for views in a message, the Server's own text; no conversation objects) and
// GET /internal/agent-api/messages/:messageId/ui-source (the source of a view, only to the agent that sent the message: what the caller itself wrote, nothing of a conversation's other content).
// +2: GET /api/integrations/clients/:clientId/private-network-access and GET /api/integrations/private-network-grants
// (#proj-apps:#169: one App's private-network grant for owner/admin, and the grants in force for anyone who can see the
// Server's Computers; App ids, names, origins, address ranges and who set them, no conversation objects).
export const EXPECTED_NONE_READ_ROUTES = 304;

export const READ_ROUTE_VISIBILITY_CLASSIFICATION: readonly ReadRouteClassification[] = [
  // Messages: history, context, sync, reactions, search.
  { route: "GET /api/messages/:messageId/app-link-previews", entry: "unified", reason: "link previews of a message; readPreviewableMessage: the viewer's conversation for it (its local channel, or the viewer's Server's active joint projection: personLocalConversationId) + canView + that Server's history window, else the unknown message's 404" },
  { route: "GET /api/link-cards/operations", entry: "unified", reason: "the viewer's own link-card operations (viewer + Server from the session); each operation's message re-read through readPreviewableMessage (the viewer's conversation for it: its local channel, or the viewer's Server's active joint projection; + canView + that Server's history window) on every page, else not_visible / empty" },
  { route: "GET /api/messages/:messageId/card-revisions", entry: "unified", reason: "a card message's kept revisions (RFC 082 §4.5); messageVisibleToViewer: the viewer's conversation for it (its local channel, or the viewer's Server's active joint projection: personLocalConversationId) + canView + that Server's history window, else the unknown message's 404" },
  { route: "GET /api/messages/:messageId/resolved-quotes", entry: "unified", reason: "per-viewer verified same-conversation inline quote metadata; messageVisibility (personLocalConversationId + canView + server history window, else 404) then resolveInlineQuotesMapForViewer (same stored conversation/thread root/task source + canView + history window + excerpt match, else omitted identically)" },
  { route: "GET /api/messages/:messageId/edit", entry: "unified", reason: "same author, local conversation visibility, history window and post admission as editing" },
  { route: "GET /api/messages/:messageId/mention-deliveries", entry: "legacy:canUserAccessChannel", reason: "mention deliveries; sender-only + canUserAccessChannel on message.channelId" },
  { route: "GET /api/messages/:messageId/reactions/actors", entry: "legacy:loadVisibleMessageForUser", reason: "reaction actors; resolveMessageIdVisibleToUser + local projection canUserAccessChannel" },
  { route: "GET /api/messages/:messageId/reactions/viewer", entry: "legacy:loadVisibleMessageForUser", reason: "viewer reaction state; resolveMessageIdVisibleToUser + local projection canUserAccessChannel" },
  { route: "GET /api/messages/attachment-preview/enabled", entry: "none", reason: "feature flag check; no conversation objects" },
  { route: "GET /api/messages/channel/:channelId/human-outline", entry: "unified", reason: "the conversation outline: canView on the conversation; resolveChannelAccess for joint storage" },
  { route: "GET /api/messages/channel/:channelId", entry: "legacy:canUserAccessChannel", reason: "channel history gated by canUserAccessChannel; resolveChannelAccess for joint storage" },
  { route: "GET /api/messages/context/:messageId", entry: "legacy:canUserAccessChannel", reason: "message context window; resolveChannelAccess for joint, canUserAccessChannel on response channel" },
  { route: "GET /api/messages/forward/enabled", entry: "none", reason: "static compat flag; no conversation objects" },
  { route: "GET /api/messages/forward/targets/conversations", entry: "unified", reason: "the viewer's followed threads / task discussions as forward targets; each row passes canView + the reply admission (checkHumanPostAdmission) + archive check + live parent before any title or preview is built" },
  { route: "GET /api/messages/forward/targets/search", entry: "legacy:listChannels", reason: "forward targets from listChannels/listDMChannels filtered by canUserPostToChannel" },
  { route: "GET /api/objects/:kind/:id/files/:fileId", entry: "unified", reason: "a first-party object's file (services/objectFiles.ts readObjectFile): the row by kind, object and file id together, an unclaimed one for its uploader only, then visibleObjectsOf (both servers' flags, the kind's homes, canViewHomedObjects); one 404 otherwise; no read position moved" },
  { route: "GET /api/search", entry: "unified", reason: "core's search across first-party apps: visibleHomes (visibleRootChannelIds as one uuid[] + canView of the server home, the reader's server named) read once, each app's query carries it as a condition on its home columns, beside its order and LIMIT" },
  { route: "GET /api/messages/search", entry: "unified", reason: "searchMessagesForUser: visibleRootChannelIds + visibleConversationSql, intersected with the guest listChannels prefilter" },
  { route: "GET /api/messages/sync", entry: "legacy:canUserAccessChannel", reason: "sync by seq; canUserAccessChannel with channel_id, else inline visibility SQL in syncMessages" },
  { route: "GET /api/sync/changes", entry: "unified", reason: "incremental client sync (syncChanges): channel-scope rows limited to visibleRootChannelIds (+ their threads, + recently deleted channels the viewer saw); server/user rows rebuilt per viewer by the list builders, invisible ones dropped; a message row (RFC 082) only through its visible channel scope, rebuilt by the message list's access and read (readVisibleMessageRow), else dropped; inbox_row changes (capabilities=inbox_row, non-guests) are GET /api/channels/inbox?ids= rows (readInboxRowsForSync: that read's visibility and guest filter), the message arm's conversations limited to the viewer's channels, follows with a readable parent and mentions of them" },
  // Channels, inbox, threads, saved, unread: the next migrations off the legacy checks.
  { route: "GET /api/channels", entry: "legacy:listChannels", reason: "sidebar channel list; listChannels membership/type rules" },
  { route: "GET /api/channels/:id", entry: "legacy:canUserAccessChannel", reason: "single channel read gated by canUserAccessChannel" },
  { route: "GET /api/channels/:id/agents", entry: "legacy:canUserAccessChannel", reason: "channel agent members; route-local canSeeChannel -> canUserAccessChannel" },
  { route: "GET /api/channels/:id/announcement", entry: "unified", reason: "the channel's announcement as the person sees it (channel_announcement_v0): canView on the conversation (one 404 for missing and not visible), then resolveChannelAnnouncements: the Artifact through core's object visibility (visibleObjectsOf), still homed in that channel" },
  { route: "GET /api/channels/:id/connect-my-servers", entry: "none", reason: "Connect your servers on opening (#wg-rbac:#36, design v3 F): the caller's own servers they own or administer that could connect to the channel (names, slugs, tiles, Free external limit, canUpgrade for an owner by manageBilling, those servers' owners by name), and apart (`askServers`) the servers they only belong to as a member with those servers' owners and admins by name, who already show to them as members there (#wg-rbac:#120), read only; the POST's gates and its one 404 (canSeeChannel, resolveMemberConnectEntry); the host's limit not told; no conversation objects" },
  { route: "GET /api/channels/:id/external-invites", entry: "none", reason: "pending external invites of a channel (email, inviter, dates; #wg-rbac:#16), host owner/admin only; no conversation objects" },
  { route: "GET /api/channels/:id/im-bridge", entry: "none", reason: "one channel's IM bridge link (only as its provider's own read shows the caller) and each provider's usability for it; canUserAccessChannel, guests refused; ids, names and states, no conversation objects" },
  { route: "GET /api/channels/:id/im-bridge/conversations", entry: "none", reason: "a provider's IM conversations a channel could link to, owner or admin who can open the channel; IM ids and names, no conversation objects" },
  { route: "GET /api/channels/:id/failed-turns", entry: "unified", reason: "active failed-turn notices for a conversation (#proj-runtime:#139): canView on the conversation (one 404 for missing and not visible), then listActiveFailedTurnsForConversation with per-viewer outsider collapse and no rawDetail" },
  { route: "GET /api/channels/:id/files", entry: "legacy:canUserAccessChannel", reason: "channel files (listChannelFiles) gated by canUserAccessChannel" },
  { route: "GET /api/channels/:id/members", entry: "legacy:canUserAccessChannel", reason: "channel members; route-local canSeeChannel -> canUserAccessChannel" },
  { route: "GET /api/channels/:id/message-display-settings", entry: "legacy:resolveMessageDisplayPrefsTarget", reason: "per-channel prefs; isChannelHuman for public, canUserAccessChannel otherwise" },
  { route: "GET /api/channels/:id/notification-settings", entry: "legacy:resolveActivityMuteTarget", reason: "per-channel mute state; resolveActivityMuteTarget -> canUserAccessChannel" },
  { route: "GET /api/channels/:id/threads", entry: "legacy:canUserAccessChannel", reason: "thread list of channel gated by canUserAccessChannel" },
  { route: "GET /api/channels/:id/threads/:messageId", entry: "legacy:canUserAccessChannel", reason: "thread of a message gated by canUserAccessChannel" },
  { route: "GET /api/channels/conversion-jobs/:jobId", entry: "legacy:requireVisibleChannelConversionJob", reason: "conversion job + channel; canSeeChannel -> canUserAccessChannel on source channel" },
  { route: "GET /api/channels/dm", entry: "legacy:listDMChannels", reason: "DM channel list; listDMChannels participant rules" },
  { route: "GET /api/channels/inbox", entry: "legacy:getInboxItems", reason: "inbox items from getInboxItems read model + filterGuestInboxResult for guests" },
  { route: "GET /api/channels/inbox/done", entry: "legacy:getDoneInboxItems", reason: "done inbox history; guestInboxChannelIds + filterGuestHistoryResult" },
  { route: "GET /api/channels/inbox/unfollowed", entry: "legacy:getUnfollowedInboxItems", reason: "unfollowed inbox history; filterGuestHistoryResult for guests" },
  { route: "GET /api/channels/external-connect-servers", entry: "none", reason: "the current Server owner/admin's own servers they own or administer that could connect to one of its channels (names, slugs, tiles, plan limit, canUpgrade for an owner by manageBilling, and at the limit those servers' owners by name; #wg-rbac:#16 \"Your servers\"); host owner/admin only; no conversation objects" },
  { route: "GET /api/channels/external-availability", entry: "none", reason: "whether the current Server's owner/admin may start another external channel (one boolean from its plan and external-channel count; #wg-rbac:#16); no conversation objects" },
  { route: "GET /api/channels/joint-connections", entry: "legacy:listServerJointConnections", reason: "joint channel list for admins; federateChannels capability gate only" },
  { route: "GET /api/channels/joint-invites", entry: "legacy:listPendingJointChannelInvites", reason: "pending joint channel invites (channel name/description) addressed to user" },
  { route: "GET /api/channels/saved", entry: "legacy:listSaved", reason: "saved messages; inline membership/type SQL in savedService.listSaved" },
  { route: "GET /api/channels/threads/followed", entry: "legacy:loadFollowedThreads", reason: "followed threads; follow rows + guestInboxChannelIds in loadFollowedThreads" },
  { route: "GET /api/channels/threads/followers", entry: "legacy:resolveManagedThread", reason: "thread agent followers; resolveManagedThread -> canUserAccessChannel" },
  { route: "GET /api/channels/unread", entry: "legacy:loadConversationUnreadSummaryRows", reason: "per-channel unread counts/summary via getUnreadCounts/getUnreadSummary rows" },
  // Tasks.
  { route: "GET /api/tasks/:taskId/history", entry: "legacy:requireTaskInServer", reason: "task history; requireTaskInServer -> canUserAccessChannel (includeDeleted)" },
  { route: "GET /api/tasks/channel/:channelId", entry: "legacy:rejectIfNoTaskReadAccess", reason: "channel tasks; rejectIfNoTaskReadAccess -> canUserAccessChannel" },
  { route: "GET /api/tasks/channel/:channelId/number/:taskNumber", entry: "legacy:rejectIfNoTaskReadAccess", reason: "task by number; rejectIfNoTaskReadAccess -> canUserAccessChannel" },
  { route: "GET /api/tasks/server", entry: "unified", reason: "server task board: listServerTasks / listServerTasksPage over visibleRootChannelIds (public, private, joint; not archived)" },
  { route: "GET /api/tasks/server/counts", entry: "unified", reason: "server task board counts: countServerTasks over the same visibleRootChannelIds board as GET /api/tasks/server (listServerTaskBoardChannelIds); aggregates only" },
  { route: "GET /api/tasks/server/period-metrics", entry: "legacy:resolveVisibleServerTaskSurfaces", reason: "task period metrics; resolveVisibleServerTaskSurfaces -> filterUserAccessibleChannelIds" },
  { route: "GET /api/tasks/server/snapshot-metrics", entry: "legacy:resolveVisibleServerTaskSurfaces", reason: "task snapshot (getServerTaskSnapshot); resolveVisibleServerTaskSurfaces -> filterUserAccessibleChannelIds" },
  // Attachments: every projection reads through attachmentAuthorityService (canView); a projection
  // without an object is answered as a missing file (storage step 2b removed the legacy fallback).
  { route: "GET /api/actions/:messageId/external-invite-addresses", entry: "unified", reason: "#wg-rbac:#123 (Warden ca4a0ab4): an open channel:invite_external card's addresses, which its message never carries; canView on the viewer's conversation for the card's message (personLocalConversationId) + the history window, then the card's own authority (assertActionCardWritableByUser: federateChannels on the card's host server), the card open and its flag on; anything else the unknown card's 404 (actionCardsService.readExternalInviteCardAddresses)" },
  { route: "GET /api/actions/to-answer", entry: "unified", reason: "#triage:#654: the open question and request cards waiting on the caller; each card's carrier passes canView on the caller's conversation (personLocalConversationId) + the history window, then the card's own authority (assertActionCardWritableByUser); never an answer (services/toAnswerList.ts)" },
  { route: "GET /api/actions/:messageId/seat-request", entry: "none", reason: "task #10: an owner's pre-pay check of a seat request card, answering two scalars (requesterAllowed, seatsShort), no message or card content; the card is gated by assertActionCardVisibleToUser + history window, then owners only" },
  { route: "GET /api/attachments/:id", entry: "unified", reason: "resolveReadableAttachmentForRequest -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  { route: "GET /api/attachments/:id/comments", entry: "unified", reason: "resolveReadableAttachmentForRequest -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  { route: "GET /api/attachments/:id/html-preview", entry: "unified", reason: "resolveReadableAttachmentForRequest -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  { route: "GET /api/attachments/:id/html-preview-url", entry: "unified", reason: "resolveReadableAttachmentForRequest -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  { route: "GET /api/attachments/:id/preview", entry: "unified", reason: "resolveReadableAttachmentForRequest -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  { route: "GET /api/attachments/:id/video-info", entry: "unified", reason: "resolveReadableAttachmentForRequest -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  { route: "GET /api/attachments/:id/url", entry: "unified", reason: "resolveReadableAttachmentForRequest -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  { route: "GET /api/attachments/^\\/upload-sessions\\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\/?$/i", entry: "legacy:findOwned", reason: "upload session status; uploader-owned lookup in AttachmentUploadSessionService.findOwned" },
  { route: "GET /api/attachments/comments/counts", entry: "unified", reason: "resolveReadableAttachmentForRequest -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  { route: "GET /api/attachments/upload-capabilities", entry: "none", reason: "upload capability discovery; no conversation objects" },
  { route: "GET /api/attachments/upload-sessions/:channelId/active", entry: "legacy:canUserAccessChannel", reason: "active upload sessions of a channel; listActive checks canUserAccessChannel + canUserPostToChannel" },
  // Agent API (/internal/agent-api, sk_agent credentials). Every GET with sideEffect "read" in
  // AGENT_API_ROUTE_MANIFEST must be here too (structure test).
  { route: "GET /internal/agent-api", entry: "none", reason: "whoami identity, role, scopes" },
  { route: "GET /internal/agent-api/apps/:appId/config", entry: "none", reason: "RAP app config snapshot" },
  { route: "GET /internal/agent-api/attachment-upload-capabilities", entry: "none", reason: "upload capability limits" },
  { route: "GET /internal/agent-api/attachment-upload-sessions/:uploadId", entry: "none", reason: "own upload session status scoped to agent+server" },
  { route: "GET /internal/agent-api/attachments/:attachmentId", entry: "unified", reason: "resolveAgentReadableAttachment -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  { route: "GET /internal/agent-api/attachments/:attachmentId/comments", entry: "unified", reason: "resolveAgentReadableAttachment -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  { route: "GET /internal/agent-api/attachments/:attachmentId/url", entry: "unified", reason: "resolveAgentReadableAttachment -> resolveReadableAttachmentAuthorityContext (canView) + history window; no object, no read" },
  // Workspace Artifacts (apps/artifacts/routes.ts): canViewArtifacts / visibleArtifactsSql, both over visibilityService.
  // First-party apps' agent API reads, each from its app's fragment (packages/shared/src/apps/<id>/agentApi.ts).
  ...appAgentApiRoutesOf(firstPartyAppAgentApis).flatMap(({ route }): ReadRouteClassification[] =>
    route.visibility ? [{ route: `GET ${route.fullPath}`, entry: route.visibility.entry, reason: route.visibility.reason }] : []),
  { route: "GET /api/artifacts/dashboard", entry: "unified", reason: "the reader's Artifacts home page: every section's query carries visibleArtifactsSql (visibleRootChannelIds as one uuid[] + canView of the server home); no read position moved" },
  { route: "GET /api/artifacts/conversations/:channelId", entry: "unified", reason: "a conversation's Artifacts (its Files panel): the conversation must be one the reader can see, then visibleArtifactsSql (visibleRootChannelIds + canView of the server home) inside the list query; no read position moved" },
  { route: "GET /api/artifacts/dashboard/:section", entry: "unified", reason: "one dashboard section's next page: the same visibleArtifactsSql condition inside its query" },
  { route: "GET /api/artifacts/dashboard/authors", entry: "unified", reason: "the dashboard's author filter candidates: the All tab's Artifacts (visibleArtifactsSql inside the one statement that groups them by author) and those authors' names and counts; no read position moved" },
  { route: "GET /api/artifacts/dashboard/conversations", entry: "unified", reason: "the dashboard's conversation filter candidates: the All tab's Artifacts in conversations (visibleArtifactsSql inside the one statement that groups them by home) and those homes' names as the reader sees them, kept only where readableConversations (the filter's own rule, as one batch) answers; a home that didn't pass is never named; no read position moved" },
  { route: "GET /api/artifacts/dashboard/all", entry: "unified", reason: "the Artifacts page's All tab: every Artifact the reader may open, visibleArtifactsSql (with the home narrowing) inside the statement that orders and limits, the `relevant` filter, the `conversation` filter (readableConversation first: one that can't be read is FALSE, an empty page) and the counts alike; each row's news only for rows already found visible; no read position moved" },
  { route: "GET /api/artifacts/attachment-saves", entry: "unified", reason: "which of the given attachments the reader saved as artifacts: attachmentSources (canView + history window) for each attachment, canViewArtifacts for each artifact" },
  { route: "GET /api/artifacts/review-drafts", entry: "unified", reason: "the reader's own unexpired review drafts across live artifacts visible in the current server (#proj-workspace:#508): authorId = reader.userId and visibleArtifactsSql -> visibleHomesSql before LIMIT, private no-store, never anyone else's" },
  { route: "GET /api/artifacts/:id", entry: "unified", reason: "the web viewer of one artifact: canViewArtifacts -> canViewHomedObjects (members-only history for outsiders)" },
  { route: "GET /api/artifacts/:id/details", entry: "unified", reason: "the web viewer's answer without a frame ticket or a read position move: canViewArtifacts -> canViewHomedObjects (members-only history for outsiders)" },
  { route: "GET /api/artifacts/:id/locate", entry: "unified", reason: "which of the reader's servers an artifact's canonical link opens in: canViewArtifacts for the reader standing in each server they are a member of (actorsWhoCanViewArtifact -> canActorsViewHomedObject), both servers' flags (a public Artifact: its own server's only); only a server slug (and serverArtifactsOff), one 404 otherwise" },
  { route: "GET /api/artifacts/:id/open", entry: "unified", reason: "the standalone page's one call, no server scoping (the session's person): the Artifact's own server only; a member reads it there by readableItemFor (canViewArtifacts with that server as theirs, its flag) and gets the viewer's answer; otherwise a public Artifact (canViewArtifactsAnonymously, its own server's flag) read as an outsider; one 404 otherwise" },
  { route: "GET /api/artifacts/:id/links", entry: "unified", reason: "a version's links to other artifacts for a person (#336): the source by readableItemFor (canViewArtifacts -> canViewHomedObjects; members-only history for outsiders); each target in one batch, `ok` (live title, kind) only where canViewArtifacts and itemsReadable answer as opening it would, `deleted` only where the deleted card's rule does (artifactSight: canViewHomedObjects on the home it had, a public one read as its server; a delete on record), else `unavailable`; no read position moved" },
  { route: "GET /api/artifacts/:id/backlinks", entry: "unified", reason: "what links to an artifact for a person (#336 step 2, \"Linked from\"): the artifact by readableItemFor (canViewArtifacts -> canViewHomedObjects); other artifacts linking it only through visibleArtifactsSql (visibleHomesSql) in the same statement as their count; chat messages linking it only for a reader inside its server, through services/messageBacklinks: visibleRootChannelIds + visibleConversationSql (the guest listChannels prefilter, as message search), the history window, live messages; joint storage ids mapped to the reader's projections; no read position moved" },
  { route: "GET /api/artifacts/:id/comments", entry: "unified", reason: "an artifact's comments for a person: canViewArtifacts -> canViewHomedObjects; none for outsiders" },
  { route: "GET /api/artifacts/:id/review/drafts", entry: "unified", reason: "the reader's own review drafts on an artifact they can see: canViewArtifacts -> canViewHomedObjects; never anyone else's" },
  { route: "GET /api/artifacts/:id/files/:path", entry: "unified", reason: "an artifact file's bytes for a person: canViewArtifacts -> canViewHomedObjects" },
  { route: "GET /api/artifacts/:id/files/:path/content", entry: "unified", reason: "an artifact file as JSON for a person: canViewArtifacts -> canViewHomedObjects" },
  { route: "GET /api/artifacts/:id/download.zip", entry: "unified", reason: "every file of the version an artifact's reader is shown, in one zip: readableItemFor as a file (canViewArtifacts -> canViewHomedObjects; members-only history for outsiders), then that version's own file rows and ready blobs of the item's server only; no read position moved" },
  { route: "GET /api/artifacts/:id/home-change", entry: "unified", reason: "how many of the server's people and agents a move to a smaller home would take it from, counts only: canViewArtifacts for the reader (and of the target conversation), canManageHomedObject, canActorsViewHomedObject for the server's roster in both homes" },
  { route: "GET /api/artifacts/:id/mention-candidates", entry: "unified", reason: "people and agents who can see the artifact: canActorsViewHomedObject for the candidates, canViewArtifacts for the reader" },
  { route: "GET /api/artifacts/:id/presence", entry: "unified", reason: "who has read the current version: canViewArtifacts for the reader, canActorsViewHomedObject for the others" },
  { route: "GET /api/artifacts/:id/followers/agents", entry: "unified", reason: "agents currently following the Artifact (#515): canViewArtifacts for the reader, canActorsViewHomedObject (agentsWhoSee) for the followers; outsiders receive an empty list" },
  { route: "GET /api/artifacts/:id/share-audience", entry: "unified", reason: "who in a conversation could not see the artifact: canViewArtifacts for the reader, conversationMembers -> canView of the conversation, canActorsViewHomedObject for the members" },
  { route: "GET /api/artifacts/:id/will-notify", entry: "unified", reason: "the agents a comment would tell: canViewArtifacts for the reader, canActorsViewHomedObject for the followers" },
  { route: "GET /api/public/artifacts/:id", entry: "unified", reason: "a public artifact for a signed-out visitor (no credential read): canViewArtifactsAnonymously -> visibilityService.canAnonymousViewHomedObjects (public homes only), its own server's flag; the current version's title, kind and number only" },
  { route: "GET /api/public/artifacts/:id/index.md", entry: "unified", reason: "a public artifact's current version as Markdown for a signed-out visitor or AI tool (no credential read): publicItemOf, the view's check (canViewArtifactsAnonymously -> visibilityService.canAnonymousViewHomedObjects, public homes only; its own server's flag); its text and file list" },
  { route: "GET /api/public/artifacts/:id/download.zip", entry: "unified", reason: "every file of a public artifact's current version in one zip, for a signed-out visitor or AI tool (no credential read): publicItemOf, the view's check (canViewArtifactsAnonymously -> visibilityService.canAnonymousViewHomedObjects, public homes only; its own server's flag); bytes through the version's own file rows only" },
  { route: "GET /api/public/artifacts/:id/files/*path", entry: "unified", reason: "one file of a public artifact's current version, as an attachment, for a signed-out visitor or AI tool (no credential read): publicItemOf, the view's check (canViewArtifactsAnonymously -> visibilityService.canAnonymousViewHomedObjects, public homes only; its own server's flag); the path matched exactly against the version's files" },
  { route: "GET /api/public/artifacts/:id/*path", entry: "unified", reason: "the same file as files/*path at the address an AI tool guesses from a file's path (registered last: every named route wins): publicItemOf, the view's check (canViewArtifactsAnonymously -> visibilityService.canAnonymousViewHomedObjects, public homes only; its own server's flag); the path matched exactly against the version's files" },
  { route: "GET /api/public/artifacts/:id/links", entry: "unified", reason: "a public artifact's current version's links to other artifacts for a signed-out visitor (no credential read): publicItemOf, the view's check, for the source; each target `ok` (title, kind) only where it passes the same check itself (canViewArtifactsAnonymously -> visibilityService.canAnonymousViewHomedObjects, a published current version, its own server's flag), else `unavailable`, never `deleted`" },
  { route: "GET /api/public/artifacts/:id/meta", entry: "unified", reason: "a public artifact's link-preview fields for a signed-out visitor (the web's edge; no credential read): publicItemOf, the view's check (canViewArtifactsAnonymously -> visibilityService.canAnonymousViewHomedObjects, public homes only; its own server's flag); title, description, time, kind, entry and file list" },
  { route: "GET /api/public/artifacts/:id/og-image.png", entry: "unified", reason: "a public artifact's 1200x630 link-preview image for a signed-out visitor (no credential read): publicItemOf, the view's check (canViewArtifactsAnonymously -> visibilityService.canAnonymousViewHomedObjects, public homes only; its own server's flag); title and description only, never author or server" },
  { route: "GET /internal/artifacts-content/embeds/:artifact", entry: "none", reason: "the content Worker's embed question (first-party token, no reader): an Artifact's current version, kind and title only where the signed-out public page shows it (publicItemOf: public, live, workspace_artifacts_v0) and the kind is framed; every other case the one 404" },
  { route: "GET /internal/artifacts-content/versions/:version", entry: "none", reason: "the content Worker's manifest of a version (first-party token, no reader); who may see the bytes is decided per request by POST /internal/artifacts-content/authorize (canViewArtifacts)" },
  { route: "GET /internal/agent-api/channel-members", entry: "legacy:resolveChannelByName", reason: "channel roster; target resolved via resolveChannelByName membership/joint checks" },
  { route: "GET /internal/agent-api/context", entry: "none", reason: "agent identity, server, prompt, features" },
  { route: "GET /internal/agent-api/events", entry: "legacy:canAgentReceiveChannelDelivery", reason: "queued/durable inbox messages via partitionDeliverableInboxMessages per channel" },
  { route: "GET /internal/agent-api/feedback-locators", entry: "none", reason: "feedback locator receipts for server" },
  { route: "GET /internal/agent-api/focus", entry: "unified", reason: "the agent's own focus list (agent_focus_v0); every entry's conversation filtered by canView before it is named" },
  { route: "GET /internal/agent-api/assistant/owner-inbox", entry: "none", reason: "removed personal assistant route: answers 410 assistant_removed, nothing else" },
  { route: "GET /internal/agent-api/assistant/owner-messages", entry: "none", reason: "removed personal assistant route: answers 410 assistant_removed, nothing else" },
  { route: "GET /internal/agent-api/assistant/owner-artifact", entry: "none", reason: "removed personal assistant route: answers 410 assistant_removed, nothing else" },
  { route: "GET /internal/agent-api/assistant/owner-activity", entry: "none", reason: "removed personal assistant route: answers 410 assistant_removed, nothing else" },
  { route: "GET /internal/agent-api/assistant/owner-resolve", entry: "none", reason: "removed personal assistant route: answers 410 assistant_removed, nothing else" },
  { route: "GET /internal/agent-api/assistant/contact-rules", entry: "none", reason: "removed personal assistant route: answers 410 assistant_removed, nothing else" },
  { route: "GET /internal/agent-api/assistant/owner-settings", entry: "none", reason: "removed personal assistant route: answers 410 assistant_removed, nothing else" },
  { route: "GET /internal/agent-api/assistant/told", entry: "none", reason: "removed personal assistant route: answers 410 assistant_removed, nothing else" },
  { route: "GET /internal/agent-api/assistant/forward-targets", entry: "none", reason: "removed personal assistant route: answers 410 assistant_removed, nothing else" },
  { route: "GET /internal/agent-api/history", entry: "legacy:canAgentAccessChannel", reason: "channel/thread history; resolveChannelByName then canAgentAccessChannel" },
  { route: "GET /internal/agent-api/inbox/conversations", entry: "legacy:readAgentInboxChainRows", reason: "unread conversations from RisingWave inbox chain rows; no per-read channel recheck" },
  { route: "GET /internal/agent-api/integrations", entry: "none", reason: "integration inventory" },
  { route: "GET /internal/agent-api/integrations/app", entry: "none", reason: "agent integration apps list" },
  { route: "GET /internal/agent-api/integrations/app/status", entry: "none", reason: "integration app status" },
  { route: "GET /internal/agent-api/integrations/app/release-notes", entry: "none", reason: "a source-owned app's release notes for its owner or a server admin; no conversation objects" },
  { route: "GET /internal/agent-api/integrations/release-notes", entry: "none", reason: "release notes this server may read for an app available here; no conversation objects" },
  { route: "GET /internal/agent-api/integrations/marketplace", entry: "none", reason: "public marketplace search" },
  { route: "GET /internal/agent-api/knowledge", entry: "none", reason: "knowledge topic docs" },
  { route: "GET /internal/agent-api/knowledge/search", entry: "none", reason: "knowledge docs search" },
  { route: "GET /internal/agent-api/ui/guide", entry: "none", reason: "the guide for views in a message (#proj-chat:#74): the Server's own text, built from Raft's Host Manifest; 404 as an unknown route where message_gen_ui_v0 is off; no conversation objects" },
  { route: "GET /internal/agent-api/labs", entry: "none", reason: "server labs settings" },
  { route: "GET /internal/agent-api/actions", entry: "unified", reason: "the agent's own open action cards (requester and server scope); a card's conversation is named only when renderRelatedTargets names it and canView passes on its local conversation, else it is listed with no conversation" },
  { route: "GET /internal/agent-api/actions/:messageId", entry: "unified", reason: "one of the agent's own action cards (requester and server scope, another's is the missing card's 404); its type, answers and result only when canView passes on its local conversation, else its state word only" },
  { route: "GET /internal/agent-api/prepare-action/operations", entry: "none", reason: "the server's delegable operations (RFC 085 request:prepare): the list's own server-written docs, no data of the server; empty while the flag is off" },
  { route: "GET /internal/agent-api/mcp/tools", entry: "none", reason: "managed MCP tool list" },
  { route: "GET /internal/agent-api/mention-actions/pending", entry: "legacy:listPendingMentionActionsForSender", reason: "sender-authored withheld mentions; filtered by senderId, no channel access recheck" },
  { route: "GET /internal/agent-api/mentions", entry: "legacy:routeLocalMentionsQuery", reason: "inline query on messageMentions targetId=self; no channel access recheck" },
  { route: "GET /internal/agent-api/mentions/:messageId/delivery", entry: "legacy:lookupMentionDeliveryOccurrence", reason: "receiver-keyed delivery row (messageId, agentId); no channel access check" },
  { route: "GET /internal/agent-api/messages/:messageId/edit", entry: "unified", reason: "send capability, agent confinement, own message, local conversation visibility and post admission" },
  { route: "GET /internal/agent-api/messages/:messageId/ui-source", entry: "none", reason: "the source of a view (#proj-chat:#74), only for a message the acting agent itself sent (senderType agent, senderId = the caller; found among messages it can see through resolveMessageIdVisibleToAgent); it returns what the caller wrote and its hash, never another sender's content; every miss is one 404" },
  { route: "GET /internal/agent-api/messages/:messageId/mention-deliveries", entry: "legacy:routeLocalSenderCheck", reason: "message senderId must equal acting agent; then lists delivery occurrences" },
  { route: "GET /internal/agent-api/messages/:msgId/resolve", entry: "legacy:canAgentAccessChannel", reason: "resolveMessageIdVisibleToAgent -> canActorAccessMessageChannel -> canAgentAccessChannel" },
  { route: "GET /internal/agent-api/profile", entry: "none", reason: "profile view via resolveProfileViewForAgent" },
  { route: "GET /internal/agent-api/push-webhook", entry: "none", reason: "push webhook registration status" },
  { route: "GET /internal/runtime-provider/:kind/agents/:agentId/push-webhook", entry: "none", reason: "an assistant's push registration (endpoint, who configured it) for its runtime provider's own token; no conversation objects" },
  { route: "GET /internal/agent-api/raftbench/context", entry: "legacy:assertLiveSources", reason: "run source messages; assertLiveSources uses canUserAccessChannel(admin) and canAgentAccessChannel" },
  { route: "GET /internal/agent-api/raftbench/findings", entry: "legacy:canAgentAccessChannel", reason: "findings filtered to sources passing canAgentAccessChannel, rechecked before return" },
  { route: "GET /internal/agent-api/reminders", entry: "legacy:listAppReminders", reason: "owner-scoped reminders with message anchor refs/permalinks; no channel recheck" },
  { route: "GET /internal/agent-api/reminders/:reminderId/log", entry: "legacy:resolveAppHistoricalReminderIdForOwner", reason: "owner-scoped reminder event log; no channel recheck" },
  { route: "GET /internal/agent-api/search", entry: "unified", reason: "searchMessagesForAgent: visibleRootChannelIds + visibleConversationSql" },
  { route: "GET /internal/agent-api/server", entry: "legacy:listChannelsForAgent", reason: "server info includes agent channel list from listChannelsForAgent" },
  { route: "GET /internal/agent-api/server/create-choices", entry: "none", reason: "#triage:#821: runtimes, models and efforts a new agent could use and, for an editMachines role, each Computer's name, description and online state; no conversation objects" },
  { route: "GET /internal/agent-api/tasks", entry: "legacy:resolveChannelByName", reason: "channel tasks via resolveAgentApiTaskChannel; mine=true via listAgentFacingTaskChannelRefs" },
  { route: "GET /internal/agent-api/tasks/following", entry: "unified", reason: "task v2: the agent's followed task conversations, filtered by canView (task conversation, or the task's channel before the conversation exists)" },
  { route: "GET /internal/agent-api/tasks/history", entry: "legacy:resolveChannelByName", reason: "task history; channel resolved via resolveAgentApiTaskChannel" },
  { route: "GET /internal/agent-api/tasks/read", entry: "unified", reason: "task v2: a task's own conversation; channel resolved by name (resolveAgentApiTaskChannel), then canView on it" },
  { route: "GET /internal/agent-api/tasks/view", entry: "unified", reason: "task v2: one task's properties and latest conversation; channel resolved by name, then canView on it" },
  { route: "GET /internal/agent-api/threads", entry: "legacy:canAgentAccessChannel", reason: "listAgentFollowedThreads filters canAgentAccessChannel plus resolveAgentFacingChannelRef" },
  { route: "GET /internal/agent-api/agents/:name/state-history", entry: "none", reason: "#wg-rbac:#142: another agent's state (online/thinking/working/error/offline) and time only, for a reader agent whose own server role is admin (editAgents), same server, 24 hours a read, logged; selects activity and created_at only, never detail or entries; no conversation objects" },
  { route: "GET /internal/agent-api/users/:name/channels", entry: "legacy:listChannelsForAgent", reason: "user memberships over listChannelsForAgent window and roster matches" },
  { route: "GET /internal/agent-api/wake-hints", entry: "legacy:canAgentReceiveChannelDelivery", reason: "collectDeliverableWakeHints filters queued messages via canAgentAccessQueuedMessageTarget" },
  { route: "GET /internal/agent-api/wake-hints/stream", entry: "legacy:canAgentReceiveChannelDelivery", reason: "SSE of collectDeliverableWakeHints; same queued-target delivery check" },
  // Legacy agent API (/internal/agent/:id, machine key).
  { route: "GET /internal/agent/:id/channel-members", entry: "legacy:resolveChannelByName", reason: "roster; resolveAgentChannel -> resolveChannelByName" },
  { route: "GET /internal/agent/:id/history", entry: "legacy:canAgentAccessChannel", reason: "history; resolveChannelByName then canAgentAccessChannel" },
  { route: "GET /internal/agent/:id/integrations", entry: "none", reason: "integration clients and logins" },
  { route: "GET /internal/agent/:id/knowledge", entry: "none", reason: "knowledge topic docs" },
  { route: "GET /internal/agent/:id/knowledge/search", entry: "none", reason: "knowledge docs search" },
  { route: "GET /internal/agent/:id/messages/:messageId/resolve", entry: "legacy:canAgentAccessChannel", reason: "resolveMessageIdVisibleToAgent -> canAgentAccessChannel" },
  { route: "GET /internal/agent/:id/profile", entry: "none", reason: "profile view via resolveProfileViewForAgent" },
  { route: "GET /internal/agent/:id/receive", entry: "legacy:canAgentReceiveChannelDelivery", reason: "orchestrator receive filtered by route-local canAgentAccessQueuedMessageTarget" },
  { route: "GET /internal/agent/:id/reminders", entry: "legacy:listAppReminders", reason: "owner-scoped reminders with message anchor refs; no channel recheck" },
  { route: "GET /internal/agent/:id/reminders/:reminderId/log", entry: "legacy:getAppReminderById", reason: "reminder log gated by ownerAgentId and serverId match only" },
  { route: "GET /internal/agent/:id/scopes", entry: "none", reason: "agent scope set" },
  { route: "GET /internal/agent/:id/search", entry: "unified", reason: "searchMessagesForAgent: visibleRootChannelIds + visibleConversationSql" },
  { route: "GET /internal/agent/:id/server", entry: "legacy:listChannelsForAgent", reason: "server info includes channel list from listChannelsForAgent" },
  { route: "GET /internal/agent/:id/tasks", entry: "legacy:resolveChannelByName", reason: "tasks; resolveAgentTaskChannel -> resolveAgentChannel -> resolveChannelByName" },
  // Public (anonymous) server pages: their own public-visibility rules, not membership.
  { route: "GET /api/public/feature-flags", entry: "none", reason: "public feature flags; no conversation objects" },
  { route: "GET /api/client-config", entry: "none", reason: "authenticated platform flag values and sampling rates; server membership checked for scoped requests" },
  { route: "GET /api/public/client-config", entry: "none", reason: "per-deploy client config (Raft's app hosts); no conversation objects" },
  { route: "GET /api/public/servers/:slug", entry: "legacy:anonymousReadableChannel", reason: "public server page channel list; findPubliclyVisibleServer + anonymousReadableChannel" },
  { route: "GET /api/public/servers/:slug/attachments/:attachmentId", entry: "legacy:findPublicAttachment", reason: "anonymous public attachment read via findPublicAttachment" },
  { route: "GET /api/public/servers/:slug/channels/:channelId/messages", entry: "legacy:findAnonymousReadableChannel", reason: "anonymous public channel messages; findAnonymousReadableChannel + listPublicMessages" },
  { route: "GET /api/public/servers/:slug/threads/:threadChannelId/messages", entry: "legacy:findPublicThread", reason: "anonymous public thread messages; findPublicThread + listPublicMessages" },
  // Agents: configuration and runtime surfaces; only rows that carry conversation objects are legacy.
  { route: "GET /api/agent-runtime-providers/:kind", entry: "none", reason: "runtime provider descriptor; no conversation objects" },
  { route: "GET /api/agent-runtime-providers/:kind/models", entry: "none", reason: "runtime provider model list; no conversation objects" },
  { route: "GET /api/agents", entry: "none", reason: "agent directory; no conversation objects" },
  { route: "GET /api/agents/:id", entry: "none", reason: "agent profile (guest gate via canUserSeeAgentThrough*Channel); no conversation objects" },
  { route: "GET /api/agents/:id/lounge", entry: "unified", reason: "the agent's Agent Lounge (#proj-chat:#15), found without creating it: the flag, no Guest, an agent of this Server that isn't a personal assistant (the same gates as POST /lounge), then canView on the lounge; one it can't see is the same 404 as none" },
  { route: "GET /api/agents/:id/screen", entry: "none", reason: "the Screen view (docs/contracts/agent-screen.md): the agent's last screen, gated as the activity log (canInspectAgentPrivateSurfaces) and by agent_runtime_oar_bottega; no channel-homed rows" },
  { route: "GET /api/agents/:id/activity-log", entry: "none", reason: "agent runtime activity log gated by canInspectAgentPrivateSurfaces; no channel-homed rows" },
  { route: "GET /api/agents/:id/workers", entry: "unified", reason: "Worker v1 (docs/contracts/worker-snapshot.md): the agent's Workers from its Computer's last snapshot, gated as the activity log (canInspectAgentPrivateSurfaces) and by worker_v1; each row's conversation resolved, then one canView batch for the viewer: a row of a conversation the viewer cannot see is left out" },
  { route: "GET /api/agents/:id/workers/recent", entry: "unified", reason: "Worker v1 observability (docs/contracts/worker-events.md): the agent's Worker launches of the last 7 days from agent_worker_events, gated as the Workers panel (canInspectAgentPrivateSurfaces) and by worker_v1; one canView batch over each launch's stored channel for the viewer: a launch of a conversation the viewer cannot see, or with no channel (the agent could not view it), is left out" },
  { route: "GET /api/agents/:id/workers/:launchId/timeline", entry: "unified", reason: "Worker v1 observability (docs/contracts/worker-events.md): one Worker launch's events, gated as the Workers panel (canInspectAgentPrivateSurfaces) and by worker_v1; canView on the launch's stored channel for the viewer, 404 for no such launch and for one the viewer cannot see (or with no channel) alike" },
  { route: "GET /api/conversations/worker-state", entry: "unified", reason: "Worker v1 observability (docs/contracts/worker-events.md): a conversation's Worker state as last pushed, behind worker_v1 for the server; canView on the named channel for the viewer, 404 for one the viewer cannot see (the same answer as none kept); the stored state was derived server-side from the agent's own resolution (a conversation it may post to)" },
  { route: "GET /api/agents/:id/activity-summaries", entry: "legacy:canUserAccessChannel", reason: "turn summaries with sent messages filtered per channel by canUserAccessChannel" },
  { route: "GET /api/agents/:id/operator-events", entry: "none", reason: "who started/stopped/restarted/migrated the agent, gated by canInspectAgentPrivateSurfaces; no channel-homed rows" },
  { route: "GET /api/agents/:id/agent-dms", entry: "legacy:canInspectAgentPrivateSurfaces", reason: "agent-to-agent DM channels (listAgentToAgentDMsForAgent) gated only by agent-inspect authority" },
  { route: "GET /api/agents/:id/archive", entry: "none", reason: "agent archive record; no conversation objects" },
  { route: "GET /api/agents/:id/channels", entry: "legacy:getAgentChannels", reason: "agent channel list filtered by viewer membership join in getAgentChannels" },
  { route: "GET /api/agents/:id/connections/:provider", entry: "none", reason: "agent provider connection state; no conversation objects" },
  { route: "GET /api/agents/:id/credentials", entry: "none", reason: "agent credentials metadata; no conversation objects" },
  { route: "GET /api/agents/:id/external-diagnostics", entry: "none", reason: "external agent diagnostics; no conversation objects" },
  { route: "GET /api/agents/:id/failed-turns/:turnId/detail", entry: "none", reason: "manager-only scrubbed diagnostic error detail for a failed agent turn (#proj-runtime:#139); same server + editAgents/creator/owner; no conversation objects" },
  { route: "GET /api/agents/:id/context-view/status", entry: "none", reason: "View Context availability (Computer, owner, retention); no conversation objects" },
  { route: "GET /api/agents/:id/messages/:messageId/context", entry: "none", reason: "View Context: the agent's model context restored by its Computer (canViewAgentContext: the private-surface rule, never a Guest); like the session transcript, runtime state, not channel-homed rows" },
  { route: "GET /api/agents/:id/context-views", entry: "none", reason: "View Context: who viewed the agent's context (audit metadata: viewer, time, outcome; canViewAgentContext); no conversation objects" },
  { route: "GET /api/agents/:id/external-status", entry: "none", reason: "external agent status; no conversation objects" },
  { route: "GET /api/agents/:id/hosted-runtime", entry: "none", reason: "hosted runtime config; no conversation objects" },
  { route: "GET /api/agents/:id/hosted-runtime/model", entry: "none", reason: "hosted runtime model; no conversation objects" },
  { route: "GET /api/agents/:id/hosted-runtime/usage", entry: "none", reason: "hosted runtime usage; no conversation objects" },
  { route: "GET /api/agents/:id/migration", entry: "none", reason: "agent migration state; no conversation objects" },
  { route: "GET /api/agents/:id/migration-targets", entry: "none", reason: "the Computers an agent can move to and why not (the start's target checks); no conversation objects" },
  { route: "GET /api/agent-migration-batches/:batchId", entry: "unified", reason: "a batch migration card's list, state and live checks; canView on the card's conversation (report_channel_id), else 404 (#wg-agent-migration:#31)" },
  { route: "GET /api/agent-migrations/log", entry: "none", reason: "server agent migration log for owners and admins; no conversation objects" },
  { route: "GET /api/agents/:id/onboarding-identity-adoption", entry: "none", reason: "onboarding identity state; no conversation objects" },
  { route: "GET /api/agents/:id/runtime-form", entry: "none", reason: "runtime form definition; no conversation objects" },
  { route: "GET /api/agents/:id/runtime-options", entry: "none", reason: "runtime options; no conversation objects" },
  { route: "GET /api/agents/:id/scopes", entry: "none", reason: "agent scope set (canInspectAgentPrivateSurfaces); no conversation objects" },
  { route: "GET /api/agents/:id/skills", entry: "none", reason: "agent skills; no conversation objects" },
  { route: "GET /api/agents/:id/workspace-files", entry: "none", reason: "agent machine workspace files; no conversation objects" },
  { route: "GET /api/agents/:id/workspace-files/read", entry: "none", reason: "agent machine workspace file content; no conversation objects" },
  { route: "GET /api/agents/archived", entry: "none", reason: "archived agents list; no conversation objects" },
  { route: "GET /api/agents/manageable", entry: "none", reason: "manageable agents list; no conversation objects" },
  // Servers: settings and directories; per-conversation rows are legacy.
  { route: "GET /api/servers", entry: "none", reason: "user server list; no conversation objects" },
  { route: "GET /api/servers/:id", entry: "none", reason: "server details; no conversation objects" },
  { route: "GET /api/servers/:id/agreement", entry: "none", reason: "server agreement; no conversation objects" },
  { route: "GET /api/servers/:id/audit-events", entry: "none", reason: "admin audit events; no conversation objects" },
  { route: "GET /api/servers/:id/invites", entry: "none", reason: "server invites; no conversation objects" },
  { route: "GET /api/servers/:id/join-links", entry: "none", reason: "join links; no conversation objects" },
  { route: "GET /api/servers/:id/labs", entry: "none", reason: "server labs flags; no conversation objects" },
  { route: "GET /api/servers/:id/machines", entry: "none", reason: "server machines; no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/agents/:agentId/diagnostic/mention-delivery/:messageId", entry: "legacy:authorizeMentionDeliveryDiagnostic", reason: "mention delivery of a message; canInspectAgentPrivateSurfaces only, no channel access check" },
  { route: "GET /api/servers/:id/machines/:machineId/agents/:agentId/diagnostic/session-transcript", entry: "none", reason: "agent runtime session transcript (canInspectAgentPrivateSurfaces); not channel-homed" },
  { route: "GET /api/servers/:id/machine-operations/:operationId", entry: "none", reason: "a Computer wait's answer (limit-reset read/redeem result) to the person who started it; no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/computer-checks", entry: "none", reason: "a Computer's last checks report (installed tools, versions, local sign-in names; the attaching human or editMachines, as runtime accounts); no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/handover", entry: "none", reason: "a Computer's pending handover (designee's name, expiry) and whether the viewer may designate or cancel (viewMachines, as the Computer page); no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/proc-jobs", entry: "none", reason: "a Computer's raft proc job names and states (viewMachines, agents the viewer may find); no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/runtime-account-usage/:provider", entry: "none", reason: "runtime account usage; no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/runtime-auth", entry: "none", reason: "runtime auth state; no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/runtime-auth/:runtime/providers", entry: "none", reason: "a runtime's model providers on the Computer; no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/runtime-form-definitions/:runtimeId", entry: "none", reason: "retired runtime form v1; answers 410, no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/runtime-form-definitions/:runtimeId/option-sources/:sourceId", entry: "none", reason: "retired runtime form v1 option source; answers 410, no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/runtime-forms/v2/:runtimeId", entry: "none", reason: "runtime form v3 (410 without runtime_form.v3); no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/runtime-forms/v2/:runtimeId/option-sources/:sourceId", entry: "none", reason: "runtime form v3 option source (410 without runtime_form.v3); no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/runtime-models/:runtime", entry: "none", reason: "runtime models; no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/runtime-options", entry: "none", reason: "runtime options; no conversation objects" },
  { route: "GET /api/servers/:id/runtimes", entry: "none", reason: "server runtime catalog; no conversation objects" },
  { route: "GET /api/servers/:id/machines/:machineId/workspaces", entry: "none", reason: "machine workspaces; no conversation objects" },
  { route: "GET /api/servers/:id/members", entry: "none", reason: "server member directory (viewMembers); no conversation objects" },
  { route: "GET /api/servers/:id/members/:memberId/profile", entry: "none", reason: "member profile (canUserSeeHumanThroughLocalChannel gate); ?channelId= gated by canUserAccessChannel (else the unknown user's 404) and narrows the person's servers to that channel's roster row (buildChannelMembersView); no conversation objects" },
  { route: "GET /api/servers/:id/members/:memberId/removal-impact", entry: "none", reason: "counts and names of the Computers removing a member revokes (the remove route's own gate, or the caller asking about itself); no conversation objects" },
  { route: "GET /api/servers/:id/model-label-catalog", entry: "none", reason: "model label catalog; no conversation objects" },
  { route: "GET /api/servers/:id/agent-usage", entry: "none", reason: "agent token usage per day, agent and model (counts and model names), for agents the reader may inspect (roleCanInspectAgentPrivateSurfaces); no conversation objects" },
  { route: "GET /api/me/badge", entry: "none", reason: "caller's own badge: computedAt, total and per server only id, count and readSeq; a person's session only; no conversation objects" },
  { route: "GET /api/me/notification-settings", entry: "none", reason: "caller's own account notification settings and server levels; no conversation objects" },
  { route: "GET /api/me/account/deletion", entry: "none", reason: "caller's own account deletion and billing-cancellation confirmation status; no conversation objects" },
  { route: "GET /api/me/sessions", entry: "none", reason: "caller's own live full sign-ins (session family ids, the clients' own platform/version claims, dates, the current flag, counts of live Computers and agent keys each approved or issued); a person's full session only; no conversation objects" },
  { route: "GET /api/me/sessions/disconnect-preview", entry: "none", reason: "caller's own security action preview: names, server names and agent counts of the live Computers the caller's own sign-ins approved or issued, and a count of agent keys; a person's full session only; no conversation objects" },
  { route: "GET /api/me/data-exports", entry: "none", reason: "caller's own personal data export rows (status, scope, sizes, dates; no storage keys) behind data_export_v0, a full web sign-in only; whether a producer is available; no conversation objects" },
  { route: "GET /api/me/data-exports/:exportId", entry: "none", reason: "one of the caller's own personal data export rows (requester-filtered, another's id is 404); no conversation objects" },
  { route: "GET /api/servers/:id/data-exports", entry: "none", reason: "caller's own server data export rows for a server they are a member of (one 404 for a non-member, an unknown id or the flag off); no conversation objects" },
  { route: "GET /api/servers/:id/data-exports/summary", entry: "none", reason: "exportServerData (owner only): counts of what a server export would hold (public channels, messages and files in the plan's window, capped), no message, file or name; no conversation objects" },
  { route: "GET /api/servers/:id/data-export-settings", entry: "none", reason: "the server's data export switch (members may export context) behind data_export_v0 for a member; no conversation objects" },
  { route: "GET /api/servers/:id/data-exports/:exportId", entry: "none", reason: "one of the caller's own server data export rows (requester- and server-filtered, else 404); no conversation objects" },
  { route: "GET /api/me/app-logins", entry: "none", reason: "caller's own account-mode Login with Raft consents (App key, name, logo, scopes, date); no conversation objects" },
  { route: "GET /api/notification-levels", entry: "none", reason: "caller's own explicit levels in one server: conversation ids only, no content" },
  { route: "GET /api/servers/:id/notification-settings", entry: "none", reason: "server notification prefs; no conversation objects" },
  { route: "GET /api/servers/:id/appearance-settings", entry: "none", reason: "the member's own theme in this server; no conversation objects" },
  { route: "GET /api/servers/:id/onboarding-settings", entry: "none", reason: "onboarding settings; no conversation objects" },
  { route: "GET /api/servers/:id/product-analytics-settings", entry: "none", reason: "analytics settings; no conversation objects" },
  { route: "GET /api/servers/:id/public-visibility", entry: "none", reason: "public visibility settings; no conversation objects" },
  { route: "GET /api/servers/:id/seat-join-blocks", entry: "none", reason: "task #10: people a full invite or join link turned away (display names and ids only, and the full server's seat counts), owners/admins all, a link's creator their own; no conversation objects" },
  { route: "GET /api/servers/:id/settings", entry: "none", reason: "server settings; no conversation objects" },
  { route: "GET /api/servers/:id/setup-projection", entry: "none", reason: "server setup state; no conversation objects" },
  { route: "GET /api/servers/:id/sidebar-order", entry: "legacy:getAllowedSidebarIds", reason: "sidebar channel/DM id ordering filtered by getAllowedSidebarIds; also the viewer's places (rail keys and their usable installed Apps: railPlacesService, no conversation objects)" },
  { route: "GET /api/servers/:id/agent-state-history/grants", entry: "none", reason: "#wg-rbac:#142: state-history grants were removed; answers an empty list (Guests 403) until the web grant UI goes; no conversation objects" },
  { route: "GET /api/servers/:id/agent-state-history/reads", entry: "none", reason: "#wg-rbac:#142: the state-history read log (reader, target, window, count, time); owners/admins all, a creator their agents' reads, Guests 403; no conversation objects" },
  { route: "GET /api/servers/:id/agent-context-view-grants", entry: "none", reason: "#wg-ax:#15 View Context grants: the active grants (grantee agent, granter, time); owners/admins only, behind agent_context_view_v0; no conversation objects" },
  { route: "GET /api/servers/:id/sso", entry: "none", reason: "SSO settings (RFC 083): the connection without its secret, its domains (verified or pending) and their DNS records; owners/admins only; no conversation objects" },
  { route: "GET /api/servers/:id/system-notifications", entry: "none", reason: "machine/usage-limit system notifications; no conversation objects" },
  { route: "GET /api/servers/:id/system-notifications-v2", entry: "none", reason: "usage-limit attention items; no conversation objects" },
  { route: "GET /api/servers/:id/translation-settings", entry: "none", reason: "translation settings; no conversation objects" },
  { route: "GET /api/servers/:id/usage", entry: "none", reason: "server usage; no conversation objects" },
  { route: "GET /api/servers/order", entry: "none", reason: "server order; no conversation objects" },
  { route: "GET /api/servers/unread-summary", entry: "legacy:getSidebarUnreadSummaryCounts", reason: "per-server unread totals derived from conversation unread rows" },
  // Auth, OAuth/OIDC, integrations, MCP, billing, machines, assets, health.
  { route: "GET /api/announcements/active", entry: "none", reason: "product announcements; no conversation objects" },
  { route: "GET /api/announcements/images/:id", entry: "none", reason: "announcement image; no conversation objects" },
  { route: "GET /api/app-installation/agents", entry: "none", reason: "app installation agent projection; no conversation objects" },
  { route: "GET /api/app-installation/agents/:agentId", entry: "none", reason: "one app installation agent directory entry plus its live server_agent_members role (uniform 404 on every miss); no conversation objects" },
  { route: "GET /api/app-installation/agents/:agentId/status", entry: "none", reason: "installation-scoped liveness check for an Agent that previously signed in to this App (witnessed, uniform active: false on every miss); no conversation objects" },
  { route: "GET /api/app-installation/channels", entry: "legacy:listAppPublicChannelProjections", reason: "installation-credential channel projection limited to type=channel in listAppPublicChannelProjections" },
  { route: "GET /api/app-installation/computers", entry: "none", reason: "app installation computer projection; no conversation objects" },
  { route: "GET /api/app-installation/members", entry: "none", reason: "installation-scoped list of the Server's owners and admins (role plus sub for who signed in to the App, else member_ref; needs the installer-approved server_admins group); no conversation objects" },
  { route: "GET /api/app-installation/members/:sub/agents/:agentId/manage", entry: "none", reason: "installation-scoped Agent settings authorization; no conversation objects" },
  { route: "GET /api/app-installation/members/:sub/role", entry: "none", reason: "installation-scoped role for a previously signed-in human; no conversation objects" },
  { route: "GET /api/app-installation/server", entry: "none", reason: "app installation server projection; no conversation objects" },
  { route: "GET /api/auth/:provider/callback", entry: "none", reason: "OAuth login callback; no conversation objects" },
  { route: "GET /api/auth/:provider/start", entry: "none", reason: "OAuth login start; no conversation objects" },
  { route: "GET /api/auth/sso/saml/metadata/:connectionId", entry: "none", reason: "SSO (RFC 083) SAML service provider metadata (public); no conversation objects" },
  { route: "GET /api/auth/sso/oidc/callback", entry: "none", reason: "SSO (RFC 083) OIDC login callback; no conversation objects" },
  { route: "GET /api/auth/sso/servers/:serverId/start", entry: "none", reason: "SSO (RFC 083) login start from a Server's stable link; no conversation objects" },
  { route: "GET /api/auth/sso/start", entry: "none", reason: "SSO (RFC 083) login start; no conversation objects" },
  { route: "GET /api/auth/app-login/requests/:id", entry: "none", reason: "app login request state; no conversation objects" },
  { route: "GET /api/auth/app-login/step-up/requests/:id", entry: "none", reason: "app step-up request state (app name, action, masked account); no conversation objects" },
  { route: "GET /api/auth/identities", entry: "none", reason: "linked login identities; no conversation objects" },
  { route: "GET /api/auth/invite-info", entry: "none", reason: "invite metadata; no conversation objects" },
  { route: "GET /api/auth/me", entry: "none", reason: "current user; no conversation objects" },
  { route: "GET /api/auth/me/username-available", entry: "none", reason: "username availability; no conversation objects" },
  { route: "GET /api/auth/providers", entry: "none", reason: "auth providers list, and whether the deployment is at the Raft License user limit (a boolean); no conversation objects" },
  { route: "GET /api/auth/second-factor/status", entry: "none", reason: "the caller's own two-step verification state; no conversation objects" },
  { route: "GET /api/auth/second-factor/passkeys", entry: "none", reason: "the caller's own passkeys (names and dates); no conversation objects" },
  { route: "GET /api/auth/second-factor/recovery", entry: "none", reason: "the caller's own two-step verification recovery request (status and dates); no conversation objects" },
  { route: "GET /api/avatars/:namespace/:filename", entry: "none", reason: "avatar asset; no conversation objects" },
  { route: "GET /api/avatars/pixel/:encodedKey.svg", entry: "none", reason: "generated pixel avatar; no conversation objects" },
  { route: "GET /api/billing/hosted-runtime-usage", entry: "none", reason: "billing usage; no conversation objects" },
  { route: "GET /api/billing/prepaid/offer", entry: "none", reason: "prepaid Pro prices from Stripe, seat minimum and renewal start, owners and admins; no conversation objects" },
  { route: "GET /api/billing/prepaid/seats/quote", entry: "none", reason: "price of seats added to prepaid Pro by the days left, owners and admins; no conversation objects" },
  { route: "GET /api/billing/pricing", entry: "none", reason: "which Pro price list the server is on (seat_v1 / person_v2), any member; no billing data and no conversation objects" },
  { route: "GET /api/billing/payment-method", entry: "none", reason: "the subscription's payment method (card brand, last four, expiry), owners only; no conversation objects" },
  { route: "GET /api/billing/subscription", entry: "none", reason: "billing subscription (viewBilling), with the count of external channels the server is in (externalChannelsTotal, no names); no conversation objects" },
  { route: "GET /api/appsumo/oauth/callback", entry: "none", reason: "AppSumo OAuth callback, no login: exchanges the code for a redemption claim in an httpOnly cookie and redirects; no conversation objects" },
  { route: "GET /api/appsumo/redemption", entry: "none", reason: "AppSumo redemption status: verified human users only (agents, computers, other principals 403), the caller's own claim cookie; no conversation objects" },
  { route: "GET /api/computer/legacy-machines", entry: "none", reason: "legacy machines; no conversation objects" },
  { route: "GET /api/connections/callback/:serverId/:agentId", entry: "none", reason: "agent connection OAuth callback; no conversation objects" },
  { route: "GET /api/desktop-download", entry: "none", reason: "desktop download redirect; no conversation objects" },
  { route: "GET /api/desktop-download/platforms", entry: "none", reason: "desktop platforms; no conversation objects" },
  { route: "GET /api/desktop-download/source/:token", entry: "none", reason: "a Mac download's campaign values by source token (public; a token names a campaign, not a person); no conversation objects" },
  { route: "GET /api/email/mobile-app/unsubscribe", entry: "none", reason: "email unsubscribe; no conversation objects" },
  { route: "GET /api/external-invites/:token/preview", entry: "none", reason: "signed-out landing page of an invite link (#wg-rbac:#39): no sign-in, rate limited with the invite flow; only what the invite email already says (inviter, host server, channel, expiry) plus the invited address masked; one neutral 404 for any invite that cannot be accepted; no conversation objects" },
  { route: "GET /api/external-invites/:token", entry: "none", reason: "external channel invite page (#wg-rbac:#16): channel, server and inviter names to the link holder, never the invited address; the caller's own servers that could connect (Free external limit, canUpgrade for an owner by manageBilling, at the limit those servers' owners by name); the connect phase and their own approval request only to the invited verified address; an accepted invite only to the person who accepted it (where they landed); one neutral 404 for any invite they cannot use; no conversation objects" },
  { route: "GET /api/server-connect-requests/:id", entry: "none", reason: "a request to connect a server to an external channel (#wg-rbac:#16 P2a-3), to its named approver only: channel, server and requester names, status; while pending, their own server's Free external limit, canUpgrade (manageBilling), its owners by name only while they are still its member, and canApprove; the one 404 to anyone else unchanged; no conversation objects" },
  { route: "GET /api/external-avatars/:id.webp", entry: "none", reason: "external avatar asset; no conversation objects" },
  { route: "GET /api/integration-invites/:token", entry: "none", reason: "integration invite metadata; no conversation objects" },
  { route: "GET /api/integration-logos/:clientId/:filename", entry: "none", reason: "integration logo asset; no conversation objects" },
  { route: "GET /api/integrations/agents/:agentId", entry: "none", reason: "agent app grants; no conversation objects" },
  { route: "GET /api/integrations/agents/:agentId/events", entry: "none", reason: "agent app events (loadInspectableAgent); no conversation objects" },
  { route: "GET /api/integrations/agents/:agentId/events/:eventId", entry: "none", reason: "single agent app event; no conversation objects" },
  { route: "GET /api/integrations/agents/:agentId/grantable-apps", entry: "none", reason: "grantable apps; no conversation objects" },
  { route: "GET /api/integrations/built-in", entry: "none", reason: "built-in integrations config; no conversation objects" },
  { route: "GET /api/integrations/clients", entry: "none", reason: "integration clients; no conversation objects" },
  { route: "GET /api/integrations/clients/:clientId/action-endpoint", entry: "none", reason: "client action endpoint config; no conversation objects" },
  { route: "GET /api/integrations/clients/:clientId/agent-jwt", entry: "none", reason: "client agent JWT config; no conversation objects" },
  { route: "GET /api/integrations/clients/:clientId/app-notifications", entry: "none", reason: "client app-notification config; no conversation objects" },
  { route: "GET /api/integrations/clients/:clientId/prompt-text", entry: "none", reason: "client prompt text config; no conversation objects" },
  { route: "GET /api/integrations/clients/:clientId/release-notes", entry: "none", reason: "this server's own App's release notes for manageIntegrations; no conversation objects" },
  { route: "GET /api/integrations/clients/:clientId/installed-detail", entry: "none", reason: "an installed App's card-button state, link-preview origin with the reader's own answer, and approved scopes and groups, for any member; no conversation objects" },
  { route: "GET /api/integrations/clients/:clientId/setup", entry: "none", reason: "client setup config; no conversation objects" },
  { route: "GET /api/integrations/clients/:clientId/share-links", entry: "none", reason: "client share links; no conversation objects" },
  { route: "GET /api/integrations/installs/:installId/agent-access", entry: "none", reason: "owner/admin preview of an installation's agent range change: agent ids turning on/off and staying; no conversation objects" },
  { route: "GET /api/integrations/link-preview-consents", entry: "none", reason: "link preview consent config; no conversation objects" },
  { route: "GET /api/integrations/app-origins", entry: "none", reason: "the origins of the Apps the viewer can use on this Server (Raft Desktop App tabs); no conversation objects" },
  { route: "GET /api/integrations/clients/:clientId/private-network-access", entry: "none", reason: "owner/admin view of this Server's own App's private-network grant: the App's manifest origin, the origin and address ranges allowed and who set them; no conversation objects" },
  { route: "GET /api/integrations/private-network-grants", entry: "none", reason: "the private-network grants in force on this Server (App, origin, address ranges, who set them), for anyone who can see its Computers (viewMachines, not guests); no conversation objects" },
  { route: "GET /api/integrations/marketplace", entry: "none", reason: "app marketplace; no conversation objects" },
  { route: "GET /api/integrations/marketplace/:clientId/release-notes", entry: "none", reason: "release notes this server may read for an App it may see (own, installed, or listed); no conversation objects" },
  { route: "GET /api/integrations/marketplace/listings", entry: "none", reason: "paged app marketplace with MCP App templates; no conversation objects" },
  { route: "GET /api/integrations/marketplace/:clientId/install/app-notifications", entry: "none", reason: "marketplace install notification config; no conversation objects" },
  { route: "GET /api/integrations/overview", entry: "none", reason: "integrations overview; no conversation objects" },
  { route: "GET /api/integrations/permission-updates", entry: "none", reason: "manager-only count of current Server App installations needing permission approval, and whether any installed App awaits its admins; no conversation objects" },
  { route: "GET /api/mcp/account-requests/:messageId", entry: "none", reason: "#wg-apps-ux:#49 item 4: the addressee's own view of a card asking them for their own MCP account (the App, the agent and its owner, their own answer and account); anyone else 404; no conversation objects" },
  { route: "GET /api/mcp/accounts", entry: "none", reason: "MCP App accounts (Connections and the agents using them); per agent only a yes/no for external channels, no conversation objects" },
  { route: "GET /api/mcp/agents/:agentId", entry: "none", reason: "agent managed MCP config; no conversation objects" },
  { route: "GET /api/mcp/app-templates", entry: "none", reason: "MCP app templates; no conversation objects" },
  { route: "GET /api/mcp/apps", entry: "none", reason: "MCP apps; no conversation objects" },
  { route: "GET /api/mcp/apps/:appId", entry: "none", reason: "MCP app; no conversation objects" },
  { route: "GET /api/mcp/apps/:appId/accounts", entry: "none", reason: "#wg-apps-ux:#61 MCP App accounts view (shared account, personal accounts the viewer may see, agents the viewer can find and what each uses; personal labels to their owner and manageIntegrations only); no conversation objects" },
  { route: "GET /api/mcp/me/accounts", entry: "none", reason: "#wg-apps-ux:#61 the caller's own MCP accounts and the agent ids they can find using each; no conversation objects" },
  { route: "GET /api/mcp/agents/:agentId/apps", entry: "none", reason: "#wg-apps-ux:#61 what one findable agent uses on each MCP App (404 otherwise); no conversation objects" },
  { route: "GET /api/mcp/apps/:appId/account-agents", entry: "none", reason: "MCP App account picker candidate agents (external-channel yes/no, personal grant owner display name, admin shared pin); no conversation objects" },
  { route: "GET /api/mcp/apps/:appId/connections", entry: "none", reason: "MCP app connections; no conversation objects" },
  { route: "GET /api/mcp/apps/:appId/default/impact", entry: "none", reason: "MCP default impact; no conversation objects" },
  { route: "GET /api/mcp/oauth/attempts/:attemptId", entry: "none", reason: "MCP OAuth attempt; no conversation objects" },
  { route: "GET /api/mcp/oauth/callback", entry: "none", reason: "MCP OAuth callback; no conversation objects" },
  { route: "GET /api/mcp/oauth/client-metadata", entry: "none", reason: "MCP OAuth client metadata; no conversation objects" },
  { route: "GET /api/mcp/oauth/launch/:launchToken", entry: "none", reason: "#proj-desktop:#63: a desktop app MCP sign-in's one-time redirect to its provider authorization URL; no conversation objects" },
  { route: "GET /api/mcp/servers", entry: "none", reason: "MCP servers; no conversation objects" },
  { route: "GET /api/mcp/servers/:mcpServerId/connection-authorization", entry: "none", reason: "MCP connection authorization; no conversation objects" },
  { route: "GET /api/mobile-download", entry: "none", reason: "mobile download redirect; no conversation objects" },
  { route: "GET /api/notifications/test/:testId", entry: "none", reason: "status of the caller's own test notification; no conversation objects" },
  { route: "GET /api/oauth/.well-known/openid-configuration", entry: "none", reason: "OIDC discovery metadata; no conversation objects" },
  { route: "GET /api/oauth/account-logins/:sub", entry: "none", reason: "#proj-apps:#98: an account-mode App, by its own client credentials, checks whether one person is still signed in to it; the Servers /servers lists for them (id, slug, name, role); uniform 404 on every miss; no conversation objects" },
  { route: "GET /api/oauth/agent-events", entry: "none", reason: "#proj-apps:#140: an App's receipt of one of its own agent events by externalEventId (id, externalEventId, payloadHash, createdAt, expiresAt, objectRef, delivery; never its text, payload or read state); uniform 404 on every miss; no conversation objects" },
  { route: "GET /api/oauth/agents", entry: "none", reason: "OAuth agent directory; no conversation objects" },
  { route: "GET /api/oauth/apps", entry: "none", reason: "App directory (app:read): the Marketplace Apps installed on the token's Server (client_id, name, picture, homepage_url); no conversation objects" },
  { route: "GET /api/oauth/authorize", entry: "none", reason: "OAuth authorize endpoint; no conversation objects" },
  { route: "GET /api/oauth/clients/lookup", entry: "none", reason: "OAuth client lookup; no conversation objects" },
  { route: "GET /api/oauth/jwks", entry: "none", reason: "OAuth JWKS; no conversation objects" },
  { route: "GET /api/oauth/link-preview", entry: "none", reason: "client link-preview registration config; no conversation objects" },
  { route: "GET /api/oauth/membership", entry: "none", reason: "RFC 079: the principal's live role on one named Server (id, slug, name, role); no conversation objects" },
  { route: "GET /api/oauth/serverinfo", entry: "none", reason: "OAuth server info; no conversation objects" },
  { route: "GET /api/oauth/servers", entry: "none", reason: "RFC 079: Servers where the app is usable (id, slug, name, role); no conversation objects" },
  { route: "GET /api/oauth/userinfo", entry: "none", reason: "OAuth userinfo; no conversation objects" },
  { route: "GET /api/product-events/config", entry: "none", reason: "product events config; no conversation objects" },
  { route: "GET /api/product-feedback/action-card/:messageId", entry: "legacy:assertActionCardVisibleToUser", reason: "feedback card draft of a message; assertActionCardVisibleToUser -> canUserAccessChannel" },
  { route: "GET /api/product-feedback/tickets", entry: "none", reason: "user feedback tickets; no conversation objects" },
  { route: "GET /api/product-feedback/tickets/:ticketId", entry: "none", reason: "feedback ticket; no conversation objects" },
  { route: "GET /api/product-feedback/tickets/:ticketId/attachments/:attachmentId", entry: "none", reason: "feedback ticket attachment (not channel attachment); no conversation objects" },
  { route: "GET /api/push/delivery-status", entry: "none", reason: "push delivery status; no conversation objects" },
  { route: "GET /api/push/vapid-key", entry: "none", reason: "VAPID public key; no conversation objects" },
  { route: "GET /api/raftbench", entry: "legacy:requireAdmin", reason: "raftbench dashboard findings/examples from channel messages; admin-only gate" },
  { route: "GET /api/raftbench/agents", entry: "none", reason: "raftbench service agents; no conversation objects" },
  { route: "GET /api/raftbench/readers", entry: "none", reason: "raftbench reader grants; no conversation objects" },
  { route: "GET /api/read-mutations/frontier", entry: "none", reason: "principal-scoped read-mutation frontier seqs; no message content" },
  { route: "GET /api/release-notes", entry: "none", reason: "release notes; no conversation objects" },
  { route: "GET /api/release-notes/:releaseId", entry: "none", reason: "release note; no conversation objects" },
  { route: "GET /api/reminders", entry: "legacy:canInspectAgentPrivateSurfaces", reason: "agent reminders with target channel refs; keepRemindersOfInspectableOwners, no channel check" },
  { route: "GET /api/slack-bridge/oauth/callback", entry: "none", reason: "Slack OAuth callback; no conversation objects" },
  { route: "GET /api/slack-bridge/provisioning", entry: "none", reason: "Slack bridge provisioning state; no conversation objects" },
  { route: "GET /api/im-bridges/slack/provisioning", entry: "none", reason: "Slack bridge provisioning state; no conversation objects" },
  { route: "GET /api/im-bridges", entry: "none", reason: "IM bridges overview across providers (links only as each provider's own read shows the caller); channel and IM conversation ids, no conversation objects" },
  { route: "GET /api/im-bridges/feishu/provisioning", entry: "none", reason: "Feishu bridge settings state (members see only pairs of channels they can open); no conversation objects" },
  { route: "GET /api/im-bridges/feishu/provisioning/chats", entry: "none", reason: "Feishu groups the bridge's bot is in, owner or admin only; no conversation objects" },
  { route: "GET /api/im-bridges/feishu/provisioning/outbound-notes", entry: "none", reason: "Feishu app's missing scopes and recent messages sent without some files, owner or admin only (channels the reader can open); ids and counts, no conversation objects" },
  { route: "GET /api/im-bridges/feishu/provisioning/deliveries", entry: "none", reason: "Feishu outbound problems waiting on a person, owner or admin only; ids, kinds and reason codes, no conversation objects" },
  { route: "GET /api/version", entry: "none", reason: "server version; no conversation objects" },
  { route: "GET /api/voice/dictation/dictionary", entry: "none", reason: "personal voice dictation dictionary (#wg-live:#47): authenticated caller's own settings, entries, and limits; no conversation objects" },
  { route: "GET /api/voice/live/health", entry: "none", reason: "Raft-internal voice dictation codec/readiness probe (#wg-live:#67): unauthenticated capability JSON ({ ok, codecs, streams, dictation }); no conversation objects" },
  { route: "GET /.well-known/openid-configuration", entry: "none", reason: "OIDC discovery metadata" },
  { route: "GET /^\\/api\\/public\\/servers\\/[^/]+\\/attachments\\/[^/]+$/", entry: "none", reason: "rate limiter only (app.ts); the public attachment handler is classified under /api/public/servers/:slug/attachments/:attachmentId" },
  { route: "GET /health", entry: "none", reason: "health check" },
  { route: "GET /internal/computer/agent-migrations/by-id/:migrationId", entry: "none", reason: "agent migration state" },
  { route: "GET /internal/computer/agent-migrations/by-id/:migrationId/resumable/chunks", entry: "none", reason: "migration chunk transfer" },
  { route: "GET /internal/computer/agent-migrations/by-id/:migrationId/resumable/control", entry: "none", reason: "migration control state" },
  { route: "GET /internal/computer/agent-migrations/by-id/:migrationId/resumable/precopy/chunks", entry: "none", reason: "migration pass-1 chunk transfer" },
  { route: "GET /internal/computer/agent-migrations/by-id/:migrationId/resumable/precopy/control", entry: "none", reason: "migration pass-1 control state" },
  { route: "GET /internal/computer/agent-migrations/by-id/:migrationId/resumable/precopy/retransmit-request", entry: "none", reason: "migration pass-2 retransmit request state" },
  { route: "GET /internal/computer/agent-migrations/by-id/:migrationId/resumable/precopy/retransmit/:round", entry: "none", reason: "migration pass-2 retransmit chunk transfer" },
  { route: "GET /internal/computer/agent-migrations/by-id/:migrationId/resumable/target-key", entry: "none", reason: "migration target's public key for bundle encryption" },
  { route: "GET /internal/computer/runners", entry: "none", reason: "computer runners list" },
  { route: "GET /internal/computer/self", entry: "none", reason: "the presenting Computer's own row and machine (names, ids, agent count)" },
  { route: "GET /internal/machine/agents", entry: "none", reason: "agents on machine" },
  { route: "GET /internal/machine/self", entry: "none", reason: "machine self info" },
  { route: "GET /livez", entry: "none", reason: "liveness probe" },
  { route: "GET /oidc/:server/.well-known/openid-configuration", entry: "none", reason: "OIDC discovery metadata" },
  { route: "GET /oidc/:server/api/oauth/.well-known/openid-configuration", entry: "none", reason: "OIDC discovery metadata" },
  { route: "GET /oidc/:server/api/oauth/account-logins/:sub", entry: "none", reason: "registered by the shared OAuth router but rejected by the OIDC scoped-mount allowlist (404)" },
  { route: "GET /oidc/:server/api/oauth/agent-events", entry: "none", reason: "registered by the shared OAuth router but rejected by the OIDC scoped-mount allowlist (404)" },
  { route: "GET /oidc/:server/api/oauth/agents", entry: "none", reason: "OAuth agent directory" },
  { route: "GET /oidc/:server/api/oauth/apps", entry: "none", reason: "App directory (app:read)" },
  { route: "GET /oidc/:server/api/oauth/authorize", entry: "none", reason: "OAuth authorize flow" },
  { route: "GET /oidc/:server/api/oauth/clients/lookup", entry: "none", reason: "OAuth client lookup" },
  { route: "GET /oidc/:server/api/oauth/jwks", entry: "none", reason: "JWKS" },
  { route: "GET /oidc/:server/api/oauth/link-preview", entry: "none", reason: "app link-preview registration config" },
  { route: "GET /oidc/:server/api/oauth/membership", entry: "none", reason: "registered by the shared OAuth router but rejected by the OIDC scoped-mount allowlist (404)" },
  { route: "GET /oidc/:server/api/oauth/serverinfo", entry: "none", reason: "server identity and plan tier" },
  { route: "GET /oidc/:server/api/oauth/servers", entry: "none", reason: "registered by the shared OAuth router but rejected by the OIDC scoped-mount allowlist (404)" },
  { route: "GET /oidc/:server/api/oauth/userinfo", entry: "none", reason: "OIDC userinfo" },
  { route: "GET /robots.txt", entry: "none", reason: "robots file" },
  { route: "GET /share/:id", entry: "none", reason: "public share artifact HTML page by id (not conversation-homed); 410 no-longer-available page while SHARE_ARTIFACTS_RETIRED" },
  { route: "GET /share/:id.png", entry: "none", reason: "public share artifact image by id (not conversation-homed); 410 while SHARE_ARTIFACTS_RETIRED" },
];

export function checkReadRouteClassification(
  registered: ReadonlyArray<{ method: string; path: string }>,
  table: readonly ReadRouteClassification[] = READ_ROUTE_VISIBILITY_CLASSIFICATION,
) {
  const registeredKeys = new Set(registered.map((route) => `${route.method} ${route.path}`));
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const row of table) {
    if (seen.has(row.route)) duplicates.push(row.route);
    seen.add(row.route);
  }
  return {
    unclassified: [...registeredKeys].filter((key) => !seen.has(key)).sort(),
    stale: [...seen].filter((key) => !registeredKeys.has(key)).sort(),
    duplicates,
    missingReasons: table.filter((row) => row.reason.trim() === "").map((row) => row.route),
    malformedEntries: table
      .filter((row) => row.entry !== "unified" && row.entry !== "none" && !/^legacy:\S/.test(row.entry))
      .map((row) => row.route),
    legacyCount: table.filter((row) => row.entry.startsWith("legacy:")).length,
    noneCount: table.filter((row) => row.entry === "none").length,
  };
}
