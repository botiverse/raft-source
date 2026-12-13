/**
 * RFC 085 §4.3, the summary templates of the `card` list
 * (delegableCardRoutes.ts), by its entries' `summaryTemplate`. Templates live
 * with the list, and change with the same review.
 *
 * A template turns a route's request (its path params and body) into the
 * summary model the person approves, and says how the card draws it. The
 * model holds ids and values only, never a display name: it is rebuilt at
 * commit and compared with what was prepared (a rename is not a change; a
 * different Computer, member or role is). The card draws it from message keys
 * (actionCardMessages, every locale) over EntityRefs, so each viewer's
 * client names what it can see.
 *
 * The first templates (§7): starting and stopping an agent, and lowering a
 * channel member's role. The routeAuthorityClassification structure test
 * refuses a `card` entry whose template has no entry here.
 *
 * Services are imported where they are used: the structure test reads this
 * module before it captures the app's routes, so it stays as light as the
 * list.
 */
import type { ActionCardSpecNames, PreparedRequestDisplay, PreparedRequestModel, ServerId } from "@botiverse/raft-shared";
import type { DelegableRefusal } from "./delegableCardRoutes";

/**
 * Whose eyes a template builds or names for:
 * - `agent`: the preparing agent (prepare; again before a changed card may be
 *   confirmed; its result);
 * - `user`: the person committing it;
 * - `conversation`: everyone in the conversation the card is in, for the
 *   card's own fallback names (a neutral name, "a private channel", unless
 *   they all may see the real one, §4.4).
 */
export type DelegableViewer =
  | { kind: "agent"; agentId: string }
  | { kind: "user"; userId: string }
  | { kind: "conversation"; channelId: string };

export interface DelegableTemplateContext {
  serverId: ServerId;
  viewer: DelegableViewer;
}

/** The eyes of whoever prepares a card: the agent. */
export type DelegablePreparerViewer = Extract<DelegableViewer, { kind: "agent" }>;

/**
 * Whose visibility stands for the agent that prepares (or prepared) a request
 * card: the agent's own. An agent row that is gone stays the agent (whose
 * checks then find nothing).
 */
export function preparingAgentViewer(agentId: string): DelegablePreparerViewer {
  return { kind: "agent", agentId };
}

/** A route's request as the card stores and runs it. */
export interface DelegableRequest {
  params: Readonly<Record<string, string>>;
  body: Readonly<Record<string, unknown>>;
}

export interface DelegableSummaryTemplate {
  /** The card's copy: message keys for its title, its confirm verb and its fields (each over one model entry). */
  display: PreparedRequestDisplay;
  /**
   * The summary model of `request` as things are now. Something `viewer`
   * can't see is the uniform refusal reading it would be: at prepare and
   * before a changed card is offered again that viewer is the preparing agent
   * (RFC 085 §4.2, Warden),
   * at commit the person.
   */
  model(request: DelegableRequest, ctx: DelegableTemplateContext): Promise<{ ok: true; model: PreparedRequestModel } | DelegableRefusal>;
  /** Names for the model's entities as `viewer` may see them (none: the client's own name, or a short id). */
  names(model: PreparedRequestModel, ctx: DelegableTemplateContext): Promise<ActionCardSpecNames>;
}

// ── Who sees what ───────────────────────────────────────────────────────────

/**
 * The one refusal for a person or an agent the viewer can't see, as reading
 * them by name gets it (`raft user info`): the same code and sentence whether
 * they exist or not.
 */
export const DELEGABLE_PERSON_NOT_FOUND: DelegableRefusal = {
  ok: false,
  status: 404,
  refusal: {
    code: "user_not_found",
    error: "Not found, or you don't have access: nobody you can see on this server has that name, so check the name against who is on the server.",
  },
};

/** A channel the viewer can't see, as reading it gets it (AGENT_CHANNEL_NOT_FOUND_REFUSAL's code and sentence). */
export async function delegableChannelNotFound(): Promise<DelegableRefusal> {
  const { AGENT_CHANNEL_NOT_FOUND_REFUSAL } = await import("../routes/agentRouteRefusals");
  return { ok: false, status: 404, refusal: AGENT_CHANNEL_NOT_FOUND_REFUSAL };
}

/**
 * Whether an id may be looked up at all: a uuid. The entries' params schemas
 * already hold every id to one; this keeps a template's own reads from
 * handing anything else to the database (a 500, not a refusal) if a schema
 * were ever loosened.
 */
async function isId(value: string | undefined): Promise<boolean> {
  const { looksLikeUuid } = await import("@botiverse/raft-shared");
  return typeof value === "string" && looksLikeUuid(value);
}

/** A live agent of this server `viewer` may find (another person's personal assistant is no one to them), else null. */
export async function agentSeenBy(agentId: string, ctx: DelegableTemplateContext) {
  const { getAgent } = await import("./agentService");
  const { isAgentFindableBy } = await import("./agentMemberListPolicy");
  if (!await isId(agentId)) return null;
  const agent = await getAgent(agentId);
  if (!agent || agent.serverId !== ctx.serverId) return null;
  const { viewer } = ctx;
  if (viewer.kind === "agent" && !isAgentFindableBy({ agentId: viewer.agentId }, agent)) return null;
  if (viewer.kind === "user" && !isAgentFindableBy({ userId: viewer.userId }, agent)) return null;
  // Everyone in a conversation: never a personal assistant (only its owner finds it).
  if (viewer.kind === "conversation" && agent.assistantOwnerUserId) return null;
  return agent;
}

/** A channel of this server `viewer` may see, else null (everyone in a conversation: conversationMaySee decides its name). */
export async function channelSeenBy(channelId: string, ctx: DelegableTemplateContext) {
  const channelService = await import("./channelService");
  if (!await isId(channelId)) return null;
  const channel = await channelService.getChannel(channelId);
  if (!channel || channel.serverId !== ctx.serverId) return null;
  const { viewer } = ctx;
  if (viewer.kind === "agent" && !await channelService.canAgentAccessChannel(channel.id, viewer.agentId)) return null;
  if (viewer.kind === "user" && !await channelService.canUserAccessChannel(channel.id, viewer.userId, ctx.serverId)) return null;
  return channel;
}

/**
 * Whether a person is a member of this server `viewer` may name: an agent
 * sees the server's people unless the server hides its people from agents
 * (the directory `raft server info` shows); a person or a conversation sees
 * the server's members (the route checks the committing person itself).
 */
export async function personSeenBy(userId: string, ctx: DelegableTemplateContext): Promise<boolean> {
  const serverService = await import("./serverService");
  if (!await isId(userId) || !await serverService.isMember(ctx.serverId, userId)) return false;
  if (ctx.viewer.kind === "agent") return !await serverService.shouldHideHumanDirectoryFromAgentRequester(ctx.serverId, ctx.viewer.agentId);
  return true;
}

/** The conversation a card is in, at its root (a thread's or a task's parent channel). */
async function rootConversation(channelId: string) {
  const channelService = await import("./channelService");
  const { isSubConversationType } = await import("@botiverse/raft-shared");
  const channel = await channelService.getChannel(channelId);
  if (!channel) return null;
  if (isSubConversationType(channel.type) && channel.parentChannelId) return channelService.getChannel(channel.parentChannelId);
  return channel;
}

/**
 * Whether everyone in the conversation a card is posted in may see an entity
 * (RFC 085 §4.4: the card's fallback names stay neutral otherwise; each
 * client still names what its own viewer sees). Conservative: a member of
 * that conversation is seen by everyone in it; an agent (never a personal
 * assistant, agentSeenBy) or a public channel of this server is seen by
 * everyone outside a Joint channel, whose readers include other servers'
 * people.
 */
