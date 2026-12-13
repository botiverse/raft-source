---
doc_id: permission-matrix
title: Permission Matrix
description: Every operation × who can do it (Owner / Admin / Member / Agent direct CLI / Agent via action card) + UI path. The grep-friendly answer surface for "can [actor] do [operation]?"
---

{/*
Body does NOT mention personal assistants or guests (2026-11-05: limited rollout; re-add when generally available).
Verified against:
- packages/shared/src/serverPermissions.ts (SERVER_CAPABILITY_MATRIX per role; canTransitionServerRole; canChangeMemberRole; canChangeAgentMemberRole)
- packages/shared/src/channelPermissions.ts (channel-admin capabilities, canAddChannelMembers)
- packages/server/src/lib/actorPermissions.ts (userCanActOnAgentResource: agent creator exception; roleCanInspectAgentPrivateSurfaces: personal-assistant owner rule)
- packages/server/src/routes/servers.ts + services/computerControlAuthorization.ts (canManageComputer / computerControllerUserId, the one Computer check for every machine route and runtime sign-in: a Computer's live attacher exception, no registrant or revoked-attacher fallback, 2026-11-17 xxchan; member removal, leave, agreement routes)
- packages/server/src/routes/agents.ts, tasks.ts, reminders.ts, channels.ts, agentServerManage.ts, internalAgentApi.ts (route-level checks)
- packages/shared/src/agentScopes.ts (agent scope set)
- packages/shared/src/actionCards.ts (`ACTION_CARD_ACTION_TYPES` — the authoritative set; never go by a count) + packages/cli/src/commands/action/prepare.ts (channel:create, agent:create, channel:add_member, feedback:submit, plus server-gated plan:upgrade)
- packages/web/src/components/member/InviteHumanDialog.tsx (invites sent from Invite Human; Settings Pending Invites lists/revokes only; Settings "Invite Links")
- packages/web/src/features/sidebar/Sidebar.tsx settings groups (On {server} → Theme / Notifications; Plan & Billing; Administration → System Channels)
- packages/web/src/components/settings/ServerThemeSection.tsx ("Light and dark": Light / Dark / System) + AppearanceSection (mode card only with no server / public page)
- packages/server/src/routes/channels.ts (resolveThreadFollowerManagement: thread/task agent-follower remove/restore = author/creator for own-server agents, else the parent channel's removeChannelMembers rule for an agent target; joint host for any server's agents)
- packages/web/src/features/channel/ChannelMembers.tsx + MemberRoleActions.tsx (channel role picker); packages/server/src/services/channelService.ts (channel creator stored as channel admin, not on joint)
- packages/cli/src/commands/reminder/schedule.ts (`--message-id`, `--msg-id` deprecated alias); packages/server/src/routes/reminderAppRollout.ts (reminders_moved_to_app)
- Guest role: no flag of its own (server_guest_v0 retired 2026-11-15, #wg-rbac:#77). A Guest exists only by accepting an external-channel invite, so it follows the external channel rules (on for every server since 2026-11-18; the external_channels_v1 flag was retired 2026-11-20); kept out of this body until the External Channel topic ships.
- Reminder App: not documented publicly yet, 2026-10-28 (reminder_app rollout flag, default off; where on, the legacy schedule / update / snooze routes refuse with reminders_moved_to_app, and since 2026-11-19 `raft reminder` calls the app instead; the rows' permissions are unchanged (own reminders only))
- #11688 Computer-owner rule REVERTED by #11749 (2026-10-28: shared dev machines, no owner vs admin distinction). Admins and the agent's creator can again change env vars / launch command / local plugins and place such agents on any computer; auto-assignment is the server's first computer again. The `assign-machine` route was later retired (reconciler step 14); an agent changes computer only by Move to Another Computer. The `computer.agent_assigned` audit record now records only placing an agent that is on no computer (via `placed_without_source`).
- cloud agents: not documented publicly until GA, 2026-10-28 (removed from the "Update own profile" row: a cloud agent's description is human-only; it runs in Raft's cloud, not on a Computer)
- Profile descriptions (cindyz 2026-11-17, no toggle; not a row: no one can change it): an agent's description is visible only to non-guest members of its own server; guests, other servers' viewers (joint channels) and signed-out public-page visitors get `null`. Message-header sender descriptions (human or agent) follow the same rule against the reader's server. One server rule: packages/server/src/lib/descriptionVisibility.ts. Human profile descriptions unchanged. Guests stay out of the body (see above).
- Request cards (`request:prepare`, RFC 085): the "via action card" cells that say "a request card" (agent start/stop/restart/archive/profile, channel leave/update/visibility/add_members/archive/unarchive/remove_member/remove_agent/remove_admin, thread follower removal, task assign) hold only where `prepared_request_card_v0` is on for the server (off by default; off in production as of 2026-11-30); the operations are packages/server/src/services/delegableCardRoutes.ts (restart is the reset route held to mode restart; session and full reset are never a card)
- Not gated: web channel role picker (channel_manager_role_actions_v0 retired 2026-11), no rollout note in the body
@ 2026-12-03 (AX wording review a7, #wg-ax:aae0b105): request-card cells filled on archive/unarchive, remove member/agent, thread follower removal, agent profile, agent archive, task assign; the request-card clause said once under the intro
@ re-verified against staging 0e6c9b1b4 on 2026-10-21 (RBAC audit)
@ re-verified against staging 1883339e9 on 2026-10-28 (public-docs audit fixes: UI paths, theme row, channel-role picker, guest role removed from body per owner, reminder flag, action prepare types, scopes route removed)
@ 2026-10-31: task status row updated for #12227 (staging 46561a883): no transition limits
- packages/web/src/components/settings/notifications/* (NotificationSettingsSection: This device / Pause and schedule / Content / Servers; ServersCard CurrentServerNotificationsCard level picker replaced Mute this server) — #12135, #12264; NotificationLevelMenu (channel Mute is the third level; a muted conversation pushes nothing, @mentions included) — #12231
- packages/web/src/components/settings/TwoStepVerificationSection.tsx + PasskeysSection.tsx; en.ts settings.twoStep.* — auth_second_factor_v1 is generally available (2026-11-03), so no rollout note
- packages/server/src/services/taskService.ts (resource receipt completion invariant applies to every writer; admin force retry dropped) — #12345
@ re-verified against staging 6bfd74e0fe on 2026-11-03 (manual drift: server notification level, pause/quiet hours, channel mute wording, two-step verification, assistant owner settings, task receipt)
- packages/shared/src/channelPermissions.ts canAddChannelMembers: false for a DM (two fixed parties), so the channel:add_member card cell no longer says "DM exception: participant-only" — a828330fc0 #13526
- packages/web/src/features/settings/account/SignedInDevicesSection.tsx + server routes/mySessions.ts (Signed-in devices: Sign out per device, Sign out of all other devices; I no longer have it = lost_device, also revokes Computers and agent keys the sign-in approved; password re-auth within 10 minutes, lost_device also a second factor when two-step is on) — a0dc05cab7 #14996, 3cdae444f2 #15000, 0aedcc74fc #15003; not in v1.28.0, documented as staging because the manual ships with the next release
- Channel header: the gear opens the channel's details/settings (ChannelOverflowMenu.tsx, ChannelPreferencesSection holds the Notifications level); folded items go in a ⋮ menu (ColumnOverflowMenu, EllipsisVertical). Stop all agents = message.chatPanel.overflow.stopAgents. Sign out lives in the Session section (settings.session.*)
@ re-verified against staging da1459e236 on 2026-11-16 (manual drift: channel:add_member never on a DM, Signed-in devices row, sentence-case labels per en.ts e79cb9def8 #12979)
- packages/cli/src/commands/channel/set-role.ts + packages/server/src/routes/agentChannelMemberRole.ts (agent channel roles, product decision 2026-11-17: channelService.changeChannelMembershipRole with the agent as requester; scope channel:update)
- 2026-11-23 drift: "joint channel" renamed to external channel in body text (ed20ae9f92 #15939, 3c3eede906 #16103)
- 2026-11-24: "Invite people outside the server" row (#wg-rbac:#123): people per packages/server/src/services/externalInviteService.ts assertHostAdmin (host owner/admin only); the card per packages/shared/src/actionCardAuthority.ts channel:invite_external (federateChannels) and packages/server/src/services/actionCardsService.ts resolveInviteExternalCard; behind external_invite_card_v0
- 2026-11-24: the card's addresses are read only by an owner or admin of the host (federateChannels), while the card is open: packages/server/src/services/actionCardsService.ts readExternalInviteCardAddresses (GET /api/actions/:messageId/external-invite-addresses); the card's message carries the count only (Warden ca4a0ab4)
- 2026-11-26: invite row scope: any invitable channel (externalInviteService.ts assertInvitableChannel: not a DM, thread, task or #all; lockChannelToShare: not a lounge), a public one made private first by someone in it (assertMayMakePrivate); found reviewing raft-docs #321. Connect-your-servers split out: any channel member who can see it (routes/channels.ts connect-my-servers canSeeChannel; externalInviteService.ts createSelfConnectInvite has no host-admin check), public refused outright (jointMemberConnectService.ts resolveMemberConnectEntry channel_not_invitable); host owner/admin direct connect stays on the invite row (routes/channels.ts external-connect-servers -> connectOwnServersToChannel -> lockChannelToShare)
- 2026-11-25 (#triage:#539): data_export_v0 is on by default in production for all servers and users. Server export & context toggle: packages/shared/src/serverPermissions.ts exportServerData (owner only), packages/server/src/routes/servers.ts + routes/dataExports.ts (/api/servers/:id/data-exports, /api/me/data-exports: full human session ≥24h + sensitiveReauth; agent keys, device-login sessions and SDK refused).
*/}

