// Task #91 route authority classification: every mutating route registered by createApp(), exactly once.
// Enforced by routeAuthorityClassification.structure.test.ts from runtime route registration.
//
// Buckets:
//   pure                — pure DB authority write, fenced by the actor membership fence in #91a
//   cat1                — route-level authority DB write fenced in #91a; any runtime effect stays open in #93 line A
//   cat2                — migration admission and effect both not linearized; #93 line C
//   cat3                — no route-level authority DB write; authority check → dispatch/effect chain open in #93 line A
//   lineG               — capability-only create; removal/demotion race is #93 line G
//   readState93         — human acting on an Agent's read state; admission and effect open in #93 line B
//   authorityTransition — the member removal / role change that fenced writes linearize against
//   channelLane         — channel-scoped authority with its own channel row locks
//   integrationLane     — external-auth routes: confirmed races fixed by #proj-backend-general #165, the rest audited by #167
//   nonHuman            — caller is not a human session (agent, Computer, machine key, OAuth client, webhook)
//   notAgentMachine     — not membership or relationship authority over an Agent / Machine / Computer
//
// delegable (RFC 085 §4.1, the delegable-route registry): what an agent may get done on a human-session route.
//   card       — an agent prepares it as a card, the named person confirms, the server runs it as them; only routes
//                with an entry in services/delegableCardRoutes.ts (Phase 1: agent start and stop, lowering a
//                channel member's role)
//   assistant  — the person's own assistant runs it for them: exactly the writes of the owner-action table
//                (services/assistantOwnerActions.ts)
//   never      — neither; the default. Declared once per bucket in DELEGABLE_NEVER_ROWS, so a row names `delegable`
//                only when it is something else. `nonHuman` rows have no person to act for and carry no `delegable`.
// The structure test also holds the never-delegable list and the keyword and bucket rules that keep security-sensitive
// routes `never` (RFC 085 §3.1, §5); changing any of it, or making a route `card` or `assistant`, is Warden's review.
// This table is a test fixture: product code never imports it. At runtime only services/delegableCardRoutes.ts decides
// what a card may run (Tenny, #proj-apps:#62 ab83c67e).

import { appAgentApiRoutesOf, firstPartyAppAgentApis } from "@botiverse/raft-shared";

export type RouteAuthorityBucket =
  | "authorityTransition"
  | "cat1"
  | "cat2"
  | "cat3"
  | "channelLane"
  | "integrationLane"
  | "lineG"
  | "nonHuman"
  | "notAgentMachine"
  | "pure"
  | "readState93";

/** RFC 085 §4.1: whether an agent may hand this route to a person as a card, the person's assistant may run it, or neither. */
export type RouteDelegable = "card" | "assistant" | "never";

/** The buckets whose routes a person calls with their own session: every bucket but `nonHuman`. */
export type HumanSessionBucket = Exclude<RouteAuthorityBucket, "nonHuman">;

export type RouteClassification = { route: string; bucket: RouteAuthorityBucket; delegable?: RouteDelegable; reason: string };

/**
 * RFC 085 §4.1 `delegable: "never"`, declared once per human-session bucket with the exact number of its rows that take
 * it (each row without a `delegable` of its own). A new or removed human-session route changes a number here, so the
 * structure test stays red until its author has decided: leave the route `never` and change the number, or give its
 * row its own `delegable` (`assistant` with an owner-action entry, `card` with a delegableCardRoutes.ts entry).
 */
export const DELEGABLE_NEVER_ROWS: Readonly<Record<HumanSessionBucket, number>> = {
  authorityTransition: 3,
  // +1: POST /api/servers/:id/machines/:machineId/revoke-computer-key (from pure, #15305; removeMachines or live
  // attacher under the membership fence; with `delete: true` also deleteMachine and the disconnect after commit, as DELETE).
  cat1: 18,
  // -1: POST /api/agents/:id/migrate is `assistant` (the owner-action table's move_agent, confirm tier).
  // -1: POST /api/agents/:id/start is `card` (RFC 085 Phase 1, agent:start).
  cat2: 1,
  // -1: POST /api/agents/:id/stop is `card` (agent:stop).
  // +1: POST .../runtimes/:runtime/upgrade (changes the Computer's software: never delegable).
  // +2: POST .../runtimes/:runtime/install-plan and …/install (installs software on the Computer: never delegable).
  // +1: POST .../proc-jobs/stop (stops a process on the Computer: never delegable).
  // +1: POST .../computer-checks/refresh (runs the Computer's checks: never delegable).
  // +1: POST /api/agents/:id/workers/:worker/stop (a person stops a Worker on the Computer: never delegable).
  // +1: POST /api/agents/:id/voice/calls/:callId/feedback (#wg-call:#6: caller rates their own call: never delegable).
  cat3: 34,
  // -1: PATCH /api/channels/:id/members/:targetType/:memberId/role is `card`, its body held to role member (channel:remove_admin).
  channelLane: 6,
  // +1: PUT /api/integrations/clients/:clientId/server-vouch (every agent may use the App: never delegable).
  // +1: PUT /api/mcp/apps/:appId/server-vouch (the same for an MCP App).
  // +3: PUT /api/mcp/apps/:appId/members-can-connect, PUT /api/mcp/connections/:connectionId/agents,
  // DELETE /api/mcp/connections/:connectionId (RFC 087: whose account an agent acts as; never delegable).
  // +1: PUT /api/mcp/connections/:connectionId/agents/:agentId (RFC 087 §7.1: the Connect card's account choice).
  // +1: DELETE /api/mcp/connections/:connectionId/agents/:agentId (RFC 087 W6 follow-up #wg-apps-ux:#14: atomic single-agent take-back / unpin).
  // +2: PUT /api/integrations/agents/:agentId/apps/:clientId and PUT /api/integrations/installs/:installId/agent-access
  // (#proj-apps:#102: which agents an installed App reaches; never delegable).
  // +2: POST /api/integrations/clients/:clientId/release-notes and …/release-notes/:noteId/withdraw
  // (#proj-apps:#111: App-written text others read; never delegable).
  integrationLane: 46,
  lineG: 5,
  // -4: `assistant`: conversation mute, notification level, sidebar order (move, pin, arrange), save a message.
  // +2: DELETE /api/me/sessions/:familyId, POST /api/me/sessions/revoke-others (signing out one's own sign-ins: never delegable).
  // +8: the data export writes under /api/me/data-exports and /api/servers/:id/data-exports (copying data out: never delegable).
  // +1: PATCH /api/servers/:id/data-export-settings (the owner's switch letting members export context: never delegable).
  // +5: the app step-up routes under /api/auth/app-login/step-up (verifying a sign-in: never delegable).
  // +5: the Add Computer window's computer pairing: create, renew, cancel, status, approve (an approval of one's
  // own: never delegable).
  // +1: POST /api/channels/:id/connect-new-server (a member creates a server and connects it: channel content outside
  // the server, never delegable).
  // +1: POST /api/actions/:messageId/close (the person asked closes a question card without answering: their own
  // decision on a card an agent sent them, never delegable).
  // +1: POST /api/artifacts/:id/review/drafts/:draftId/send (#421: sending a person's own review draft on its own: never delegable).
  // +1: POST /api/push/registrations/:installationId/probe (#proj-mobile:#379: caller's own session-bound FCM reachability probe: never delegable).
  // +1: POST /api/voice/dictation/permits (#raft-feature-flag:#24: mints caller's own dictation permit against their daily quota, never delegable).
  // +1: POST /api/voice/dictation/feedback (#wg-call:#6: caller submits metrics/feedback for their own dictation session only, never delegable).
  // +1: POST /api/auth/reset-password/disconnect-preview (read only, by the emailed reset token: never delegable).
  // +1: a verified member discards their own draft upload on its originating server.
  notAgentMachine: 310,
  // -1: POST .../revoke-computer-key moved to cat1 (#15305: with `delete: true` it has DELETE's delete + disconnect effect).
  // +1: POST /api/agents/:id/migration/dismiss (closing a failed migration's card: never delegable).
  // +2: POST and DELETE /api/servers/:id/machines/:machineId/handover (hand over a Computer, #599 PR B: the
  // Attached by or revoke-key right designates or cancels, the designee declines; member rows FOR SHARE in user
  // id order, then the Computer row FOR UPDATE; one handover-row write and its audit row; notices after commit).
  // +1: PUT /api/servers/:id/machines/:machineId/worker-runtimes (Worker v1 step 2: the Computer's Owner or an owner/admin,
  // or any non-Guest member on a Public Computer; member rows FOR SHARE in user id order, then the machine row FOR UPDATE;
  // one computer_settings key write and its audit row; announced after commit).
  pure: 17,
  readState93: 1,
};

/** The adjudicated #91a / #93 lists (#wg-rbac:c18cdc5f). Changing one of these counts is a scope decision. */
export const PINNED_BUCKET_COUNTS: Readonly<Record<string, number>> = {
  // +1: POST /api/agents/:id/hosted-runtime/retry (fenced editAgents/creator provisioning-row write).
  // +1: POST /api/agents/:id/migration/confirm-hosted (migrateAgents/creator re-checked under the
  // actor fence inside the switch transaction; task #16).
  // +1: PUT /api/servers/:id/machines/:machineId/owner (Computer owner v1, #wg-rbac:#32: owner/admin, the
  // current owner, or the connector claiming a Public Computer, re-checked under the actor's and new owner's
  // membership row locks; one machine-row write and its audit row).
  // +1: PUT /api/agents/:id/external-setup-method (editAgents/creator; sets which connection instructions an
  // external agent's page shows first, one column, no credential or connection change; #wg-external-agent-ux:#2).
  // +1: PUT /api/agents/:id/voice-settings (Raft voice: editAgents/creator, never guest, under the fence;
  // two columns, whether people may ask or call the agent).
  // -1: POST .../revoke-computer-key moved to cat1 (#15305, Tenny).
  // +1: POST /api/agents/:id/migration/dismiss (migrateAgents/creator re-checked under the actor fence
  // inside the dismiss transaction; one display column and the revision on a terminal failed row).
  // +2: POST and DELETE /api/servers/:id/machines/:machineId/handover (hand over a Computer, #599 PR B: the
  // Attached by or revoke-key right designates or cancels, the designee declines; member rows FOR SHARE in user
  // id order, then the Computer row FOR UPDATE; one handover-row write and its audit row; notices after commit).
  // +1: PUT /api/servers/:id/machines/:machineId/worker-runtimes (Worker v1 step 2: the Computer's Owner or an owner/admin,
  // or any non-Guest member on a Public Computer; member rows FOR SHARE in user id order, then the machine row FOR UPDATE;
  // one computer_settings key write and its audit row; announced after commit).
  pure: 17,
  // +1: POST /api/agents/:id/archive/workspace (agent archive; fenced deleteAgents/creator write on the
  // archived agent).
  // +3: PUT /api/raftbench and the dedicated RaftBench agent create/assignment routes use
  // owner/admin and creator fences; provisioning and run delivery remain asynchronous.
  // +2: PATCH/DELETE /api/servers/:id/assistant (RFC 075 v4 my assistant; the caller is the creator,
  // rename and archive fenced like PATCH/DELETE /api/agents/:id).
  // -1: POST /api/agents/:id/assign-machine retired (reconciler step 14; /migrate is the only Computer change).
  // +1: POST /api/servers/:id/machines/:machineId/revoke-computer-key (from pure, #15305, Tenny: a route goes in the
  // bucket of its strongest effect; with `delete: true` it runs deleteMachine in the fenced transaction and
  // disconnects the machine after commit, as DELETE does).
  cat1: 18,
  cat2: 3,
  // +3: POST/DELETE /api/agents/:id/connections/:provider and POST …/confirm (editAgents or creator, never
  // guest; no route-level DB write besides the audit row; the effect is a provider call).
  // +2: PUT /api/agents/:id/connections/:provider and DELETE …/connectors/:connectorId (same, plus the
  // connector's creator or owner/admin).
  // +1: PUT /api/agents/:id/hosted-runtime/model (editAgents or creator; no Raft write; the effect is a
  // provider call).
  // +1: POST /api/agents/:id/interrupt-turn (same controlAgentRuntime/creator authority as stop; #10411).
  // +1: POST /api/agents/:id/subagents/:taskId/interrupt (same authority as interrupt-turn; #proj-runtime:#41).
  // +4: Computer runtime login/code/cancel/logout dispatch (#10487); no authority-row write.
  // +1: Qwen Code provider connect (runtime-auth connect-provider): same authority as the login,
  // relays the key to the Computer once, no authority-row write.
  // +1: POST /api/servers/:id/machines/:machineId/notify-agent-owners (removeMachines or live attacher;
  // posts a fixed system notice to other people's agents' owners; no authority-row write).
  // +1: POST /api/servers/:id/machines/:machineId/runtime-account-usage/:provider/limit-reset (Codex:
  // same authority as the logout; Claude: the attaching human only, since its account is usually theirs;
  // spends the runtime account's limit reset on the Computer, no authority-row write).
  // +1: POST .../runtime-account-usage/:provider/limit-resets/read (#14336; attaching human or
  // owner/admin, but a read with consent at the 5-hour limit, which can spend that reset, is the attaching
  // human only; reads which Claude limit resets the account holds on the Computer, no DB write; the rate
  // limiter keeps a counter).
  // +3: POST /api/agents/:id/voice/calls, …/:callId/token, …/:callId/hang-up (Raft voice calls: flag, may DM
  // the agent and read its status, voice_callable; token and hang-up the caller only; the effect is a holt-live
  // call, the only write the call's own row).
  // +1: POST /api/agents/:id/voice/calls/:callId/feedback (#wg-call:#6: caller of the call only; no DB write;
  // forwards rating/tags/note to holt-live /v1/feedback, blocked under RAFT_PRIVACY_MODE).
  // +1: POST /api/servers/:id/machines/:machineId/runtimes/:runtime/upgrade (behind runtime_upgrade_button;
  // same authority as the sign-in, attaching human or owner/admin; runs the runtime's own updater on the
  // Computer when a person asks, no DB write).
  // +2: POST .../runtimes/:runtime/install-plan and …/install (same authority as Upgrade, attaching human or
  // owner/admin; read the plan, then run the runtime's own installer on the Computer when a person confirms; the
  // install's only write is its audit row).
  // +1: POST /api/servers/:id/machines/:machineId/proc-jobs/stop (controlComputers or the live attacher, and an
  // agent the person may find; stops one raft proc job on the Computer, the only write its audit row).
  // +1: POST /api/servers/:id/machines/:machineId/computer-checks/refresh (the attaching human or editMachines, behind
  // computer_checks_v0; asks the Computer for one round of its fixed checks, 30 s per Computer; no DB write).
  // +1: POST /api/agents/:id/workers/:worker/stop (same authority as a sub-agent's Stop, behind worker_v1; stops one
  // of the agent's Workers on its Computer, the only write its audit row; docs/contracts/worker-snapshot.md).
  cat3: 35,
  // +1: POST /api/servers/:id/assistant (RFC 075 v4; any member creates their own assistant, no
  // capability; the removal race is line G like POST /api/agents).
  // +1: staging-only owner creates hosted Cindy (#10495); same create admission as POST /api/agents.
  lineG: 5,
  readState93: 1,
};