async function conversationMaySee(conversationId: string, entity: { kind: "user" | "agent" | "channel"; id: string }): Promise<boolean> {
  const channelService = await import("./channelService");
  const root = await rootConversation(conversationId);
  if (!root) return false;
  if (entity.kind === "channel") {
    if (entity.id === root.id) return true;
    const channel = await channelService.getChannel(entity.id);
    return !!channel && channel.type === "channel" && root.type !== "joint" && channel.serverId === root.serverId;
  }
  if (entity.kind === "user") return channelService.isChannelHuman(root.id, entity.id);
  if (await channelService.isChannelAgent(root.id, entity.id)) return true;
  return root.type !== "joint";
}

/** At most this many people (and as many agents) outside a private channel are checked one by one; more, and not everyone sees it. */
const CARD_CONVERSATION_CHECK_MAX = 20;

/**
 * Whether everyone who can read the conversation a card is posted in (at its root: a thread's or a task's parent)
 * can see `channelId`, so a card there may show its name or its pinned Artifact's title as plain text. Strict, and
 * bounded: a Joint conversation never (its readers include other servers' people); the channel itself always; a
 * public channel of this server unless a Guest of the conversation isn't in it (Guests see only their own channel);
 * a private channel only from a private channel or a DM whose every person and agent can see it (members of the
 * channel, or each checked, at most CARD_CONVERSATION_CHECK_MAX of each), never from a public channel, which every
 * member of the server reads.
 */
export async function everyoneInConversationSees(conversationId: string, channelId: string, serverId: ServerId): Promise<boolean> {
  const channelService = await import("./channelService");
  const root = await rootConversation(conversationId);
  const target = await channelService.getChannel(channelId);
  if (!root || !target || root.serverId !== serverId || target.serverId !== serverId || root.type === "joint") return false;
  if (root.id === target.id) return true;
  const { getDb } = await import("../db/index");
  const { channelAgents, channelHumans, serverMembers } = await import("../db/schema");
  const { and, eq, notInArray } = await import("drizzle-orm");
  const db = getDb();
  const inTarget = db.select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, target.id));
  if (target.type === "channel") {
    const [guest] = await db.select({ userId: channelHumans.userId }).from(channelHumans)
      .innerJoin(serverMembers, and(eq(serverMembers.userId, channelHumans.userId), eq(serverMembers.serverId, serverId), eq(serverMembers.role, "guest")))
      .where(and(eq(channelHumans.channelId, root.id), notInArray(channelHumans.userId, inTarget)))
      .limit(1);
    return !guest;
  }
  if (target.type !== "private" || (root.type !== "private" && root.type !== "dm")) return false;
  const people = await db.select({ id: channelHumans.userId }).from(channelHumans)
    .where(and(eq(channelHumans.channelId, root.id), notInArray(channelHumans.userId, inTarget)))
    .limit(CARD_CONVERSATION_CHECK_MAX + 1);
  const agentsInTarget = db.select({ agentId: channelAgents.agentId }).from(channelAgents).where(eq(channelAgents.channelId, target.id));
  const agentRows = await db.select({ id: channelAgents.agentId }).from(channelAgents)
    .where(and(eq(channelAgents.channelId, root.id), notInArray(channelAgents.agentId, agentsInTarget)))
    .limit(CARD_CONVERSATION_CHECK_MAX + 1);
  if (people.length > CARD_CONVERSATION_CHECK_MAX || agentRows.length > CARD_CONVERSATION_CHECK_MAX) return false;
  // One at a time, at most CARD_CONVERSATION_CHECK_MAX each (those outside the channel: a server owner or admin may still see it).
  for (const person of people) if (!await channelService.canUserAccessChannel(target.id, person.id, serverId)) return false;
  for (const agent of agentRows) if (!await channelService.canAgentAccessChannel(target.id, agent.id)) return false;
  return true;
}

/** An agent's handle for `ctx.viewer`, when it may see it. */
async function agentNames(agentId: string, ctx: DelegableTemplateContext): Promise<ActionCardSpecNames> {
  const agent = await agentSeenBy(agentId, ctx);
  if (!agent) return {};
  if (ctx.viewer.kind === "conversation" && !await conversationMaySee(ctx.viewer.channelId, { kind: "agent", id: agent.id })) return {};
  return { agents: { [agent.id]: agent.name } };
}

// ── The templates ───────────────────────────────────────────────────────────

/**
 * Starting or stopping an agent (POST /api/agents/:id/start, /stop): the
 * person approves the agent, by id. Its Computer is not in the model: the
 * route runs or stops the agent where it is, and no card names a Computer.
 */
function agentLifecycleTemplate(display: PreparedRequestDisplay): DelegableSummaryTemplate {
  return {
    display,
    async model(request, ctx) {
      const agent = await agentSeenBy(request.params.id!, ctx);
      if (!agent) return DELEGABLE_PERSON_NOT_FOUND;
      return { ok: true, model: { agent: { kind: "agent", id: agent.id } } };
    },
    async names(model, ctx) {
      const entry = model.agent;
      return entry && entry.kind === "agent" ? agentNames(entry.id, ctx) : {};
    },
  };
}

/**
 * Restarting an agent (POST /api/agents/:id/reset with `mode: "restart"`): the
 * person approves the agent. The same route also resets the session and the
 * workspace, which are never this card's, so the body is checked here too,
 * whatever the list's schema took: the card never says Restart for another mode.
 */
const agentRestartLifecycle = agentLifecycleTemplate({
  title: "actionCard.preparedRequest.agentRestart.title",
  verb: "actionCard.preparedRequest.agentRestart.verb",
  fields: [{ label: "actionCard.field.agent", value: "agent" }],
});
const agentRestartTemplate: DelegableSummaryTemplate = {
  ...agentRestartLifecycle,
  async model(request, ctx) {
    if (request.body.mode !== "restart" || Object.keys(request.body).length !== 1) {
      return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card only restarts an agent: it never resets its session or workspace." } };
    }
    return agentRestartLifecycle.model(request, ctx);
  },
};

/** Names for a model's `channel` and `member` (a person or an agent), as `ctx.viewer` may see them. */
async function channelMemberNames(model: PreparedRequestModel, ctx: DelegableTemplateContext): Promise<ActionCardSpecNames> {
  const names: ActionCardSpecNames = {};
  const channel = model.channel;
  if (channel && channel.kind === "channel") {
    const seen = await channelSeenBy(channel.id, ctx);
    if (seen && (ctx.viewer.kind !== "conversation" || await conversationMaySee(ctx.viewer.channelId, { kind: "channel", id: seen.id }))) {
      names.channels = { [seen.id]: seen.name };
    }
  }
  const member = model.member;
  if (member && member.kind === "agent") Object.assign(names, await agentNames(member.id, ctx));
  if (member && member.kind === "user" && await personSeenBy(member.id, ctx)
    && (ctx.viewer.kind !== "conversation" || await conversationMaySee(ctx.viewer.channelId, { kind: "user", id: member.id }))) {
    const { getDb } = await import("../db/index");
    const { users } = await import("../db/schema");
    const { eq } = await import("drizzle-orm");
    const [person] = await getDb().select({ name: users.name }).from(users).where(eq(users.id, member.id)).limit(1);
    if (person) names.users = { [member.id]: person.name };
  }
  return names;
}

/**
 * Lowering a channel member's role (PATCH
 * /api/channels/:id/members/:targetType/:memberId/role with `role: member`):
 * the person approves the channel, the member (a person or an agent, by id)
 * and the role it becomes, which the entry's body schema holds to `member`
 * (the same route also promotes; promoting is never delegable, RFC 085 §5).
 */
const removeChannelAdminTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.removeChannelAdmin.title",
    verb: "actionCard.preparedRequest.removeChannelAdmin.verb",
    fields: [
      { label: "actionCard.field.channel", value: "channel" },
      { label: "actionCard.preparedRequest.field.member", value: "member" },
    ],
  },
  async model(request, ctx) {
    const channelService = await import("./channelService");
    // The body first: whatever the list's schema took, a summary never says a role but member.
    if (request.body.role !== "member") {
      return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card only lowers a channel member's role to member: it never makes anyone an admin." } };
    }
    const channel = await channelSeenBy(request.params.id!, ctx);
    if (!channel) return delegableChannelNotFound();
    const { targetType, memberId } = request.params;
    if (targetType === "user") {
      if (!await personSeenBy(memberId!, ctx) || !await channelService.isChannelHuman(channel.id, memberId!)) return DELEGABLE_PERSON_NOT_FOUND;
    } else if (targetType === "agent") {
      const agent = await agentSeenBy(memberId!, ctx);
      if (!agent || !await channelService.isChannelAgent(channel.id, agent.id)) return DELEGABLE_PERSON_NOT_FOUND;
    } else {
      return DELEGABLE_PERSON_NOT_FOUND;
    }
    return {
      ok: true,
      model: {
        channel: { kind: "channel", id: channel.id },
        member: { kind: targetType, id: memberId! },
        role: { kind: "text", text: "member" },
      },
    };
  },
  names: channelMemberNames,
};

/**
 * Archiving or unarchiving a channel (POST /api/channels/:id/archive,
 * /unarchive): the person approves the channel, by id. An archive also says
 * how many Guests lose their server membership with it (the route ends them in
 * the same commit), as text, so a different count at confirm asks again.
 */
function channelArchiveTemplate(archive: boolean): DelegableSummaryTemplate {
  const key = archive ? "channelArchive" : "channelUnarchive";
  return {
    display: {
      title: `actionCard.preparedRequest.${key}.title`,
      verb: `actionCard.preparedRequest.${key}.verb`,
      fields: [
        { label: "actionCard.field.channel", value: "channel" },
        ...(archive ? [{ label: "actionCard.preparedRequest.field.guestsLosingAccess", value: "guests" }] : []),
      ],
    },
    async model(request, ctx) {
      const channel = await channelSeenBy(request.params.id!, ctx);
      if (!channel) return delegableChannelNotFound();
      if (Object.keys(request.body).length !== 0) {
        return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card archives or unarchives a channel with no other change." } };
      }
      const model: PreparedRequestModel = { channel: { kind: "channel", id: channel.id } };
      if (archive) {
        const channelService = await import("./channelService");
        model.guests = { kind: "text", text: String((await channelService.archiveBoundGuestIds(channel.id)).length) };
      }
      return { ok: true, model };
    },
    async names(model, ctx) {
      const entry = model.channel;
      if (!entry || entry.kind !== "channel") return {};
      const seen = await channelSeenBy(entry.id, ctx);
      if (!seen || (ctx.viewer.kind === "conversation" && !await conversationMaySee(ctx.viewer.channelId, { kind: "channel", id: seen.id }))) return {};
      return { channels: { [seen.id]: seen.name } };
    },
  };
}

/** What the card's pinned-Artifact field says when the card doesn't change it, and when it unpins it. */
export const CHANNEL_ANNOUNCEMENT_TEXT = { unchanged: "unchanged", unpinned: "none (unpinned)" } as const;

/** The viewer as the announcement checks read it (channelAnnouncementChange); null for a conversation. */
function announcementActor(ctx: DelegableTemplateContext) {
  if (ctx.viewer.kind === "agent") return { type: "agent" as const, id: ctx.viewer.agentId, serverId: ctx.serverId };
  if (ctx.viewer.kind === "user") return { type: "user" as const, id: ctx.viewer.userId, serverId: ctx.serverId };
  return null;
}

/**
 * The pinned-Artifact field of a channel:update card: unchanged, unpinned, or
 * the Artifact's title (frozen as text, as the channel's name is). The
 * Artifact must be one `ctx.viewer` sees, homed in that channel, with
 * announcements on (channelAnnouncementChange: the route's own check; whether
 * the person may set it is the route's at confirm). A different title at
 * confirm asks again.
 */
async function announcementModel(channel: { id: string; name: string; type: string; serverId: string }, raw: unknown, ctx: DelegableTemplateContext): Promise<{ ok: true; text: string } | DelegableRefusal> {
  if (raw === undefined) return { ok: true, text: CHANNEL_ANNOUNCEMENT_TEXT.unchanged };
  const actor = announcementActor(ctx);
  if (!actor) return delegableChannelNotFound();
  const { channelAnnouncementChange } = await import("./channelAnnouncements");
  const change = await channelAnnouncementChange({ actor, channel, raw, canEditChannelMetadata: true });
  if (!change.ok) return { ok: false, status: change.status, refusal: change.refusal };
  if (change.artifactId === null) return { ok: true, text: CHANNEL_ANNOUNCEMENT_TEXT.unpinned };
  const { channelAnnouncementObjectKind } = await import("../apps/firstPartyApps");
  const headline = (await channelAnnouncementObjectKind()?.objectKind.channelAnnouncement.headlines([change.artifactId]))?.get(change.artifactId);
  const title = headline?.title.trim() || change.artifactId;
  return { ok: true, text: title.length <= 200 ? title : `${title.slice(0, 199)}…` };
}

/**
 * Renaming a channel, changing its description and/or its pinned Artifact
 * (PATCH /api/channels/:id with `name`, `description` and/or `announcement`
 * only): the person approves the channel (drawn by its current name, so the
 * card reads old → new), the name and description it will have after, each as
 * text (one the card doesn't change shows its current value; an empty
 * description shows as "—"), and the Artifact it pins after, by its title
 * ("unchanged" or "none (unpinned)" otherwise). Any other body key (the route
 * also sets visibility and visitor access) is refused here, whatever the
 * list's schema took.
 */
const channelUpdateTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.channelUpdate.title",
    verb: "actionCard.preparedRequest.channelUpdate.verb",
    fields: [
      { label: "actionCard.field.channel", value: "channel" },
      { label: "actionCard.preparedRequest.field.currentName", value: "currentName" },
      { label: "actionCard.preparedRequest.field.newName", value: "name" },
      { label: "actionCard.preparedRequest.field.newDescription", value: "description" },
      { label: "actionCard.preparedRequest.field.pinnedArtifactAfter", value: "announcement" },
    ],
  },
  async model(request, ctx) {
    const keys = Object.keys(request.body);
    if (keys.length === 0 || keys.some((key) => key !== "name" && key !== "description" && key !== "announcement")) {
      return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card only renames a channel, changes its description or changes its pinned Artifact." } };
    }
    const channel = await channelSeenBy(request.params.id!, ctx);
    if (!channel) return delegableChannelNotFound();
    const announcement = await announcementModel(channel, request.body.announcement, ctx);
    if (!announcement.ok) return announcement;
    const name = typeof request.body.name === "string" ? request.body.name : channel.name;
    const description = typeof request.body.description === "string" ? request.body.description : (channel.description ?? "");
    return {
      ok: true,
      model: {
        channel: { kind: "channel", id: channel.id },
        // Frozen as text (AppFather): the channel field shows the name at render time, so after a rename the card
        // would lose what it was called. A rename by someone else before confirm changes this and asks again.
        currentName: { kind: "text", text: channel.name },
        name: { kind: "text", text: name.slice(0, 200) },
        description: { kind: "text", text: description.length > 0 ? description.slice(0, 200) : "—" },
        announcement: { kind: "text", text: announcement.text },
      },
    };
  },
  names: channelNames,
};

/** A channel's name for `ctx.viewer`, when it may see it. */
async function channelNames(model: PreparedRequestModel, ctx: DelegableTemplateContext): Promise<ActionCardSpecNames> {
  const entry = model.channel;
  if (!entry || entry.kind !== "channel") return {};
  const seen = await channelSeenBy(entry.id, ctx);
  if (!seen || (ctx.viewer.kind === "conversation" && !await conversationMaySee(ctx.viewer.channelId, { kind: "channel", id: seen.id }))) return {};
  return { channels: { [seen.id]: seen.name } };
}

/** How a channel's visibility reads on a channel:set_visibility card (making one public says its history goes with it). */
export const CHANNEL_VISIBILITY_CHANGE_TEXT = {
  public: "public — everyone on this server can see and join it, and read its history",
  private: "private — only its members can see it",
} as const;