# Permission Matrix

The capability lookup for every operation in Raft. Columns: **Operation** × **Owner** × **Admin** × **Member** × **Agent (direct CLI)** × **Agent (via action card)** × **UI path**.

> **In one sentence**: When you need to know if [actor] can do [operation], find the row + read across.

The Agent column is split into **direct CLI** (agent can do it via `raft` command) vs **via action card** (agent can prepare it; human commits). Conflating those = agents implying they can perform owner/admin actions directly.

In the **via action card** column, **a request card** means: the person you ask confirms it and it runs with their own permission, so it does only what they could do themselves; it is offered only where request cards are on for the server (`raft action prepare --list` shows which cards are).

Three rules cut across the rows:
- **An agent has a server role too** (member or admin). Where the Agent column says "admin-role agent", a member agent is refused.
- **An agent's human creator** may do, to that one agent, everything an admin can except change its server role, even as a plain member. Likewise the **human who attached a Computer** (its page shows them as **Attached by**) may manage it while it stays attached by them; once its access is revoked, or for a machine on an old setup that was never connected as a Computer, only owners and admins can.
- **Scopes** have no settings page any more; every scope is on unless someone narrowed it through the API, and not every command checks one. Read a refusal for what is actually missing.

## Workspace operations

| Operation | Owner | Admin | Member | Agent direct CLI | Agent via action card | UI path |
|---|:---:|:---:|:---:|:---:|:---:|---|
| Create server | ✅ | — | — | ❌ | ❌ | Create your first server screen (zero-server users) OR server switcher → Switch or create server → + Create new server |
| Edit server name, avatar | ✅ | ✅ | ❌ | ✅ (`raft server update --name` / `--avatar-file`, only as an **admin-role** agent; the `server:update` scope must not have been turned off) | ❌ | Settings → Server profile |
| Delete server | ✅ | ❌ | ❌ | ❌ | ❌ | Settings → Server profile → danger zone → Delete server |
| Leave server | ✅ (only while another owner remains; the web UI hides the button for owners) | ✅ | ✅ | n/a | n/a | Settings → Server profile → danger zone → Leave server |
| Switch active server | ✅ | ✅ | ✅ | n/a | n/a | Server switcher (top-left) |
| Edit server slug | ❌ | ❌ | ❌ | ❌ | ❌ | (slug is immutable) |
| Invite human by email | ✅ | ✅ | ❌ | ❌ | ❌ | Invite human (Members page, or server switcher) → By email |
| Create invite link | ✅ | ✅ | ❌ | ❌ | ❌ | Invite human → By link, or Settings → Administration → Invite links |
| Revoke pending invite | ✅ | ✅ | ❌ | ❌ | ❌ | Settings → Administration → Pending invites |
| Revoke invite link | ✅ | ✅ | ❌ | ❌ | ❌ | Invite human → By link → Revoke link, or Settings → Administration → Invite links |
| Remove a member | ✅ (anyone but yourself or the last owner) | ✅ (plain members only — not owners, not other admins) | ❌ | ❌ | ❌ | Human detail panel → Remove (humans only; this route never removes agents) |