export const ROUTE_AUTHORITY_CLASSIFICATION: readonly RouteClassification[] = [
  { route: "POST /api/appsumo/webhook", bucket: "nonHuman", reason: "AppSumo signed raw-body webhook; unsigned setup probes cannot write or grant access" },
  { route: "POST /api/integrations/antiproton/approvals", bucket: "nonHuman", reason: "antiproton signed raw-body hint (Ed25519 under a configured key id, 300 s window); ids only, it triggers a pull with Raft's own provider token and grants nothing" },
  { route: "POST /api/appsumo/redemption/bind", bucket: "notAgentMachine", reason: "Server billing: authenticated human, browser-bound claim and current owner membership locked in the binding transaction; no Agent/Machine authority write" },
  { route: "POST /internal/agent-api/assistant/owner-artifact", bucket: "nonHuman", reason: "#proj-assistant:#31: a personal assistant's own credential publishes an Artifact as itself, a new one only into its DM with its current owner and a new version only of one it published that still lives there; Artifacts' publish (its checks, quota, notices); the owner's membership re-checked per request; no Agent/Machine authority write" },
  { route: "POST /internal/agent-api/assistant/owner-artifact/as-owner", bucket: "nonHuman", reason: "#proj-assistant:#33: a personal assistant's own credential publishes an Artifact as its owner (the owner from its own record), only while \"send as me\" is on, into a conversation the owner may post in now (not its own DM with the owner, a DM only while it may read DMs, never bridged) or a new version of one it published there; Artifacts' publish by the owner's rules; no Agent/Machine authority write" },
  { route: "POST /internal/agent-api/assistant/send-as-owner", bucket: "nonHuman", reason: "RFC 077: a personal assistant's own credential sends as its owner; the owner's live membership and post permission are re-checked per send; a dmWith DM is opened as the owner by the web's own Send DM rules (openDirectMessageForUser); no Agent/Machine authority write" },
  { route: "POST /internal/agent-api/assistant/forward-as-owner", bucket: "nonHuman", reason: "RFC 077: a personal assistant's own credential forwards as its owner by the web's forward rules (sources read, post and join re-checked as the owner, a new DM by Send DM's rules); no Agent/Machine authority write" },
  { route: "POST /internal/agent-api/assistant/check-state/import", bucket: "nonHuman", reason: "RFC 077 step 2c: a personal assistant's own credential reports its runtime's brief state; the live assistant link is re-resolved on every request" },
  { route: "POST /internal/agent-api/assistant/notify", bucket: "nonHuman", reason: "RFC 077 step 2: a personal assistant's own credential answers a Raft check; Raft re-resolves the live assistant link and only messages the assistant's own DM with its owner" },
  { route: "POST /internal/agent-api/assistant/contact-rules", bucket: "nonHuman", reason: "RFC 077 step 1: a personal assistant's own credential keeps its owner's contact settings; every request re-resolves the live assistant link and the owner's visibility" },
  { route: "DELETE /internal/agent-api/assistant/contact-rules/:ruleId", bucket: "nonHuman", reason: "RFC 077 step 1: a personal assistant's own credential keeps its owner's contact settings; every request re-resolves the live assistant link and the owner's visibility" },
  { route: "PATCH /internal/agent-api/assistant/owner-settings", bucket: "nonHuman", reason: "a personal assistant's own credential changes its owner's own settings (theme in this server, UI language, time zone); every request re-resolves the live assistant link; audited" },
  { route: "PUT /internal/agent-api/assistant/contact-settings", bucket: "nonHuman", reason: "RFC 077 step 1: a personal assistant's own credential keeps its owner's contact settings; every request re-resolves the live assistant link and the owner's visibility" },
  { route: "POST /internal/agent-api/assistant/contact-rules/import", bucket: "nonHuman", reason: "RFC 077 step 1: a personal assistant's own credential keeps its owner's contact settings; every request re-resolves the live assistant link and the owner's visibility" },
  { route: "POST /internal/agent-api/assistant/told", bucket: "nonHuman", reason: "RFC 077 step 1: a personal assistant's own credential keeps its owner's contact settings; every request re-resolves the live assistant link and the owner's visibility" },
  { route: "PUT /api/oauth/link-preview", bucket: "nonHuman", reason: "App client credentials select its own link renderer; domain verification and registry writes do not grant Agent/Machine authority" },
  { route: "DELETE /api/oauth/link-preview", bucket: "nonHuman", reason: "App client credentials select its own link renderer; domain verification and registry writes do not grant Agent/Machine authority" },
  { route: "PUT /oidc/:server/api/oauth/link-preview", bucket: "nonHuman", reason: "App client credentials select its own link renderer; domain verification and registry writes do not grant Agent/Machine authority" },
  { route: "DELETE /oidc/:server/api/oauth/link-preview", bucket: "nonHuman", reason: "App client credentials select its own link renderer; domain verification and registry writes do not grant Agent/Machine authority" },
  { route: "PUT /api/oauth/link-preview/encryption-key", bucket: "nonHuman", reason: "RFC 086 §5.2: only the App's own Basic client credentials set or remove its card encryption public key on its own link-preview registration row (FOR UPDATE) and audit it; no session, Server admin or Agent/Machine authority" },
  { route: "DELETE /api/oauth/link-preview/encryption-key", bucket: "nonHuman", reason: "RFC 086 §5.2: only the App's own Basic client credentials set or remove its card encryption public key on its own link-preview registration row (FOR UPDATE) and audit it; no session, Server admin or Agent/Machine authority" },
  { route: "PUT /oidc/:server/api/oauth/link-preview/encryption-key", bucket: "nonHuman", reason: "registered by the server-scoped OAuth mount but refused there (not in OIDC_SCOPED_ROUTES, 404); the unscoped route sets or removes an App's own card encryption key; no Agent/Machine authority" },
  { route: "DELETE /oidc/:server/api/oauth/link-preview/encryption-key", bucket: "nonHuman", reason: "registered by the server-scoped OAuth mount but refused there (not in OIDC_SCOPED_ROUTES, 404); the unscoped route sets or removes an App's own card encryption key; no Agent/Machine authority" },
  { route: "POST /api/oauth/link-preview/card-updates", bucket: "nonHuman", reason: "RFC 076 §6.5: an App's client credentials (enabled, re-read FOR SHARE) record one terminal update of its own interactive link card operation on the update token's bindings alone; writes only link_card_* rows; no Agent/Machine authority" },
  { route: "POST /oidc/:server/api/oauth/link-preview/card-updates", bucket: "nonHuman", reason: "registered by the server-scoped OAuth mount but refused there (not in OIDC_SCOPED_ROUTES, 404); the unscoped route records an App's terminal update; no Agent/Machine authority" },
  { route: "POST /api/oauth/link-preview/changed", bucket: "nonHuman", reason: "link_card.changed: an App's client credentials (enabled) name changed objects of its own; writes only Redis coalescing windows and sends content-free nudges to that App's recent readers; no Agent/Machine authority" },
  { route: "POST /oidc/:server/api/oauth/link-preview/changed", bucket: "nonHuman", reason: "registered by the server-scoped OAuth mount but refused there (not in OIDC_SCOPED_ROUTES, 404); the unscoped route takes an App's changed objects; no Agent/Machine authority" },
  { route: "PUT /api/raftbench/readers/:agentId", bucket: "cat1", reason: "human server owner/admin fenced at commit; explicit agent finding reader grant, append-only audit" },
  { route: "PUT /api/raftbench", bucket: "cat1", reason: "human owner/admin locked at commit; dedicated member-agent creation uses createAgent actor fence; no Computer binding or model tools" },
  { route: "POST /api/raftbench/agents", bucket: "cat1", reason: "human owner/admin locked at commit; dedicated agent creation uses createAgent actor fence; provider provisioning runs asynchronously" },
  { route: "PUT /api/raftbench/findings/:id/feedback", bucket: "cat1", reason: "human owner/admin fenced at commit; locked configuration revision and live sources checked; exact finding version required" },
  { route: "PUT /api/raftbench/assignment", bucket: "cat1", reason: "human owner/admin and server/config revision locked at commit; dedicated agent grant and prior credential revocation precede asynchronous run delivery" },
  { route: "DELETE /api/agents/:id", bucket: "cat1", reason: "deleteAgents or creator; deleteAgent (archive) fenced; stop-before-delete and workspace-op dispatch effects open in #93" },
  { route: "DELETE /api/agents/:id/connections/:provider", bucket: "cat3", reason: "editAgents or creator, never guest; no Raft authority write (audit row only); the provider detaches the agent from its connector" },
  { route: "DELETE /api/agents/:id/connections/:provider/connectors/:connectorId", bucket: "cat3", reason: "editAgents or creator of the agent AND creator or owner/admin of the connector, never guest; no Raft authority write (audit row only); the provider disconnects the tenant connector" },
  { route: "DELETE /api/agents/:id/credentials/:credentialId", bucket: "pure", reason: "issueAgentCredentials or creator; agent credential revoke" },
  { route: "DELETE /api/attachments/:id/draft", bucket: "notAgentMachine", reason: "verified human member discards their own pending attachment reservation on its originating server; the transaction preserves sent attachments" },
  { route: "DELETE /api/attachments/^\\/upload-sessions\\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\/?$/i", bucket: "notAgentMachine", reason: "attachments / share artifacts" },
  { route: "DELETE /api/auth/identities/:provider", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "DELETE /api/channels/:id", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "DELETE /api/channels/:id/members/agent/:memberId", bucket: "channelLane", reason: "channel removeChannelMembers capability under withLockedChannelActorCapability (DM participant for DMs); out of scope: channel authority lane (lib/channelActorPermissions.ts, Guest RBAC foundation); channel capability, not Server membership or Agent relationship authority" },
  { route: "DELETE /api/channels/:id/members/user/:memberId", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "DELETE /api/channels/saved/:messageId", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "DELETE /api/channels/threads/:threadChannelId/followers/agents/:agentId", bucket: "channelLane", reason: "thread author or channel manager; thread follower state; out of scope: channel authority lane (lib/channelActorPermissions.ts, Guest RBAC foundation); channel capability, not Server membership or Agent relationship authority" },
  { route: "DELETE /api/integrations/clients/:clientId", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "DELETE /api/integrations/clients/:clientId/app-notifications/webhook", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "DELETE /api/integrations/clients/:clientId/logo", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "DELETE /api/integrations/clients/:clientId/share-links/:linkId", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "DELETE /api/integrations/marketplace/:clientId/install", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "DELETE /api/mcp/apps/:appId", bucket: "notAgentMachine", reason: "manageIntegrations capability; deletes an MCP App (Server-level config; its Connections and assignments cascade)" },
  { route: "DELETE /api/mcp/apps/:appId/logo", bucket: "notAgentMachine", reason: "manageIntegrations capability; clears an MCP App's logo (Server-level App profile), no Agent/Machine relationship" },
  { route: "DELETE /api/mcp/apps/:appId/connections/:connectionId", bucket: "notAgentMachine", reason: "same rule as DELETE /api/mcp/connections/:connectionId: a shared MCP Connection by manageIntegrations, a member's own by its owner or manageExternalAuth (revoke, the owner told), authorized under the membership fence before its OAuth tokens go; a person's own session; audited; Agents pinned to a deleted shared one are refused (dead-pin rule), no Agent/Machine authority write" },
  { route: "DELETE /api/mcp/connections/:connectionId", bucket: "integrationLane", reason: "RFC 087 revoke: a member's own MCP Connection by its owner or manageExternalAuth, a shared one by manageIntegrations, re-checked under the caller's membership row lock; a person's own session only (refuses an assistant acting as its owner and a card dispatch); OAuth tokens deleted first (Disconnect's helper), then the row, its personal grants cascade; audited; no Agent-relation authority" },
  { route: "DELETE /api/mcp/connections/:connectionId/agents/:agentId", bucket: "integrationLane", reason: "RFC 087 W6 follow-up (#wg-apps-ux:#14): atomic single-agent take-back / unpin (setMcpConnectionAgents remove); a member's own MCP Connection by its owner only (flag on, a member not a guest, an agent they can find; keeps all other grants intact), a shared one by manageExternalAuth (unpins only if pinned here; default and enabled untouched), under the caller's membership fence; a person's own session only; audited; no Agent-relation authority" },
  { route: "DELETE /api/mcp/apps/:appId/connections/:connectionId/oauth", bucket: "integrationLane", reason: "Managed MCP per-Connection OAuth disconnect; same lane as DELETE /api/mcp/servers/:mcpServerId/oauth. Predicate, under the membership fence: a shared Connection, server capabilities manageIntegrations and manageExternalAuth (owner/admin); a member's own (RFC 087), its owner or manageExternalAuth (revoke: audited, the owner told), a person's own session; no Agent-relation authority" },
  { route: "DELETE /api/mcp/servers/:mcpServerId", bucket: "notAgentMachine", reason: "manageIntegrations capability; Server-level MCP server config" },
  { route: "DELETE /api/mcp/servers/:mcpServerId/oauth", bucket: "integrationLane", reason: "Managed MCP OAuth disconnect: confirmed removal/demotion race, fix #proj-backend-general task #165, audit task #164. Predicate: server capability manageExternalAuth (owner/admin); no Agent-relation authority" },
  { route: "DELETE /api/messages/:messageId/reactions", bucket: "notAgentMachine", reason: "message content" },
  { route: "DELETE /api/push/registrations/:installationId", bucket: "notAgentMachine", reason: "caller's own push / notification device registration" },
  { route: "DELETE /api/push/subscribe", bucket: "notAgentMachine", reason: "caller's own push / notification device registration" },
  { route: "DELETE /api/servers/:id", bucket: "notAgentMachine", reason: "owner soft-deletes the Server; no Agent/Machine/Computer rows written" },
  { route: "DELETE /api/servers/:id/invites/:inviteId", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "DELETE /api/servers/:id/join-links/:linkId", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "DELETE /api/servers/:id/machines/:machineId", bucket: "cat1", reason: "removeMachines or live attacher; deleteMachine fenced; Computer disconnect effect open in #93" },
  { route: "DELETE /api/servers/:id/machines/:machineId/workspaces/:directoryName", bucket: "cat3", reason: "orchestrator workspace delete only; #93 runtime command chain" },
  { route: "DELETE /api/servers/:id/members/:memberId", bucket: "authorityTransition", reason: "member removal: the DELETE on server_members that fenced writes linearize against" },
  { route: "DELETE /api/slack-bridge/provisioning/channel-pairs", bucket: "notAgentMachine", reason: "Slack bridge configuration / ingress" },
  { route: "DELETE /api/tasks/:taskId", bucket: "notAgentMachine", reason: "task board state" },
  { route: "DELETE /internal/agent-api/attachment-upload-sessions/:uploadId", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "DELETE /internal/agent-api/channels/:channelId/members", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "DELETE /internal/agent-api/messages/:msgId/reactions", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "DELETE /internal/agent-api/push-webhook", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "DELETE /internal/runtime-provider/:kind/agents/:agentId/push-webhook", bucket: "nonHuman", reason: "runtime provider principal: the deployment provisioning token for the agent's provision target, constant-time compared (routes/runtimeProviderControl.ts); no human Server authority; audited" },
  { route: "DELETE /internal/agent-api/reminders/:reminderId", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "DELETE /internal/agent/:id/channels/:channelId/members", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "DELETE /internal/agent/:id/messages/:messageId/reactions", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "DELETE /internal/agent/:id/reminders/:reminderId", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "DELETE /internal/computer/runners/:agentId/credentials/:credentialId", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "PATCH /api/servers/:id/assistant", bucket: "cat1", reason: "RFC 075 v4 my assistant rename: the caller's own assistant (creator), updateAgent under withFencedAgentAuthority(editAgents)" },
  { route: "DELETE /api/servers/:id/assistant", bucket: "cat1", reason: "RFC 075 v4 my assistant delete: the caller's own assistant (creator), archive under the same fence as DELETE /api/agents/:id" },
  { route: "DELETE /api/servers/:id/assistant/delegated/:messageId", bucket: "notAgentMachine", reason: "RFC 077: the author (owner) retracts their own delegated message; message content write only, no Agent/Machine authority" },
  { route: "POST /api/servers/:id/assistant/wechat/attempts", bucket: "notAgentMachine", reason: "WeChat bridge: the caller starts binding their own WeChat to their own assistant's DM (a QR attempt row); no Agent/Machine authority write" },
  { route: "POST /api/servers/:id/assistant/wechat/attempts/:attemptId/poll", bucket: "notAgentMachine", reason: "WeChat bridge: the caller's own QR attempt, from the browser that started it (cookie), one poll at a time; on confirmation spends it and stores the caller's own binding to their own assistant's DM; no Agent/Machine authority write" },
  { route: "DELETE /api/servers/:id/assistant/wechat/binding", bucket: "notAgentMachine", reason: "WeChat bridge: the caller deletes their own WeChat binding (and its token); no Agent/Machine authority write" },
  { route: "POST /api/servers/:id/assistant", bucket: "lineG", reason: "RFC 075 v4 my assistant create: any member, for themselves only; no creator relation yet; removal race is #93 line G like POST /api/agents" },
  { route: "PATCH /api/agents/:id", bucket: "cat1", reason: "editAgents/creator + role (a personal assistant: its owner only, decideAgentResourceAuthority); role change and updateAgent fenced; resetAgent effect open in #93" },
  { route: "PATCH /api/auth/me", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "PUT /api/auth/me/avatar-recipe", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "PATCH /api/channels/:id", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "PATCH /api/channels/:id/members/:targetType/:memberId/role", bucket: "channelLane", delegable: "card", reason: "changeChannelMemberRoles evaluated under channel + membership row locks; out of scope: channel authority lane (lib/channelActorPermissions.ts, Guest RBAC foundation); channel capability, not Server membership or Agent relationship authority" },
  { route: "PATCH /api/channels/:id/message-display-settings", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "PATCH /api/channels/:id/notification-settings", bucket: "notAgentMachine", delegable: "assistant", reason: "channel / thread / inbox state" },
  { route: "PATCH /api/integrations/clients/:clientId", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "PATCH /api/mcp/apps/:appId", bucket: "notAgentMachine", reason: "manageIntegrations capability; MCP App profile, endpoint and on/off (Server-level config)" },
  { route: "PATCH /api/mcp/apps/:appId/connections/:connectionId", bucket: "notAgentMachine", reason: "a shared MCP App Connection: manageIntegrations capability, renames or re-keys it; a member's own (RFC 087): its owner only, rename only, a person's own session; Server-level config" },
  { route: "PATCH /api/mcp/servers/:mcpServerId", bucket: "notAgentMachine", reason: "manageIntegrations capability; Server-level MCP server config" },
  { route: "PATCH /api/servers/:id", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PATCH /api/servers/:id/labs/access", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PATCH /api/servers/:id/machines/:machineId", bucket: "pure", reason: "editMachines or live attacher; machine row update" },
  { route: "PATCH /api/servers/:id/members/:memberId", bucket: "authorityTransition", reason: "role transition: the FOR UPDATE + UPDATE on server_members that fenced writes linearize against" },
  { route: "PATCH /api/me/notification-settings", bucket: "notAgentMachine", reason: "caller's own account notification settings" },
  { route: "POST /api/me/account/deletion", bucket: "notAgentMachine", reason: "caller's own account: schedules its deletion after re-authentication; revokes the caller's own sessions and keys and stops the agents the caller created or owns as assistants (no membership or relationship authority over someone else's Agent / Machine)" },
  { route: "DELETE /api/me/account/deletion", bucket: "notAgentMachine", reason: "caller's own account: cancels its scheduled deletion" },
  { route: "DELETE /api/me/account/deletion/requests/:requestId", bucket: "notAgentMachine", reason: "caller’s own account: cancels only the identified deletion request; no Agent / Machine authority" },
  { route: "DELETE /api/me/sessions/:familyId", bucket: "notAgentMachine", reason: "caller's own account: signs out one of the caller's own other full sign-ins (same 404 for any other id), after re-authentication and two-step step-up; reason lost_device also revokes what that sign-in itself approved or issued through the security-revoke cascade; no membership or relationship authority over someone else's Agent / Machine" },
  { route: "DELETE /api/me/app-logins/:clientId", bucket: "notAgentMachine", reason: "caller's own account (RFC 079 phase 3a per-app revoke): denies the caller's own open Login with Raft requests and revokes the caller's own tokens and consents for one App, on every Server and none; only removes access; no membership or relationship authority over an Agent / Machine" },
  { route: "POST /api/me/sessions/revoke-others", bucket: "notAgentMachine", reason: "caller's own account: signs out every other full sign-in of the caller (device sign-ins kept), after re-authentication and two-step step-up; reason lost_device also revokes what the caller's revoked sign-ins approved or issued through the security-revoke cascade; no membership or relationship authority over someone else's Agent / Machine" },
  { route: "POST /api/me/account/deletion/email-code", bucket: "notAgentMachine", reason: "caller's own account: emails the code that confirms its deletion" },
  { route: "POST /api/me/data-exports", bucket: "notAgentMachine", reason: "caller's own data: queues a personal export of it after re-authentication on a web sign-in at least a day old (no agent key, CLI or device session); no membership or relationship authority over an Agent / Machine" },
  { route: "POST /api/me/data-exports/email-code", bucket: "notAgentMachine", reason: "caller's own account: emails the code that confirms a data export" },
  { route: "DELETE /api/me/data-exports/:exportId", bucket: "notAgentMachine", reason: "caller's own data export: deletes it and its archive (a running one stops)" },
  { route: "POST /api/me/data-exports/:exportId/download", bucket: "notAgentMachine", reason: "caller's own data export: a 5-minute download link (or the bytes) for its archive, identity re-checked; writes only the download time" },
  { route: "POST /api/servers/:id/data-exports", bucket: "notAgentMachine", reason: "exportServerData (owner only): queues an export of the server's public channels after re-authentication on a web sign-in at least a day old; no Agent / Machine authority" },
  { route: "POST /api/servers/:id/data-exports/email-code", bucket: "notAgentMachine", reason: "caller's own account: emails the code that confirms a server data export (exportServerData)" },
  { route: "DELETE /api/servers/:id/data-exports/:exportId", bucket: "notAgentMachine", reason: "the caller's own server data export: deletes it and its archive (a running one stops)" },
  { route: "POST /api/servers/:id/data-exports/:exportId/download", bucket: "notAgentMachine", reason: "the caller's own server data export: a 5-minute download link (or the bytes), exportServerData re-checked; writes only the download time" },
  { route: "POST /api/me/account/deletion/notify-agent-owners", bucket: "notAgentMachine", reason: "caller's own account: posts a fixed system notice to the owners of other people's agents bound to the caller's own live Computers, asking them to move those agents; changes no agent, machine or binding (no membership or relationship authority over someone else's Agent / Machine)" },
  { route: "PATCH /api/push/registrations/:installationId", bucket: "notAgentMachine", reason: "caller's own push / notification device registration" },
  { route: "PUT /api/notification-levels", bucket: "notAgentMachine", delegable: "assistant", reason: "caller's own notification level (server / channel / thread follow); membership and read access re-checked" },
  { route: "PATCH /api/servers/:id/notification-settings", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PATCH /api/servers/:id/appearance-settings", bucket: "notAgentMachine", reason: "the member's own theme in this server" },
  { route: "PATCH /api/servers/:id/onboarding-settings", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PATCH /api/servers/:id/public-search", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PATCH /api/servers/:id/public-visibility", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PATCH /api/servers/:id/sidebar-order", bucket: "notAgentMachine", delegable: "assistant", reason: "Server settings, invites, join links, ordering" },
  { route: "PATCH /api/servers/:id/data-export-settings", bucket: "notAgentMachine", reason: "exportServerData (owner only): the server's switch letting members' personal data exports include other people's messages; no Agent / Machine authority" },
  { route: "PATCH /api/servers/:id/product-analytics-settings", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PATCH /api/servers/:id/translation-settings", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PUT /api/servers/:id/sso/connection", bucket: "notAgentMachine", reason: "SSO settings (RFC 083): manageSso / editServerSettings, no Agent or Machine authority" },
  { route: "DELETE /api/servers/:id/sso/connection", bucket: "notAgentMachine", reason: "SSO settings (RFC 083): manageSso / editServerSettings, no Agent or Machine authority" },
  { route: "PATCH /api/servers/:id/sso/rules", bucket: "notAgentMachine", reason: "SSO settings (RFC 083): manageSso / editServerSettings, no Agent or Machine authority" },
  { route: "POST /api/servers/:id/sso/test", bucket: "notAgentMachine", reason: "SSO settings (RFC 083): manageSso / editServerSettings, no Agent or Machine authority" },
  { route: "POST /api/servers/:id/sso/domains", bucket: "notAgentMachine", reason: "SSO settings (RFC 083): manageSso / editServerSettings, no Agent or Machine authority" },
  { route: "POST /api/servers/:id/sso/domains/:domainId/verify", bucket: "notAgentMachine", reason: "SSO settings (RFC 083): manageSso / editServerSettings, no Agent or Machine authority" },
  { route: "DELETE /api/servers/:id/sso/domains/:domainId", bucket: "notAgentMachine", reason: "SSO settings (RFC 083): manageSso / editServerSettings, no Agent or Machine authority" },
  { route: "POST /api/servers/:id/agent-context-view-grants", bucket: "notAgentMachine", reason: "#wg-ax:#15 View Context grant: owner/admin only, behind agent_context_view_v0; writes one grant row and its audit row, no Agent/Machine authority; a grant does nothing by itself: every use re-checks the granter's canViewAgentContext, so a demotion racing the grant cannot outlive the demotion" },
  { route: "DELETE /api/servers/:id/agent-context-view-grants/:grantId", bucket: "notAgentMachine", reason: "#wg-ax:#15 View Context grant revoke: the grant's granter or an owner/admin, behind agent_context_view_v0; sets revoked_at (idempotent) and audits; only removes access, no Agent/Machine authority" },
  { route: "PATCH /api/servers/order", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PATCH /api/tasks/:taskId", bucket: "notAgentMachine", reason: "channel member who may post; task title/description" },
  { route: "PATCH /api/tasks/:taskId/assignee", bucket: "notAgentMachine", reason: "assignTasks (a Guest: its bound channel) + channel write; task board state" },
  { route: "PATCH /api/tasks/:taskId/claim", bucket: "notAgentMachine", reason: "task board state" },
  { route: "PATCH /api/tasks/:taskId/status", bucket: "notAgentMachine", reason: "task board state" },
  { route: "PATCH /api/tasks/:taskId/unclaim", bucket: "notAgentMachine", reason: "task board state" },
  { route: "PATCH /internal/agent-api/apps/:appId/config", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "PATCH /internal/agent-api/channels/:channelId", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "PATCH /internal/agent-api/labs/access", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "PATCH /internal/agent-api/reminders/:reminderId", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "PATCH /internal/agent-api/server", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "PATCH /internal/agent/:id/channels/:channelId", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "PATCH /internal/agent/:id/reminders/:reminderId", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "PATCH /internal/agent/:id/server", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /^\\/api\\/message-translations:batch$/", bucket: "notAgentMachine", reason: "message content" },
  { route: "POST /api/actions/:messageId/close", bucket: "notAgentMachine", reason: "a person who may answer a question card closes it without answering, or a host owner/admin declines a channel:invite_external card (conditional card state update under the card's source lock); no Agent/Machine authority write" },
  { route: "POST /api/actions/:messageId/event", bucket: "notAgentMachine", reason: "action card client telemetry event under channel read access" },
  { route: "POST /api/actions/:messageId/execute", bucket: "integrationLane", reason: "integration:approve_agent_login kind: confirmed race, fix #proj-backend-general task #165 (audit #164), predicate manageExternalAuth. install / register / recover integration kinds: confirmed unlocked in-transaction membership races, fix #proj-backend-general task #168, audit #167. agent:create / channel:add_member need a dialog and write nothing" },
  { route: "POST /api/actions/:messageId/mark-executed", bucket: "notAgentMachine", reason: "records card state; the create itself is POST /api/agents (line G)" },
  { route: "POST /api/actions/:messageId/reconfirm", bucket: "notAgentMachine", reason: "action card confirmation under card and channel write checks" },
  { route: "POST /api/actions/migration-export", bucket: "notAgentMachine", reason: "always 410; no write" },
  { route: "POST /api/actions/seat-requests", bucket: "notAgentMachine", reason: "task #10: a member posts a seat request card to an owner in their DM; no Agent/Machine authority write" },
  { route: "POST /api/actions/upgrade-requests", bucket: "notAgentMachine", reason: "task #10: a member of a Free server posts a plan:upgrade card to an owner; no Agent/Machine authority write" },
  { route: "POST /api/actions/:messageId/send-create-agent-card", bucket: "notAgentMachine", reason: "task #10: an owner who can see a done agent seat request posts one agent:create card (requester_user_id = the owner, name from the outcome) in that request's DM; the agent itself is created later through POST /api/agents (line G); no Agent/Machine authority write" },
  { route: "POST /api/actions/:messageId/seats-added", bucket: "notAgentMachine", reason: "task #10: an owner completes a seat request once the seats count (conditional state update); its invites go through createInvite and a Guest promotion through transitionMemberRole (the fenced authority transition), as that owner; nothing is done as the asker; no Agent/Machine authority write" },
  { route: "POST /api/actors/resolve", bucket: "notAgentMachine", reason: "read-only batched display identity (name, avatar, home Server) under requireServer; never guest; writes no row" },
  { route: "POST /api/voice/dictation/permits", bucket: "notAgentMachine", reason: "Composer voice dictation (voice_dictation_v1): authenticated non-guest server member under requireServer; mints a single-use 60s holt-live dictation permit metered against the caller's own daily quota bucket on this server; no Agent/Machine authority write" },
  { route: "POST /api/voice/dictation/feedback", bucket: "notAgentMachine", reason: "Composer voice dictation quality metrics & feedback (#wg-call:#6): authenticated non-guest server member under requireServer; verifies server-recorded ownership of the caller's own dictation permit sessionId, strips samples off-flag, blocks under RAFT_PRIVACY_MODE, and forwards to holt-live /v1/feedback; no Agent/Machine authority write" },
  { route: "POST /api/agent/login", bucket: "nonHuman", reason: "bootstrap-token exchange (env-gated); caller holds no human session" },
  { route: "POST /api/agents", bucket: "lineG", reason: "createAgents capability only, no creator relation yet; removal/demotion race is #93 line G" },
  { route: "POST /api/agents/:id/connections/:provider", bucket: "cat3", reason: "editAgents or creator, never guest; with connectorId (reconnect in place) also creator or owner/admin of the connector; no Raft authority write (audit row only); starts the provider-owned OAuth flow bound to the caller" },
  { route: "POST /api/agents/:id/connections/:provider/confirm", bucket: "cat3", reason: "editAgents or creator re-checked at confirm, never guest; no Raft authority write (audit row only); provider attaches only for the session user who initiated" },
  { route: "POST /api/agents/:id/hosted-runtime/retry", bucket: "pure", reason: "editAgents or creator; provisioning-row requeue fenced; provider call runs later in the provisioning worker" },
  { route: "POST /api/agents/:id/avatar", bucket: "cat1", reason: "editAgents or creator; avatar row write fenced; cache/runtime effect open in #93" },
  { route: "POST /api/agents/:id/bootstrap-tokens", bucket: "pure", reason: "issueAgentCredentials or creator; bootstrap token mint" },
  { route: "POST /api/agents/:id/credentials", bucket: "pure", reason: "issueAgentCredentials or creator; agent credential mint" },
  { route: "PUT /api/agents/:id/voice-settings", bucket: "pure", reason: "Raft voice: flag + editAgents or creator (a personal assistant: its owner), never guest; whether people may ask or call the agent (voice_askable / voice_callable); no credential or connection change" },
  { route: "PUT /api/agents/:id/external-setup-method", bucket: "pure", reason: "editAgents or creator; which connection instructions an external agent's page shows first (#wg-external-agent-ux:#2); no credential or connection change" },
  { route: "POST /api/agents/:id/archive/workspace", bucket: "cat1", reason: "deleteAgents or creator of the archived agent (plus controlComputers or Computer creator for a named Computer); op request fenced; Computer dispatch effect open in #93" },
  { route: "POST /api/agents/:id/migrate", bucket: "cat2", delegable: "assistant", reason: "migration admission and effect both not linearized; #93 line C" },
  { route: "POST /api/agents/:id/migration/dismiss", bucket: "pure", reason: "migrateAgents or creator re-checked under the actor membership fence inside the dismiss transaction; one display column (notice_dismissed_at) and the revision on a terminal failed row; no runtime effect" },
  { route: "POST /api/agents/:id/migration/confirm-hosted", bucket: "pure", reason: "migrateAgents or creator re-checked under the actor membership fence inside the hosted switch transaction (runtime -> external, provisioning row); provider call runs later in the provisioning worker" },
  { route: "POST /api/agents/:id/migration/cancel", bucket: "cat2", reason: "migration cancellation admission and effect both not linearized; #93 line C" },
  { route: "POST /api/agents/:id/onboarding-identity-adoption", bucket: "pure", reason: "editAgents or creator; official onboarding identity adoption write" },
  { route: "POST /api/agents/:id/reset", bucket: "cat3", reason: "controlAgentRuntime or creator (a personal assistant: its owner only); orchestrator reset only; #93 runtime command chain" },
  { route: "POST /api/agents/:id/start", bucket: "cat2", delegable: "card", reason: "auto-start migration completion admission and effect not linearized; #93 line C. A personal assistant: its owner only; lifting an admin pause is fenced (withFencedAgentAuthority)" },
  { route: "POST /api/agents/:id/stop", bucket: "cat3", delegable: "card", reason: "stopAgents (owner/admin) or creator; orchestrator stop only; #93 runtime command chain. A personal assistant: its owner stops the turn; a server owner/admin pauses it, the pause re-decided under the actor membership fence (stopAssistant), and the owner is told" },
  { route: "POST /api/agents/:id/voice/calls", bucket: "cat3", reason: "Raft voice calls (agent_voice_v1): a non-guest who may DM the agent and read its status, voice_callable, re-read live; writes only the call's own row; the effect is a holt-live session speaking as the agent" },
  { route: "POST /api/agents/:id/voice/calls/:callId/token", bucket: "cat3", reason: "Raft voice calls: the caller of a running call, with the start rule re-read; no DB write; a new holt-live room token" },
  { route: "POST /api/agents/:id/voice/calls/:callId/hang-up", bucket: "cat3", reason: "Raft voice calls: the caller only; no DB write; asks holt-live to stop the session (its ended callback finishes the call)" },
  { route: "POST /api/agents/:id/voice/calls/:callId/feedback", bucket: "cat3", reason: "Raft voice calls (#wg-call:#6): the caller of the call only; no DB write; blocked under RAFT_PRIVACY_MODE; forwards rating/tags/note to holt-live /v1/feedback with server-recorded trace_id" },
  { route: "POST /api/agents/:id/interrupt-turn", bucket: "cat3", reason: "controlAgentRuntime or creator (a personal assistant: its owner only, no admin exception); turn interrupt only, agent keeps running; #10411" },
  { route: "POST /api/agents/:id/workers/:worker/stop", bucket: "cat3", reason: "controlAgentRuntime or creator (a personal assistant: its owner only), behind worker_v1; Computer command dispatch (stop one Worker by agent and name, the stopper's handle from the session; the conversation goes back to the agent), agent.worker_stopped audit row only; docs/contracts/worker-snapshot.md" },
  { route: "POST /api/agents/:id/subagents/:taskId/interrupt", bucket: "cat3", reason: "controlAgentRuntime or creator (a personal assistant: its owner only); stops one sub-agent's turn, the agent keeps running; #proj-runtime:#41" },
  { route: "POST /api/announcements/:id/dismiss", bucket: "notAgentMachine", reason: "product announcements / release notes" },
  { route: "POST /api/app-installation/agent-reminder-messages", bucket: "nonHuman", reason: "App installation credential (official app with agent_reminder_write); no human session, no Agent/Machine relationship authority" },
  { route: "POST /api/attachments/:id/comments", bucket: "notAgentMachine", reason: "attachments / share artifacts" },
  { route: "POST /api/attachments/^\\/upload-sessions\\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\/complete\\/?$/i", bucket: "notAgentMachine", reason: "attachments / share artifacts" },
  { route: "POST /api/attachments/upload", bucket: "notAgentMachine", reason: "attachments / share artifacts" },
  { route: "POST /api/attachments/upload-sessions", bucket: "notAgentMachine", reason: "attachments / share artifacts" },
  { route: "POST /api/attachments/urls", bucket: "notAgentMachine", reason: "attachments / share artifacts" },
  { route: "POST /api/auth/:provider/callback", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/:provider/complete", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/sso/complete", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/sso/saml/acs/:connectionId", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/sso/discover", bucket: "notAgentMachine", reason: "SSO discovery by email domain (RFC 083 §5.1): display names and opaque start links only" },
  { route: "POST /api/auth/:provider/link/start", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/accept-invite", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/account-deletion/cancel", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/app-login/complete", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/app-login/requests/:id/approve", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/app-login/requests/:id/deny", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/app-login/start", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/app-login/step-up/start", bucket: "notAgentMachine", reason: "caller's own app sign-in asks to be verified on the web (appStepUpService.ts); binds the request to that sign-in and person" },
  { route: "POST /api/auth/app-login/step-up/complete", bucket: "notAgentMachine", reason: "caller's own app sign-in redeems its step-up code (same sign-in and person, PKCE); marks only that sign-in verified" },
  { route: "POST /api/auth/app-login/step-up/requests/:id/options", bucket: "notAgentMachine", reason: "public, keyed by the step-up request: passkey options for the request's person only" },
  { route: "POST /api/auth/app-login/step-up/requests/:id/verify", bucket: "notAgentMachine", reason: "public, keyed by the step-up request: a passkey of the request's person approves it; issues a code only to the app's return URI" },
  { route: "POST /api/auth/app-login/step-up/requests/:id/cancel", bucket: "notAgentMachine", reason: "public, keyed by the step-up request: cancels it; grants nothing" },
  { route: "POST /api/auth/device/approve", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/servers/:id/computer-pairings", bucket: "notAgentMachine", reason: "caller's own sign-in: the Add Computer window's one-time pairing with a device authorization (computerPairingService.ts); only the creating session family, 404 to anyone else; approving runs the device approve path (step-up, ticket, the pairing's server re-checked by registerMachines), so no Agent/Machine authority beyond it" },
  { route: "POST /api/computer-pairings/renew", bucket: "notAgentMachine", reason: "caller's own sign-in: the Add Computer window's one-time pairing with a device authorization (computerPairingService.ts); only the creating session family, 404 to anyone else; approving runs the device approve path (step-up, ticket, the pairing's server re-checked by registerMachines), so no Agent/Machine authority beyond it" },
  { route: "POST /api/computer-pairings/cancel", bucket: "notAgentMachine", reason: "caller's own sign-in: the Add Computer window's one-time pairing with a device authorization (computerPairingService.ts); only the creating session family, 404 to anyone else; approving runs the device approve path (step-up, ticket, the pairing's server re-checked by registerMachines), so no Agent/Machine authority beyond it" },
  { route: "POST /api/computer-pairings/status", bucket: "notAgentMachine", reason: "caller's own sign-in: the Add Computer window's one-time pairing with a device authorization (computerPairingService.ts); only the creating session family, 404 to anyone else; approving runs the device approve path (step-up, ticket, the pairing's server re-checked by registerMachines), so no Agent/Machine authority beyond it" },
  { route: "POST /api/computer-pairings/approve", bucket: "notAgentMachine", reason: "caller's own sign-in: the Add Computer window's one-time pairing with a device authorization (computerPairingService.ts); only the creating session family, 404 to anyone else; approving runs the device approve path (step-up, ticket, the pairing's server re-checked by registerMachines), so no Agent/Machine authority beyond it" },
  { route: "POST /api/auth/device/authorize", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/device/describe", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/device/revoke", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/device/token", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/forgot-password", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/login", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/logout", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/me/avatar", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/me/complete-profile", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/me/timezone-observation", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/mobile/oauth/:provider/link/complete", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/mobile/oauth/:provider/link/start", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/mobile/oauth/apple/native/authorize", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/mobile/oauth/apple/native/start", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/mobile/oauth/complete", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/mobile/oauth/start", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/pending-link/cancel", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/refresh", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/register", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/resend-verification", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/reset-password", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/reset-password/disconnect-preview", bucket: "notAgentMachine", reason: "read only, by the emailed reset token: what a reset would disconnect for the token's own person; changes nothing" },
  { route: "POST /api/auth/staging-self-account/retire", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/verify-email", bucket: "notAgentMachine", reason: "caller's own account, session or device login" },
  { route: "POST /api/auth/second-factor/backup-codes/regenerate", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "POST /api/auth/second-factor/disable", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "POST /api/auth/second-factor/enable", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "POST /api/auth/second-factor/reauth/password", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "POST /api/auth/second-factor/totp/confirm", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "POST /api/auth/second-factor/totp/setup", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "POST /api/auth/second-factor/step-up", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "POST /api/auth/second-factor/passkeys/registration/options", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "POST /api/auth/second-factor/passkeys/registration/verify", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "PATCH /api/auth/second-factor/passkeys/:id", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "DELETE /api/auth/second-factor/passkeys/:id", bucket: "notAgentMachine", reason: "caller's own account: two-step verification of the signed-in person's own web session" },
  { route: "POST /api/auth/second-factor/passkeys/assertion/options", bucket: "notAgentMachine", reason: "caller's own account: passkey assertion options for the signed-in person's own web session, or (with a sign-in challenge) for the second step of that sign-in (pre-credential, challenge-bound)" },
  { route: "POST /api/auth/passkey/options", bucket: "notAgentMachine", reason: "caller's own account, session or device login: passkey sign-in options (pre-credential, a single-use challenge bound to no one)" },
  { route: "POST /api/auth/passkey/verify", bucket: "notAgentMachine", reason: "caller's own account, session or device login: passkey sign-in (pre-credential, challenge-bound; the passkey names the account)" },
  { route: "POST /api/auth/second-factor/recovery", bucket: "notAgentMachine", reason: "caller's own account: email recovery of two-step verification, start (pre-credential, same answer for every address)" },
  { route: "POST /api/auth/second-factor/recovery/confirm", bucket: "notAgentMachine", reason: "caller's own account: email recovery of two-step verification, the emailed one-time link starts the delay (pre-credential, token-bound)" },
  { route: "POST /api/auth/second-factor/recovery/cancel", bucket: "notAgentMachine", reason: "caller's own account: email recovery of two-step verification, the emailed cancel link (pre-credential, token-bound)" },
  { route: "DELETE /api/auth/second-factor/recovery", bucket: "notAgentMachine", reason: "caller's own account: cancel the signed-in person's own two-step verification recovery" },
  { route: "POST /api/auth/second-factor/verify", bucket: "notAgentMachine", reason: "caller's own account, session or device login: the second step of a password or social sign-in (pre-credential, challenge-bound)" },
  { route: "POST /api/billing/cancel", bucket: "notAgentMachine", reason: "Server billing" },
  { route: "POST /api/billing/checkout", bucket: "notAgentMachine", reason: "Server billing" },
  { route: "POST /api/billing/pack-quantity", bucket: "notAgentMachine", reason: "Server billing" },
  { route: "POST /api/billing/pack-quantity/preview", bucket: "notAgentMachine", reason: "Server billing" },
  { route: "POST /api/billing/portal", bucket: "notAgentMachine", reason: "Server billing" },
  { route: "POST /api/billing/prepaid/checkout", bucket: "notAgentMachine", reason: "Server billing (prepaid Pro checkout, owner only)" },
  { route: "POST /api/billing/prepaid/seats/checkout", bucket: "notAgentMachine", reason: "Server billing (seats added to prepaid Pro mid-period, owner only)" },
  { route: "POST /api/billing/seat-pack-quantity", bucket: "notAgentMachine", reason: "Server billing" },
  { route: "POST /api/billing/seat-pack-quantity/preview", bucket: "notAgentMachine", reason: "Server billing" },
  { route: "POST /api/channels", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/archive", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/convert-to-joint", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/disconnect", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/joint-servers/:serverId/disconnect", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/connect-my-servers", bucket: "notAgentMachine", reason: "#wg-rbac:#37 member connect: a current member of the channel (joint member, host private-channel member, or bound host Guest; assertChannelMemberActor, hidden 404 otherwise) connects servers they own or administer, no approval; membership and each server's owner/admin re-checked under the connection's locks (self_connect operation); not Agent/Machine authority" },
  { route: "POST /api/channels/:id/connect-new-server", bucket: "notAgentMachine", reason: "#wg-rbac:#37 member connect, a new server: a current member of the channel (as connect-my-servers; assertChannelMemberActor, hidden 404 otherwise) with no server of their own creates one they own (POST /api/servers' create, its per-person rate) and connects it, no approval; the Guest Computer refusal and the connection preflighted before creating; membership and the owner role re-checked under the connection's locks (self_connect operation); not Agent/Machine authority" },
  { route: "POST /api/channels/:id/join", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/joint-invite/resend", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/joint-invites", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/external-invites/preview", bucket: "notAgentMachine", reason: "external channel invite records (#wg-rbac:#16); host Server owner/admin re-checked in the service transaction; not Agent/Machine authority" },
  { route: "POST /api/channels/external-invites/preview", bucket: "notAgentMachine", reason: "external channel invite review before Create Channel makes the channel (#wg-rbac:#16, design E1); read-only, host Server owner/admin checked in the service; not Agent/Machine authority" },
  { route: "POST /api/channels/:id/external-invites", bucket: "notAgentMachine", reason: "external channel invite records (#wg-rbac:#16); host Server owner/admin re-checked in the service transaction; the Server's members among the addresses are added to the channel under the inviter's addChannelMembers capability lock (as POST /:id/members); not Agent/Machine authority" },
  { route: "POST /api/channels/:id/external-connect-servers", bucket: "notAgentMachine", reason: "#wg-rbac:#16 \"Your servers\": a host Server owner/admin connects servers they own or administer to the channel, no email or approval; host owner/admin re-checked under the channel fence; the connection runs on an invite to their own address through the invite connect (owner/admin of each server re-checked under the joint accept's locks); not Agent/Machine authority" },
  { route: "POST /api/channels/:id/external-invites/:inviteId/resend", bucket: "notAgentMachine", reason: "external channel invite records (#wg-rbac:#16); host Server owner/admin re-checked in the service transaction; not Agent/Machine authority" },
  { route: "DELETE /api/channels/:id/external-invites/:inviteId", bucket: "notAgentMachine", reason: "external channel invite records (#wg-rbac:#16); host Server owner/admin re-checked in the service transaction; not Agent/Machine authority" },
  { route: "POST /api/channels/:id/leave", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/members", bucket: "channelLane", reason: "addChannelMembers channel capability (locked for non-DM); out of scope: channel authority lane (lib/channelActorPermissions.ts, Guest RBAC foundation); channel capability, not Server membership or Agent relationship authority" },
  { route: "POST /api/channels/:id/members/batch", bucket: "channelLane", reason: "addChannelMembers channel capability (locked for non-DM); out of scope: channel authority lane (lib/channelActorPermissions.ts, Guest RBAC foundation); channel capability, not Server membership or Agent relationship authority" },
  { route: "POST /api/channels/:id/read", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/read-all", bucket: "readState93", reason: "human acting on an Agent's read state (a personal assistant: its owner only, decideReadStateDelegation); admission and effect open in #93 line B" },
  { route: "POST /api/channels/:id/resume-all-agents", bucket: "cat3", reason: "controlAgentRuntime; orchestrator start per channel Agent only (a personal assistant: its owner only); #93 runtime command chain" },
  { route: "POST /api/channels/:id/stop-all-agents", bucket: "cat3", reason: "stopAgents (owner/admin); a member reaches only agents it created; orchestrator stop per channel Agent only (a personal assistant: stopAssistant, as POST /api/agents/:id/stop); #93 runtime command chain" },
  { route: "POST /api/channels/:id/threads", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/unarchive", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/unread", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/conversion-jobs/:jobId/cancel", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/conversion-jobs/:jobId/retry", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/dm", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/agents/:id/lounge", bucket: "notAgentMachine", reason: "channel / thread / inbox state: opens (lazily creates) an agent's lounge channel; agent_lounge_v0, non-guest member" },
  { route: "POST /api/channels/inbox/done", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/:id/conversation-read-all", bucket: "notAgentMachine", reason: "authenticated human self read state only; no Agent receiver or relationship authority" },
  { route: "POST /api/channels/inbox/read-all", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/inbox/undone", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/joint-invites/accept-many", bucket: "notAgentMachine", reason: "atomic human acceptance of joint server connections; not Agent/Machine authority" },
  { route: "POST /api/channels/joint-invites/:inviteId/accept", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/saved", bucket: "notAgentMachine", delegable: "assistant", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/saved/check", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/system/all/hide", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/system/all/restore", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/threads/:threadChannelId/followers/agents/:agentId/restore", bucket: "channelLane", reason: "thread author or channel manager; thread follower state; out of scope: channel authority lane (lib/channelActorPermissions.ts, Guest RBAC foundation); channel capability, not Server membership or Agent relationship authority" },
  { route: "POST /api/channels/threads/done", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/threads/follow", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/threads/undone", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/channels/threads/unfollow", bucket: "notAgentMachine", reason: "channel / thread / inbox state" },
  { route: "POST /api/computer/adopt-legacy", bucket: "cat1", reason: "registrant or registerMachines; adoption writes fenced; connection fencing effect open in #93" },
  { route: "POST /api/computer/attach", bucket: "lineG", reason: "registerMachines capability only; removal/demotion race is #93 line G" },
  { route: "POST /api/computer/retire-session", bucket: "notAgentMachine", reason: "caller's own device session family, proven by its access token plus a Computer key it issued (or, recording no issuer, one the same person attached); marks it retired, issues nothing, no Agent/Machine authority write" },
  { route: "POST /api/email/mobile-app/unsubscribe", bucket: "notAgentMachine", reason: "email unsubscribe" },
  { route: "POST /api/feature-flags/evaluate", bucket: "notAgentMachine", reason: "feature flag evaluation" },
  { route: "POST /api/integration-invites/:token/install", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: caller owns or administers the install target Server, which must be the link's one target; role row read FOR SHARE and link row locked FOR UPDATE in the install transaction (installOAuthClientShareInvite); no Agent-relation authority" },
  { route: "POST /api/integrations/clients", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "POST /api/integrations/clients/:clientId/prompt-text/review", bucket: "integrationLane", reason: "membership race not applicable. Predicate: isMarketplaceReviewer(userId), a Raft marketplace reviewer check, not Server membership authority (task #4 #proj-apps)" },
  { route: "POST /api/integrations/clients/:clientId/link-preview-consent", bucket: "integrationLane", reason: "the caller's own link-preview consent on the request's Server; membership and the active installation are re-read FOR SHARE (App row FOR KEY SHARE first) in the write transaction, so a concurrent removal or uninstall runs before it (404) or after it (clears the row); no Agent-relation authority" },
  { route: "POST /api/integrations/clients/:clientId/link-preview-decline", bucket: "integrationLane", reason: "the caller's own link-preview decline on the request's Server; membership and the active installation are re-read FOR SHARE (App row FOR KEY SHARE first) in the write transaction, so a concurrent removal or uninstall runs before it (404) or after it (clears the row); no Agent-relation authority" },
  { route: "PUT /api/integrations/clients/:clientId/action-endpoint/own-server-actions", bucket: "integrationLane", reason: "RFC 076 §17: server capability manageIntegrations, checked before the transaction like the other App settings writes (the #167 membership race applies); confirms only a server_local App owned by the request's Server, under its link-preview registration row FOR UPDATE, and audits; no Agent-relation authority" },
  { route: "DELETE /api/integrations/clients/:clientId/action-endpoint/own-server-actions", bucket: "integrationLane", reason: "RFC 076 §17: withdraws what the PUT above confirmed; same predicate, same row lock, audited; narrows what the App's card buttons may do" },
  { route: "PUT /api/integrations/clients/:clientId/server-vouch", bucket: "integrationLane", reason: "server capability manageExternalAuth (as an agent's App access approval), checked before the transaction like the other App settings writes (the #167 membership race applies); a person's own session only (refuses an assistant acting as its owner and a card dispatch); vouches for or un-vouches only a server_local App of the request's Server under its row lock, audited; no Agent-relation authority" },
  { route: "PUT /api/integrations/clients/:clientId/prompt-text/confirm", bucket: "integrationLane", reason: "server capability manageIntegrations; confirms only an app owned by the request's Server (checked under the app row lock); no Agent-relation authority (task #4 #proj-apps)" },
  { route: "POST /api/integrations/clients/:clientId/app-notifications/webhook/rotate-secret", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability rotateServerSecrets; no Agent-relation authority" },
  { route: "POST /api/integrations/clients/:clientId/logo", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "POST /api/integrations/clients/:clientId/regenerate-secret", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability rotateServerSecrets; no Agent-relation authority" },
  { route: "POST /api/integrations/clients/:clientId/release-notes", bucket: "integrationLane", reason: "Predicate: server capability manageIntegrations on the App's own Server (as PATCH /api/integrations/clients/:clientId); writes only the App's own release-note row under the App's row lock; no Agent-relation authority (#proj-apps:#111)" },
  { route: "POST /api/integrations/clients/:clientId/release-notes/:noteId/withdraw", bucket: "integrationLane", reason: "Predicate: server capability manageIntegrations on the App's own Server (as PATCH /api/integrations/clients/:clientId); writes only the App's own release-note row under the App's row lock; no Agent-relation authority (#proj-apps:#111)" },
  { route: "POST /api/integrations/clients/:clientId/request-publish", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "POST /api/integrations/clients/:clientId/request-unpublish", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "POST /api/integrations/clients/:clientId/withdraw-publish", bucket: "integrationLane", reason: "server capability manageIntegrations; the withdraw re-reads the app under its row lock and only moves a pending publish request on the request's Server back to private; no Agent-relation authority" },
  { route: "POST /api/integrations/clients/:clientId/share-links", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "POST /api/integrations/agents/:agentId/grants", bucket: "integrationLane", reason: "Grant an app access to an agent on its behalf. Predicate: server capability manageExternalAuth, or the agent's human creator (fresh role read, member required); app must already be usable on the server" },
  { route: "PUT /api/integrations/agents/:agentId/apps/:clientId", bucket: "integrationLane", reason: "One agent's switch for one App (#proj-apps:#102): on grants the installation's approved scopes, off revokes the pair's grants and agent tokens and writes the auto-grant block, audited. Predicate: server capability manageExternalAuth, or the agent's human creator / personal assistant's owner (fresh role read, member required); a creator does not reopen a block whose writer holds manageExternalAuth now" },
  { route: "PUT /api/integrations/installs/:installId/agent-access", bucket: "integrationLane", reason: "Which agents an installed third-party App reaches, all or selected (#proj-apps:#102). Predicate: server capability manageIntegrations (as install and uninstall); the installation row of the request's Server locked FOR UPDATE, the confirmed agent sets compared under it, one column written and audited; writes no grant or block" },
  { route: "POST /api/integrations/grants/:grantId/revoke", bucket: "integrationLane", reason: "confirmed removal/demotion race, fix #proj-backend-general task #165, audit #164. Predicate: server capability manageExternalAuth, or the human creator of the agent the request/grant is about (fresh role read, member required)" },
  { route: "POST /api/integrations/marketplace/:clientId/install", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "POST /api/integrations/clients/:clientId/install/bot", bucket: "integrationLane", reason: "App-owned Bot grant/revoke. Predicate: server capability manageIntegrations; writes app_bot_bindings + agents (managed) in one tx; no Agent-relation authority" },
  { route: "POST /api/integrations/requests/:requestId/approve", bucket: "integrationLane", reason: "confirmed removal/demotion race, fix #proj-backend-general task #165, audit #164. Predicate: server capability manageExternalAuth, or the human creator of the agent the request/grant is about (fresh role read, member required)" },
  { route: "POST /api/integrations/requests/:requestId/deny", bucket: "integrationLane", reason: "confirmed removal/demotion race, fix #proj-backend-general task #165, audit #164. Predicate: server capability manageExternalAuth, or the human creator of the agent the request/grant is about (fresh role read, member required)" },
  { route: "POST /api/external-invites/:token/accept-as-guest", bucket: "notAgentMachine", reason: "#wg-rbac:#16 P2a-2: the caller accepts an external invite sent to their own verified address and becomes a Guest bound to its channel; channel row, host accept lock, server and membership rows, then the invite row, in one transaction; no Agent/Machine authority write" },
  { route: "POST /api/external-invites/:token/connect", bucket: "notAgentMachine", reason: "#wg-rbac:#16 P2a-3: the invitee connects a server they own/administer to the invite's channel; the invite is the authority for this one connection; owner/admin role re-checked under the joint accept's locks, invite row last; no Agent/Machine authority write" },
  { route: "POST /api/external-invites/:token/connect-servers", bucket: "notAgentMachine", reason: "#wg-rbac:#16 multi-connect: the invitee's chosen servers, each decided on its own; only servers offered to them (listConnectableServers) are taken; owner/admin connects directly (role re-checked under the joint accept's locks, invite row last; a private channel's further servers queued on its reservation), member-only asks an owner/admin of that server (request rows as request-approval); no Agent/Machine authority write" },
  { route: "POST /api/external-invites/:token/connect-new-server", bucket: "notAgentMachine", reason: "#wg-rbac:#16 P2a-5: the invitee creates a server they own (POST /api/servers' create) and connects it with the invite as a direct connect; invite resolved and the connect preflighted before creating; the connect re-checks the owner role under the joint accept's locks, invite row last; no Agent/Machine authority write" },
  { route: "POST /api/external-invites/:token/request-approval", bucket: "notAgentMachine", reason: "#wg-rbac:#16 P2a-3: the invitee asks an owner/admin of a server they belong to to connect it; channel row, then server/member rows, then the invite row; records a channel_server_connect_requests row; no Agent/Machine authority write" },
  { route: "POST /api/external-invites/:token/cancel-request", bucket: "notAgentMachine", reason: "#wg-rbac:#16: the invitee withdraws their own pending request for an owner/admin to connect a server; invite row, then request row (as reject); the request ends cancelled and the invite is pending again; no Agent/Machine authority write" },
  { route: "POST /api/server-connect-requests/:id/approve", bucket: "notAgentMachine", reason: "#wg-rbac:#16 P2a-3: the named approver connects their server to an external channel; approver owner/admin and requester membership re-checked under the joint accept's locks, invite then request rows last; no Agent/Machine authority write" },
  { route: "POST /api/server-connect-requests/:id/reject", bucket: "notAgentMachine", reason: "#wg-rbac:#16 P2a-3: the named approver declines; role re-checked under the server/member locks, then invite and request rows; no Agent/Machine authority write" },
  { route: "POST /api/invites/seat-blocked", bucket: "notAgentMachine", reason: "task #10: a signed-in person a full invite or join link turned away records it for the server's owners (one seat_join_blocks row; the inviter comes from the token); caller's own record, not a member yet; no Agent/Machine authority write" },
  { route: "POST /api/mcp/apps", bucket: "notAgentMachine", reason: "manageIntegrations capability; creates an MCP App after a server-side probe; Server-level config, no Agent/Machine relationship" },
  { route: "POST /api/mcp/apps/:appId/connections", bucket: "notAgentMachine", reason: "manageIntegrations capability; adds an API-key MCP App Connection after a handshake; Server-level config, no Agent/Machine relationship" },
  { route: "POST /api/mcp/apps/:appId/logo", bucket: "notAgentMachine", reason: "manageIntegrations capability; uploads an MCP App's logo (Server-level App profile, same storage as an ordinary App logo), no Agent/Machine relationship" },
  { route: "POST /api/mcp/apps/:appId/refresh", bucket: "notAgentMachine", reason: "manageIntegrations capability; re-reads the MCP App tool catalogue through its default Connection, writes no Agent/Machine rows" },
  { route: "POST /api/mcp/apps/:appId/connections/oauth/start", bucket: "integrationLane", reason: "Managed MCP per-Connection OAuth start (may write a pending Connection row); same lane as POST /api/mcp/servers/:mcpServerId/oauth/start. Predicate: a person's own session (refuses an assistant acting as its owner and a card dispatch); shared: server capabilities manageIntegrations and manageExternalAuth (owner/admin); personal (RFC 087): the caller's own Connection, a member not a guest, the flag and the App's members_can_connect on; no Agent-relation authority" },
  { route: "POST /api/mcp/probe", bucket: "notAgentMachine", reason: "manageIntegrations capability, rate-limited; probes a pasted MCP server URL and persists nothing" },
  { route: "POST /api/mcp/servers", bucket: "notAgentMachine", reason: "manageIntegrations capability; Server-level MCP server config, no Agent/Machine relationship" },
  { route: "PUT /api/mcp/apps/:appId/members-can-connect", bucket: "integrationLane", reason: "RFC 087 D1: server capabilities manageIntegrations and manageExternalAuth, re-checked under the caller's membership fence, while the Server flag mcp_personal_accounts is on; a person's own session only (refuses an assistant acting as its owner and a card dispatch); one column of an MCP App of the request's Server under its row lock, audited; no Agent-relation authority" },
  { route: "PUT /api/mcp/connections/:connectionId/agents", bucket: "integrationLane", reason: "RFC 087 grants: a member's own MCP Connection by its owner only (flag on, a member not a guest; personal grants, a move replaces another member's in the same transaction), a shared one by manageExternalAuth (pins, the default), under the caller's membership fence; a person's own session only (refuses an assistant acting as its owner and a card dispatch); audited and the agents' owners and admins told; no Agent-relation authority" },
  { route: "PUT /api/mcp/connections/:connectionId/agents/:agentId", bucket: "integrationLane", reason: "RFC 087 §7.1 the Connect card's account choice: this agent uses this MCP Connection, its other agents kept (setMcpConnectionAgents add); a member's own by its owner only (flag on, a member not a guest, an agent they can find; a personal grant, a move replaces another member's), a shared one by manageExternalAuth (a pin; the default and enabled untouched), under the caller's membership fence; a person's own session only (refuses an assistant acting as its owner and a card dispatch); audited and the agent's owner and admins told; no Agent-relation authority" },
  { route: "PUT /api/mcp/apps/:appId/server-vouch", bucket: "integrationLane", reason: "server capability manageExternalAuth (as granting an agent an MCP App), checked before the transaction like the other MCP App settings writes (the #167 membership race applies); a person's own session only (refuses an assistant acting as its owner and a card dispatch); vouches for or un-vouches only an MCP App of the request's Server under its row lock, audited; no Agent-relation authority" },
  { route: "POST /api/mcp/servers/:mcpServerId/oauth/start", bucket: "integrationLane", reason: "Managed MCP OAuth start: confirmed removal/demotion race, fix #proj-backend-general task #165, audit task #164. Predicate: a person's own session (refuses an assistant acting as its owner and a card dispatch), server capability manageExternalAuth (owner/admin); no Agent-relation authority" },
  { route: "POST /api/mcp/servers/:mcpServerId/test", bucket: "notAgentMachine", reason: "manageIntegrations capability; connectivity test, writes no Agent/Machine rows" },
  { route: "POST /api/mcp/servers/test-configuration", bucket: "notAgentMachine", reason: "manageIntegrations capability; configuration probe, writes no Agent/Machine rows" },
  { route: "POST /api/messages", bucket: "notAgentMachine", reason: "message content" },
  { route: "POST /api/link-cards/execute", bucket: "notAgentMachine", reason: "RFC 076 §6.3: the human viewer's own card button; viewer and Server from the session; writes only link_card_* rows in one transaction (eligibility rows FOR SHARE, advisory admission locks), then calls the App's action endpoint; no Agent/Machine authority" },
  { route: "POST /api/link-cards/status", bucket: "notAgentMachine", reason: "RFC 076 §6.4: the human viewer's own operation receipt; viewer and Server from the session, live read access re-checked; may record a status attempt, move the operation forward on the App's answer, or to needs_reconciliation when its endpoint is gone; no Agent/Machine authority" },
  { route: "POST /api/link-cards/prepare", bucket: "notAgentMachine", reason: "RFC 076 §6.2: the human viewer's own confirmation request; viewer and Server from the session; writes an attempt and an immutable prepared record; no Agent/Machine authority" },
  { route: "POST /api/messages/:messageId/link-cards/read", bucket: "notAgentMachine", reason: "read-only: the viewer's link cards for a message they can see (same checks as GET app-link-previews); writes no row, signs tickets and handles statelessly" },
  { route: "POST /api/messages/:messageId/reactions", bucket: "notAgentMachine", reason: "message content" },
  { route: "POST /api/messages/forward", bucket: "notAgentMachine", reason: "message content" },
  { route: "POST /api/messages/mention-actions/execute", bucket: "channelLane", reason: "addChannelMembers under channel row FOR UPDATE; message delivery only; out of scope: channel authority lane (lib/channelActorPermissions.ts, Guest RBAC foundation); channel capability, not Server membership or Agent relationship authority" },
  { route: "POST /api/notifications/test", bucket: "notAgentMachine", reason: "test notification to one of the caller's own devices; no authority write" },
  { route: "POST /api/notifications/test/:testId/ack", bucket: "notAgentMachine", reason: "the caller acks its own test notification (Redis status only)" },
  { route: "POST /api/oauth/agents/:agentId/voice/ask", bucket: "nonHuman", reason: "Raft voice (agent_voice_v1): an App's Bearer token with agent:voice, a person's only; agentVoiceService re-reads that person's role and the agent's View Context / viewAgents rule live and only asks the agent's Computer (no DB write, no Agent/Machine authority granted)" },
  { route: "POST /api/oauth/agents/:agentId/voice/status", bucket: "nonHuman", reason: "Raft voice (agent_voice_v1): an App's Bearer token with agent:voice, a person's only; agentVoiceService re-reads that person's role and the agent's View Context / viewAgents rule live and only asks the agent's Computer (no DB write, no Agent/Machine authority granted)" },
  { route: "POST /api/oauth/agent-events", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "POST /api/oauth/authorize/account", bucket: "nonHuman", reason: "RFC 079 phase 3a: the signed-in person's own account-mode Login with Raft consent (approver's second step); issues a code naming no Server for an App whose audience holds them; no Agent/Machine relationship authority" },
  { route: "POST /api/oauth/authorize/human", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "POST /api/oauth/installation-token", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "POST /api/oauth/requests/agent", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "POST /api/oauth/token", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "POST /api/product-events/batch", bucket: "notAgentMachine", reason: "product telemetry / feedback" },
  { route: "POST /api/product-events/onboarding-wizard", bucket: "notAgentMachine", reason: "product telemetry / feedback" },
  { route: "POST /api/product-feedback", bucket: "notAgentMachine", reason: "product telemetry / feedback" },
  { route: "POST /api/product-feedback/tickets/:ticketId/close", bucket: "notAgentMachine", reason: "product telemetry / feedback" },
  { route: "POST /api/product-feedback/tickets/:ticketId/comments", bucket: "notAgentMachine", reason: "product telemetry / feedback" },
  { route: "POST /^\\/api\\/public\\/servers\\/[^/]+\\/message-translations:batch$/", bucket: "notAgentMachine", reason: "public message translation rate limiter; no Agent/Machine relationship authority" },
  { route: "POST /api/public-visits/:slug", bucket: "notAgentMachine", reason: "public page visit counts; unauthenticated, count-only telemetry, no Agent/Machine authority" },
  { route: "POST /api/public/servers/:slug/message-translations:batch", bucket: "notAgentMachine", reason: "public message translation generation/cache write; no Agent/Machine relationship authority" },
  { route: "POST /api/push/family-revoke", bucket: "notAgentMachine", reason: "caller's own push / notification device registration" },
  { route: "POST /api/push/prompt-events", bucket: "notAgentMachine", reason: "caller's own push / notification device registration" },
  { route: "POST /api/push/registrations", bucket: "notAgentMachine", reason: "caller's own push / notification device registration" },
  { route: "POST /api/push/registrations/:installationId/probe", bucket: "notAgentMachine", reason: "caller's own push / notification device registration" },
  { route: "POST /api/push/subscribe", bucket: "notAgentMachine", reason: "caller's own push / notification device registration" },
  { route: "POST /api/push/test", bucket: "notAgentMachine", reason: "caller's own push / notification device registration" },
  { route: "POST /api/read-mutations", bucket: "notAgentMachine", reason: "caller's own human read state only (principalKind defaults to human)" },
  { route: "POST /api/servers", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "POST /api/servers/:id/avatar", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "POST /api/servers/:id/invites", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "POST /api/servers/:id/join-links", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "POST /api/servers/:id/leave", bucket: "authorityTransition", reason: "self-removal: the DELETE on server_members that fenced writes linearize against" },
  { route: "POST /api/servers/:id/machines", bucket: "lineG", reason: "registerMachines capability only; removal/demotion race is #93 line G" },
  { route: "POST /api/servers/:id/machines/:machineId/agents/:agentId/diagnostic/mention-delivery/:messageId/redrive", bucket: "cat3", reason: "editAgents or creator; orchestrator redrive only; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/agents/:agentId/feedback/:reportId/transcript", bucket: "cat3", reason: "editAgents or creator; daemon transcript request only; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/computer-lifecycle-operations", bucket: "cat1", reason: "controlComputers or live attacher; operation/target admission fenced; dispatch effect open in #93" },
  { route: "POST /api/servers/:id/machines/:machineId/computer/:action", bucket: "cat1", reason: "controlComputers or live attacher; operation/dispatch admission fenced; send effect open in #93" },
  { route: "POST /api/servers/:id/machines/:machineId/handover", bucket: "pure", reason: "the Computer's live attacher or removeMachines, re-checked under the actor's and designee's member rows FOR SHARE, then the Computer row FOR UPDATE; designee non-guest with registerMachines; writes one handover row (cancelling the open one) and audit; no key or attacher change (hand over, #599 PR B)" },
  { route: "DELETE /api/servers/:id/machines/:machineId/handover", bucket: "pure", reason: "the live attacher, the designator, the designee (declining) or removeMachines, under the actor's member row FOR SHARE then the Computer row FOR UPDATE; marks the open handover canceled and audits it (hand over, #599 PR B)" },
  { route: "PUT /api/servers/:id/machines/:machineId/worker-runtimes", bucket: "pure", reason: "the Computer's Owner (still a member) or an owner/admin, or on a Public Computer any non-Guest member (decideWorkerRuntimesChange); the actor's and the Owner's member rows FOR SHARE in user id order, then the machine row FOR UPDATE; one computer_settings key write (merge by key) and its audit row; cleared on every owner or connector change; announced after commit" },
  { route: "PUT /api/servers/:id/machines/:machineId/owner", bucket: "pure", reason: "editMachines (owner/admin), the current owner, or the connector claiming a Public Computer; actor's and new owner's member rows FOR SHARE, then the machine row FOR UPDATE; owner column write + audit; no rights change (Computer owner v1)" },
  { route: "POST /api/servers/:id/machines/:machineId/rotate-key", bucket: "pure", reason: "rotateMachineKeys only in effect (a raw daemon has no live attacher); machine key rotation" },
  { route: "POST /api/servers/:id/machines/:machineId/revoke-computer-key", bucket: "cat1", reason: "removeMachines or live attacher re-checked under the membership fence; under the machine row lock, refused (409) while other people's agents are on it unless every one is named in forceAgentIds (then unbound and stopped); revokes one Computer key and its machine's runner keys; with `delete: true` also deleteMachine and its computer.removed audit in the same fenced transaction (authorized once, before the revoke), the machine disconnect after commit as DELETE does" },
  { route: "POST /api/servers/:id/machines/:machineId/notify-agent-owners", bucket: "cat3", reason: "removeMachines or live attacher; posts a fixed system notice to the owners of other people's agents on the machine asking them to move them (once per caller and agent per 24 hours); no Agent/Machine authority-row write" },
  { route: "POST /api/servers/:id/hosted-cindy", bucket: "lineG", reason: "staging-only owner creates the onboarding Agent through ensureHostedCindy/createAgent; creation admission is #93 line G, not a fenced existing-Agent write" },
  { route: "POST /api/servers/:id/machines/:machineId/runtime-auth/:runtime/login", bucket: "cat3", reason: "attaching human or owner/admin; ephemeral requester/connection-bound login state and Computer runtime dispatch only; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtime-auth/:runtime/login/:loginId/code", bucket: "cat3", reason: "attaching human or owner/admin plus matching login initiator; relay code to the bound Computer runtime, no authority-row write; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtime-auth/:runtime/login/:loginId/cancel", bucket: "cat3", reason: "attaching human or owner/admin plus matching login initiator; cancel Computer runtime login and ephemeral state only; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtime-auth/:runtime/connect-provider", bucket: "cat3", reason: "attaching human or owner/admin; relays a provider API key to the Computer runtime once, stores nothing, no authority-row write; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtime-auth/:runtime/logout", bucket: "cat3", reason: "attaching human or owner/admin; Computer runtime logout dispatch only, no authority-row write; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtime-account-usage/:provider/limit-reset", bucket: "cat3", reason: "attaching human or owner/admin (same as logout), Claude and Codex alike; a reset used by an owner/admin who did not attach it writes computer.limit_reset_used_by_other and emails the attacher; Computer runtime limit-reset dispatch with a client idempotency key, usage cache write and that audit row only, no authority-row write; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtime-account-usage/:provider/limit-resets/read", bucket: "cat3", reason: "attaching human or owner/admin, a consent read (can spend the 5-hour reset) included; Computer runtime read of the account's Claude limit resets behind claude_limit_reset_v2, per-user/Computer rate limit, no DB write but the computer.limit_reset_used_by_other audit row when an owner/admin who did not attach it gets a read that spent the 5-hour reset; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtime-account-usage/:provider/refresh", bucket: "cat3", reason: "attaching human or editMachines; cooldown cache key + runtime request; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/computer-checks/refresh", bucket: "cat3", reason: "attaching human or editMachines (canSeeComputerRuntimeAccounts, as runtime account usage), behind computer_checks_v0; Computer dispatch of computer:checks:config and computer:checks:refresh (no parameters), 30 s claim per Computer in the cache, no DB write; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/proc-jobs/stop", bucket: "cat3", reason: "controlComputers or the live attacher (canManageComputer control), and the agent must be one the person may find (404 otherwise); Computer command dispatch (stop one raft proc job by agent and name, the stopper's handle from the session), computer.proc_job_stopped audit row only; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtimes/:runtime/install", bucket: "cat3", reason: "attaching human or owner/admin (same as Upgrade and the runtime sign-in); Computer runtime installer dispatch on a person's confirmation only (the runtime id alone; the command is OAR's on the Computer), computer.runtime_install audit row only; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtimes/:runtime/install-plan", bucket: "cat3", reason: "attaching human or owner/admin (same as Upgrade); Computer read of what the runtime's installer would run, nothing run, per-user/Computer rate limit, no DB write; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtimes/:runtime/upgrade", bucket: "cat3", reason: "attaching human or owner/admin (same as the runtime sign-in), behind runtime_upgrade_button; Computer runtime updater dispatch on a person's request only, no DB write; #93 runtime command chain" },
  { route: "POST /api/servers/:id/machines/:machineId/runtimes/rescan", bucket: "cat3", reason: "orchestrator runtime rescan only; #93 runtime command chain" },
  { route: "POST /api/servers/:id/scope-attestation", bucket: "notAgentMachine", reason: "signs a scope attestation; no DB write" },
  { route: "POST /api/servers/:id/setup-handoff", bucket: "notAgentMachine", reason: "owner acknowledges setup; best-effort onboarding message delivery, no Agent/Machine authority write" },
  { route: "POST /api/servers/:id/setup-reset", bucket: "cat1", reason: "servers.ownerId plus a live owner member row locked FOR UPDATE; Computer revocation fenced (confirmed steady-state gap: a removed primary owner could revoke Computers)" },
  { route: "POST /api/servers/:id/setup-transition", bucket: "notAgentMachine", reason: "owner's own setup-state row" },
  { route: "POST /api/servers/:id/setup-upgrade-prompt", bucket: "notAgentMachine", reason: "owner records their own onboarding prompt acknowledgment; no Agent/Machine/Computer authority write" },
  { route: "POST /api/servers/:id/system-notifications-v2/:incidentId/dismiss", bucket: "notAgentMachine", reason: "current owner/admin writes only their own receiver-scoped system-attention receipt" },
  { route: "POST /api/servers/:id/system-notifications-v2/:incidentId/seen", bucket: "notAgentMachine", reason: "current owner/admin writes only their own receiver-scoped system-attention receipt" },
  { route: "POST /api/servers/join-community", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "POST /api/share-artifacts/message-selection", bucket: "notAgentMachine", reason: "retired share-artifact create (2026-11-09): a 410 SHARE_ARTIFACT_RETIRED stub for older clients; writes nothing" },
  { route: "POST /api/slack-bridge/events", bucket: "notAgentMachine", reason: "Slack bridge configuration / ingress" },
  { route: "POST /api/slack-bridge/oauth/start", bucket: "notAgentMachine", reason: "Slack bridge configuration / ingress" },
  { route: "POST /api/slack-bridge/provisioning/connect", bucket: "notAgentMachine", reason: "Slack bridge configuration / ingress" },
  { route: "POST /api/slack-bridge/provisioning/disconnect", bucket: "notAgentMachine", reason: "Slack bridge configuration / ingress" },
  { route: "POST /api/slack-bridge/provisioning/retry-delivery", bucket: "notAgentMachine", reason: "Slack bridge manager delivery recovery" },
  { route: "POST /api/slack-bridge/provisioning/replay-inbound", bucket: "notAgentMachine", reason: "Slack bridge manager inbound recovery" },
  { route: "POST /api/slack-bridge/provisioning/enable", bucket: "notAgentMachine", reason: "Slack bridge configuration / ingress" },
  { route: "POST /api/slack-bridge/provisioning/preflight", bucket: "notAgentMachine", reason: "Slack bridge configuration / ingress" },
  { route: "POST /api/tasks/channel/:channelId", bucket: "notAgentMachine", reason: "task board state" },
  { route: "POST /api/tasks/convert-message", bucket: "notAgentMachine", reason: "task board state" },
  { route: "POST /api/tasks/:taskId/conversation", bucket: "notAgentMachine", reason: "task board state; creates a pre-v2 task's discussion anchor (task v2)" },
  { route: "POST /api/v2/messages", bucket: "notAgentMachine", reason: "message content" },
  { route: "POST /api/ops/cpu-profile", bucket: "nonHuman", reason: "ops bearer token (OPS_PROFILE_TOKEN), no user session; captures a process CPU profile to the ops bucket, no Raft data write" },
  { route: "POST /api/webhooks/resend", bucket: "nonHuman", reason: "third-party webhook ingress (signature-authenticated)" },
  { route: "POST /api/webhooks/holt-live/calls/:callId", bucket: "nonHuman", reason: "holt-live callbacks for one Raft voice call, signed with that call's own secret (Standard Webhooks); acts only on that call: its sentences, state, the caller's side questions under their own rules, and the agent's DM to the caller" },
  { route: "POST /api/webhooks/stripe", bucket: "nonHuman", reason: "third-party webhook ingress (signature-authenticated)" },
  { route: "POST /internal/agent-api/activity", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/app-sources/ack", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/credentials/self/revoke", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); revokes only the authenticating key, no human Server authority" },
  { route: "POST /internal/agent-api/attachment-upload-sessions", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/attachment-upload-sessions/:uploadId/complete", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/attachments/:attachmentId/comments", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  // First-party apps' agent API writes, each from its app's fragment (packages/shared/src/apps/<id>/agentApi.ts):
  // the agent's own credential (sk_agent, routeAuthPolicy), so no human or Agent/Machine authority; why, in the fragment.
  ...appAgentApiRoutesOf(firstPartyAppAgentApis).flatMap(({ route }): RouteClassification[] =>
    route.authority ? [{ route: `${route.method} ${route.fullPath}`, bucket: "nonHuman", reason: route.authority.reason }] : []),
  { route: "POST /internal/artifacts-content/authorize", bucket: "nonHuman", reason: "the Workspace Artifacts content Worker (ARTIFACTS_CONTENT_RAFT_TOKENS, S2); a read-only allow/deny for a reader's subject, no write; no human Server authority" },
  { route: "POST /internal/artifacts-check/lease", bucket: "nonHuman", reason: "the Workspace Artifacts publish check Worker (ARTIFACTS_CHECK_WORKER_TOKEN, task #130); moves one pending app_artifacts.version_checks row to running and answers its check ticket; no human Server authority" },
  { route: "POST /internal/artifacts-check/:checkId/result", bucket: "nonHuman", reason: "the Workspace Artifacts publish check Worker (ARTIFACTS_CHECK_WORKER_TOKEN, task #130); finishes the check row its current lease names and stores its screenshots as the version's publisher's object files; no human Server authority" },
  { route: "POST /api/artifacts/:id/comments", bucket: "notAgentMachine", reason: "Workspace Artifacts comment by a person (web API phase 1): canViewArtifacts for the reader, app_artifacts rows and notices to agents that can see it; no Server authority" },
  { route: "POST /api/artifacts/:id/comment-images", bucket: "notAgentMachine", reason: "Workspace Artifacts comment image upload by a person who takes part in an Artifact they can see (canViewArtifacts, takesPartIn): one core object file of it (services/objectFiles.ts putObjectFile), unclaimed and read only by its uploader until their own comment or draft claims it; billed to the uploader's own server (the one the request stands in): its object file caps and its monthly file upload quota; no Server authority" },
  { route: "PATCH /api/artifacts/:id/comments/:commentId", bucket: "notAgentMachine", reason: "Workspace Artifacts comment edit: the reader's own comment on an Artifact they can see; app_artifacts rows only" },
  { route: "POST /api/artifacts/:id/comments/:commentId/resolve", bucket: "notAgentMachine", reason: "Workspace Artifacts thread resolve (#249): on an Artifact the reader can see and take part in, by the thread's author, the Artifact's author or the person who manages an agent author, or the server's owners and admins (resolutions.ts mayResolve); app_artifacts rows, an optional reply, the object event and a notice to an agent thread author" },
  { route: "POST /api/artifacts/:id/comments/:commentId/reopen", bucket: "notAgentMachine", reason: "Workspace Artifacts thread reopen (#249): the same rule as resolve; app_artifacts rows and the object event, told to no one" },
  { route: "DELETE /api/artifacts/:id/comments/:commentId", bucket: "notAgentMachine", reason: "Workspace Artifacts comment delete: the reader's own comment on an Artifact they can see; app_artifacts rows only" },
  { route: "POST /api/artifacts/:id/review/drafts", bucket: "notAgentMachine", reason: "Workspace Artifacts review draft (S8): the reader's own draft on an Artifact they can see, checked as a comment; app_artifacts rows only" },
  { route: "DELETE /api/artifacts/:id/review/drafts", bucket: "notAgentMachine", reason: "Workspace Artifacts discard all review drafts: the reader's own drafts on an Artifact they can see; app_artifacts rows only" },
  { route: "PATCH /api/artifacts/:id/review/drafts/:draftId", bucket: "notAgentMachine", reason: "Workspace Artifacts review draft edit: the reader's own draft (anyone else's is 404); app_artifacts rows only" },
  { route: "DELETE /api/artifacts/:id/review/drafts/:draftId", bucket: "notAgentMachine", reason: "Workspace Artifacts review draft delete: the reader's own draft (anyone else's is 404); app_artifacts rows only" },
  { route: "POST /api/artifacts/:id/review/drafts/:draftId/send", bucket: "notAgentMachine", reason: "Workspace Artifacts single review draft send (#421): the reader's own draft posted as one comment on an Artifact they still see and take part in (webReviews.ts sendReviewDraft), moving its claimed images and deleting only that draft; app_artifacts rows, object event and notices to agents that can see it; no Server authority" },
  { route: "POST /api/artifacts/:id/review/submit", bucket: "notAgentMachine", reason: "Workspace Artifacts review by a person (S8): the reader's own drafts posted as comments on an Artifact they still see (reviews.ts submitReview), app_artifacts rows and notices to agents that can see it; no Server authority" },
  { route: "PUT /api/artifacts/:id/subscription", bucket: "notAgentMachine", reason: "Workspace Artifacts follow: the reader's own subscription row on an Artifact they can see" },
  { route: "DELETE /api/artifacts/:id/subscription", bucket: "notAgentMachine", reason: "Workspace Artifacts unfollow: the reader's own subscription row" },
  { route: "POST /api/artifacts/:id/settle", bucket: "notAgentMachine", reason: "Workspace Artifacts settle (#334): whoever may comment on it marks it Settled; app_artifacts rows, the reader's follow, the object event read for its people and queued notices to its agents" },
  { route: "DELETE /api/artifacts/:id/settle", bucket: "notAgentMachine", reason: "Workspace Artifacts unsettle (#334): the same rule as settle; app_artifacts rows, the object event read for its people and queued notices to its agents" },
  { route: "POST /api/objects/activity/done", bucket: "notAgentMachine", reason: "Activity Done for an object row (S6): the reader's own object_inbox_states row, after core's by-id visibility of the object; the app moves the reader's own read position (markRead); no Server authority" },
  { route: "POST /api/objects/activity/undone", bucket: "notAgentMachine", reason: "Activity undo Done for an object row (S6): the reader's own object_inbox_states row, after core's by-id visibility of the object; no Server authority" },
  { route: "POST /api/objects/activity/read", bucket: "notAgentMachine", reason: "Activity mark read for an object row (S6): the app moves the reader's own read position (markRead), after core's by-id visibility of the object; no Server authority" },
  { route: "POST /api/mentions/audience", bucket: "notAgentMachine", reason: "core's mention audience: a read-only list of whom the reader may @-mention in a conversation or on an app's object (platform/mentions: the audience the reader sees, its viewers, whom core shows the reader); POST only to keep object ids out of URLs; no write" },
  { route: "POST /api/objects/summaries", bucket: "notAgentMachine", reason: "first-party object summaries: a read-only batch lookup for the reader; core filters the references by id with canViewHomedObjects over the homes the app's registration reports, then the app summarizes the visible ones; no write, no read position moved" },
  { route: "POST /api/artifacts/:id/home", bucket: "notAgentMachine", reason: "Workspace Artifacts move to a larger home by a person: canViewArtifacts now, then canManageObject (the author, a live agent author's manager, the Artifact's server's owners and admins, none a guest, only through its own server), under the item row lock; app_artifacts rows, audit and object event; no Agent/Machine/Computer authority" },
  { route: "DELETE /api/artifacts/:id", bucket: "notAgentMachine", reason: "Workspace Artifacts delete by a person: canManageObject (the author, guests included, a live agent author's manager, the Artifact's server's owners and admins, only through its own server), under the item row lock; soft delete of app_artifacts rows, audit and object event; no Agent/Machine/Computer authority" },
  { route: "POST /api/artifacts/import", bucket: "notAgentMachine", reason: "Workspace Artifacts import from the standalone app by a person: a non-guest member of the server the link names, into a conversation they can see; app_artifacts rows only, the standalone app asked at its configured address (never the given link); no Server authority" },
  { route: "POST /api/artifacts/:id/takedown", bucket: "notAgentMachine", reason: "Workspace Artifacts takedown (moderation) by a person: canManageObject \"moderate\" (the Artifact's server's owners and admins only, only through its own server; never its author as such), under the item row lock; revoked_at on the item and its versions, audit (taken_down, reason); no Agent/Machine/Computer authority" },
  { route: "POST /api/artifacts/:id/restore", bucket: "notAgentMachine", reason: "Workspace Artifacts takedown undone by a person: canManageObject \"moderate\" (the Artifact's server's owners and admins only, only through its own server), under the item row lock; revoked_at cleared on the item and the versions the takedown revoked, audit (restored, reason); no Agent/Machine/Computer authority" },
  { route: "PATCH /api/artifacts/:id/title", bucket: "notAgentMachine", reason: "Workspace Artifacts rename by a person (task #147): canViewArtifacts now, then the push's permission (rename.ts mayPublish: an actor of the Artifact's own server), under the item row lock; the item's title, its search row, the `renamed` object event (no recipients) and notices to its following agents that can see it; no Agent/Machine/Computer authority" },
  { route: "POST /api/artifacts/:id/unpublish", bucket: "notAgentMachine", reason: "Workspace Artifacts back from public to the server by a person: canViewArtifacts now, then canManageObject \"widen\" (the people who may make it public: the author, a live agent author's manager, the Artifact's server's owners and admins, none a guest, only through its own server), under the item row lock; app_artifacts rows, audit (made_private) and object event; no Agent/Machine/Computer authority" },
  { route: "POST /api/public/artifacts/:id/frame", bucket: "notAgentMachine", reason: "Workspace Artifacts signed-out frame: no auth and no credential read (only the path's id), canViewArtifactsAnonymously (a live public Artifact, its own server's flag on), per-IP limit; the content Worker issues a one-time anonymous ticket for the current version; no Raft write, no Agent/Machine authority" },
  { route: "POST /api/artifacts/:id/frame", bucket: "notAgentMachine", reason: "Workspace Artifacts frame (S2): canViewArtifacts for the reader, then the content Worker issues a one-time ticket; no Raft write" },
  { route: "POST /api/artifacts/save-attachment", bucket: "notAgentMachine", reason: "Workspace Artifacts save (S5): the reader copies an attachment they can read (core's attachment authority and the plan's history window, platform/attachments) into a new Artifact they own, homed where it was posted; app_artifacts rows and blobs only, no Server authority" },
  { route: "POST /api/artifacts/:id/share", bucket: "notAgentMachine", reason: "Workspace Artifacts send (S5): canViewArtifacts for the reader, then an ordinary message as the reader with core's send checks (platform/apps AppMessagePoster) behind core's message limit; message content only, no Agent/Machine authority" },
  { route: "POST /internal/agent-api/channels", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/channels/:channelId/join", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/channels/:channelId/leave", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/channels/:channelId/members", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/channels/:channelId/mute", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/channels/:channelId/unmute", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/channels/archive", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/channels/member-role", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); the agent's own changeChannelMemberRoles in that channel (channelActorHasCapability: a channel admin there, or a server owner/admin with access; joint: host entry owner/admin only) under the channel and membership row locks, same writer as the web route; no human Server authority" },
  { route: "POST /internal/agent-api/channels/unarchive", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/feedback-locators", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/integrations/app/logo", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/integrations/app/manage", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/integrations/app/card-buttons", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); RFC 076 §17: the agent's own manageIntegrations on its Server, checked before the write; changes only that Server's installation row of the App (FOR UPDATE), audited; no Agent-relation authority" },
  { route: "POST /internal/agent-api/integrations/app/prepare", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/integrations/app/rotate-secret", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/integrations/app/transfer-owner", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/integrations/app/update", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/integrations/app/release-notes", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); the App's owner or a server admin, checked under the App's row lock; no human Server authority" },
  { route: "POST /internal/agent-api/integrations/app/release-notes/withdraw", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); the App's owner or a server admin, checked under the App's row lock; no human Server authority" },
  { route: "POST /internal/agent-api/integrations/login", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/integrations/token", bucket: "nonHuman", reason: "sk_agent principal; actor-bound audience JWT issuance rechecks Agent, App and grant authority" },
  { route: "POST /internal/agent-api/mcp/call", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/mention-actions/execute", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/messages/:msgId/reactions", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/messages/forward", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); ordinary agent forwards visible messages under its own identity (canView + canAgentPostToChannel + tx membership/agent fence); no human Server authority" },
  { route: "POST /internal/agent-api/raftbench/submit", bucket: "nonHuman", reason: "sk_agent read-only service identity; run-bound derived report receipt, live human-admin/source checks" },
  { route: "POST /internal/agent-api/prepare-action", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/actions/:messageId/withdraw", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry): only the question card's own agent (action_cards.requester_agent_id), from prepared only; no human Server authority" },
  { route: "POST /internal/agent-api/profile", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/profile/avatar", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/reminders", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/reminders/:reminderId/snooze", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/resolve-channel", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/send", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/context/search", bucket: "nonHuman", reason: "#wg-ax:#15: sk_agent principal (routeAuthPolicy registry) searches its own View Context, or another agent's of its server through a View Context grant: the grant (unrevoked, the caller still an ordinary agent, the target not a personal assistant) and the granter's canViewAgentContext(granter, target) are checked on every call and again when the result arrives; read only, audited with the grant used; no human Server authority" },
  { route: "POST /internal/agent-api/context/read", bucket: "nonHuman", reason: "#wg-ax:#15: sk_agent principal (routeAuthPolicy registry) reads entries of its own View Context, or another agent's of its server through a View Context grant: the grant (unrevoked, the caller still an ordinary agent, the target not a personal assistant) and the granter's canViewAgentContext(granter, target) are checked on every call and again when the result arrives; read only, audited with the grant used; no human Server authority" },
  { route: "POST /internal/agent-api/server/avatar", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/amend", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/assign", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/claim", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/convert", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/delete", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/resource-receipt", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/unclaim", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/update-status", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/follow", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/reply", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/unfollow", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/tasks/idle-nudge", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); writes only the agent's own reminder records; no human Server authority" },
  { route: "POST /internal/agent-api/migrations/retry", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); acts only on the calling agent, on behalf of the failed migration's starter, whose migrateAgents/creator authority is re-checked under the migration start's actor fence" },
  { route: "POST /internal/agent-api/third-party-events/delivered", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/inbox/read", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); consumes only the agent's own inbox items; no human Server authority" },
  { route: "POST /internal/agent-api/inbox/dismiss", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); dismisses only the agent's own inbox items; no human Server authority" },
  { route: "POST /internal/agent-api/inbox/app-follow", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); the agent's own Topic choice, only for an App that sent it notices; no human Server authority" },
  { route: "POST /internal/agent-api/inbox/app-mute", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); the agent's own mute, only for an App that sent it notices; no human Server authority" },
  { route: "POST /internal/agent-api/inbox/rows", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); reads only the agent's own inbox rows (agent_id-scoped view read), writes nothing; no human Server authority" },
  { route: "POST /internal/agent-api/threads/follow", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/threads/unfollow", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/focus", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/unfocus", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/upload", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent-api/v2/send", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/agent/:id/channels", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/channels/:channelId/join", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/channels/:channelId/leave", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/channels/:channelId/members", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/integrations/app/prepare", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/integrations/login", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/messages/:messageId/reactions", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/prepare-action", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/profile", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/profile/avatar", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/receive-ack", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/reminders", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/reminders/:reminderId/snooze", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/resolve-channel", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/runtime-profile/migration-done", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/send", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/server/avatar", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/tasks", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/tasks/claim", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/tasks/unclaim", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/tasks/update-status", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/threads/unfollow", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/agent/:id/upload", bucket: "nonHuman", reason: "legacy machine-key principal acting for its Agent; no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/arrived", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/flip-machine", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/start-transfer", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/cancel-ack", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/resumable/stream-chunks/:chunkIndex", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/resumable/chunks/:chunkIndex/receipt", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/resumable/control", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/resumable/source-quiesced", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/resumable/source-progress", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/resumable/upload-complete", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-migrations/by-id/:migrationId/transport-lost", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/agent-context/:requestId", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry): the result for a View Context request sent to its own machine; the viewer's access is re-checked before anything reaches them; no Server authority write" },
  { route: "POST /internal/replica/agent-context/:requestId", bucket: "nonHuman", reason: "replica-to-replica hop, replay-signed (machineLocalReplay); hands a View Context result to the viewer waiting on this replica; no Server authority write" },
  { route: "POST /internal/computer/preflight", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/lifecycle-operations", bucket: "nonHuman", reason: "Computer principal: records its own machine's local start/stop/restart (machine from the key's live computers row, FOR SHARE in the write); no human Server authority" },
  { route: "POST /internal/computer/handover/accept", bucket: "nonHuman", reason: "Computer principal (its current key) plus the designee's handover-bound migrate token; under the parties', Computer, handover and grant row locks rotates the key and makes the designee its Attached by (computerHandoverService acceptComputerHandover)" },
  { route: "POST /internal/computer/detach", bucket: "nonHuman", reason: "Computer principal: revokes its own key and its machine's runner keys (computerKeyRevocation, via detach); no human Server authority" },
  { route: "POST /internal/computer/runners/:agentId/credentials", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/runners/:agentId/credentials/renew", bucket: "nonHuman", reason: "Computer principal renews its own runner key (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/computer/runners/:agentId/stop", bucket: "nonHuman", reason: "Computer principal (routeAuthPolicy registry); no human Server authority" },
  { route: "POST /internal/machine/agents/:id/start", bucket: "nonHuman", reason: "legacy machine-key principal; no human Server authority" },
  { route: "POST /internal/machine/agents/:id/stop", bucket: "nonHuman", reason: "legacy machine-key principal; no human Server authority" },
  { route: "POST /internal/machine/scope-attestation", bucket: "nonHuman", reason: "legacy machine-key principal; no human Server authority" },
  { route: "POST /internal/trace-ingest/otlp/v1/traces", bucket: "nonHuman", reason: "trace ingest principal; no human Server authority" },
  { route: "POST /oidc/:server/api/oauth/agent-events", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "POST /oidc/:server/api/oauth/authorize/account", bucket: "nonHuman", reason: "registered by the shared OAuth router but rejected by the OIDC scoped-mount allowlist (404; RFC 079 D21: account-mode logins use the root issuer only)" },
  { route: "POST /oidc/:server/api/oauth/authorize/human", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "POST /oidc/:server/api/oauth/installation-token", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "POST /oidc/:server/api/oauth/installations/lookup", bucket: "nonHuman", reason: "registered by the shared OAuth router but rejected by the OIDC scoped-mount allowlist" },
  { route: "POST /oidc/:server/api/oauth/installations/:installationId/bot-token", bucket: "nonHuman", reason: "registered by the shared OAuth router but rejected by the OIDC scoped-mount allowlist" },
  { route: "PUT /oidc/:server/api/oauth/installations/:installationId/bot-status", bucket: "nonHuman", reason: "registered by the shared OAuth router but rejected by the OIDC scoped-mount allowlist" },
  { route: "POST /oidc/:server/api/oauth/requests/agent", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "POST /oidc/:server/api/oauth/agents/:agentId/voice/ask", bucket: "nonHuman", reason: "Raft voice (agent_voice_v1): an App's Bearer token with agent:voice, a person's only; agentVoiceService re-reads that person's role and the agent's View Context / viewAgents rule live and only asks the agent's Computer (no DB write, no Agent/Machine authority granted)" },
  { route: "POST /oidc/:server/api/oauth/agents/:agentId/voice/status", bucket: "nonHuman", reason: "Raft voice (agent_voice_v1): an App's Bearer token with agent:voice, a person's only; agentVoiceService re-reads that person's role and the agent's View Context / viewAgents rule live and only asks the agent's Computer (no DB write, no Agent/Machine authority granted)" },
  { route: "POST /oidc/:server/api/oauth/token", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "PUT /api/agents/:id/hosted-runtime/model", bucket: "cat3", reason: "editAgents or creator, never guest; no Raft authority write; the provider stores the pick, effective from the agent's next turn" },
  { route: "PUT /api/agents/:id/connections/:provider", bucket: "cat3", reason: "editAgents or creator of the agent AND creator or owner/admin of the connector, never guest; no Raft authority write (audit row only); the provider points the agent's mount at the connector" },
  { route: "PUT /api/agents/:id/scopes", bucket: "pure", reason: "editAgents or creator; agent scope rows" },
  { route: "PUT /api/integrations/clients/:clientId/agent-jwt", bucket: "notAgentMachine", reason: "always 410; no write (Agent JWT is built in; remove with the GET compat route next release)" },
  { route: "PUT /api/integrations/clients/:clientId/app-notifications/permissions", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "PUT /api/integrations/clients/:clientId/app-notifications/webhook", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "PUT /api/integrations/marketplace/:clientId/install/app-notifications/grant", bucket: "integrationLane", reason: "confirmed membership race, fix #proj-backend-general task #168 (owner Ark), audit #167. Predicate: server capability manageIntegrations; no Agent-relation authority" },
  { route: "PUT /api/mcp/apps/:appId/default", bucket: "notAgentMachine", reason: "manageIntegrations capability; sets the App's server-default Connection (Server-level config, App row locked); closes Connect cards it satisfies; no per-Agent authority write" },
  { route: "PUT /api/mcp/agents/:agentId/assignments", bucket: "cat1", reason: "a person's own session (refuses an assistant acting as its owner and a card dispatch); manageExternalAuth or creator (the ordinary App grant rule); bulk managed MCP grant/revoke/Connection write fenced; resetAgent effect open in #93" },
  { route: "PUT /api/mcp/agents/:agentId/assignments/:mcpServerId", bucket: "pure", reason: "a person's own session (refuses an assistant acting as its owner and a card dispatch); manageExternalAuth or creator (the ordinary App grant rule); single managed MCP grant/revoke/Connection upsert, fenced" },
  { route: "PUT /api/oauth/installations/:installationId/setup", bucket: "nonHuman", reason: "App client credential authenticates own active installation; setup progress is not an Agent/Machine authority grant" },
  { route: "PUT /api/oauth/installations/:installationId/subscriptions", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
  { route: "POST /api/oauth/installations/lookup", bucket: "nonHuman", reason: "App client credentials resolve only that App's active installation on an exact Server" },
  { route: "POST /api/oauth/installations/:installationId/bot-token", bucket: "nonHuman", reason: "App client credentials buy only that App's managed Bot key on its own active installation with bot_grant='granted'; explicit rotate revokes the old key in the same tx; audited as app_bot.credential" },
  { route: "PUT /api/oauth/installations/:installationId/bot-status", bucket: "nonHuman", reason: "App client credentials publish only that App's managed Bot status line on its own active installation with bot_grant='granted' and a live binding (P4b); the write is one atomic conditional UPDATE so a mid-flight revoke wins" },
  { route: "PUT /api/servers/:id/agreement", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PUT /api/servers/:id/labs/:labKey", bucket: "notAgentMachine", reason: "Server settings, invites, join links, ordering" },
  { route: "PUT /api/slack-bridge/provisioning/channel-pairs", bucket: "notAgentMachine", reason: "Slack bridge configuration / ingress" },
  { route: "PUT /internal/agent-api/labs/:labKey", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "PUT /internal/agent-api/messages/:messageId/card", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry): RFC 082, only the card message's own sender, still able to post there; no human Server authority" },
  { route: "PUT /internal/agent-api/push-webhook", bucket: "nonHuman", reason: "sk_agent principal (routeAuthPolicy registry); no human Server authority" },
  { route: "PUT /internal/runtime-provider/:kind/agents/:agentId/push-webhook", bucket: "nonHuman", reason: "runtime provider principal: the deployment provisioning token for the agent's provision target, constant-time compared (routes/runtimeProviderControl.ts); no human Server authority; audited" },
  { route: "PUT /oidc/:server/api/oauth/installations/:installationId/setup", bucket: "nonHuman", reason: "App client credential authenticates own active installation; setup progress is not an Agent/Machine authority grant" },
  { route: "PUT /oidc/:server/api/oauth/installations/:installationId/subscriptions", bucket: "nonHuman", reason: "OAuth protocol endpoint (client credentials, bearer token or integration consent); no Agent/Machine relationship authority" },
];

export function checkRouteClassification(
  registered: ReadonlyArray<{ method: string; path: string }>,
  table: readonly RouteClassification[] = ROUTE_AUTHORITY_CLASSIFICATION,
) {
  const registeredKeys = new Set(registered.map((route) => `${route.method} ${route.path}`));
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const row of table) {
    if (seen.has(row.route)) duplicates.push(row.route);
    seen.add(row.route);
  }
  const pinnedCounts: Record<string, number> = {};
  for (const bucket of Object.keys(PINNED_BUCKET_COUNTS)) {
    pinnedCounts[bucket] = table.filter((row) => row.bucket === bucket).length;
  }
  return {
    unclassified: [...registeredKeys].filter((key) => !seen.has(key)).sort(),
    stale: [...seen].filter((key) => !registeredKeys.has(key)).sort(),
    duplicates,
    missingReasons: table.filter((row) => row.reason.trim() === "").map((row) => row.route),
    pinnedCounts,
  };
}