/**
 * Making a channel public or private (PATCH /api/channels/:id with
 * `visibility` only): the person approves the channel and who can see it
 * after, as a sentence (public says its history becomes readable to everyone
 * on the server). Checked here, so at prepare and again at confirm: the body
 * is exactly `{ visibility: "public" | "private" }`, the channel public or
 * private (never #all), not archived and not already that way.
 */
const channelVisibilityTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.channelVisibility.title",
    verb: "actionCard.preparedRequest.channelVisibility.verb",
    fields: [
      { label: "actionCard.field.channel", value: "channel" },
      { label: "actionCard.preparedRequest.field.visibility", value: "visibility" },
    ],
  },
  async model(request, ctx) {
    const { visibility } = request.body;
    if (Object.keys(request.body).length !== 1 || (visibility !== "public" && visibility !== "private")) {
      return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card makes a channel public or private and changes nothing else." } };
    }
    const channel = await channelSeenBy(request.params.id!, ctx);
    if (!channel) return delegableChannelNotFound();
    const channelService = await import("./channelService");
    if (!["channel", "private"].includes(channel.type) || channelService.isAllSystemChannel(channel)) {
      return { ok: false, status: 400, refusal: { code: "channel_visibility_unsupported", error: "A request card makes only public and private channels other than #all public or private." } };
    }
    if (channel.archivedAt) return { ok: false, status: 409, refusal: { code: "channel_archived", error: `#${channel.name} is archived: unarchive it first (channel:unarchive).` } };
    if ((channel.type === "channel") === (visibility === "public")) return { ok: false, status: 400, refusal: { code: "nothing_to_change", error: `#${channel.name} is already ${visibility}.` } };
    return { ok: true, model: { channel: { kind: "channel", id: channel.id }, visibility: { kind: "text", text: CHANNEL_VISIBILITY_CHANGE_TEXT[visibility] } } };
  },
  names: channelNames,
};

/**
 * People and agents added to a channel as a request card may add them (POST
 * /api/channels/:id/members/batch with `userIds?` and `agentIds?` only, up to
 * ten each): a public or private channel `ctx.viewer` sees (never #all), not
 * archived; each person or agent one `ctx.viewer` may name (never another
 * person's personal assistant), and not everyone of them in the channel
 * already. The model: the channel and the handles of those not in it yet
 * (anyone already in is left off the card; adding them again changes nothing).
 */
export async function channelAddMembersModel(channelId: string, body: Readonly<Record<string, unknown>>, ctx: DelegableTemplateContext): Promise<{ ok: true; model: PreparedRequestModel } | DelegableRefusal> {
  const { userIds = [], agentIds = [] } = body;
  if (Object.keys(body).some((key) => key !== "userIds" && key !== "agentIds") || !Array.isArray(userIds) || !Array.isArray(agentIds)
    || userIds.length + agentIds.length === 0 || userIds.length > 10 || agentIds.length > 10 || [...userIds, ...agentIds].some((id) => typeof id !== "string")) {
    return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card adds people and agents to a channel and sends nothing else." } };
  }
  const channelService = await import("./channelService");
  const channel = await channelSeenBy(channelId, ctx);
  if (!channel) return delegableChannelNotFound();
  if (!["channel", "private"].includes(channel.type) || channelService.isAllSystemChannel(channel)) {
    return { ok: false, status: 400, refusal: { code: "channel_member_add_unsupported", error: `A request card can't add members to #${channel.name}: only to public and private channels other than #all.` } };
  }
  if (channel.archivedAt) return { ok: false, status: 409, refusal: { code: "channel_archived", error: `#${channel.name} is archived: unarchive it first (channel:unarchive).` } };
  const handles: string[] = [];
  let newcomers = 0;
  if (userIds.length > 0) {
    const { getDb } = await import("../db/index");
    const { users } = await import("../db/schema");
    const { eq } = await import("drizzle-orm");
    for (const userId of userIds as string[]) {
      if (!await personSeenBy(userId, ctx)) return DELEGABLE_PERSON_NOT_FOUND;
      const [person] = await getDb().select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
      if (!person) return DELEGABLE_PERSON_NOT_FOUND;
      if (await channelService.isChannelHuman(channel.id, userId)) continue;
      handles.push(`@${person.name}`);
      newcomers += 1;
    }
  }
  for (const agentId of agentIds as string[]) {
    const agent = await agentSeenBy(agentId, ctx);
    if (!agent) return DELEGABLE_PERSON_NOT_FOUND;
    if (await channelService.isChannelAgent(channel.id, agent.id)) continue;
    handles.push(`@${agent.name}`);
    newcomers += 1;
  }
  if (newcomers === 0) {
    return { ok: false, status: 400, refusal: { code: "nothing_to_change", error: `Everyone named is already in #${channel.name}.` } };
  }
  const members = handles.join(", ");
  return {
    ok: true,
    model: {
      channel: { kind: "channel", id: channel.id },
      members: { kind: "text", text: members.length <= 200 ? members : `${members.slice(0, 199)}…` },
    },
  };
}

/** Adding people and agents to a channel: the person approves the channel and who joins it (channelAddMembersModel). */
const channelAddMembersTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.channelMembersAdd.title",
    verb: "actionCard.preparedRequest.channelMembersAdd.verb",
    fields: [
      { label: "actionCard.field.channel", value: "channel" },
      { label: "actionCard.preparedRequest.field.membersAdded", value: "members" },
    ],
  },
  async model(request, ctx) {
    return channelAddMembersModel(request.params.id!, request.body, ctx);
  },
  names: channelNames,
};

/** What a channel:leave card says about getting back in. */
export const CHANNEL_LEAVE_RETURN_TEXT = {
  public: "you can join it again at any time",
  private: "it's private: only one of its members can add you back",
} as const;

/**
 * Leaving a channel (POST /api/channels/:id/leave, no body): the route is
 * the person's own leave, so whoever confirms (only the person the card names)
 * leaves. The person approves the channel and how they would get back in (a
 * private channel takes a member to add them). Checked here: a public or
 * private channel other than #all, not archived; at confirm, the person a
 * member of it, not a Guest bound to it (leaving would end their server
 * membership) and not its last member (a private channel would be deleted;
 * the route refuses that from a card too).
 */
const channelLeaveTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.channelLeave.title",
    verb: "actionCard.preparedRequest.channelLeave.verb",
    fields: [
      { label: "actionCard.field.channel", value: "channel" },
      { label: "actionCard.preparedRequest.field.afterLeaving", value: "rejoin" },
    ],
  },
  async model(request, ctx) {
    if (Object.keys(request.body).length > 0) {
      return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card leaves a channel and sends nothing else." } };
    }
    const channelService = await import("./channelService");
    const channel = await channelSeenBy(request.params.id!, ctx);
    if (!channel) return delegableChannelNotFound();
    if (!["channel", "private"].includes(channel.type) || channelService.isAllSystemChannel(channel)) {
      return { ok: false, status: 400, refusal: { code: "channel_leave_unsupported", error: "A request card leaves only public and private channels other than #all." } };
    }
    if (channel.archivedAt) return { ok: false, status: 409, refusal: { code: "channel_archived", error: `#${channel.name} is archived, so it can't be left now.` } };
    if (ctx.viewer.kind === "user") {
      // Named, not "You": the preparing agent reads this refusal too.
      const { getDb } = await import("../db/index");
      const { users } = await import("../db/schema");
      const { eq } = await import("drizzle-orm");
      const [person] = await getDb().select({ name: users.name }).from(users).where(eq(users.id, ctx.viewer.userId)).limit(1);
      const who = person ? `@${person.name}` : "The person who confirms";
      if (!await channelService.isChannelHuman(channel.id, ctx.viewer.userId)) {
        return { ok: false, status: 409, refusal: { code: "not_channel_member", error: `${who} isn't in #${channel.name}, so there is nothing to leave.` } };
      }
      if (await channelService.isChannelBoundGuest(ctx.serverId, channel.id, ctx.viewer.userId)) {
        return { ok: false, status: 409, refusal: { code: "channel_guest_leave_unsupported", error: `${who} is a Guest of #${channel.name}: leaving it also ends their membership of this server, so they leave it themselves.` } };
      }
      // As channel:remove_member: never the leave that empties it (a private channel would be deleted).
      if (await channelService.isOnlyChannelMember(channel.id, { type: "user", id: ctx.viewer.userId })) {
        return { ok: false, status: 409, refusal: { code: "last_channel_member", error: `${who} is the last member of #${channel.name}: leaving would leave it empty${channel.type === "private" ? " and delete it" : ""}, which a request card never does.` } };
      }
    }
    return {
      ok: true,
      model: { channel: { kind: "channel", id: channel.id }, rejoin: { kind: "text", text: CHANNEL_LEAVE_RETURN_TEXT[channel.type === "channel" ? "public" : "private"] } },
    };
  },
  names: channelNames,
};