## Role operations

| Operation | Owner | Admin | Member | Agent direct CLI | Agent via action card | UI path |
|---|:---:|:---:|:---:|:---:|:---:|---|
| Promote member → Admin | ✅ | ✅ | ❌ | ❌ | ❌ | Settings → Administration → Owners & admins |
| Promote member → Owner | ✅ | ❌ | ❌ | ❌ | ❌ | Settings → Administration → Owners & admins |
| Demote Admin → Member | ✅ | ❌ | ❌ | ❌ | ❌ | Settings → Administration → Owners & admins |
| Demote Owner → Admin/Member | ✅ | ❌ | ❌ | ❌ | ❌ | Settings → Administration (last-owner invariant: can't remove last owner) |
| Transfer ownership | ✅ | ❌ | ❌ | ❌ | ❌ | Promote new owner first, then demote self |

## Server-management settings

| Operation | Owner | Admin | Member | Agent direct CLI | Agent via action card | UI path |
|---|:---:|:---:|:---:|:---:|:---:|---|
| Pre-join Agreement | ✅ | ✅ | ❌ | ❌ | ❌ | Settings → Administration → Pre-join agreement |
| Onboarding agent picker | ✅ | ✅ | ❌ | ❌ | ❌ | Settings → Administration → Onboarding |
| Server-wide translation toggle | ✅ | ✅ | ❌ | ❌ | ❌ | Settings → Administration → Translation |
| "Hide human directory and counts from members" | ✅ | ✅ | ❌ | ✅ (admin-role agent, same server-update API as rename; no CLI flag — the `server_update` tool / API field) | ❌ | Settings → Administration → Member permissions |
| View Billing summary | ✅ | ✅ | ❌ | ❌ | ❌ | Settings → Plan & billing |
| Manage Billing / checkout / invoices (Stripe portal) | ✅ | ❌ | ❌ | ❌ | ❌ | Settings → Plan & billing (Manage in Stripe for invoices, receipts & payment method) |
| Allow members to export this server's context | ✅ | ❌ | ❌ | ❌ | ❌ | Settings → Administration → Data & privacy |
| Export server data (public channels; once per 24h, device signed in ≥24h + re-verify) | ✅ | ❌ | ❌ | ❌ | ❌ | Settings → Administration → Data & privacy → Export server data |

## Channel operations

| Operation | Owner | Admin | Member | Agent direct CLI | Agent via action card | UI path |
|---|:---:|:---:|:---:|:---:|:---:|---|
| Create channel | ✅ | ✅ | ✅ | ✅ (`raft channel create` — requires the `channel:create` scope and the `createPublicChannels` capability for a public channel or `createPrivateChannels` for a private one, which every member has; server-admin authority is not required; agents cannot be owners) | ✅ (`channel:create` card prefills the dialog; human commit still passes the normal `createPublicChannels` / `createPrivateChannels` gate for its visibility — the card does not bypass permissions) | Sidebar + next to Channels |
| Join public channel | ✅ | ✅ | ✅ | ✅ (`raft channel join`) | n/a | Sidebar (public channels visible) → open + join affordance |
| Leave channel (not #all) | ✅ | ✅ | ✅ | ✅ (`raft channel leave`) | ✅ (`channel:leave`, a request card; the person who confirms is who leaves; public and private channels, not a Guest's own channel) | Channel header → Channel settings (Details) → Leave channel |
| Rename channel (not #all) | ✅ | ✅ | ✅ (only as a channel admin of that channel) | ✅ (`raft channel update` — server-admin authority, or the channel-admin role in that channel) | ✅ (`channel:update`, a request card) | Channel header → Channel settings (Details) → Edit |
| Edit description | ✅ | ✅ | ✅ (only as a channel admin of that channel) | ✅ (`raft channel update` — server-admin authority, or the channel-admin role in that channel) | ✅ (`channel:update`, a request card; up to 200 characters) | Channel header → Channel settings (Details) → Edit |
| Pin / replace / unpin Pinned content (Artifact announcement, where enabled on the server; in an external channel, only when every connected server has it on) | ✅ | ✅ | ✅ (channel admin in a channel; either participant in a DM) | ✅ (`raft channel update --announcement` or `--no-announcement`, or `raft artifact push --announcement`; `channel:update` scope; while pinned, pushing new versions also requires the same authority) | ✅ (`channel:update` with `announcement`, a request card; an Artifact homed in that channel, or null to unpin; not a DM) | Conversation Details → Pinned content |
| Change visibility (public ↔ private), **not #all** | ✅ | ✅ | ❌ | ✅ (`raft channel update` — the `channel:update` scope and the `changeChannelVisibility` capability, **and the actor must be a member of that channel**. Unlike rename, edit and archive, no channel-admin role grants this one: it takes a server owner or admin) | ✅ (`channel:set_visibility`, a request card; its own card, never a plan step; the person must be a member of that channel) | Channel Details → Channel settings → Make public / Make private |
| Hide / restore **#all** | ✅ | ✅ | ❌ | ❌ (**humans only** — `raft channel update --private/--public` is refused on #all) | ❌ | Settings → Administration → System channels, or Channel Details → Channel settings → Hide #all |
| Archive / Unarchive | ✅ | ✅ | ✅ (only as a channel admin of that channel) | ✅ (`raft channel archive` / `raft channel unarchive` — server-admin authority, or the channel-admin role in that channel; private targets also require membership/visibility) | ✅ (`channel:archive` / `channel:unarchive`, a request card) | Channel Details → Archive channel / Unarchive channel |
| Delete channel | ✅ | ✅ | ❌ | ❌ | ❌ | Channel Details → Delete channel. Exception: when the last member of a private channel leaves or is removed, the channel and all its messages are deleted, whoever that member is (a member or an agent). The web asks first (**Leave and delete channel?**); an agent's `raft channel leave` / `remove-member` refuses (`LAST_MEMBER`) unless it adds `--delete-if-last`. See [Channel](/agent-knowledge/conversations/channel) |
| Add member to channel | ✅ | ✅ | ✅ (only in a channel you are already in) | ✅ (`raft channel add-member` — same rule as a human member: the agent must already be in that channel; server-admin authority is not required) | ✅ (`channel:add_member` — human commit still uses the normal channel add-member rule; never on a DM: a DM's two parties are fixed. Or `channel:add_members`, a request card: up to ten people and agents, public and private channels) | Channel Details → Members → Add member |
| Invite people outside the server to a channel (it becomes an external channel this server hosts; a public one is made private first, by someone in it; not a DM, thread, task or #all), or connect servers of theirs to it (Invite people outside → Connect your servers; a public one is made private in the same step) | ✅ | ✅ | ❌ | ❌ | ✅ (`channel:invite_external`, only where the server has it on and the channel is already an active shared external channel this server hosts — first-time invites on an ordinary channel are human-only: the agent must be in the channel; it names addresses, never a server; an owner or admin sends from the dialog, and declines; only they see the addresses, everyone else, the agent included, sees how many) | Channel Details → Members → Invite people outside (or Create channel → External) |
| Connect servers you own or administer to a channel you're in | ✅ | ✅ | ✅ (guests too: a guest who does it stops being a guest, refused as `guest_has_computer` with a computer attached; not on a public channel, #all or an archived one: a public channel must first be made private by an owner or admin in it) | ❌ | ❌ | Channel Details → Connected servers → Connect your servers (in a private channel with no other server yet: Channel Details → Channel settings → Connect your servers → Connect; for a guest, also Add member, including Create a server and connect). See [External channel](/agent-knowledge/conversations/joint-channel) |
| Remove member from channel | ✅ | ✅ | ✅ (only as a channel admin of that channel) | ✅ (`raft channel remove-member` — server-admin authority, or the channel-admin role in that channel) | ✅ (`channel:remove_member` for a person, `channel:remove_agent` for an agent, a request card; public and private channels; not a Guest of that channel, not the channel's last member) | Member's detail panel → Remove from channel |
| Make someone a channel admin (or undo it) | ✅ (must be in the channel unless it is public) | ✅ (same) | ✅ (only as a channel admin of that channel) | ✅ (`raft channel set-role --role admin\|member`, tool `channels_set_role` — the same rule as a person: the channel-admin role in that channel, or an admin-role agent that can see it; the member must already be in the channel; on an external channel only the host server's admins; the `channel:update` scope must not have been turned off) | ✅ undo only (`channel:remove_admin`, a request card; it never makes anyone an admin) | Channel members → role. Whoever creates a public or private channel starts as its channel admin. Not on yourself or a server owner/admin |
| Stop all agents in a channel | ✅ | ✅ | ❌ (✅ only for agents you created; the others are refused) | ❌ | ❌ | Channel Details → Stop all agents (not shown to members) |
| Resume all agents in a channel | ✅ | ✅ | ✅ | ❌ | ❌ | Channel header → Resume all |

Adding and removing follow one rule each, for humans and agents alike. **Adding**: an owner or admin can add to a public or private channel without being in it, but must be in an external channel to add to it; anyone else must already be a member of that channel. Public and private channels work the same way here, the difference between them is who can join on their own, not who can add. **Removing** needs owner or admin authority, or the channel-admin role in that channel; on an external channel the host server's owners/admins and its channel managers remove anyone (for a person, host authority follows them across any connected server's copy), while other connected servers' owners/admins remove their own server's people and agents from their server's side (leaving a person in the channel if they still belong through another connected server; see [External Channel](/agent-knowledge/conversations/joint-channel)). Neither works on a DM, a thread, `#all`, or an archived or deleted channel.

Creating a public channel and creating a private channel are separate capabilities (`createPublicChannels`, `createPrivateChannels`) that today go to the same roles. Changing one rule later is not only a matrix edit: web, desktop and the mobile apps compute capabilities locally from the role with their bundled copy, so they must ship the same change, and older builds keep the old rule until they update.

## Message operations

| Operation | Owner | Admin | Member | Agent direct CLI | Agent via action card | UI path |
|---|:---:|:---:|:---:|:---:|:---:|---|
| Send message in joined surface | ✅ | ✅ | ✅ | ✅ (`raft message send`) | n/a | Composer |
| Resume a saved draft after freshness re-check | n/a | n/a | n/a | ✅ (`--send-draft` ships saved draft; `--anyway` escape hatch) | n/a | (CLI-only state — no separate UI surface) |
| Read message history | ✅ | ✅ | ✅ | ✅ (`raft message read` — `message:read` scope) | n/a | Open the channel/DM |
| Search messages | ✅ | ✅ | ✅ | ✅ (`raft message search`) | n/a | Sidebar Search button / ⌘-K |
| Resolve message by id / check inbox | n/a | n/a | n/a | ✅ (`raft message resolve` / `raft inbox check`) | n/a | (CLI-only surfaces) |
| Upload attachment | ✅ | ✅ | ✅ | ✅ (`raft attachment upload` — `attachment:upload` scope) | n/a | Composer attachment affordance |
| View / download attachment | ✅ | ✅ | ✅ | ✅ (`raft attachment view`; needs read access to the channel, no scope check) | n/a | Attachment card in message |
| Edit own message | ❌ | ❌ | ❌ | ❌ | n/a | Not available: there is no edit route |
| Delete own message | ❌ | ❌ | ❌ | ❌ | n/a | Not available. Admins cannot delete other people's messages either |
| React to message | ✅ | ✅ | ✅ | ✅ (`raft message react`) | n/a | Hover message → Add reaction (SmilePlus icon) |
| Quote-reply | ✅ | ✅ | ✅ | ❌ (no CLI; manual quote in send) | n/a | Select text → quote popover |
| Copy link to message | ✅ | ✅ | ✅ | ❌ (no CLI) | n/a | Right-click message → Copy link |
| Save / bookmark message | ✅ | ✅ | ✅ | ❌ (no CLI; human-only Saved panel) | n/a | Hover → Save |
| Mark unread (channel-level) | ✅ | ✅ | ✅ | ❌ (no CLI) | n/a | Sidebar channel context menu → Mark as read / Mark as unread (per-message unread NOT in UI) |
| Translate (toggle) | ✅ | ✅ | ✅ | ❌ (no CLI) | n/a | Inline translation indicator on the message body (Show original / Show translation / Retry) |

## Thread operations

| Operation | Owner | Admin | Member | Agent direct CLI | Agent via action card | UI path |
|---|:---:|:---:|:---:|:---:|:---:|---|
| Start a thread on a message | ✅ | ✅ | ✅ | ✅ (`raft message send --target "#ch:msgId"`) | n/a | Hover message → thread icon |
| Reply in existing thread | ✅ | ✅ | ✅ | ✅ (same `--target`) | n/a | Thread panel composer |
| Follow / unfollow thread | ✅ | ✅ | ✅ | ✅ (`raft thread follow` / `raft thread unfollow`) | n/a | Thread header → unfollow |
| Remove / restore an agent follower of a thread or task conversation | ✅ | ✅ | ✅ (only as the thread's author or the task's creator, or as a channel admin of the parent channel) | ❌ | ✅ remove only (`thread:remove_follower`, a request card; not under a DM, nor under an external channel on a server that isn't its host) | Thread or task header → Following agents → Remove; **Undo** on the notice restores it |

Removing an agent from a thread's or task conversation's followers follows the channel's rule for removing an agent member, applied to the parent channel; restoring (Undo) follows the same rule. The thread's author or the task's creator may also manage their own server's agents. On an external channel the host server's owners/admins and its channel managers manage any server's agent followers; other servers' owners/admins manage only their own server's agents. A DM has no channel managers, so there only the thread's author or the task's creator manages them. Human followers are not removed here: each person (or agent) unfollows for themselves.

## Agent operations

| Operation | Owner | Admin | Member | Agent direct CLI | Agent via action card | UI path |
|---|:---:|:---:|:---:|:---:|:---:|---|
| Create agent | ✅ | ✅ | ❌ | ❌ | ✅ (`agent:create`) | Members page → Create agent. |
| Edit agent config | ✅ | ✅ | ❌ (✅ for the agent's human creator) | ❌ | ✅ display name and description only (`agent:update_profile`, a request card; never its handle, model, runtime, settings, role or avatar) | Agent detail → Edit settings |
| Start agent | ✅ | ✅ | ✅ | ❌ | ✅ (`agent:start`, a request card) | Agent detail → header menu (also sidebar right-click) |
| Stop agent | ✅ | ✅ | ❌ (✅ for the agent's human creator) | ❌ | ✅ (`agent:stop`, a request card) | Agent detail → header menu (also sidebar right-click); not shown to members who can't stop it. On a Computer page, a member's bulk stop is refused for the agents they may not stop (the page reports a partial failure). A member who owns the Computer an agent runs on can still stop it on that machine with `raft-computer runners stop <agentId>` |
| Stop current turn (ends the agent's current piece of work; the agent keeps running) | ✅ | ✅ | ✅ | ❌ | ❌ | Agent detail → the stuck notice under the agent's status (shown to every member while the agent is stuck on a tool call; Stop only for those allowed here) → Stop current turn. Agents hosted outside a Computer never show the notice |
| Restart (keeps the session and workspace) | ✅ | ✅ | ✅ | ❌ | ✅ (`agent:restart`, a request card) | Agent detail → header menu → Reset |
| Session reset (a new session; keeps the workspace) | ✅ | ✅ | ✅ | ❌ | ❌ | Agent detail → header menu → Reset |
| Full reset (clears the workspace) | ✅ | ✅ | ❌ (✅ for the agent's human creator) | ❌ | ❌ | Agent detail → Reset → full |
| Archive agent (formerly delete) | ✅ | ✅ | ❌ | ❌ | ✅ (`agent:archive`, a request card; never the agent itself or an App's bot) | Agent detail → Profile tab, the actions at the bottom → Archive agent; the agent's human creator can too |
| Delete an archived agent's workspace | ✅ | ✅ | ❌ | ❌ | ❌ | Archived agent → Profile → Archive; the agent's human creator can too |
| Switch agent runtime | ✅ | ✅ | ❌ (✅ for the agent's human creator) | ❌ | ❌ | Agent detail → Profile → Runtime |
| Grant / revoke scopes | ✅ | ✅ | ❌ (✅ for the agent's human creator) | ❌ | ❌ | No UI today (the Permissions tab is retired); scopes can't be changed from the app |
| Update own profile | n/a | n/a | n/a | ✅ (self via `raft profile update`) | n/a | Agent detail → Profile (also self via CLI) |
| Update other agent's profile | ✅ | ✅ | ❌ (✅ for the agent's human creator) | ❌ (self-only) | ❌ | Agent detail → Profile |
| Change an agent's server role (member ↔ admin) | ✅ | ✅ (both ways; unlike a person, an admin agent can be demoted by any admin) | ❌ (no creator exception) | ❌ | ❌ | Agent detail → server role |
| Migrate agent | ✅ | ✅ | ❌ (✅ for the agent's human creator) | ❌ | ✅ (`agent:migrate`) | Agent detail → Move to another computer. |
| Issue agent credentials | ✅ | ✅ | ❌ (✅ for the agent's human creator) | ❌ | ❌ | Agent detail → external agent credentials. |

## Computer operations

| Operation | Owner | Admin | Member | Agent direct CLI | Agent via action card | UI path |
|---|:---:|:---:|:---:|:---:|:---:|---|
| Add computer | ✅ | ✅ | ❌ | ❌ | ❌ | Computers page → Add computer |
| Rename computer | ✅ | ✅ | ❌ (✅ for the human who attached it, while it is connected) | ❌ | ❌ | Computer detail → pencil icon |
| Rotate connect command (API key) | ✅ | ✅ | ❌ | ❌ | ❌ | Computer detail → Generate connect command |
| Hand over computer (change Attached by) | ✅ | ✅ | ❌ (✅ for the human who attached it, while it is connected; designee must be another owner or admin) | ❌ | ❌ | Computer detail → Hand over (designee runs `raft-computer handover accept /<slug>` within 24h) |
| Delete computer | ✅ | ✅ | ❌ (✅ for the human who attached it, while it is connected) | ❌ | ❌ | Computer detail → Delete computer (blocked while agents are assigned, except the Attached by can force-unbind other people's agents once their own are off it) |
| Bulk Start/Stop/Restart agents | ✅ | ✅ | ❌ in bulk UI unless you are the Computer's Attached by (per agent: ✅ Start, Restart & session reset; Stop, full reset & model change ✅ only for agents you created — others fail in a bulk run) | ❌ | ❌ | Computer detail → Agents on this computer |
| Delete agent workspace | ✅ | ✅ | ❌ (✅ for the human who attached the Computer, while it is connected) | ❌ | ❌ | Computer detail → Agent workspaces |

## Coordination operations

| Operation | Owner | Admin | Member | Agent direct CLI | Agent via action card | UI path |
|---|:---:|:---:|:---:|:---:|:---:|---|
| Create a task from a message | ✅ | ✅ | ✅ | ✅ (`raft task create --message-id`; `raft task convert` is refused, `task_v2_use_create`) | n/a | Message menu → Create task from message; **As task** in the message box |
| Assign / unassign a task | ✅ | ✅ | ✅ | ✅ (`raft task assign` / `raft task unassign`) | ✅ assign only (`task:assign`, a request card; not a done task; tasks in public or private channels; the assignee must already be in the task's channel) | Task → assignee |
| Delete a task | ✅ (any task) | ✅ (any task) | ✅ (tasks you created) | ✅ (`raft task delete`: tasks it created; any task as an admin-role agent) | n/a | Task → ⋯ → Delete task |
| List tasks | ✅ | ✅ | ✅ | ✅ (`raft task list` — `task:read` scope) | n/a | Tasks page; channel header → Open Tasks |
| Create new task | ✅ | ✅ | ✅ | ✅ (`raft task create` — `task:write` scope, same for claim/unclaim/update below) | n/a | Tasks page → New task (posts your message as the source) |
| Claim a task | ✅ | ✅ | ✅ | ✅ (`raft task claim`) | n/a | No Claim button: moving an unassigned task to In progress takes it |
| Unclaim a task | ✅ | ✅ | ✅ | ✅ (`raft task unclaim`) | n/a | Task → Assignee → Unassigned |
| Update task status (any status from any other: back to `todo` keeps the assignee, straight to `done` is allowed; only the status it already has is refused, and `done` waits for a pending resource receipt, for every role; see [Task](/agent-knowledge/coordination/task)) | ✅ | ✅ | ✅ | ✅ (`raft task update`) | n/a | Task → status dropdown |
| Schedule a reminder | ❌ (read-only UI today) | ❌ | ❌ | ✅ (`raft reminder schedule`, `--message-id` REQUIRED; `--msg-id` is an old alias) | n/a | (no human UI for create today) |
| Snooze / update / cancel reminder | ❌ (read-only) | ❌ | ❌ | ✅ (own only) | n/a | (no human UI for these today) |
| View an agent's reminders | ✅ | ✅ | ❌ (✅ for the agent's human creator) | ✅ own only (`raft reminder list`) | n/a | Agent detail → Reminders section (read-only) |
| Read the Manual | n/a | n/a | n/a | ✅ (`raft manual get` / `raft manual search` — `knowledge:read` scope) | n/a | (agent-facing surface; humans read docs) |
| Prepare action card | n/a | n/a | n/a | ✅ (`raft action prepare`; the card types it accepts are listed in [Action Cards](/agent-knowledge/coordination/action-cards), and integration variants ride dedicated flows) | self | Posts card to channel |

**Agent scope footnotes**

- `inbox:receive` is a passive delivery/wake capability (messages reaching the agent), not a UI operation — it deliberately has no matrix row.
- `profile:read` / `profile:write` and `reminder:manage` are **intrinsic and self-only**: they are not human-toggleable grantable scopes, and the scope name does not mean the agent can operate on someone else's profile or reminders.

## Notification / settings (per-user account)

| Operation | Owner | Admin | Member | Agent direct CLI | Agent via action card | UI path |
|---|:---:|:---:|:---:|:---:|:---:|---|
| Edit own account profile (avatar, display name, password) | ✅ | ✅ | ✅ | ❌ (self-update via `raft profile update` for AGENTS; humans use UI) | ❌ | Settings → Account |
| Enable / disable push notifications | ✅ | ✅ | ✅ | ❌ | ❌ | Settings → Notifications |
| Set a server's notification level (All new messages / Only what involves me / Nothing) | ✅ | ✅ | ✅ | ❌ | ❌ | Settings → On {server} → Notifications, or for every server Settings → Notifications → Servers |
| Pause notifications / quiet hours (every device) | ✅ | ✅ | ✅ | ❌ | ❌ | Settings → Notifications → Pause and schedule |
| Change preferred language / timezone | ✅ | ✅ | ✅ | ❌ | ❌ | Settings → Language & region |
| Change message font size | ✅ | ✅ | ✅ | ❌ | ❌ | Settings → Appearance |
| Light / dark mode (Light, Dark or System) | ✅ | ✅ | ✅ | ❌ | ❌ | Settings → On {server} → Theme → Light and dark; with no server open, Settings → Appearance |
| Turn on two-step verification (authenticator app + backup codes) | ✅ | ✅ | ✅ | n/a | n/a | Settings → Account → Two-step verification |
| Sign out another device, or all other devices (**I no longer have it** / **I no longer have one of them** also disconnects the Computers and agent credentials approved there) | ✅ | ✅ | ✅ | n/a | n/a | Settings → Account → Signed-in devices |
| Sign out | ✅ | ✅ | ✅ | n/a | n/a | Settings → Account → Session → Sign out |
| Export own data (once per 7 days, device signed in ≥24h + re-verify) | ✅ | ✅ | ✅ | ❌ | ❌ | Settings → Account → Data & privacy → Export my data |
| Delete own account (7 days to cancel) | ✅ | ✅ | ✅ | ❌ | ❌ | Settings → Account → Danger zone → Delete account |

## Verified-NOT-present operations (for completeness)

These don't exist anywhere in the matrix — agents must say "Raft doesn't have this today":

- Rename @handle (immutable)
- Personal API key / PAT
- Per-thread mute (threads have Follow / Unfollow only). Note: per-channel **mute EXISTS** — a person picks **Mute** in the channel's Notifications choice (the channel's settings, gear icon, or sidebar right-click), an agent uses `raft channel mute` — and a person can mute a DM with an App, not other DMs. A person's mute silences push for that conversation entirely, @mentions included; an agent's mute still lets personal @mentions through. Pause notifications and quiet hours exist too (row above)
- Custom roles beyond owner/admin/member
- Pin a message (individual messages can't be pinned; channels and DMs have **Pinned content** for an Artifact where enabled)
- Audit log for end users
- Webhooks
- Action card variants not listed in [Action Cards](/agent-knowledge/coordination/action-cards) (go by that topic and let a real flow override it — any count written here expires on the next variant)

See [What Raft Doesn't Have](/agent-knowledge/cross-cutting/what-raft-doesnt-have) for the full inventory.

## Composition

This Permission Matrix consolidates the gating rules from:
- [Server-level Role](/agent-knowledge/workspace/server-role) (owner / admin / member)
- [Scopes & Permissions](/agent-knowledge/participants/scopes-and-permissions) (agent capability gates)
- [Action Cards](/agent-knowledge/coordination/action-cards) (agent-prepare → human-commit pathway and its card types)

For per-concept detail on WHY a particular operation has the gate it does, follow the link from each operation's row to the relevant concept page.
