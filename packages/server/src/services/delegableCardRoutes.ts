/**
 * RFC 085 §4.1, the `card` list: the human-session routes an agent may prepare
 * for a named person as a card. The person sees a summary the server writes,
 * confirms, and the server runs that exact request as them (§4.2). A route is
 * `card` only through an entry here, with its row in
 * src/test/routeAuthorityClassification.ts marked `delegable: "card"`.
 *
 * routeAuthorityClassification.structure.test.ts pins this list by content,
 * so adding or removing a route changes that test, which is the permission
 * owner's (Warden's) review. It also refuses an entry that lacks any of the
 * three fields below, and keeps every security-sensitive route (§3.1) `never`
 * through its deny list and keyword rules.
 *
 * Phase 1 (§7) lists the first two templates: agent start and stop, and
 * lowering a channel member's role. Phase 2 adds agent restart (the reset
 * route held to `mode: "restart"`), and archiving and unarchiving a channel
 * (#proj-assistant:#39). Read at runtime only through
 * delegableCardRegistry.ts (the request:prepare card, preparedRequestCards.ts).
 *
 * Beside each entry: its review against the never-delegable classes (§3.1,
 * §5 "not in any batch"). The runtime body backstop
 * (delegableRouteBackstop.ts delegableBodyBackstopKey) is a denylist behind
 * this allowlist, so each entry's own body schema must admit nothing of
 * those classes on its own (Tenny).
 *
 * This list is the ONLY runtime source of truth for what a card may run (Tenny,
 * #proj-apps:#62 msg ab83c67e): the request:prepare dispatcher allows a route
 * only if it has an entry here. The classification table lives under src/test
 * and product code must never import it.
 *
 * A card request carries the route's path parameters (validated by
 * `paramsSchema`) and a body (`bodySchema`), and never a query string.
 */
import type { PreparedRequestSuccessNote, ServerCapability, ServerId } from "@botiverse/raft-shared";
import { z, type ZodObject, type ZodType } from "zod";
import type { RefusalInput, RefusalStatus } from "../lib/refusal";
import {
  agentArchiveModel, agentCreateModel, agentSeenBy, channelAddMembersModel, channelCreateModel, everyoneInConversationSees, delegableChannelNotFound, DELEGABLE_PERSON_NOT_FOUND, DELEGABLE_TASK_NOT_FOUND, personSeenBy,
  taskAssignModel, threadFollowerModel, type DelegablePreparerViewer, type DelegableTemplateContext,
} from "./delegableSummaryTemplates";

/** A person's route as the classification names it: method and Express-registered full path under /api. */
export type DelegableRouteKey = `${"POST" | "PUT" | "PATCH" | "DELETE"} /api/${string}`;

/** What a `card` route declares (RFC 085 §4.1). */
export interface DelegableCardRoute {
  /** The server-side summary template the card is drawn from (§4.3), never agent text. */
  summaryTemplate: string;
  /**
   * The route's path parameters the card binds, each validated and each shown
   * in the summary: a strict object whose keys are exactly the key's `:name`
   * segments (the structure test checks both).
   */
  paramsSchema: ZodObject;
  /**
   * The request body the card may carry: a strict object, which refuses
   * unknown keys rather than stripping them, and never admits a sensitive key
   * such as `serverRole` or `envVars` (Warden, #14720). Only its parsed output
   * reaches the route, so a route that does more than the card should (PATCH
   * /api/agents/:id) is narrowed here.
   */
  bodySchema: ZodType;
  /**
   * The server capability the committing person needs: without it they see
   * the card folded (§4.4). The route's own checks still decide at commit.
   */
  permission: ServerCapability;
  /** What agents call it and how their args become this route's request (§4.2: agents name operations, not routes). */
  operation: DelegableOperation;
  /**
   * The refusal codes whose sentence the card may show (Tenny, #proj-apps:#67 7a43ddb4). A 4xx the route answers at a
   * confirm with one of these codes keeps its `error` as `refusal.message`, shown to everyone who sees the card
   * (people from other servers in a shared channel too; never the agent). Any other code, or none, keeps the code
   * only. The route runs as the person who pressed, with their visibility, so list a code only when every path of the
   * route (and of the service errors it relays) that answers it writes a fixed sentence: never `err.message` passed
   * through from a lower layer, which can carry a machine name, a path or a runtime detail, and never text built
   * from what the person can see. Undefined or empty: the card shows codes only, so a route added without its own
   * review of this shows none. routeAuthorityClassification.structure.test.ts pins each entry's list.
   */
  shownRefusalCodes?: readonly string[];
  /**
   * What the route's 2xx body said beyond done, as the card's result keeps it
   * (a closed note, shared PREPARED_REQUEST_SUCCESS_NOTES); the body itself
   * never reaches the card or the agent. Undefined: plain done.
   */
  successNote?: (body: Readonly<Record<string, unknown>>) => PreparedRequestSuccessNote | undefined;
  /**
   * A consequential operation (the C tier of the plan card, RFC 085 §9): one a person confirms only on a card of
   * its own, never as a step of a plan card (preparedRequestPlan.ts refuses it at prepare, and a stored plan that
   * holds one never runs). Creating, archiving and restarting an agent are, for now. routeAuthorityClassification.structure.test.ts
   * pins which entries are (agent:create, agent:archive, agent:restart).
   */
  consequential?: true;
  /**
   * The route this entry runs, where another entry runs it too (PATCH /api/channels/:id: channel:update and
   * channel:set_visibility); its key in the list then only names it. A stored card keeps the route and its
   * operation, and the operation picks the entry (delegableCardRegistry.ts).
   */
  sharesRoute?: DelegableRouteKey;
}

/** A refusal the card answers with: a status and the shared refusal envelope (docs/contracts/agent-api-refusals.md). */
export interface DelegableRefusal {
  ok: false;
  status: RefusalStatus;
  refusal: RefusalInput;
}

/**
 * An operation an agent may prepare for a person (RFC 085 §4.2). The route is
 * a server-side detail behind it and may change without breaking agents.
 */