/**
 * Removing a person or an agent from a channel (DELETE
 * /api/channels/:id/members/user|agent/:memberId): the person approves the
 * channel and who leaves it. Checked here, so at prepare and again at confirm:
 * no body, a public or private channel, the member still in it, not a Guest
 * bound to it (their server membership would end too) and not its last member
 * (a private channel would be deleted).
 */
function removeChannelMemberTemplate(kind: "user" | "agent"): DelegableSummaryTemplate {
  return {
    display: {
      title: "actionCard.preparedRequest.channelMemberRemove.title",
      verb: "actionCard.preparedRequest.channelMemberRemove.verb",
      fields: [
        { label: "actionCard.field.channel", value: "channel" },
        { label: "actionCard.preparedRequest.field.member", value: "member" },
      ],
    },
    async model(request, ctx) {
      const channelService = await import("./channelService");
      if (Object.keys(request.body).length > 0) {
        return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card removes a channel member and sends nothing else." } };
      }
      const channel = await channelSeenBy(request.params.id!, ctx);
      if (!channel) return delegableChannelNotFound();
      if (!["channel", "private"].includes(channel.type) || channelService.isAllSystemChannel(channel)) {
        return { ok: false, status: 400, refusal: { code: "channel_member_remove_unsupported", error: "A request card removes members only from public and private channels other than #all." } };
      }
      const memberId = request.params.memberId!;
      if (kind === "user") {
        if (!await personSeenBy(memberId, ctx) || !await channelService.isChannelHuman(channel.id, memberId)) return DELEGABLE_PERSON_NOT_FOUND;
        if (await channelService.isChannelBoundGuest(ctx.serverId, channel.id, memberId)) {
          return { ok: false, status: 409, refusal: { code: "channel_guest_remove_unsupported", error: `They are a Guest of #${channel.name}: removing them also ends their membership of this server, so remove them from the channel's member list yourself.` } };
        }
      } else {
        const agent = await agentSeenBy(memberId, ctx);
        if (!agent || !await channelService.isChannelAgent(channel.id, agent.id)) return DELEGABLE_PERSON_NOT_FOUND;
      }
      if (await channelService.isOnlyChannelMember(channel.id, { type: kind, id: memberId })) {
        return { ok: false, status: 409, refusal: { code: "last_channel_member", error: `They are the last member of #${channel.name}: removing them would leave it empty${channel.type === "private" ? " and delete it" : ""}, which a request card never does.` } };
      }
      return { ok: true, model: { channel: { kind: "channel", id: channel.id }, member: { kind, id: memberId } } };
    },
    names: channelMemberNames,
  };
}

/**
 * A thread or task conversation and one of its Agent followers, as a request
 * card may remove it (DELETE
 * /api/channels/threads/:threadChannelId/followers/agents/:agentId): the
 * conversation `ctx.viewer` sees, a thread or a task conversation, not under a
 * DM, and under a Joint channel only on its host's copy (another server's copy
 * reaches only that side); the agent `ctx.viewer` may find, following it now.
 * The model: the parent channel, the conversation as text (the parent message's
 * short id, or the task's `#n`) and the agent.
 */
export async function threadFollowerModel(threadChannelId: string, agentId: string, ctx: DelegableTemplateContext): Promise<{ ok: true; model: PreparedRequestModel } | DelegableRefusal> {
  const channelService = await import("./channelService");
  const { isSubConversationType } = await import("@botiverse/raft-shared");
  const thread = await channelSeenBy(threadChannelId, ctx);
  if (!thread || !isSubConversationType(thread.type)) return delegableChannelNotFound();
  const threadParent = thread.type === "thread" ? await channelService.resolveThreadParent(thread) : null;
  const parentId = thread.type === "task" ? thread.parentChannelId : threadParent?.parentChannelId;
  const parent = parentId ? await channelService.getChannel(parentId) : null;
  if (!parent || parent.serverId !== ctx.serverId) return delegableChannelNotFound();
  const unsupported = (error: string): DelegableRefusal => ({ ok: false, status: 400, refusal: { code: "thread_follower_remove_unsupported", error } });
  if (parent.type === "dm") return unsupported("A request card can't remove an agent from the followers of a conversation in a direct message.");
  if (parent.type === "joint") {
    const { resolveJointHumanMembershipScopes } = await import("./jointHumanMembershipAccess");
    const scope = (await resolveJointHumanMembershipScopes({ localChannelIds: [parent.id], serverId: ctx.serverId })).get(parent.id);
    if (scope && scope.hostServerId !== ctx.serverId) {
      return unsupported(`#${parent.name} is a Joint channel hosted by another server: its threads' followers are managed from the host server's side.`);
    }
  }
  const agent = await agentSeenBy(agentId, ctx);
  if (!agent) return DELEGABLE_PERSON_NOT_FOUND;
  const followers = await channelService.getManagedThreadAgentFollowers(thread.id);
  if (!followers.some((follower) => follower.id === agent.id)) {
    return { ok: false, status: 409, refusal: { code: "not_thread_follower", error: `@${agent.name} doesn't follow that ${thread.type === "task" ? "task" : "thread"} now, so there is nothing to remove.` } };
  }
  let label: string | null = null;
  if (thread.type === "task" && thread.taskId) {
    const { getDb } = await import("../db/index");
    const { tasks } = await import("../db/schema");
    const { eq } = await import("drizzle-orm");
    const [task] = await getDb().select({ taskNumber: tasks.taskNumber }).from(tasks).where(eq(tasks.id, thread.taskId)).limit(1);
    if (task) label = `#${task.taskNumber}`;
  } else if (threadParent) {
    label = threadParent.parentMessageId.slice(0, 8);
  }
  if (!label) return delegableChannelNotFound();
  return { ok: true, model: { channel: { kind: "channel", id: parent.id }, thread: { kind: "text", text: label }, member: { kind: "agent", id: agent.id } } };
}

/**
 * Removing an agent from a thread's (or a task conversation's) followers: the
 * person approves the channel, the conversation in it and the agent. Checked
 * here, so at prepare and again at confirm: no body, and threadFollowerModel's
 * conversation and agent (it still follows it).
 */
const threadFollowerRemoveTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.threadFollowerRemove.title",
    verb: "actionCard.preparedRequest.threadFollowerRemove.verb",
    fields: [
      { label: "actionCard.field.channel", value: "channel" },
      { label: "actionCard.preparedRequest.field.thread", value: "thread" },
      { label: "actionCard.preparedRequest.field.member", value: "member" },
    ],
  },
  async model(request, ctx) {
    if (Object.keys(request.body).length > 0) {
      return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card removes a thread follower and sends nothing else." } };
    }
    return threadFollowerModel(request.params.threadChannelId!, request.params.agentId!, ctx);
  },
  names: channelMemberNames,
};

/**
 * Changing an agent's display name and/or description (PATCH /api/agents/:id
 * with `displayName` and/or `description` only): the person approves the
 * agent, its display name before (frozen as text, as channel:update freezes a
 * channel's name), and the display name and description it will have after;
 * one the card doesn't change shows its current value, an empty description
 * "—". Any other body key (the same route sets the model, the runtime, env
 * vars, a server role, the avatar) is refused here whatever the list's schema
 * took.
 */
const agentProfileUpdateTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.agentProfileUpdate.title",
    verb: "actionCard.preparedRequest.agentProfileUpdate.verb",
    fields: [
      { label: "actionCard.field.agent", value: "agent" },
      { label: "actionCard.preparedRequest.field.displayNameBefore", value: "displayNameBefore" },
      { label: "actionCard.preparedRequest.field.displayNameAfter", value: "displayName" },
      { label: "actionCard.preparedRequest.field.newDescription", value: "description" },
    ],
  },
  async model(request, ctx) {
    const keys = Object.keys(request.body);
    const { displayName, description } = request.body;
    if (keys.length === 0 || keys.some((key) => key !== "displayName" && key !== "description")
      || (displayName !== undefined && (typeof displayName !== "string" || displayName.trim().length === 0 || displayName.length > 80))
      || (description !== undefined && (typeof description !== "string" || description.length > 200))) {
      return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card only changes an agent's display name or description." } };
    }
    const agent = await agentSeenBy(request.params.id!, ctx);
    if (!agent) return DELEGABLE_PERSON_NOT_FOUND;
    // One line of visible text (oneLineName.ts), as the route holds it: at prepare and again at confirm.
    if (typeof displayName === "string") {
      const { agentDisplayNameOneLineRefusal } = await import("../routes/agentRouteRefusals");
      const notOneLine = agentDisplayNameOneLineRefusal(displayName, agent.displayName);
      if (notOneLine) return { ok: false, status: 400, refusal: notOneLine };
    }
    const before = agent.displayName ?? agent.name;
    const after = typeof displayName === "string" ? displayName : before;
    const describedAs = typeof description === "string" ? description : (agent.description ?? "");
    return {
      ok: true,
      model: {
        agent: { kind: "agent", id: agent.id },
        displayNameBefore: { kind: "text", text: before.slice(0, 200) },
        displayName: { kind: "text", text: after.slice(0, 200) },
        description: { kind: "text", text: describedAs.length > 0 ? describedAs.slice(0, 200) : "—" },
      },
    };
  },
  async names(model, ctx) {
    const entry = model.agent;
    return entry && entry.kind === "agent" ? agentNames(entry.id, ctx) : {};
  },
};

/** The one refusal for a task the viewer can't see, whether it exists or not (its channel hidden, or no such task). */
export const DELEGABLE_TASK_NOT_FOUND: DelegableRefusal = {
  ok: false,
  status: 404,
  refusal: { code: "task_not_found", error: "Not found, or you don't have access: no task you can see has that ref, so check it against the channel's task list." },
};

/** A task by id: its board (storage) channel, number, status and assignee, or null. */
export async function taskForCard(taskId: string) {
  if (!await isId(taskId)) return null;
  const { getDb } = await import("../db/index");
  const { tasks } = await import("../db/schema");
  const { eq } = await import("drizzle-orm");
  const [task] = await getDb().select({
    id: tasks.id, channelId: tasks.channelId, taskNumber: tasks.taskNumber, status: tasks.status, claimedByType: tasks.claimedByType, claimedById: tasks.claimedById,
  }).from(tasks).where(eq(tasks.id, taskId)).limit(1);
  return task ?? null;
}

/**
 * A task's assignment as a request card may make it (PATCH
 * /api/tasks/:taskId/assignee with `assignee` only): a task on a public or
 * private channel `ctx.viewer` sees, not done, not archived, and an assignee
 * `ctx.viewer` may name who is already a member of that channel (a card never
 * adds anyone to a channel) and isn't its assignee already. The model: the
 * channel, the task as `#n` and who it goes to.
 */
export async function taskAssignModel(taskId: string, assignee: { type: "user" | "agent"; id: string }, ctx: DelegableTemplateContext): Promise<{ ok: true; model: PreparedRequestModel } | DelegableRefusal> {
  const channelService = await import("./channelService");
  const task = await taskForCard(taskId);
  const channel = task ? await channelSeenBy(task.channelId, ctx) : null;
  if (!task || !channel) return DELEGABLE_TASK_NOT_FOUND;
  if (!["channel", "private"].includes(channel.type)) {
    return { ok: false, status: 400, refusal: { code: "task_assign_unsupported", error: "A request card assigns only tasks of public and private channels." } };
  }
  if (channel.archivedAt) return { ok: false, status: 409, refusal: { code: "channel_archived", error: `#${channel.name} is archived: its tasks don't change until it is unarchived.` } };
  if (task.status === "done") return { ok: false, status: 409, refusal: { code: "task_done", error: `#${task.taskNumber} is done, so it isn't assigned again.` } };
  const seen = assignee.type === "user" ? await personSeenBy(assignee.id, ctx) : !!await agentSeenBy(assignee.id, ctx);
  if (!seen) return DELEGABLE_PERSON_NOT_FOUND;
  const member = assignee.type === "user" ? await channelService.isChannelHuman(channel.id, assignee.id) : await channelService.isChannelAgent(channel.id, assignee.id);
  if (!member) {
    return { ok: false, status: 409, refusal: { code: "assignee_not_member", error: `They aren't a member of #${channel.name}: a task there goes only to someone in it, and a request card never adds anyone to a channel.` } };
  }
  if (task.claimedByType === assignee.type && task.claimedById === assignee.id) {
    return { ok: false, status: 400, refusal: { code: "nothing_to_change", error: `#${task.taskNumber} is already assigned to them.` } };
  }
  return { ok: true, model: { channel: { kind: "channel", id: channel.id }, task: { kind: "text", text: `#${task.taskNumber}` }, member: { kind: assignee.type, id: assignee.id } } };
}

/**
 * Assigning a task (PATCH /api/tasks/:taskId/assignee): the person approves
 * the channel, the task and who it goes to. The body is exactly `{ assignee:
 * { type, id } }`, checked here whatever the list's schema took: never a
 * reason (it would be posted in the person's name), never unassigning, never a
 * revision; then taskAssignModel, at prepare and again at confirm.
 */
const taskAssignTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.taskAssign.title",
    verb: "actionCard.preparedRequest.taskAssign.verb",
    fields: [
      { label: "actionCard.field.channel", value: "channel" },
      { label: "actionCard.preparedRequest.field.task", value: "task" },
      { label: "actionCard.preparedRequest.field.assignee", value: "member" },
    ],
  },
  async model(request, ctx) {
    const assignee = request.body.assignee as { type?: unknown; id?: unknown } | null | undefined;
    if (Object.keys(request.body).length !== 1 || !assignee || typeof assignee !== "object" || Object.keys(assignee).length !== 2
      || (assignee.type !== "user" && assignee.type !== "agent") || typeof assignee.id !== "string") {
      return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card assigns a task to someone and sends nothing else." } };
    }
    return taskAssignModel(request.params.taskId!, { type: assignee.type, id: assignee.id }, ctx);
  },
  names: channelMemberNames,
};

/** How a new channel's visibility reads on its card (server-written, so a public channel says who can see it). */
export const CHANNEL_CREATE_VISIBILITY_TEXT = {
  public: "public — everyone on this server can see and join it",
  private: "private — only its members can see it",
} as const;

/** A refusal for a channel name the server already uses (archived channels keep theirs). */
export function delegableChannelNameTaken(name: string): DelegableRefusal {
  return { ok: false, status: 409, refusal: { code: "channel_name_taken", error: `#${name} is already used by a channel on this server (archived channels keep their names): choose another name.` } };
}

/**
 * A new channel as a request card may create it (POST /api/channels with
 * `name`, `description?`, `visibility` public or private, `userIds?`,
 * `agentIds?`): a valid name, not `all` and not already used on the server; a
 * description of at most 200 characters; first members `ctx.viewer` may name,
 * people who aren't Guests (a Guest is in its one channel only) and agents
 * (never another person's personal assistant). The model: the name, the
 * visibility as a sentence, the description, and the first members' handles
 * as they are now ("—" for none).
 */