export interface DelegableOperation {
  /** The stable agent-facing name, `noun:verb` (`agent:stop`), unique across the list. */
  name: string;
  /** The args in the agent's own words (`@alice`, `#ops`, a role): a strict object. */
  argsSchema: ZodObject;
  /**
   * The args (as argsSchema parsed them) as the route's path params and body,
   * resolved under the preparing agent's visibility in the conversation the
   * card goes to. Anything the agent can't see is the same uniform refusal as
   * reading it would be (the same code and sentence), so prepare can't probe.
   * What it returns is then checked against paramsSchema and bodySchema, and
   * only their parsed output is kept.
   */
  resolve(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution>;
  /** What `raft action prepare --list` tells an agent about it (§4.2, discovery). */
  doc: DelegableOperationDoc;
}

/**
 * An operation as agents discover it (`raft action prepare --list`, GET
 * /internal/agent-api/prepare-action/operations). Server-written, one line
 * each; what the person sees comes from the template's copy.
 */
export interface DelegableOperationDoc {
  /** What a confirm does, in one sentence. */
  summary: string;
  /** Each key of argsSchema: what to write there, in the agent's own words. */
  args: Readonly<Record<string, string>>;
  /** Whom to ask: who can confirm it (the route still decides). */
  confirmer: string;
  /** Example args, each as an agent would write it. */
  example: Readonly<Record<string, string>>;
}

export interface DelegableResolveContext {
  serverId: ServerId;
  /** The preparing agent. */
  agentId: string;
  /** The conversation the card is posted in. */
  channelId: string;
}

export type DelegableResolution =
  | { ok: true; params: Record<string, string>; body: Record<string, unknown> }
  | DelegableRefusal;

// ── Resolving agents' args ──────────────────────────────────────────────────

/** The viewer whose visibility decides: the preparing agent. */
function viewerOf(ctx: DelegableResolveContext): DelegablePreparerViewer {
  return { kind: "agent", agentId: ctx.agentId };
}

/** The template context for the resolving viewer. */
function seenBy(ctx: DelegableResolveContext): DelegableTemplateContext {
  return { serverId: ctx.serverId, viewer: viewerOf(ctx) };
}

/** An agent the viewer may find by its handle (`@builder`). */
async function resolveAgentArg(ref: unknown, ctx: DelegableResolveContext): Promise<string | null> {
  const { extractHandleName } = await import("@botiverse/raft-shared");
  const channelService = await import("./channelService");
  const handle = extractHandleName(String(ref), "@");
  if (!handle) return null;
  return channelService.resolveAgentByName(ctx.serverId, handle, { agentId: viewerOf(ctx).agentId });
}

/**
 * A member of this server the viewer may name, by handle (no `@`); null otherwise: anyone on the server unless
 * its people are hidden from agents (personSeenBy).
 */
async function resolvePersonArg(handle: string, ctx: DelegableResolveContext): Promise<string | null> {
  const channelService = await import("./channelService");
  const userId = await channelService.resolveUserByName(ctx.serverId, handle);
  return userId && await personSeenBy(userId, seenBy(ctx)) ? userId : null;
}

/**
 * A conversation of this server by the name an agent writes (`#ops`, `dm:@bob`, `#ops:1a2b3c4d` for a thread):
 * its id and kind, when the viewer can see it; null otherwise: the agent's own refs (resolveChannelByName).
 */
async function conversationSeenBy(ref: string, ctx: DelegableResolveContext): Promise<{ channelId: string; type: string } | null> {
  const channelService = await import("./channelService");
  const { agentId } = viewerOf(ctx);
  const found = await channelService.resolveChannelByName(ctx.serverId, agentId, ref).catch(() => null);
  return found && await channelService.canAgentAccessChannel(found.channelId, agentId) ? found : null;
}

/** A channel of this server the viewer can see, by name (conversationSeenBy); null otherwise. */
async function channelSeenByViewer(ref: unknown, ctx: DelegableResolveContext) {
  const channelService = await import("./channelService");
  const found = await conversationSeenBy(String(ref), ctx);
  const channel = found ? await channelService.getChannel(found.channelId) : null;
  return channel && channel.serverId === ctx.serverId ? channel : null;
}

/** A task by its ref (`#channel:#7`) as the viewer names it, on a board it can see; null otherwise: the agent's own refs. */
async function taskSeenBy(ref: string, ctx: DelegableResolveContext) {
  const channelService = await import("./channelService");
  const { resolveAgentTaskRefConversation } = await import("../routes/agentWritableTarget");
  const { agentId } = viewerOf(ctx);
  const found = await resolveAgentTaskRefConversation(ctx.serverId, agentId, ref, { create: false }).catch(() => null);
  const task = found && typeof found === "object" ? found : null;
  return task && await channelService.canAgentAccessChannel(task.boardChannelId, agentId) ? task : null;
}

/** Whether the viewer can see a conversation (a thread or a task conversation) by its id. */
async function viewerCanAccess(channelId: string, ctx: DelegableResolveContext): Promise<boolean> {
  const channelService = await import("./channelService");
  return channelService.canAgentAccessChannel(channelId, viewerOf(ctx).agentId);
}

/**
 * `agent:start` / `agent:stop` / `agent:restart`: the agent by its handle, and
 * the route's body, fixed by the entry (none for start and stop; `{ mode:
 * "restart" }` for the reset route), never taken from the args.
 */
function resolveAgentLifecycle(body: Readonly<Record<string, unknown>> = {}): DelegableOperation["resolve"] {
  return async (args, ctx) => {
    const id = await resolveAgentArg(args.agent, ctx);
    return id ? { ok: true, params: { id }, body: { ...body } } : DELEGABLE_PERSON_NOT_FOUND;
  };
}

function refusal(status: RefusalStatus, code: string, error: string): DelegableRefusal {
  return { ok: false, status, refusal: { code, error } };
}

/**
 * `channel:remove_admin`: the channel by name (one the agent can see, with
 * channel roles), and a channel admin in it by handle (`@alice`, or
 * `@alice~human` / `@scout~agent` where a person and an agent share the name),
 * whose role becomes `member`. Refused here, before any card: someone the agent
 * can't see (the uniform refusals), a server owner or admin (always a channel
 * admin; the route refuses them too), someone who isn't a channel admin
 * (nothing to lower), and a Joint channel's copy on a server that isn't its
 * host (its roles change only from the host's side).
 */
async function resolveRemoveChannelAdmin(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const { channelSupportsRoles, parseDmPeerRef, extractHandleName } = await import("@botiverse/raft-shared");
  const channelService = await import("./channelService");
  const { getActorServerRoleInServer } = await import("../lib/actorPermissions");
  const channel = await channelSeenByViewer(args.channel, ctx);
  if (!channel) return delegableChannelNotFound();
  if (!channelSupportsRoles(channel.type, channel.name)) {
    return refusal(400, "channel_roles_unsupported", `#${channel.name} has no channel roles: only public, private and Joint channels other than #all do.`);
  }
  // A Joint channel's roles change only from its host's side: on another server's copy the confirmed card runs
  // without the confirmer's host standing and the route always answers channel_capability_required, so the
  // card is refused here, with the route's own code, rather than prepared to fail (Tenny, #triage:#735).
  if (channel.type === "joint") {
    const { resolveJointHumanMembershipScopes } = await import("./jointHumanMembershipAccess");
    const scope = (await resolveJointHumanMembershipScopes({ localChannelIds: [channel.id], serverId: ctx.serverId })).get(channel.id);
    if (scope && scope.hostServerId !== ctx.serverId) {
      return refusal(403, "channel_capability_required", `#${channel.name} is a Joint channel hosted by another server: its channel roles change only from the host server's side, so a request card here can't lower one.`);
    }
  }

  const parsed = parseDmPeerRef(extractHandleName(String(args.member), "@"));
  if (!parsed.ok) return DELEGABLE_PERSON_NOT_FOUND;
  const { peerName, peerKind } = parsed;
  const seen = seenBy(ctx);
  const userId = peerKind === "agent" ? null : await resolvePersonArg(peerName, ctx);
  const person = userId && await channelService.isChannelHuman(channel.id, userId) ? userId : null;
  const agentId = peerKind === "human" ? null : await resolveAgentArg(peerName, ctx);
  const agent = agentId && await agentSeenBy(agentId, seen) && await channelService.isChannelAgent(channel.id, agentId) ? agentId : null;
  if (person && agent) {
    return refusal(400, "ambiguous_member", `A person and an agent in #${channel.name} are both called @${peerName}: write @${peerName}~human or @${peerName}~agent.`);
  }
  const target = person ? { type: "user" as const, id: person } : agent ? { type: "agent" as const, id: agent } : null;
  if (!target) return DELEGABLE_PERSON_NOT_FOUND;

  const serverRole = await getActorServerRoleInServer(ctx.serverId, target.type, target.id);
  if (serverRole === "owner" || serverRole === "admin") {
    return refusal(409, "protected_server_role", `@${peerName} is a server ${serverRole}, so they stay a channel admin in every channel; only their server role can change that, and a request card never changes a server role.`);
  }
  if (await channelRoleOf(channel, target) !== "admin") {
    return refusal(409, "not_channel_admin", `@${peerName} is not a channel admin of #${channel.name}, so there is no role to lower.`);
  }
  return { ok: true, params: { id: channel.id, targetType: target.type, memberId: target.id }, body: { role: "member" } };
}

/**
 * A member's own channel role (`admin` or `member`), or null without one. A
 * person's role in a joint channel lives on the host's copy, whichever copy
 * names it (readJointPersonHostBasis `appointed`: the admin appointment there,
 * while an active non-Guest member of the host); this copy's row is not it,
 * and a J member may have none. The caller has checked membership.
 */
async function channelRoleOf(channel: { id: string; type: string }, target: { type: "user" | "agent"; id: string }): Promise<string | null> {
  const { getDb } = await import("../db/index");
  const { channelAgents, channelHumans } = await import("../db/schema");
  const { and, eq } = await import("drizzle-orm");
  const channelId = channel.id;
  if (channel.type === "joint" && target.type === "user") {
    const { resolveJointHumanMembershipScopes } = await import("./jointHumanMembershipAccess");
    const { readJointPersonHostBasis } = await import("../lib/channelActorPermissions");
    const scope = (await resolveJointHumanMembershipScopes({ localChannelIds: [channelId] })).get(channelId);
    if (!scope) return null;
    const basis = await readJointPersonHostBasis([scope], target.id, getDb());
    return basis.get(channelId)?.appointed ? "admin" : "member";
  }
  const [row] = target.type === "user"
    ? await getDb().select({ role: channelHumans.role }).from(channelHumans).where(and(eq(channelHumans.channelId, channelId), eq(channelHumans.userId, target.id))).limit(1)
    : await getDb().select({ role: channelAgents.role }).from(channelAgents).where(and(eq(channelAgents.channelId, channelId), eq(channelAgents.agentId, target.id))).limit(1);
  return row?.role ?? null;
}

/**
 * `channel:archive` / `channel:unarchive`: the channel by name, one the agent
 * can see (the uniform refusal otherwise), of a shape the route archives
 * (public, private or Joint; #all and DMs, threads and tasks never), and not
 * already in the state the card asks for (nothing to do: refused here rather
 * than confirmed into a no-op). No body: the routes read none. Whether the
 * person may archive it is the route's own check at confirm (archiveChannels).
 */
function resolveChannelArchive(archive: boolean): DelegableOperation["resolve"] {
  return async (args, ctx) => {
    const channelService = await import("./channelService");
    const channel = await channelSeenByViewer(args.channel, ctx);
    if (!channel) return delegableChannelNotFound();
    if (!["channel", "private", "joint"].includes(channel.type) || channel.name === "all") {
      return refusal(400, archive ? "channel_archive_unsupported" : "channel_unarchive_unsupported", `#${channel.name} can't be ${archive ? "archived" : "unarchived"}: only public, private and Joint channels other than #all can.`);
    }
    if (archive && channel.archivedAt) return refusal(409, "channel_already_archived", `#${channel.name} is already archived.`);
    if (!archive && !channel.archivedAt) return refusal(409, "channel_not_archived", `#${channel.name} is not archived.`);
    return { ok: true, params: { id: channel.id }, body: {} };
  };
}

/**
 * `channel:update`: the channel by name (one the agent can see), a new name,
 * a new description and/or the Artifact it pins (its announcement: an id or
 * link, or null to unpin), nothing else. Only public, private and Joint
 * channels other than #all, not archived, and a Joint channel only from its
 * host's copy (its name and description change from the host's side). The
 * body carries only what changes; a name the server already uses (archived
 * channels too) is refused here, and the route refuses it again at confirm.
 * The Artifact itself is checked by the template (channelUpdateTemplate): one
 * the viewer sees, homed in that channel.
 */
async function resolveChannelUpdate(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const { validateName, channelAnnouncementArtifactId, CHANNEL_ANNOUNCEMENT_REF_INVALID } = await import("@botiverse/raft-shared");
  const channelService = await import("./channelService");
  const channel = await channelSeenByViewer(args.channel, ctx);
  if (!channel) return delegableChannelNotFound();
  if (!["channel", "private", "joint"].includes(channel.type) || channelService.isAllSystemChannel(channel)) {
    return refusal(400, "channel_update_unsupported", `#${channel.name} can't be changed by a request card: only public, private and Joint channels other than #all can.`);
  }
  if (channel.archivedAt) return refusal(409, "channel_archived", `#${channel.name} is archived: unarchive it first (channel:unarchive).`);
  if (channel.type === "joint") {
    const { resolveJointHumanMembershipScopes } = await import("./jointHumanMembershipAccess");
    const scope = (await resolveJointHumanMembershipScopes({ localChannelIds: [channel.id], serverId: ctx.serverId })).get(channel.id);
    if (scope && scope.hostServerId !== ctx.serverId) {
      return refusal(403, "channel_update_forbidden", `#${channel.name} is a Joint channel hosted by another server: its name and description change only from the host server's side.`);
    }
  }
  // The card shows the name before and the pinned Artifact's title as text.
  const tooWide = await cardConversationRefusal(channel, ctx);
  if (tooWide) return tooWide;
  const body: Record<string, unknown> = {};
  if (typeof args.name === "string") {
    const name = args.name.trim().replace(/^#/, "");
    const invalid = validateName(name, "Channel name");
    if (invalid) return refusal(400, "channel_name_invalid", invalid);
    if (name !== channel.name) {
      if (await channelService.isChannelNameTaken(ctx.serverId, name, channel.id)) {
        return refusal(409, "channel_name_taken", `#${name} is already used by a channel on this server (archived channels keep their names): choose another name.`);
      }
      body.name = name;
    }
  }
  if (typeof args.description === "string" && args.description !== (channel.description ?? "")) body.description = args.description;
  if (args.announcement !== undefined) {
    const pinned = channel.announcementArtifactId ?? null;
    if (args.announcement === null) {
      if (pinned !== null) body.announcement = null;
    } else {
      const artifactId = channelAnnouncementArtifactId(String(args.announcement));
      if (!artifactId) return refusal(400, "channel_announcement_invalid", CHANNEL_ANNOUNCEMENT_REF_INVALID);
      if (artifactId !== pinned) body.announcement = artifactId;
    }
  }
  if (Object.keys(body).length === 0) {
    return refusal(400, "nothing_to_change", `Give #${channel.name} a different name, description or pinned Artifact: the card changes at least one of them.`);
  }
  return { ok: true, params: { id: channel.id }, body };
}

/**
 * The refusal for a card that would show a channel's name (or its pinned Artifact's title) as text in a conversation
 * where not everyone can see that channel (everyoneInConversationSees); null when they all can.
 */
async function cardConversationRefusal(channel: { id: string; name: string }, ctx: DelegableResolveContext): Promise<DelegableRefusal | null> {
  if (await everyoneInConversationSees(ctx.channelId, channel.id, ctx.serverId)) return null;
  return refusal(409, "card_conversation_too_wide", `Not everyone who can read this conversation can see #${channel.name}, and the card would show it: prepare it in your DM with the person you ask instead.`);
}

/**
 * `channel:set_visibility`: the channel by name (one the agent can see) and
 * `public` or `private`, nothing else. Only public and private channels other
 * than #all, not archived, and not already that way. Whether the person may
 * change it (changeChannelVisibility, and being a member of it) is the route's
 * own check at confirm.
 */
async function resolveChannelVisibility(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const channelService = await import("./channelService");
  const channel = await channelSeenByViewer(args.channel, ctx);
  if (!channel) return delegableChannelNotFound();
  if (!["channel", "private"].includes(channel.type) || channelService.isAllSystemChannel(channel)) {
    return refusal(400, "channel_visibility_unsupported", `#${channel.name} can't be made public or private by a request card: only public and private channels other than #all can.`);
  }
  if (channel.archivedAt) return refusal(409, "channel_archived", `#${channel.name} is archived: unarchive it first (channel:unarchive).`);
  const visibility = args.visibility === "public" ? "public" : "private";
  if ((channel.type === "channel") === (visibility === "public")) return refusal(400, "nothing_to_change", `#${channel.name} is already ${visibility}.`);
  const tooWide = await cardConversationRefusal(channel, ctx);
  if (tooWide) return tooWide;
  return { ok: true, params: { id: channel.id }, body: { visibility } };
}

/**
 * `channel:add_members`: the channel by name (one the agent can see) and up
 * to ten people and agents by handle (`@name`, `@name~human` / `@name~agent`
 * where a person and an agent share it), each someone the agent can see.
 * Refused here as the template refuses it (channelAddMembersModel): a channel
 * other than public or private (or #all), an archived one, and a list whose
 * everyone is in the channel already.
 */
async function resolveChannelAddMembers(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const { parseDmPeerRef, extractHandleName } = await import("@botiverse/raft-shared");
  const channelService = await import("./channelService");
  const channel = await channelSeenByViewer(args.channel, ctx);
  if (!channel) return delegableChannelNotFound();
  const seen = seenBy(ctx);
  const handles = (typeof args.members === "string" ? args.members.split(/[\s,]+/) : args.members as string[]).map((handle) => handle.trim()).filter(Boolean);
  if (handles.length === 0 || handles.length > 10) return refusal(400, "invalid_args", "Name between one and ten people or agents to add.");
  const userIds: string[] = [];
  const agentIds: string[] = [];
  for (const handle of handles) {
    const parsed = parseDmPeerRef(extractHandleName(handle, "@"));
    if (!parsed.ok) return DELEGABLE_PERSON_NOT_FOUND;
    const { peerName, peerKind } = parsed;
    const person = peerKind === "agent" ? null : await resolvePersonArg(peerName, ctx);
    const agentId = peerKind === "human" ? null : await resolveAgentArg(peerName, ctx);
    const agent = agentId && await agentSeenBy(agentId, seen) ? agentId : null;
    if (person && agent) {
      return refusal(400, "ambiguous_member", `A person and an agent are both called @${peerName}: write @${peerName}~human or @${peerName}~agent.`);
    }
    if (person) { if (!userIds.includes(person)) userIds.push(person); } else if (agent) { if (!agentIds.includes(agent)) agentIds.push(agent); } else return DELEGABLE_PERSON_NOT_FOUND;
  }
  const body: Record<string, unknown> = {};
  if (userIds.length > 0) body.userIds = userIds;
  if (agentIds.length > 0) body.agentIds = agentIds;
  const checked = await channelAddMembersModel(channel.id, body, seen);
  if (!checked.ok) return checked;
  // Who joins a channel is shown as text: only where everyone may see that channel.
  const tooWide = await cardConversationRefusal(channel, ctx);
  if (tooWide) return tooWide;
  return { ok: true, params: { id: channel.id }, body };
}

/**
 * `channel:leave`: the channel by name (one the agent can see). The route is
 * the person's own leave, so whoever confirms (only the person the card names)
 * is who leaves. No body. Whether they are in it is checked at confirm
 * (channelLeaveTemplate), under their own eyes.
 */
async function resolveChannelLeave(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const channelService = await import("./channelService");
  const channel = await channelSeenByViewer(args.channel, ctx);
  if (!channel) return delegableChannelNotFound();
  if (!["channel", "private"].includes(channel.type) || channelService.isAllSystemChannel(channel)) {
    return refusal(400, "channel_leave_unsupported", `A request card can't leave #${channel.name}: only public and private channels other than #all (a Joint channel is left from its member list).`);
  }
  if (channel.archivedAt) return refusal(409, "channel_archived", `#${channel.name} is archived, so it can't be left now.`);
  const tooWide = await cardConversationRefusal(channel, ctx);
  if (tooWide) return tooWide;
  return { ok: true, params: { id: channel.id }, body: {} };
}

/**
 * `channel:remove_member` / `channel:remove_agent`: the channel by name (one
 * the agent can see), and a person or an agent in it by handle. Only public
 * and private channels: a Joint channel's removals can end a host seat or
 * reach only this server's side (#wg-rbac:#133), which the card doesn't say,
 * and #all, DMs and threads have no removable members. The template refuses,
 * at prepare and again at confirm, a Guest bound to the channel (removing
 * them ends their server membership) and the channel's last member (a private
 * channel's last removal deletes it, which is never delegable). No body.
 */
function resolveRemoveChannelMember(kind: "user" | "agent"): DelegableOperation["resolve"] {
  return async (args, ctx) => {
    const { extractHandleName } = await import("@botiverse/raft-shared");
    const channelService = await import("./channelService");
    const channel = await channelSeenByViewer(args.channel, ctx);
    if (!channel) return delegableChannelNotFound();
    if (!["channel", "private"].includes(channel.type) || channelService.isAllSystemChannel(channel)) {
      return refusal(400, "channel_member_remove_unsupported", `A request card can't remove members of #${channel.name}: only public and private channels other than #all (a Joint channel's members are removed from its member list).`);
    }
    if (channel.archivedAt) return refusal(409, "channel_archived", `#${channel.name} is archived: unarchive it first (channel:unarchive).`);
    const seen = seenBy(ctx);
    if (kind === "agent") {
      const agentId = await resolveAgentArg(args.agent, ctx);
      const member = agentId && await agentSeenBy(agentId, seen) && await channelService.isChannelAgent(channel.id, agentId) ? agentId : null;
      return member ? { ok: true, params: { id: channel.id, memberId: member }, body: {} } : DELEGABLE_PERSON_NOT_FOUND;
    }
    const handle = extractHandleName(String(args.member), "@");
    const userId = handle ? await resolvePersonArg(handle, ctx) : null;
    const member = userId && await channelService.isChannelHuman(channel.id, userId) ? userId : null;
    return member ? { ok: true, params: { id: channel.id, memberId: member }, body: {} } : DELEGABLE_PERSON_NOT_FOUND;
  };
}

/**
 * `thread:remove_follower`: a thread by its parent message (`#channel:<msg
 * short id>`) or a task conversation by its task (`#channel:#7`), one the
 * agent can see, and an agent following it by handle. Refused here as the
 * template refuses it (threadFollowerModel): a conversation under a DM, one
 * under a Joint channel on a server that isn't its host, and an agent that
 * doesn't follow it now. No body.
 */
async function resolveThreadFollowerRemove(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const ref = String(args.thread).trim();
  let threadChannelId: string | null = null;
  const task = await taskSeenBy(ref, ctx);
  if (task && typeof task === "object" && task.kind === "conversation") threadChannelId = task.channelId;
  else if (!task) {
    const found = await conversationSeenBy(ref, ctx);
    if (found && found.type === "thread") threadChannelId = found.channelId;
  }
  if (!threadChannelId || !await viewerCanAccess(threadChannelId, ctx)) return delegableChannelNotFound();
  const agentId = await resolveAgentArg(args.agent, ctx);
  if (!agentId) return DELEGABLE_PERSON_NOT_FOUND;
  const checked = await threadFollowerModel(threadChannelId, agentId, seenBy(ctx));
  if (!checked.ok) return checked;
  return { ok: true, params: { threadChannelId, agentId }, body: {} };
}

/**
 * `agent:update_profile`: the agent by handle (one the agent can find), and a
 * new display name and/or description, nothing else. The body carries only
 * what changes; nothing changing is
 * refused here rather than confirmed into a no-op. The description is held to
 * the route's own check (profileDescriptionTooLong) besides the schema's 200,
 * and a new display name to one line of visible text (agentDisplayNameOneLineRefusal).
 */
async function resolveAgentProfileUpdate(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const { profileDescriptionTooLong, PROFILE_DESCRIPTION_MAX_LENGTH } = await import("@botiverse/raft-shared");
  const agentId = await resolveAgentArg(args.agent, ctx);
  const agent = agentId ? await agentSeenBy(agentId, seenBy(ctx)) : null;
  if (!agent) return DELEGABLE_PERSON_NOT_FOUND;
  const body: Record<string, unknown> = {};
  if (typeof args.displayName === "string" && args.displayName !== (agent.displayName ?? agent.name)) {
    // One line of visible text (oneLineName.ts): refused here, before any card; the template checks it again at confirm.
    const { agentDisplayNameOneLineRefusal } = await import("../routes/agentRouteRefusals");
    const notOneLine = agentDisplayNameOneLineRefusal(args.displayName, agent.displayName);
    if (notOneLine) return { ok: false, status: 400, refusal: notOneLine };
    body.displayName = args.displayName;
  }
  if (typeof args.description === "string" && args.description !== (agent.description ?? "")) {
    if (profileDescriptionTooLong(args.description, agent.description)) {
      return refusal(400, "profile_description_invalid", `A new or changed description must be a string of at most ${PROFILE_DESCRIPTION_MAX_LENGTH} characters`);
    }
    body.description = args.description;
  }
  if (Object.keys(body).length === 0) {
    return refusal(400, "nothing_to_change", `Give @${agent.name} a different display name or description: the card changes at least one of them.`);
  }
  return { ok: true, params: { id: agent.id }, body };
}

/**
 * `task:assign`: a task by its ref (`#channel:#7`) on a channel the agent can
 * see (the uniform task refusal otherwise), and who it goes to by handle
 * (`@alice`, or `@alice~human` / `@scout~agent` where a person and an agent
 * share the name), someone the agent can see who is already a member of that
 * channel. Refused here as the template refuses it (taskAssignModel): a
 * channel other than public or private, an archived one, a done task, someone
 * not in the channel, and the current assignee. The body is the assignee and
 * nothing else: never a reason (the agent's words in the person's name).
 */
async function resolveTaskAssign(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const { parseDmPeerRef, extractHandleName } = await import("@botiverse/raft-shared");
  const channelService = await import("./channelService");
  const task = await taskSeenBy(String(args.task).trim(), ctx);
  if (!task) return DELEGABLE_TASK_NOT_FOUND;

  const parsed = parseDmPeerRef(extractHandleName(String(args.assignee), "@"));
  if (!parsed.ok) return DELEGABLE_PERSON_NOT_FOUND;
  const { peerName, peerKind } = parsed;
  const seen = seenBy(ctx);
  const person = peerKind === "agent" ? null : await resolvePersonArg(peerName, ctx);
  const agentId = peerKind === "human" ? null : await resolveAgentArg(peerName, ctx);
  const agent = agentId && await agentSeenBy(agentId, seen) ? agentId : null;
  if (person && agent) {
    return refusal(400, "ambiguous_member", `A person and an agent are both called @${peerName}: write @${peerName}~human or @${peerName}~agent.`);
  }
  const assignee = person ? { type: "user" as const, id: person } : agent ? { type: "agent" as const, id: agent } : null;
  if (!assignee) return DELEGABLE_PERSON_NOT_FOUND;
  const checked = await taskAssignModel(task.taskId, assignee, seen);
  if (!checked.ok) return checked;
  return { ok: true, params: { taskId: task.taskId }, body: { assignee } };
}

/**
 * `channel:create`: a public or private channel by name (a leading `#` is
 * dropped), an optional description, and up to ten first members by handle
 * (`@name`, `@name~human` / `@name~agent` where a person and an agent share
 * it), each someone the agent can see: a person who isn't a Guest, or an
 * agent (never another person's personal assistant). Refused here as the
 * template refuses it (channelCreateModel): an invalid or reserved name, one
 * the server already uses (archived channels too), a Guest. Never a joint
 * channel; the person confirming becomes its channel admin (the route's rule).
 */
async function resolveChannelCreate(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const { parseDmPeerRef, extractHandleName } = await import("@botiverse/raft-shared");
  const channelService = await import("./channelService");
  const seen = seenBy(ctx);
  const userIds: string[] = [];
  const agentIds: string[] = [];
  for (const handle of (Array.isArray(args.members) ? args.members : []) as string[]) {
    const parsed = parseDmPeerRef(extractHandleName(handle.trim(), "@"));
    if (!parsed.ok) return DELEGABLE_PERSON_NOT_FOUND;
    const { peerName, peerKind } = parsed;
    const person = peerKind === "agent" ? null : await resolvePersonArg(peerName, ctx);
    const agentId = peerKind === "human" ? null : await resolveAgentArg(peerName, ctx);
    const agent = agentId && await agentSeenBy(agentId, seen) ? agentId : null;
    if (person && agent) {
      return refusal(400, "ambiguous_member", `A person and an agent are both called @${peerName}: write @${peerName}~human or @${peerName}~agent.`);
    }
    if (person) { if (!userIds.includes(person)) userIds.push(person); } else if (agent) { if (!agentIds.includes(agent)) agentIds.push(agent); } else return DELEGABLE_PERSON_NOT_FOUND;
  }
  const body: Record<string, unknown> = { name: String(args.name).trim().replace(/^#/, ""), visibility: args.visibility };
  if (typeof args.description === "string" && args.description.length > 0) body.description = args.description;
  if (userIds.length > 0) body.userIds = userIds;
  if (agentIds.length > 0) body.agentIds = agentIds;
  const checked = await channelCreateModel(body, seen);
  if (!checked.ok) return checked;
  return { ok: true, params: {}, body };
}

/**
 * `agent:create`: a new agent's name (a leading `@` is dropped) and an
 * optional description, nothing else: the route picks the server's default
 * runtime and model and an available Computer. Refused here as the template
 * refuses it (agentCreateModel): an invalid name, one reserved for personal
 * assistants, one an agent here already has or one confusable with an
 * agent's or a member's handle.
 */
async function resolveAgentCreate(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const body: Record<string, unknown> = { name: String(args.name).trim().replace(/^@/, "") };
  if (typeof args.description === "string" && args.description.length > 0) body.description = args.description;
  const checked = await agentCreateModel(body, seenBy(ctx));
  if (!checked.ok) return checked;
  return { ok: true, params: {}, body };
}

/**
 * `agent:archive`: an agent by handle (one the agent can find; never another
 * person's assistant), never the preparing agent itself, with its workspace
 * kept (the body is fixed by the entry, never taken from the args). Refused
 * here as the template refuses it (agentArchiveModel): itself, an App's bot, a
 * personal assistant.
 */
async function resolveAgentArchive(args: Readonly<Record<string, unknown>>, ctx: DelegableResolveContext): Promise<DelegableResolution> {
  const agentId = await resolveAgentArg(args.agent, ctx);
  if (!agentId) return DELEGABLE_PERSON_NOT_FOUND;
  const checked = await agentArchiveModel(agentId, seenBy(ctx));
  if (!checked.ok) return checked;
  return { ok: true, params: { id: agentId }, body: { workspace: "keep" } };
}

const channelArgs = () => z.strictObject({ channel: z.string().trim().min(1).max(200) });

const agentArgs = () => z.strictObject({ agent: z.string().trim().min(1).max(200) });

// ── The list ────────────────────────────────────────────────────────────────

export const DELEGABLE_CARD_ROUTES: Readonly<Record<DelegableRouteKey, DelegableCardRoute>> = {
  // Never-delegable review (§3.1, §5): no body (the route reads none, and `{}` strict admits no key); the one
  // param is the agent's uuid. Not credentials or keys (starting launches the agent on the Computer it is already
  // assigned to; the runner credential that Computer mints per launch is the agent's own, returned to no one, and
  // no Computer is assigned or changed), not a seat or a payment, not a role, scope or grant, nothing made
  // public or sent outside the server. Its side effects are the route's own, run as the person: an
  // auto-start migration completes under the person's own fenced authority. Starting an agent lets it work and
  // so spend, which §5 puts in the first batch on purpose: no change to its model or limits rides along.
  "POST /api/agents/:id/start": {
    summaryTemplate: "agent.start",
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({}),
    permission: "controlAgentRuntime",
    // Fixed sentences in the route only. Not `machine_offline` (also the code of the route's catch-all, which passes
    // `err.message` through on a 4xx), the runtime-upgrade codes that catch-all answers, the model-catalog refusals
    // (the catalog error's own message), `runtime_retired` (built from the agent's runtime) or
    // `server_membership_revoked` (the fence error's message).
    shownRefusalCodes: [
      "agent_not_found",
      "insufficient_role",
      "external_agent_lifecycle_unsupported",
      "machine_unassigned",
      "computer_access_revoked",
      "computer_version_unsupported",
    ],
    operation: {
      name: "agent:start",
      argsSchema: agentArgs(),
      resolve: resolveAgentLifecycle(),
      doc: {
        summary: "Start a stopped agent on the Computer it is assigned to.",
        args: { agent: "the agent's handle, as `raft server info --agents` lists it" },
        confirmer: "any server member except a guest",
        example: { agent: "@builder" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): no body (strict `{}`); the one param is the agent's uuid. Stopping
  // changes no credential, seat, role, scope, grant or visibility, and sends nothing outside the server.
  "POST /api/agents/:id/stop": {
    summaryTemplate: "agent.stop",
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({}),
    permission: "stopAgents",
    // A hosted agent with no turn running answers `result: "not_running"`: done, and nothing was stopped (Archer).
    successNote: (body) => (body.result === "not_running" ? "not_running" : undefined),
    // Every 4xx the route answers is a fixed sentence in it (its catch-all is a 500).
    shownRefusalCodes: ["agent_not_found", "insufficient_role", "external_agent_lifecycle_unsupported"],
    operation: {
      name: "agent:stop",
      argsSchema: agentArgs(),
      resolve: resolveAgentLifecycle(),
      doc: {
        summary: "Stop an agent.",
        args: { agent: "the agent's handle, as `raft server info --agents` lists it" },
        confirmer: "a server owner or admin, or the agent's creator",
        example: { agent: "@builder" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): the body is exactly `{ mode: "restart" }`. The same route also resets the
  // session (`mode: "session"`, and what a body with no `mode` means: it discards the agent's conversation context)
  // and the workspace (`mode: "full"`, or the legacy `clearWorkspace: true`, under resetAgentWorkspace). Neither runs
  // from this card (AppFather, #triage:#700): the schema is the literal and nothing else, so `{}` is refused rather
  // than read as a session reset. A full reset is never delegable; a session reset is not built (§5), and the list,
  // keyed by route, would need another shape to hold it beside this entry. The one param is the agent's uuid.
  // A restart keeps the session and the workspace, assigns or changes no Computer, and changes no seat, role,
  // scope, grant or visibility. Credentials: the route revokes the runner keys of the agent's earlier launches once
  // the old launch is gone (RFC 071 §5); the new launch's key is minted on its Computer for the agent alone, as on
  // every start. The rest is the route's own, run as the person, the same as the web's Restart: an agent hosted outside a Computer
  // refused, a stopped agent asked to start, the RFC 071 terminal-failure breaker lifted, and an active
  // provider-limit delivery hold released early (#proj-runtime:#125: a person's restart is the retry). The route
  // answers once it accepted the restart (202); the restart itself runs after. Restarting lets the agent work and
  // so spend, as start does (§5's first batch); no change to its model, account or usage limit rides along.
  "POST /api/agents/:id/reset": {
    summaryTemplate: "agent.restart",
    // Its own card, never a plan's step (RFC 085 amendment, the registry owner's review): it goes through the reset
    // route (held to mode restart, which keeps the session and workspace) and interrupts whatever the agent is doing.
    consequential: true,
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({ mode: z.literal("restart") }),
    permission: "controlAgentRuntime",
    // Fixed sentences in the route only: not the Kimi reasoning-effort refusal, which carries the error's own message.
    shownRefusalCodes: ["agent_not_found", "insufficient_role", "external_agent_lifecycle_unsupported"],
    operation: {
      name: "agent:restart",
      argsSchema: agentArgs(),
      resolve: resolveAgentLifecycle({ mode: "restart" }),
      doc: {
        summary: "Restart an agent (same session and workspace).",
        args: { agent: "the agent's handle, as `raft server info --agents` lists it" },
        confirmer: "any server member except a guest",
        example: { agent: "@builder" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): the body is exactly `{ role: "member" }`: the route also promotes
  // (`admin`), and promoting a channel role is never delegable (§5, Warden on #13987), so the schema is the
  // literal and nothing else. Params: the channel's and member's uuids and `targetType` as the route's own
  // enum (user | agent). A channel role is not a server role (a server owner or admin is refused at prepare
  // and by the route, protected_server_role); no credential, seat, scope, grant, visibility key or invite
  // rides it, and a Joint channel's role changes only this server's projection (the route's own rule).
  "PATCH /api/channels/:id/members/:targetType/:memberId/role": {
    summaryTemplate: "channel.admin.remove",
    paramsSchema: z.strictObject({ id: z.uuid(), targetType: z.enum(["user", "agent"]), memberId: z.uuid() }),
    bodySchema: z.strictObject({ role: z.literal("member") }),
    permission: "changeChannelMemberRoles",
    // The route's own fixed sentences and channelService.changeChannelMembershipRole's, each thrown as a literal with
    // its closed code (ChannelMembershipRoleMutationError); the 5xx catch-all is not a refusal.
    shownRefusalCodes: [
      "channel_not_found",
      "channel_capability_required",
      "protected_server_role",
      "unsupported_channel_shape",
      "channel_archived",
      "channel_member_required",
      "channel_admin_self_demote_forbidden",
    ],
    operation: {
      name: "channel:remove_admin",
      argsSchema: z.strictObject({ channel: z.string().trim().min(1).max(200), member: z.string().trim().min(1).max(200) }),
      resolve: resolveRemoveChannelAdmin,
      doc: {
        summary: "Make a channel admin an ordinary member of the channel (never the other way).",
        args: {
          channel: "the channel, as #name",
          member: "the channel admin's handle (@name; @name~human or @name~agent when a person and an agent share it)",
        },
        confirmer: "a server owner or admin, or a channel admin of that channel (on a joint channel, an owner or admin of its host server)",
        example: { channel: "#ops", member: "@alice" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): no body (the route reads none; strict `{}`); the one param is the channel's uuid.
  // Archiving is §5's first batch and reversible (channel:unarchive). It changes no credential, seat payment, server
  // role, scope or grant and sends nothing outside the server. One side effect the card says out loud: the channel's
  // Guests (server members bound to this one channel) lose their server membership in the same commit, so the
  // summary carries how many (the model's `guests`, rebuilt at confirm: a different count asks again). Deleting a
  // channel stays never (§5).
  "POST /api/channels/:id/archive": {
    summaryTemplate: "channel.archive",
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({}),
    permission: "archiveChannels",
    // Fixed sentences in the route. Not `channel_archive_unsupported`: its catch path passes the service error's
    // message through (serviceMessageRefusal).
    shownRefusalCodes: ["channel_not_found", "channel_archive_forbidden"],
    operation: {
      name: "channel:archive",
      argsSchema: channelArgs(),
      resolve: resolveChannelArchive(true),
      doc: {
        summary: "Archive a channel: it is frozen read-only, keeps its name and history, and its Guests lose their server membership. Undo with channel:unarchive.",
        args: { channel: "the channel, as `#name`" },
        confirmer: "a server owner or admin, or a channel admin of that channel",
        example: { channel: "#launch-2025" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): no body (strict `{}`); the one param is the channel's uuid. The pair of
  // channel:archive (AppFather and Warden, #proj-apps:0d5e5781): the same capability and the same reversibility. A
  // host owner or admin outside an emptied Joint channel rejoins it on unarchive: the route's own rule, run as them.
  // Guests the archive ended do not come back. No credential, seat, role, scope or grant changes.
  "POST /api/channels/:id/unarchive": {
    summaryTemplate: "channel.unarchive",
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({}),
    permission: "archiveChannels",
    // Every 4xx the route answers is a fixed sentence in it.
    shownRefusalCodes: ["channel_not_found", "channel_unarchive_unsupported", "channel_unarchive_forbidden", "joint_cleanup_pending"],
    operation: {
      name: "channel:unarchive",
      argsSchema: channelArgs(),
      resolve: resolveChannelArchive(false),
      doc: {
        summary: "Unarchive an archived channel, so people and agents can write in it again.",
        args: { channel: "the archived channel, as `#name`" },
        confirmer: "a server owner or admin, or a channel admin of that channel",
        example: { channel: "#launch-2025" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): the body is a strict object of `name`, `description` and `announcement` only.
  // The same route also makes a channel readable by signed-out visitors (`visitorVisible`, never: making content
  // public) and changes its visibility (public/private: channel:set_visibility below, its own card); neither is a key
  // this schema takes, and the body backstop (delegableRouteBackstop.ts delegableBodyBackstopKey) refuses
  // `visitorVisible` in any card body besides. So the route left the never list when this card landed (Warden,
  // #proj-apps:0d5e5781), held by its body. A rename breaks everyone's `#old-name` references: the card shows the
  // channel (by its current name) and the new one. The announcement pins an Artifact already homed in that channel
  // (the route's own check, and the template's at prepare and confirm), so it gives no one new readers; null unpins
  // it. The description is held to 200 characters (a summary model text's limit; the route takes 500), so the
  // person sees all of it on the card.
  "PATCH /api/channels/:id": {
    summaryTemplate: "channel.update",
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({
      name: z.string().min(1).max(80).optional(),
      description: z.string().max(200).optional(),
      announcement: z.string().min(1).max(200).nullable().optional(),
    }).refine((body) => body.name !== undefined || body.description !== undefined || body.announcement !== undefined, "a name, a description or an announcement"),
    permission: "editChannelMetadata",
    // Fixed sentences in the route. Not `channel_update_forbidden` (its catch path passes the service message
    // through), and the name-taken 409, which has no code. The announcement refusals (channelAnnouncementChange)
    // quote the channel's name, which everyone who sees the card may not see.
    shownRefusalCodes: ["channel_not_found", "channel_archived", "channel_metadata_edit_forbidden", "channel_update_capability_required", "channel_name_invalid", "channel_description_invalid"],
    operation: {
      name: "channel:update",
      argsSchema: z.strictObject({
        channel: z.string().trim().min(1).max(200),
        name: z.string().trim().min(1).max(80).optional(),
        description: z.string().max(200).optional(),
        announcement: z.string().trim().min(1).max(500).nullable().optional(),
      }),
      resolve: resolveChannelUpdate,
      doc: {
        summary: "Rename a channel, change its description (up to 200 characters) and/or pin an Artifact homed in it (or unpin it). Renaming breaks `#old-name` references.",
        args: {
          channel: "the channel, as `#name`",
          name: "the new name (optional)",
          description: "the new description, empty to clear it (optional)",
          announcement: "the Artifact to pin, by its id (pt_…) or link, one homed in that channel; null to unpin (optional)",
        },
        confirmer: "a server owner or admin, or a channel admin of that channel",
        example: { channel: "#launch", name: "launch-2026" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): the body is exactly `{ visibility: "public" | "private" }`, nothing else: never
  // `joint` (the schema's enum; the body backstop refuses it in any card body besides) and never `visitorVisible`.
  // Public/private is inside the server: no credential, seat, role, scope or grant, nothing sent outside it or made
  // public on the internet. Making a private channel public lets everyone on the server read its whole history, which
  // the card says, so it is consequential: its own card, never a plan's step. The route asks changeChannelVisibility
  // and that the person is a member of the channel.
  "PATCH /api/channels/:id (visibility)": {
    sharesRoute: "PATCH /api/channels/:id",
    summaryTemplate: "channel.visibility",
    consequential: true,
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({ visibility: z.enum(["public", "private"]) }),
    permission: "changeChannelVisibility",
    // Fixed sentences in the route. Not `channel_update_forbidden` (the service message passed through) or the
    // external-members 409 (the service error's own message).
    shownRefusalCodes: ["channel_not_found", "channel_archived", "channel_visibility_change_forbidden", "channel_visibility_invalid", "channel_membership_required", "all_channel_visibility_managed_separately"],
    operation: {
      name: "channel:set_visibility",
      argsSchema: z.strictObject({ channel: z.string().trim().min(1).max(200), visibility: z.enum(["public", "private"]) }),
      resolve: resolveChannelVisibility,
      doc: {
        summary: "Make a channel public (everyone on the server can see it, its history too) or private (only its members). Its own card, never a plan step.",
        args: { channel: "the channel, as `#name`", visibility: "`public` or `private`" },
        confirmer: "a server owner or admin who is a member of that channel",
        example: { channel: "#launch", visibility: "private" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): the body is a strict object of `userIds` and `agentIds` (up to ten each) only:
  // never `actionCardMessageId` / `actionCardConfirmationVersion` (another card's ids, which the route also reads).
  // Adding members gives them the channel (a private channel's history too, which the card names by who), and nothing
  // else: no credential, seat payment, server role, scope or grant, nothing outside the server. People who aren't
  // members of the server, and other persons' assistants, are the route's refusals; Guests stay in their one channel
  // (the route's rule). Only public and private channels, not #all (everyone is in it). Reversible (channel:remove_member,
  // channel:remove_agent).
  "POST /api/channels/:id/members/batch": {
    summaryTemplate: "channel.members.add",
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({ userIds: z.array(z.uuid()).min(1).max(10).optional(), agentIds: z.array(z.uuid()).min(1).max(10).optional() })
      .refine((body) => body.userIds !== undefined || body.agentIds !== undefined, "someone to add"),
    permission: "addChannelMembers",
    // Fixed sentences in the route. Not the members-not-in-server 400s (they carry the ids beside the sentence) or the
    // Guest and assistant refusals (the service's messages).
    shownRefusalCodes: ["channel_not_found", "channel_archived", "channel_member_add_forbidden", "empty_member_batch", "invalid_member_batch"],
    operation: {
      name: "channel:add_members",
      argsSchema: z.strictObject({
        channel: z.string().trim().min(1).max(200),
        members: z.union([z.string().trim().min(1).max(500), z.array(z.string().trim().min(1).max(200)).min(1).max(10)]),
      }),
      resolve: resolveChannelAddMembers,
      doc: {
        summary: "Add up to ten people and agents to a public or private channel (they can be removed again). In a private channel they read its history.",
        args: {
          channel: "the channel, as `#name`",
          members: "up to ten handles, as a list or one string split by commas (`@name`; `@name~human` or `@name~agent` when a person and an agent share it)",
        },
        confirmer: "a server owner or admin, or a channel admin of that channel",
        example: { channel: "#launch", members: "@alice, @scout" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): no body (the route reads none; strict `{}`); the one param is the channel's
  // uuid. The route is the person's own leave: only the person the card names can confirm it, and the route runs as
  // them, so no one else is removed. Leaving changes no credential, seat, role, scope or grant and makes nothing
  // public. A card because the person may not get back in: a private channel takes a member to add them again, which
  // the card says. #all, DMs, threads and Joint channels are refused. Never the leave that empties a private channel
  // (deleting it is never delegable): the template refuses the last member at confirm, and the route, run from a card
  // (an owner dispatch), refuses it in its own transaction too (lastMember `refuse`).
  "POST /api/channels/:id/leave": {
    summaryTemplate: "channel.leave",
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({}),
    // Any member but a Guest (a Guest's one channel is their server membership).
    permission: "joinPublicChannels",
    // Every 4xx the route answers is a fixed sentence in it.
    shownRefusalCodes: ["channel_not_found", "channel_type_not_leavable", "channel_archived", "thread_membership", "all_channel_membership_fixed", "last_member_deletes_channel"],
    operation: {
      name: "channel:leave",
      argsSchema: channelArgs(),
      resolve: resolveChannelLeave,
      doc: {
        summary: "The person confirming leaves a public or private channel. A private one takes a member to add them back.",
        args: { channel: "the channel, as `#name`" },
        confirmer: "the person who leaves (a member of that channel, not a Guest)",
        example: { channel: "#launch-2025" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): no body (strict `{}`); the params are the channel's and the person's uuids.
  // Removing a member is reversible (they can be added back) and gives no one anything: no credential, seat payment,
  // server role, scope or grant, nothing made public. The two side effects that aren't reversible are refused by the
  // template at prepare and at confirm: a Guest bound to the channel (removing them ends their server membership)
  // and the last member of a private channel (§5 never: deleting it). The route itself, run from a card (an owner
  // dispatch), refuses the last member in its own transaction too (lastMember `refuse`), so no timing reaches a
  // deletion (AppFather, Warden). Joint channels are left
  // out (host seats, one side's removal). The card names who and where (AppFather).
  "DELETE /api/channels/:id/members/user/:memberId": {
    summaryTemplate: "channel.member.remove",
    paramsSchema: z.strictObject({ id: z.uuid(), memberId: z.uuid() }),
    bodySchema: z.strictObject({}),
    permission: "removeChannelMembers",
    // The route's fixed sentences; its catch-all is not a refusal.
    shownRefusalCodes: ["channel_not_found", "channel_human_remove_forbidden", "channel_archived", "channel_member_remove_capability_required", "all_channel_membership_fixed", "last_member_deletes_channel"],
    operation: {
      name: "channel:remove_member",
      argsSchema: z.strictObject({ channel: z.string().trim().min(1).max(200), member: z.string().trim().min(1).max(200) }),
      resolve: resolveRemoveChannelMember("user"),
      doc: {
        summary: "Remove a person from a public or private channel (they can be added back). Not a Guest of that channel, and not a channel's last member.",
        args: { channel: "the channel, as `#name`", member: "the person's handle (`@name`)" },
        confirmer: "a server owner or admin, or a channel admin of that channel",
        example: { channel: "#launch", member: "@alice" },
      },
    },
  },
  // As channel:remove_member, for an agent: its inbox for a private channel is purged and its waits there end, as
  // removing it in the web does.
  "DELETE /api/channels/:id/members/agent/:memberId": {
    summaryTemplate: "channel.agent.remove",
    paramsSchema: z.strictObject({ id: z.uuid(), memberId: z.uuid() }),
    bodySchema: z.strictObject({}),
    permission: "removeChannelMembers",
    shownRefusalCodes: ["channel_not_found", "channel_agent_remove_forbidden", "channel_archived", "channel_member_remove_capability_required", "all_channel_membership_fixed", "last_member_deletes_channel"],
    operation: {
      name: "channel:remove_agent",
      argsSchema: z.strictObject({ channel: z.string().trim().min(1).max(200), agent: z.string().trim().min(1).max(200) }),
      resolve: resolveRemoveChannelMember("agent"),
      doc: {
        summary: "Remove an agent from a public or private channel (it can be added back). Not a channel's last member.",
        args: { channel: "the channel, as `#name`", agent: "the agent's handle (`@name`)" },
        confirmer: "a server owner or admin, or a channel admin of that channel",
        example: { channel: "#launch", agent: "@scout" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): no body (strict `{}`); the params are the conversation's and the agent's uuids.
  // Removing an agent from a thread's followers stops its ordinary updates there and nothing else: it stays in the
  // channel, mentions and assignments still reach it, and it can follow again (or be restored). No credential, seat,
  // role, scope or grant, nothing made public or sent outside the server. Conversations under a DM, and under a
  // Joint channel on a server that isn't its host (where only that side's rows move), are refused at prepare and
  // confirm. The route also lets the thread's author (a task's creator) remove their own server's agents without
  // removeChannelMembers; the permission folds the card for them, the route decides at confirm.
  "DELETE /api/channels/threads/:threadChannelId/followers/agents/:agentId": {
    summaryTemplate: "thread.follower.remove",
    paramsSchema: z.strictObject({ threadChannelId: z.uuid(), agentId: z.uuid() }),
    bodySchema: z.strictObject({}),
    permission: "removeChannelMembers",
    // Fixed sentences in the route (the two 403s fill in only the words "thread author" or "task creator" and "remove");
    // its catch-all is a 500.
    shownRefusalCodes: ["thread_follower_ids_invalid", "thread_not_found", "thread_follower_manage_forbidden", "agent_follower_not_found", "thread_follower_other_server_forbidden"],
    operation: {
      name: "thread:remove_follower",
      argsSchema: z.strictObject({ thread: z.string().trim().min(1).max(200), agent: z.string().trim().min(1).max(200) }),
      resolve: resolveThreadFollowerRemove,
      doc: {
        summary: "Remove an agent from a thread's (or a task's) followers: its ordinary updates there stop; it stays in the channel and can follow again.",
        args: {
          thread: "the thread, as `#channel:<msg short id>` (its parent message's short id), or a task as `#channel:#7`",
          agent: "the following agent's handle (`@name`)",
        },
        confirmer: "a server owner or admin, a channel admin of its channel, or the thread's author (a task's creator)",
        example: { thread: "#launch:1a2b3c4d", agent: "@scout" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): the body is a strict object of `displayName` and `description` only. The same
  // route also changes the agent's model, runtime, runtime config and reasoning, its env vars (they carry secrets),
  // its server role (never), its avatar and how it restarts; none of them is a key this schema takes, and the body
  // backstop refuses serverRole and envVars in any card body besides. A profile edit changes no credential, seat,
  // role, scope or grant and makes nothing public. The
  // display name is held to 80 characters and the description to 200 (a summary model text's limit; the route takes
  // 300). The avatar is out: its upload route is multipart.
  "PATCH /api/agents/:id": {
    summaryTemplate: "agent.profile.update",
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({ displayName: z.string().trim().min(1).max(80).optional(), description: z.string().max(200).optional() })
      .refine((body) => body.displayName !== undefined || body.description !== undefined, "a display name or a description"),
    permission: "editAgents",
    // Fixed sentences in the route (profile_description_invalid fills in only the constant limit). Not
    // server_membership_revoked (the fence error's own message) or the model-catalog refusals.
    shownRefusalCodes: ["agent_not_found", "insufficient_role", "profile_description_invalid"],
    operation: {
      name: "agent:update_profile",
      argsSchema: z.strictObject({
        agent: z.string().trim().min(1).max(200),
        displayName: z.string().trim().min(1).max(80).optional(),
        description: z.string().max(200).optional(),
      }),
      resolve: resolveAgentProfileUpdate,
      doc: {
        summary: "Change an agent's display name and/or description (up to 200 characters). Never its handle, model, runtime, settings, role or avatar.",
        args: { agent: "the agent's handle, as `raft server info --agents` lists it", displayName: "the new display name (optional)", description: "the new description, empty to clear it (optional)" },
        confirmer: "a server owner or admin, or the agent's creator",
        example: { agent: "@builder", displayName: "Builder" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): the body is exactly `{ assignee: { type, id } }`. The same route also takes a
  // `reason` (the person's words in the assignment notice and the task: never an agent's text in their name, so never
  // a key here), unassigns (`assignee: null`) and takes an OCC `expectedRevision`; none is in this schema. The
  // assignee must already be a member of the task's channel (prepare and confirm; the route checks it too): a card
  // never adds anyone to a channel. Assigning moves who a task waits on; it changes no credential, seat, role, scope
  // or grant and makes nothing public. Only public and private channels' tasks (not DMs' or Joint channels').
  "PATCH /api/tasks/:taskId/assignee": {
    summaryTemplate: "task.assign",
    paramsSchema: z.strictObject({ taskId: z.uuid() }),
    bodySchema: z.strictObject({ assignee: z.strictObject({ type: z.enum(["user", "agent"]), id: z.uuid() }) }),
    permission: "assignTasks",
    // Fixed sentences in the route and the task service's fixed reasons. Not task_state_conflict (the OCC race),
    // task_assign_rejected (a reason the route doesn't classify, passed through) or anything respondToTaskWriteError
    // answers with an error's own message.
    shownRefusalCodes: [
      "task_not_found", "channel_deleted_terminal_only", "joint_task_read_only", "channel_archived", "task_assign_forbidden",
      "assignee_required", "assignee_invalid", "task_done", "task_channel_unavailable", "assignee_not_found", "assignee_not_member",
    ],
    operation: {
      name: "task:assign",
      argsSchema: z.strictObject({ task: z.string().trim().min(1).max(200), assignee: z.string().trim().min(1).max(200) }),
      resolve: resolveTaskAssign,
      doc: {
        summary: "Assign a task to a person or an agent who is already in its channel (public or private). No reason is sent with it.",
        args: {
          task: "the task, as `#channel:#7`",
          assignee: "who it goes to (`@name`; `@name~human` or `@name~agent` when a person and an agent share it), a member of that channel",
        },
        confirmer: "any server member except a guest who can post in that channel",
        example: { task: "#launch:#7", assignee: "@alice" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): the body is a strict object of `name`, `description` (up to 200), `visibility`
  // (public or private only: never joint, which shares the channel with other servers; the body backstop refuses a
  // joint visibility in any card body besides) and the first members' ids (`userIds`, `agentIds`, up to ten each).
  // Never `actionCardMessageId` / `actionCardConfirmationVersion` (another card's ids). A new channel changes no
  // credential, seat, server role, scope or grant: its creator (the person confirming) becomes its channel admin,
  // the route's own rule. A public channel is visible to everyone on the server, which the card says. Members are
  // people who aren't Guests and agents, never another person's personal assistant. No params.
  "POST /api/channels": {
    summaryTemplate: "channel.create",
    paramsSchema: z.strictObject({}),
    bodySchema: z.strictObject({
      name: z.string().min(1).max(80),
      description: z.string().max(200).optional(),
      visibility: z.enum(["public", "private"]),
      userIds: z.array(z.uuid()).min(1).max(10).optional(),
      agentIds: z.array(z.uuid()).min(1).max(10).optional(),
    }),
    // Static: the route asks createPublicChannels or createPrivateChannels by the visibility; a member has both.
    permission: "createPublicChannels",
    // Fixed sentences in the route (channel_name_invalid's fills in only constants). Not the name-taken 409s (no code,
    // or the archived-name body), channel_limit_reached or pro_plan_required (the service's message passed through).
    shownRefusalCodes: [
      "channel_create_forbidden", "channel_visibility_invalid", "channel_name_invalid", "channel_name_reserved", "channel_description_invalid",
      "agent_not_in_server", "user_not_in_server", "guest_other_channel",
    ],
    operation: {
      name: "channel:create",
      argsSchema: z.strictObject({
        name: z.string().trim().min(1).max(81),
        description: z.string().max(200).optional(),
        visibility: z.enum(["public", "private"]),
        members: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
      }),
      resolve: resolveChannelCreate,
      doc: {
        summary: "Create a public or private channel, optionally with a description and up to ten first members; the person confirming becomes its channel admin.",
        args: {
          name: "the new channel's name (`#name` or `name`)",
          description: "its description, up to 200 characters (optional)",
          visibility: "`public` (everyone on the server can see and join it) or `private` (only its members)",
          members: "up to ten first members' handles (`@name`; `@name~human` or `@name~agent` when a person and an agent share it), people who aren't Guests or agents (optional)",
        },
        confirmer: "any server member except a guest",
        example: { name: "#launch-2026", visibility: "private" },
      },
    },
  },
  // Never-delegable review (§3.1, §5): the body is a strict object of `name` and `description` (up to 200) only. The
  // same route also takes the runtime, model, runtime config, reasoning, env vars (secrets), a Computer (`machineId`),
  // an external or hosted agent's provider and model, the onboarding agent, an avatar and an action card's ids; none
  // is a key this schema takes, and the body backstop refuses envVars besides. The route gives the agent the server's
  // default runtime and model and the first Computer that takes agents (and starts it there), as a web create with
  // no choices would; the card shows that Computer (by id), the runtime, the model and the seats used with it. The person confirming becomes its creator (and so may edit and delete it).
  // No credential is returned to anyone; no server role, scope or grant changes. A new agent counts toward the
  // plan's agent capacity: the route refuses one over it, and nothing is bought. No params.
  "POST /api/agents": {
    summaryTemplate: "agent.create",
    // A new agent runs and spends on its own: its own card, never a plan's step (RFC 085 §9).
    consequential: true,
    paramsSchema: z.strictObject({}),
    bodySchema: z.strictObject({ name: z.string().min(1).max(80), description: z.string().max(200).optional() }),
    permission: "createAgents",
    // The route's own fixed sentence for its capability check (and its fence). Not agent_name_invalid (its sentence can
    // quote the name), agent_name_taken (the service's message), handle_confusable or the capacity refusals.
    shownRefusalCodes: ["agent_create_forbidden"],
    operation: {
      name: "agent:create",
      argsSchema: z.strictObject({ name: z.string().trim().min(1).max(81), description: z.string().max(200).optional() }),
      resolve: resolveAgentCreate,
      doc: {
        summary: "Create an agent with the server's default runtime and model, on an available Computer; the person confirming becomes its creator.",
        args: { name: "the new agent's handle (`@name` or `name`)", description: "what it does, up to 200 characters (optional)" },
        confirmer: "a server owner or admin",
        example: { name: "@scout", description: "Watches the launch checklist." },
      },
    },
  },
  // Never-delegable review (§3.1, §5): the body is exactly `{ workspace: "keep" }`: the same route also deletes the
  // agent's workspace on its Computer (`"delete"`), never from this card (the schema is the literal and nothing else).
  // The one param is the agent's uuid. Archiving stops the agent, removes it from its channels (its DMs end), releases
  // the tasks it holds and revokes its own credentials (sk_agent_*: the agent's, returned to no one; no one gains any);
  // no seat is bought, no server role, scope or grant is given, nothing is made public. It can't be undone (there is
  // no restore): the card says so, and counts the channels it leaves and the open tasks released (rebuilt at confirm:
  // a different count asks again). Never the preparing agent itself, an App's bot or a personal assistant.
  "DELETE /api/agents/:id": {
    summaryTemplate: "agent.archive",
    // It can't be undone: its own card, never a plan's step (RFC 085 §9).
    consequential: true,
    paramsSchema: z.strictObject({ id: z.uuid() }),
    bodySchema: z.strictObject({ workspace: z.literal("keep") }),
    permission: "deleteAgents",
    // Fixed sentences in the route and its archive errors. Not server_membership_revoked (the fence error's message).
    shownRefusalCodes: [
      "agent_not_found", "insufficient_role", "app_bot_lifecycle_managed", "archive_workspace_choice_invalid", "archive_workspace_unavailable",
      "archive_migration_active",
    ],
    operation: {
      name: "agent:archive",
      argsSchema: agentArgs(),
      resolve: resolveAgentArchive,
      doc: {
        summary: "Archive an agent for good: it stops, leaves its channels and its open tasks are released; its workspace is kept. It can't be restored. Never yourself.",
        args: { agent: "the agent's handle, as `raft server info --agents` lists it" },
        confirmer: "a server owner or admin, or the agent's creator",
        example: { agent: "@old-builder" },
      },
    },
  },
};