export async function channelCreateModel(body: Readonly<Record<string, unknown>>, ctx: DelegableTemplateContext): Promise<{ ok: true; model: PreparedRequestModel } | DelegableRefusal> {
  const invalid: DelegableRefusal = { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card creates a public or private channel with a name, a description and its first members, and nothing else." } };
  const allowed = ["name", "description", "visibility", "userIds", "agentIds"];
  const { name, description, visibility, userIds = [], agentIds = [] } = body;
  if (Object.keys(body).some((key) => !allowed.includes(key)) || typeof name !== "string" || (visibility !== "public" && visibility !== "private")
    || (description !== undefined && (typeof description !== "string" || description.length > 200))
    || !Array.isArray(userIds) || !Array.isArray(agentIds) || userIds.length > 10 || agentIds.length > 10
    || [...userIds, ...agentIds].some((id) => typeof id !== "string")) {
    return invalid;
  }
  const { validateName } = await import("@botiverse/raft-shared");
  const channelService = await import("./channelService");
  const nameError = validateName(name, "Channel name");
  if (nameError) return { ok: false, status: 400, refusal: { code: "channel_name_invalid", error: nameError } };
  if (name.trim() !== name) return invalid;
  if (name === "all") return { ok: false, status: 400, refusal: { code: "channel_name_reserved", error: 'Channel name "all" is reserved' } };
  if (await channelService.isChannelNameTaken(ctx.serverId, name)) return delegableChannelNameTaken(name);

  const handles: string[] = [];
  if (userIds.length > 0) {
    const { getActorServerRoleInServer } = await import("../lib/actorPermissions");
    const { getDb } = await import("../db/index");
    const { users } = await import("../db/schema");
    const { eq } = await import("drizzle-orm");
    for (const userId of userIds as string[]) {
      if (!await personSeenBy(userId, ctx)) return DELEGABLE_PERSON_NOT_FOUND;
      if (await getActorServerRoleInServer(ctx.serverId, "user", userId) === "guest") {
        return { ok: false, status: 409, refusal: { code: "guest_other_channel", error: "A Guest is only in the channel they were invited to, so a new channel can't start with them in it." } };
      }
      const [person] = await getDb().select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
      if (!person) return DELEGABLE_PERSON_NOT_FOUND;
      handles.push(`@${person.name}`);
    }
  }
  for (const agentId of agentIds as string[]) {
    const agent = await agentSeenBy(agentId, ctx);
    if (!agent) return DELEGABLE_PERSON_NOT_FOUND;
    handles.push(`@${agent.name}`);
  }
  const members = handles.join(", ");
  return {
    ok: true,
    model: {
      name: { kind: "text", text: name },
      visibility: { kind: "text", text: CHANNEL_CREATE_VISIBILITY_TEXT[visibility] },
      description: { kind: "text", text: typeof description === "string" && description.length > 0 ? description : "—" },
      members: { kind: "text", text: members.length === 0 ? "—" : members.length <= 200 ? members : `${members.slice(0, 199)}…` },
    },
  };
}

/**
 * Creating a channel (POST /api/channels): the person approves its name, who
 * can see it (public says everyone on the server), its description and its
 * first members; the person confirming becomes its channel admin (the
 * route's own rule). Checked here, so at prepare and again at confirm: the
 * body (never a joint visibility or an action card's ids) and
 * channelCreateModel, the name still free.
 */
const channelCreateTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.channelCreate.title",
    verb: "actionCard.preparedRequest.channelCreate.verb",
    fields: [
      { label: "actionCard.field.name", value: "name" },
      { label: "actionCard.preparedRequest.field.visibility", value: "visibility" },
      { label: "actionCard.field.description", value: "description" },
      { label: "actionCard.preparedRequest.field.firstMembers", value: "members" },
    ],
  },
  async model(request, ctx) {
    if (Object.keys(request.params).length > 0) return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card creates a channel and names nothing else." } };
    return channelCreateModel(request.body, ctx);
  },
  async names() {
    return {};
  },
};

/**
 * A new agent as a request card may create it (POST /api/agents with `name`
 * and `description?` only): a valid agent handle, not one reserved for
 * personal assistants (by the name alone, as the route refuses it), not one an
 * agent here already has, nor one confusable with an agent's or a member's
 * handle here (naming neither). The model: the name and the description ("—"
 * for none).
 */
export async function agentCreateModel(body: Readonly<Record<string, unknown>>, ctx: DelegableTemplateContext): Promise<{ ok: true; model: PreparedRequestModel } | DelegableRefusal> {
  const { name, description } = body;
  if (Object.keys(body).some((key) => key !== "name" && key !== "description") || typeof name !== "string"
    || (description !== undefined && (typeof description !== "string" || description.length > 200))) {
    return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card creates an agent with a name and a description only: its runtime, model and Computer are the server's defaults." } };
  }
  const { validateAgentName } = await import("@botiverse/raft-shared");
  const handles = await import("./principalHandleService");
  const { getDb } = await import("../db/index");
  if (name.trim() !== name || validateAgentName(name, "Agent name")) {
    return { ok: false, status: 400, refusal: { code: "agent_name_invalid", error: "That isn't a name an agent can take: start with a letter, use letters, numbers, hyphens and underscores, and avoid reserved names." } };
  }
  if (handles.isAssistantReservedAgentHandle(name)) {
    return { ok: false, status: 400, refusal: { code: handles.ASSISTANT_RESERVED_HANDLE_CODE, error: "Names ending in \"-assistant\" belong to personal assistants: choose another name." } };
  }
  const taken = await handles.assertAgentHandleAvailableInServer(getDb(), ctx.serverId, name).then(() => false, (err: unknown) => {
    if (err instanceof handles.PrincipalHandleConflictError) return true;
    throw err;
  });
  if (taken) return { ok: false, status: 409, refusal: { code: "agent_name_taken", error: `An agent on this server is already called @${name}: choose another name.` } };
  if (await handles.isAgentHandleConfusableInServer(getDb(), ctx.serverId, name)) {
    return { ok: false, status: 409, refusal: { code: handles.HANDLE_CONFUSABLE_CODE, error: "That name is too similar to an existing agent's or member's name here: choose another name." } };
  }
  const setup = await agentCreateSetup(ctx.serverId);
  if (!setup.ok) return setup;
  return {
    ok: true,
    model: {
      name: { kind: "text", text: name },
      description: { kind: "text", text: typeof description === "string" && description.length > 0 ? description : "—" },
      ...setup.model,
    },
  };
}

/**
 * What a new agent made by POST /api/agents with only a name and a
 * description gets, by the route's own rules: the machine createAgent puts it
 * on (firstMachineTakingAgents), by id, so each viewer's client names it only
 * if they may see the server's Computers and the confirm compares ids ("—"
 * when there is none, and the agent is created without one); the runtime and
 * model the route's parse of an empty runtime config gives; and the seats it
 * takes, as "used/limit" after it ("/∞" without a limit). Refused when the
 * server has no seat left, as the route would refuse it.
 */
async function agentCreateSetup(serverId: string): Promise<{ ok: true; model: PreparedRequestModel } | DelegableRefusal> {
  const shared = await import("@botiverse/raft-shared");
  const { getDb } = await import("../db/index");
  const { firstMachineTakingAgents } = await import("./computerAgents");
  const plans = await import("./planService");
  const parsed = shared.parseRuntimeConfig({});
  if (!parsed.ok) return { ok: false, status: 409, refusal: { code: "agent_default_runtime_unavailable", error: "This server has no default runtime a request card can create an agent with: create it from the agents page instead." } };
  const launch = shared.buildLaunchPlan(parsed.config);
  const db = getDb();
  const machineId = await firstMachineTakingAgents(db, serverId);
  const entitlement = await plans.getServerBillingEntitlement(db, serverId);
  const usage = await plans.getServerBillingUsage(db, serverId, entitlement.pricing);
  const limit = shared.getBillingCapacityLimitState(entitlement.capacity, usage, "agent", entitlement.pricing);
  if (limit.reached) {
    return { ok: false, status: 409, refusal: { code: "agent_capacity_reached", error: shared.formatBillingCapacityLimitMessage("agent", limit, shared.PLAN_CONFIG[entitlement.plan].displayName, " Upgrade for more.") } };
  }
  const { capacity, pricing } = entitlement;
  const addedTenths = shared.PRO_PRICING_RULES[pricing].agentSeatTenths;
  const seats = capacity.maxAgents !== -1
    ? `${usage.agents + 1}/${capacity.maxAgents}`
    : capacity.maxUniversalSeats !== -1 && addedTenths > 0
      ? `${shared.seatsFromTenths(Math.round(usage.universalSeats * shared.PRO_AGENT_SEAT_BLOCK_SIZE) + addedTenths)}/${capacity.maxUniversalSeats}`
      : `${usage.agents + 1}/∞`;
  return {
    ok: true,
    model: {
      computer: machineId ? { kind: "computer", id: machineId } : { kind: "text", text: "—" },
      runtime: { kind: "text", text: launch.runtime },
      model: { kind: "text", text: launch.model },
      seats: { kind: "text", text: seats },
    },
  };
}

/**
 * Creating an agent (POST /api/agents): the person approves its name and
 * description, and what the route then gives it (agentCreateSetup): the
 * Computer it starts on, the runtime, the model and the seats used with it,
 * so a different one at confirm asks again; the copy says the person
 * confirming becomes its creator. Checked here, so at prepare and again at
 * confirm: the body (never a runtime, model, env vars, a Computer, an avatar
 * or anything else) and agentCreateModel, the name still free.
 */
const agentCreateTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.agentCreate.title",
    verb: "actionCard.preparedRequest.agentCreate.verb",
    fields: [
      { label: "actionCard.field.name", value: "name" },
      { label: "actionCard.field.description", value: "description" },
      { label: "actionCard.preparedRequest.field.computer", value: "computer" },
      { label: "actionCard.preparedRequest.field.runtime", value: "runtime" },
      { label: "actionCard.preparedRequest.field.model", value: "model" },
      { label: "actionCard.preparedRequest.field.seatsAfter", value: "seats" },
    ],
  },
  async model(request, ctx) {
    if (Object.keys(request.params).length > 0) return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card creates an agent and names nothing else." } };
    return agentCreateModel(request.body, ctx);
  },
  async names() {
    return {};
  },
};

/** The refusal for an agent preparing its own archive. */
export const DELEGABLE_AGENT_ARCHIVE_SELF: DelegableRefusal = {
  ok: false,
  status: 409,
  refusal: { code: "agent_archive_self", error: "An agent can't prepare archiving itself." },
};

/**
 * An agent as a request card may archive it (DELETE /api/agents/:id with
 * `workspace: "keep"`): one `ctx.viewer` may find, not the preparing agent
 * itself (when the viewer is an agent) and not an App's bot (it goes with its
 * App). The model: the agent, how many channels it will leave and how
 * many open tasks it holds that will be released, as text, so a different
 * count at confirm asks again.
 */
export async function agentArchiveModel(agentId: string, ctx: DelegableTemplateContext): Promise<{ ok: true; model: PreparedRequestModel } | DelegableRefusal> {
  const agent = await agentSeenBy(agentId, ctx);
  if (!agent) return DELEGABLE_PERSON_NOT_FOUND;
  if (ctx.viewer.kind === "agent" && agent.id === ctx.viewer.agentId) return DELEGABLE_AGENT_ARCHIVE_SELF;
  if (agent.managedByAppInstallId) {
    return { ok: false, status: 409, refusal: { code: "app_bot_lifecycle_managed", error: "This bot belongs to an App. Remove it from the App's page in Settings > Apps instead." } };
  }
  const { getDb } = await import("../db/index");
  const { channelAgents, channels, tasks } = await import("../db/schema");
  const { and, count, eq, isNull, notInArray } = await import("drizzle-orm");
  const [inChannels] = await getDb().select({ n: count() }).from(channelAgents)
    .innerJoin(channels, and(eq(channels.id, channelAgents.channelId), isNull(channels.deletedAt)))
    .where(eq(channelAgents.agentId, agent.id));
  const [openTasks] = await getDb().select({ n: count() }).from(tasks)
    .where(and(eq(tasks.claimedByType, "agent"), eq(tasks.claimedById, agent.id), notInArray(tasks.status, ["done", "closed"])));
  return {
    ok: true,
    model: {
      agent: { kind: "agent", id: agent.id },
      handle: { kind: "text", text: `@${agent.name}` },
      channels: { kind: "text", text: String(inChannels?.n ?? 0) },
      tasks: { kind: "text", text: String(openTasks?.n ?? 0) },
    },
  };
}

/**
 * Archiving an agent (DELETE /api/agents/:id with `workspace: "keep"`): the
 * person approves the agent and what goes with it, the channels it leaves and
 * the open tasks released; the copy says it stops, its workspace stays on its
 * Computer and it can't be brought back (there is no restore). The body is
 * exactly `{ workspace: "keep" }`, checked here whatever the list's schema
 * took (the same route deletes the workspace with `"delete"`); then
 * agentArchiveModel, at prepare and again at confirm.
 */
const agentArchiveTemplate: DelegableSummaryTemplate = {
  display: {
    title: "actionCard.preparedRequest.agentArchive.title",
    verb: "actionCard.preparedRequest.agentArchive.verb",
    fields: [
      { label: "actionCard.field.agent", value: "handle" },
      { label: "actionCard.preparedRequest.field.channelsLeft", value: "channels" },
      { label: "actionCard.preparedRequest.field.openTasksReleased", value: "tasks" },
    ],
  },
  async model(request, ctx) {
    if (request.body.workspace !== "keep" || Object.keys(request.body).length !== 1) {
      return { ok: false, status: 400, refusal: { code: "invalid_args", error: "A request card archives an agent and keeps its workspace: it never deletes the workspace." } };
    }
    return agentArchiveModel(request.params.id!, ctx);
  },
  async names(model, ctx) {
    const entry = model.agent;
    return entry && entry.kind === "agent" ? agentNames(entry.id, ctx) : {};
  },
};

export const DELEGABLE_SUMMARY_TEMPLATES: Readonly<Record<string, DelegableSummaryTemplate>> = {
  "agent.start": agentLifecycleTemplate({
    title: "actionCard.preparedRequest.agentStart.title",
    verb: "actionCard.preparedRequest.agentStart.verb",
    fields: [{ label: "actionCard.field.agent", value: "agent" }],
  }),
  "agent.stop": agentLifecycleTemplate({
    title: "actionCard.preparedRequest.agentStop.title",
    verb: "actionCard.preparedRequest.agentStop.verb",
    fields: [{ label: "actionCard.field.agent", value: "agent" }],
  }),
  "agent.restart": agentRestartTemplate,
  "channel.admin.remove": removeChannelAdminTemplate,
  "channel.archive": channelArchiveTemplate(true),
  "channel.unarchive": channelArchiveTemplate(false),
  "channel.update": channelUpdateTemplate,
  "channel.visibility": channelVisibilityTemplate,
  "channel.members.add": channelAddMembersTemplate,
  "channel.leave": channelLeaveTemplate,
  "channel.member.remove": removeChannelMemberTemplate("user"),
  "channel.agent.remove": removeChannelMemberTemplate("agent"),
  "thread.follower.remove": threadFollowerRemoveTemplate,
  "agent.profile.update": agentProfileUpdateTemplate,
  "task.assign": taskAssignTemplate,
  "channel.create": channelCreateTemplate,
  "agent.create": agentCreateTemplate,
  "agent.archive": agentArchiveTemplate,
};
