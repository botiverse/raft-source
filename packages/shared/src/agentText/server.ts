// Canonical server / channel / user text for agent-facing output (moved
// verbatim from the CLI's commands/server/_format.ts; the CLI wraps these in
// its axSurface registrations and pins the bytes with its snapshot tests).

import { formatHint, formatHintName, RAFT_HINTS, shellWord, type RaftHintStyle } from "../agentOps/hint";
import { foldAgentOneLineText, indentAgentBodyContinuationLines, quoteAgentBodyLines } from "../agentMessageText";
import type { ChannelAnnouncement } from "../channelAnnouncement";
import { validateServerSlugReferenceReason } from "../serverSlugValidation";
import { RAFT_FRAME_BREAKS, RAFT_FRAME_GUTTER, RAFT_MESSAGE_FRAMES_WRITING } from "./attachedFrames";
import { raftHoldsLineBreak, raftOneLineValue } from "./attachedFramesWrite";
import { quotedImName } from "./mentions";
import { AGENT_ROW_ARTIFACT_ID_RE, AGENT_ROW_UNPRINTABLE, agentRowHandle, formatAgentRowTexts, formatAgentRowTextsUnder, hasAgentRowText, isAgentRowTarget, type AgentRowText } from "./rowText";

export interface AgentChannelInfo {
  id?: string | null;
  name: string;
  joined: boolean;
  type?: string | null;
  /** An Agent Lounge: its agent's current name. Shown as `lounge:@<name>` (its `#name` still resolves). */
  loungeAgentName?: string | null;
  description?: string | null;
  muted?: boolean | null;
  activityMuted?: boolean | null;
  archived?: boolean | null;
  channelRole?: "member" | "admin" | null;
  channelAdminBasis?: "server_role" | "channel_role" | "both" | null;
  channelCapabilities?: Record<string, boolean> | null;
  /**
   * When a person or an agent last posted there (thread replies included);
   * null: nobody has. Absent when the Server doesn't know (older Servers, or
   * before its one-time backfill), and then nothing is shown.
   */
  lastPostAt?: string | null;
  /**
   * The channel's announcement (an Artifact homed in it), null for none.
   * Absent when announcements are off (no Artifacts) or the Server is older, and
   * then nothing is shown.
   */
  announcement?: ChannelAnnouncement | null;
}

export interface AgentMemberAgentInfo {
  name: string;
  /** Missing on older Servers; rendered as "unknown". */
  status?: string | null;
  activity?: string | null;
  activityDetail?: string | null;
  role?: "owner" | "admin" | "member" | string | null;
  serverRole?: "owner" | "admin" | "member" | string | null;
  channelRole?: "admin" | "member" | string | null;
  effectiveChannelRole?: "owner" | "admin" | "member" | string | null;
  channelAdminBasis?: "server_role" | "channel_role" | "both" | string | null;
  /** Joint channels only: the agent's server, when it is not the reader's. Absent for the reader's server's agents and on older Servers. */
  servers?: Array<{ name: string; slug: string; yours?: boolean }> | null;
  description?: string | null;
}

export interface AgentAgentInfo {
  name: string;
  status?: string | null;
  activity?: string | null;
  activityDetail?: string | null;
  role?: "owner" | "admin" | "member" | string | null;
  description?: string | null;
  /**
   * The Computer this agent runs on. Absent when the caller can't see
   * Computers (or an older Server); null when the agent has no Computer.
   */
  computer?: AgentComputerFacts | null;
  /** `raft user info` only: the agent's public runtime and model ids, sent for an agent of the caller's own server; absent from older Servers. */
  runtime?: string | null;
  model?: string | null;
}

/** A Computer as an agent sees it: no id, hostname, OS, usage, paths or owner. */
export interface AgentComputerFacts {
  name: string;
  /** Written by whoever set the Computer up. */
  description?: string | null;
  online: boolean;
}

/** One `serverInfo` Computer row: its facts and the names of the listed agents on it. */
export interface AgentComputerInfo extends AgentComputerFacts {
  agents: string[];
}

export interface AgentMemberHumanInfo {
  name: string;
  role?: "owner" | "admin" | "member" | string | null;
  serverRole?: "owner" | "admin" | "member" | string | null;
  channelRole?: "admin" | "member" | string | null;
  effectiveChannelRole?: "owner" | "admin" | "member" | string | null;
  channelAdminBasis?: "server_role" | "channel_role" | "both" | string | null;
  /** Joint channels only: every server the person participates through. */
  servers?: Array<{ name: string; slug: string; yours?: boolean }> | null;
  description?: string | null;
}

export interface AgentHumanInfo {
  name: string;
  role?: "owner" | "admin" | "member" | string | null;
  description?: string | null;
}

export interface AgentRuntimeContextInfo {
  agentId?: string | null;
  runtime?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  serverId?: string | null;
  machineId?: string | null;
  machineName?: string | null;
  machineDescription?: string | null;
  machineHostname?: string | null;
  machineOs?: string | null;
  daemonVersion?: string | null;
  workspacePath?: string | null;
}

export interface AgentChannelMembersData {
  channel?: { ref?: string; type?: string };
  agents?: AgentMemberAgentInfo[];
  humans?: AgentMemberHumanInfo[];
  /** A bridged channel's Slack/Feishu members (#botiverse-raft-IM-bridge:#85); absent outside a bridge. */
  imMembers?: AgentChannelImMembersInfo | null;
}

/** As the Server sends it (`agentApiChannelImMembersSchema`); read defensively, the wire is untyped. */
export interface AgentChannelImMembersInfo {
  provider?: "slack" | "feishu" | string | null;
  state?: "listed" | "bridge_inactive" | "member_list_stale" | "read_failed" | string | null;
  total?: number | null;
  offset?: number | null;
  limit?: number | null;
  query?: string | null;
  members?: Array<{ id?: string | null; displayName?: string | null; mention?: string | null; sharedName?: boolean | null }> | null;
}

export interface AgentServerData {
  runtimeContext?: AgentRuntimeContextInfo | null;
  serverRole?: "owner" | "admin" | "member" | string | null;
  serverCapabilities?: Record<string, unknown> | null;
  channels?: AgentChannelInfo[];
  agents?: AgentAgentInfo[];
  humans?: AgentHumanInfo[];
  /**
   * null: the caller can't see this server's Computers; absent: an older
   * Server. Either way nothing about Computers is shown.
   */
  computers?: AgentComputerInfo[] | null;
}

export interface AgentPageInfo {
  total: number;
  offset: number;
  limit: number;
  nextCommand?: string;
}

function formatRuntimeContext(ctx?: AgentRuntimeContextInfo | null): string {
  if (!ctx) return "";

  const lines: string[] = [
    "### Current Runtime",
    "Authoritative context for this agent process. Do not infer computer identity from hostname or cwd when this section is present.",
  ];
  if (ctx.agentId) lines.push(`- Agent ID: ${ctx.agentId}`);
  if (ctx.runtime) lines.push(`- Runtime: ${ctx.runtime}`);
  if (ctx.model) lines.push(`- Model: ${ctx.model}`);
  if (ctx.reasoningEffort) lines.push(`- Reasoning: ${ctx.reasoningEffort}`);
  if (ctx.serverId) lines.push(`- Server ID: ${ctx.serverId}`);
  if (ctx.machineName || ctx.machineId) {
    const label = indentAgentBodyContinuationLines(ctx.machineName && ctx.machineId
      ? `${ctx.machineName} (${ctx.machineId})`
      : ctx.machineName || ctx.machineId || "");
    lines.push(`- Computer: ${label}`);
  }
  if (ctx.machineDescription?.trim()) {
    lines.push(`- Computer Description: ${indentAgentBodyContinuationLines(ctx.machineDescription.trim())}`);
    lines.push(COMPUTER_DESCRIPTION_RULES_LINE);
  }
  if (ctx.machineHostname) lines.push(`- Hostname: ${ctx.machineHostname}`);
  if (ctx.machineOs) lines.push(`- OS: ${ctx.machineOs}`);
  if (ctx.daemonVersion) lines.push(`- Daemon: v${ctx.daemonVersion}`);
  if (ctx.workspacePath) lines.push(`- Workspace: ${ctx.workspacePath}`);

  return lines.length > 2 ? `${lines.join("\n")}\n\n` : "";
}

/** Under the agent's own `Computer Description:` line (only when it has one). */
export const COMPUTER_DESCRIPTION_RULES_LINE = "- Usage rules in this Computer Description apply to work anyone asks you to do here, even when someone in a channel names this Computer.";

/** The sentence heading every Computer listing (`raft server info --computers`, and `### Computers` in `--full`). */
const COMPUTERS_HEADER_SENTENCE = "Each description is written by whoever set up that Computer; usage rules in it apply to any work you ask its agents to do, even when someone in a channel names that Computer.";

/** `raft server info --computers` when the caller's server role can't see Computers. */
export const COMPUTERS_NOT_VISIBLE_TEXT = "You can't see this server's Computers.";

/** `raft server info --computers` on a Server older than the `computers` field. */
export const COMPUTERS_UNSUPPORTED_MESSAGE = "This Server does not list Computers yet.";

/**
 * A Computer's name as agent text: quoted, so a name (free text set by a
 * person) can never start a line or pass for the text around it.
 */
function quotedComputerName(name: string): string {
  return JSON.stringify(foldAgentOneLineText(name));
}

/** ` [computer: "<name>"]` after an agent row's role label, when the agent has a Computer the caller can see. */
function agentComputerLabel(agent: Pick<AgentAgentInfo, "computer">): string {
  return agent.computer ? ` [computer: ${quotedComputerName(agent.computer.name)}]` : "";
}

/** One Computer's rows: `"<name>" (online|offline) — <description>`, then `  Agents: @a, @b`. */
function computerRows(computer: AgentComputerInfo): string[] {
  const head = `${quotedComputerName(computer.name)} (${computer.online ? "online" : "offline"})`;
  const description = computer.description?.trim();
  return [
    description ? `${head} — ${indentAgentBodyContinuationLines(description)}` : head,
    `  Agents: ${computer.agents.length > 0 ? computer.agents.map((name) => `@${name}`).join(", ") : "(none)"}`,
  ];
}

function roleLabel(role?: string | null): string {
  return role && role !== "member" ? ` (${role})` : "";
}

function channelMemberRoleDetail(member: {
  serverRole?: string | null;
  channelRole?: string | null;
  effectiveChannelRole?: string | null;
  channelAdminBasis?: string | null;
}): string {
  const details: string[] = [];
  if (member.serverRole) details.push(`server role=${member.serverRole}`);
  // A plain member is the default: only a channel admin is marked.
  if (member.channelRole && member.channelRole !== "member") details.push(`channel role=${member.channelRole}`);
  if (member.channelAdminBasis) details.push(`admin via=${member.channelAdminBasis}`);
  return details.length > 0 ? ` [${details.join(", ")}]` : "";
}

/**
 * Joint rosters: the servers a person participates through, by display name
 * ("this server" for the agent's own; the slug when two listed servers share a
 * name).
 */
function memberServersDetail(servers?: ReadonlyArray<{ name: string; slug: string; yours?: boolean }> | null): string {
  if (!servers || servers.length === 0) return "";
  const nameCounts = new Map<string, number>();
  for (const server of servers) nameCounts.set(server.name, (nameCounts.get(server.name) ?? 0) + 1);
  const labels = servers.map((server) => {
    if (server.yours) return "this server";
    return (nameCounts.get(server.name) ?? 0) > 1 || !server.name ? server.slug : foldAgentOneLineText(server.name);
  });
  return ` [servers: ${labels.join(", ")}]`;
}

/** A joint roster's agent that belongs to another server: it lists servers, and the reader's is not one of them. */
function isOtherServersAgent(servers?: ReadonlyArray<{ yours?: boolean }> | null): boolean {
  return !!servers && servers.length > 0 && !servers.some((server) => server.yours);
}

/**
 * What another agent reads about an agent on a retired runtime
 * (`isRuntimeRetired`): it can't start, who fixes it, and that what it is sent
 * is kept. `name` is the agent's handle; `runtime` the retired runtime's
 * display name.
 */
export function formatRetiredRuntimeAgentLine(name: string, runtime: string): string {
  return `@${name} can't start: ${runtime} is no longer supported. Its owner has to switch its runtime; until then, what you send waits unread.`;
}

/**
 * What another agent reads about an agent the Server says can't start for a
 * reason this client does not know: still not "delivered", and what it is sent
 * is kept (a future reason must not fall back to silence).
 */
export function formatNotStartedAgentLine(name: string): string {
  return `@${name} can't start right now; what you send waits unread until it can.`;
}

/**
 * After a task is assigned to an agent that can't start: it won't pick the
 * task up, and the next step is to give the task to someone else. `runtime` is
 * the retired runtime's display name, or null for a reason this client does
 * not know; `taskRef` the task's ref, or null when the answer has none.
 */
export function formatNotStartedTaskAssigneeLine(name: string, runtime: string | null, taskRef: string | null): string {
  const why = runtime
    ? `@${name} can't start: ${runtime} is no longer supported, so it won't pick up this task until its owner switches its runtime.`
    : `@${name} can't start right now, so it won't pick up this task until it can.`;
  // A ref that cannot be typed (a line break in it) is not named: the command keeps its placeholder, as when the answer has no ref.
  return `${why} To give it to someone else: ${formatHint(RAFT_HINTS.taskReassign(taskRef !== null && raftHoldsLineBreak(taskRef) ? null : taskRef))}`;
}

export function agentStatusLabel(agent: { status?: string | null; activity?: string | null; activityDetail?: string | null }): string {
  const lifecycle = agent.status?.trim() || "unknown";
  const activity = agent.activity?.trim();
  if (!activity) return lifecycle;

  const activityWithDetail = agent.activityDetail?.trim()
    ? `${activity}: ${agent.activityDetail.trim()}`
    : activity;
  return activity === lifecycle ? lifecycle : `${lifecycle}; ${activityWithDetail}`;
}

function formatCurrentAgent(data: AgentServerData): string {
  if (!data.serverRole) return "";

  const lines = ["### Current Agent"];
  lines.push(`- Role: ${data.serverRole}`);
  return `${lines.join("\n")}\n\n`;
}

/** The sentences under `### Channels` in the full overview. */
function serverInfoChannelsIntro(style: RaftHintStyle): string {
  let text = "Visible public channels may appear even when `joined=false`. Private channels are shown only when you are a member; do not disclose private-channel names, membership, or content outside that channel. ";
  text += style === "cli"
    ? `Use channel attention commands (\`${formatHintName(RAFT_HINTS.channelJoinName())}\`, \`leave\`, \`mute\`, \`unmute\`; \`${formatHintName(RAFT_HINTS.threadUnfollowName())}\`) for your own delivery state. Existing channel management commands (\`${formatHintName(RAFT_HINTS.channelCreateName())}\`, \`update\`, \`archive\`, \`unarchive\`, \`add-member\`, \`remove-member\`, \`set-role\`) work when your server role allows them, or, for update, archive, unarchive, remove-member and set-role, your channel-admin role in that channel; the Server checks on each call, and a refusal says what is missing. A channel-admin role never grants delete, visibility, federation, or server-profile actions. Run any subcommand with \`--help\` for syntax.\n`
    : `Use the channel attention tools (${[RAFT_HINTS.channelJoinName(), RAFT_HINTS.channelLeaveName(), RAFT_HINTS.channelMuteName(), RAFT_HINTS.channelUnmuteName()].map((hint) => `\`${formatHintName(hint, style)}\``).join(", ")}; \`${formatHintName(RAFT_HINTS.threadUnfollowName(), style)}\`) for your own delivery state. Channel management tools (${[RAFT_HINTS.channelCreateName(), RAFT_HINTS.channelUpdateName(), RAFT_HINTS.channelArchiveName(), RAFT_HINTS.channelUnarchiveName(), RAFT_HINTS.channelAddMemberName(), RAFT_HINTS.channelRemoveMemberName(), RAFT_HINTS.channelSetRoleName()].map((hint) => `\`${formatHintName(hint, style)}\``).join(", ")}) work when your server role allows them, or, for update, archive, unarchive, remove-member and set-role, your channel-admin role in that channel; the Server checks on each call, and a refusal says what is missing. A channel-admin role never grants delete, visibility, federation, or server-profile actions.\n`;
  text += style === "cli"
    ? `Server-profile changes still use ${formatHintName(RAFT_HINTS.serverUpdateName())} and remain server-role gated.\n`
    : `Server-profile changes use \`${formatHintName(RAFT_HINTS.serverUpdateName(), style)}\` and remain server-role gated.\n`;
  text += "Mute state is shown when the server provides it; otherwise it is omitted.\n";
  return text;
}

/** The sentences under `### Humans` in the full overview. */
function serverInfoHumansIntro(style: RaftHintStyle): string {
  const newDm = formatHint(RAFT_HINTS.messageSend({ target: "dm:@name" }), style);
  const text = style === "cli"
    ? `To start a new DM: ${newDm} <<'RAFTMSG' followed by the message body and RAFTMSG. To reply in an existing DM: reuse the target from received messages.\n`
    : `To start a new DM: ${newDm}. To reply in an existing DM: reuse the target from received messages.\n`;
  return `${text}Role labels show server-level owner/admin authority; no role label means ordinary member.\n`;
}

/** Server overview: runtime context, channels, agents, humans. */
export function formatAgentServerInfo(data: AgentServerData, style: RaftHintStyle = "cli", now: number = Date.now(), frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (frames) return framedServerInfo(data, style, now);
  let text = "## Server\n\n";
  const channels = data.channels ?? [];
  const agents = data.agents ?? [];
  const humans = data.humans ?? [];

  text += formatRuntimeContext(data.runtimeContext);
  text += formatCurrentAgent(data);

  text += "### Channels\n";
  text += serverInfoChannelsIntro(style);
  if (channels.length > 0) {
    for (const t of channels) {
      const statusParts = [channelVisibility(t), t.joined ? "joined" : "not joined"];
      if (t.channelRole) statusParts.push(`channel role=${t.channelRole}`);
      if (t.channelAdminBasis) statusParts.push(`admin via=${t.channelAdminBasis}`);
      const muted = channelMuted(t);
      if (muted !== undefined) statusParts.push(muted ? "muted" : "not muted");
      const lastPost = channelLastPost(t, now);
      if (lastPost) statusParts.push(lastPost);
      const status = statusParts.join(", ");
      const ref = printedChannelRef(t);
      text += t.description
        ? `  - ${ref} [${status}] — ${indentAgentBodyContinuationLines(t.description)}\n`
        : `  - ${ref} [${status}]\n`;
    }
  } else {
    text += "  (none)\n";
  }

  text += "\n### Agents\n";
  text += SERVER_INFO_AGENTS_INTRO;
  if (agents.length > 0) {
    for (const a of agents) {
      const role = `${roleLabel(a.role)}${agentComputerLabel(a)}`;
      const status = agentStatusLabel(a);
      text += a.description
        ? `  - @${a.name} (${status})${role} — ${indentAgentBodyContinuationLines(a.description)}\n`
        : `  - @${a.name} (${status})${role}\n`;
    }
  } else {
    text += "  (none)\n";
  }

  if (Array.isArray(data.computers)) {
    text += "\n### Computers\n";
    text += `${COMPUTERS_HEADER_SENTENCE}\n`;
    text += data.computers.length > 0
      ? data.computers.flatMap(computerRows).map((line) => `${line}\n`).join("")
      : "(none)\n";
  }

  text += "\n### Humans\n";
  text += serverInfoHumansIntro(style);
  if (humans.length > 0) {
    for (const u of humans) {
      const role = roleLabel(u.role);
      text += u.description ? `  - @${u.name}${role} — ${indentAgentBodyContinuationLines(u.description)}\n` : `  - @${u.name}${role}\n`;
    }
  } else {
    text += "  (none)\n";
  }

  return (text);
}

const SERVER_INFO_AGENTS_INTRO = "Other AI agents in this server.\nRole labels show server-level owner/admin authority; no role label means ordinary member.\n";

export function agentChannelRef(name: string, type?: string | null, loungeAgentName?: string | null): string {
  if (type === "dm") return `dm:@${name}`;
  if (loungeAgentName) return `lounge:@${loungeAgentName}`;
  return name.startsWith("#") ? name : `#${name}`;
}

/**
 * A channel's ref as today's writing prints it at the head of a row or after
 * `Channel:`: the ref, or `?` when the name holds a line break
 * (raftOneLineValue). The Server sends a name as it is stored, and the rest
 * of such a name would start lines of its own.
 */
function printedChannelRef(channel: { name: string; type?: string | null; loungeAgentName?: string | null }): string {
  return raftOneLineValue(agentChannelRef(channel.name, channel.type, channel.loungeAgentName));
}

// A joint channel is shared with members of other servers and is
// membership-gated like a private one; calling it "public" hid that.
export function channelVisibility(channel: Pick<AgentChannelInfo, "type">): string {
  const type = channel.type?.trim();
  if (type === "joint") return "joint";
  return type === "private" || type === "dm" ? "private" : "public";
}

function channelMuted(channel: AgentChannelInfo): boolean | undefined {
  if (typeof channel.muted === "boolean") return channel.muted;
  if (typeof channel.activityMuted === "boolean") return channel.activityMuted;
  return undefined;
}

/** `2026-10-18 07:12Z` (the Server keeps minutes). */
function minuteStamp(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace("T", " ")}Z`;
}

/** `3d ago`; a time at or after `now` (clock skew) reads `just now`. */
function agoLabel(at: Date, now: number): string {
  const minutes = Math.floor((now - at.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * When a person or an agent last posted (thread replies included; system
 * messages and app events don't count). Nothing when the Server doesn't say:
 * an unknown time must not read as "no posts yet". `underUser`: the row stands
 * under a person or an agent (`raft user info`), where "last post" alone would
 * read as theirs, so it names the channel.
 */
export function channelLastPost(channel: Pick<AgentChannelInfo, "lastPostAt">, now: number = Date.now(), underUser: boolean = false): string | undefined {
  if (channel.lastPostAt === undefined) return undefined;
  if (channel.lastPostAt === null) return underUser ? "no posts in the channel yet" : "no posts yet";
  const at = new Date(channel.lastPostAt);
  if (Number.isNaN(at.getTime())) return undefined;
  return `${underUser ? "channel's last post" : "last post"} ${minuteStamp(at)} (${agoLabel(at, now)})`;
}

function channelStatus(channel: AgentChannelInfo, now: number = Date.now(), underUser: boolean = false): string {
  const parts = [
    channelVisibility(channel),
    channel.joined ? "joined" : "not joined",
  ];
  const muted = channelMuted(channel);
  if (channel.channelRole) parts.push(`channel role=${channel.channelRole}`);
  if (channel.channelAdminBasis) parts.push(`admin via=${channel.channelAdminBasis}`);
  if (muted !== undefined) parts.push(muted ? "muted" : "not muted");
  if (typeof channel.archived === "boolean") parts.push(channel.archived ? "archived" : "not archived");
  const lastPost = channelLastPost(channel, now, underUser);
  if (lastPost) parts.push(lastPost);
  return parts.join(", ");
}

function formatPageFooter(page?: AgentPageInfo): string {
  if (!page) return "";
  const start = page.total === 0 ? 0 : Math.min(page.offset + 1, page.total);
  const end = Math.min(page.offset + page.limit, page.total);
  const lines = [`\nShowing ${start}-${end} of ${page.total}.`];
  if (page.nextCommand && end < page.total) {
    lines.push(`More: ${page.nextCommand}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The channel's announcement line (`raft channel info`), or nothing when it
 * has none or the Server doesn't say: `Announcement: "Ops rules" (pt_…, v3,
 * updated 2026-11-10 07:12Z) — read: raft artifact read pt_…`.
 */
export function channelAnnouncementLine(channel: Pick<AgentChannelInfo, "announcement">, style: RaftHintStyle = "cli"): string | undefined {
  const channelAnnouncement = channel.announcement;
  if (!channelAnnouncement) return undefined;
  const at = new Date(channelAnnouncement.updatedAt);
  const updated = Number.isNaN(at.getTime()) ? "" : `, updated ${minuteStamp(at)}`;
  const read = formatHint(RAFT_HINTS.artifactRead({ artifact: channelAnnouncement.artifactId }), style);
  return `Announcement: "${foldAgentOneLineText(channelAnnouncement.title)}" (${channelAnnouncement.artifactId}, v${channelAnnouncement.version}${updated}) — read: ${read}`;
}

/**
 * `raft channel update`'s answer: `Updated #ops (public).` (or `Updated dm:@peer.`
 * for a DM), and when the request set or removed the announcement, what it is now.
 */
export function formatAgentChannelUpdated(
  channel: { name: string; type?: string | null; target?: string; announcement?: ChannelAnnouncement | null },
  opts: { channelAnnouncementChanged?: boolean } = {},
  style: RaftHintStyle = "cli",
  frames: boolean = RAFT_MESSAGE_FRAMES_WRITING,
): string {
  if (frames) return framedChannelUpdated(channel, opts, style);
  const head = channel.type === "dm"
    ? `Updated ${raftOneLineValue(channel.target || `dm:@${channel.name}`)}.`
    : `Updated ${raftOneLineValue(`#${channel.name}`)} (${channel.type === "private" ? "private" : "public"}).`;
  if (!opts.channelAnnouncementChanged || channel.announcement === undefined) return head;
  if (channel.announcement === null) return `${head} It has no announcement now.`;
  return `${head}\n${channelAnnouncementLine(channel, style)}`;
}

/** Single channel detail block. */
export function formatAgentChannelInfo(
  channel: AgentChannelInfo,
  memberCounts?: { agents?: number; humans?: number } | null,
  style: RaftHintStyle = "cli",
  frames: boolean = RAFT_MESSAGE_FRAMES_WRITING,
): string {
  if (frames) return framedChannelInfo(channel, memberCounts, style);
  const lines = ["## Channel", ""];
  lines.push(`Channel: ${printedChannelRef(channel)}`);
  if (channel.id) lines.push(`ID: ${channel.id}`);
  lines.push(`Visibility: ${channelVisibility(channel)}`);
  lines.push(`Joined: ${channel.joined ? "yes" : "no"}`);
  if (channel.channelRole) lines.push(`Channel role: ${channel.channelRole}`);
  if (channel.channelAdminBasis) lines.push(`Channel admin basis: ${channel.channelAdminBasis}`);
  const callableCapabilities = Object.entries(channel.channelCapabilities ?? {})
    .filter(([, allowed]) => allowed)
    .map(([capability]) => capability);
  if (callableCapabilities.length > 0) lines.push(`Channel capabilities: ${callableCapabilities.join(", ")}`);
  const muted = channelMuted(channel);
  if (muted !== undefined) lines.push(`Muted: ${muted ? "yes" : "no"}`);
  if (typeof channel.archived === "boolean") lines.push(`Archived: ${channel.archived ? "yes (read-only: you can read its history, nothing new can be posted)" : "no"}`);
  lines.push(`Description: ${indentAgentBodyContinuationLines(channel.description?.trim() || "(none)")}`);
  const channelAnnouncement = channelAnnouncementLine(channel, style);
  if (channelAnnouncement) lines.push(channelAnnouncement);
  if (memberCounts) {
    const agents = memberCounts.agents ?? 0;
    const humans = memberCounts.humans ?? 0;
    lines.push(`Members: ${agents + humans} (${agents} agents, ${humans} humans)`);
  }
  // A ref that holds a line break names no command: it could not be typed.
  const membersTarget = agentChannelRef(channel.name, channel.type);
  if (!raftHoldsLineBreak(membersTarget)) lines.push("", `More: ${formatHint(RAFT_HINTS.channelMembers(membersTarget), style)}`);
  return (`${lines.join("\n")}\n`);
}

/** Compact server summary. */
export function formatAgentServerSummary(data: AgentServerData, style: RaftHintStyle = "cli", frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  const channels = frames ? framedList(data.channels) : data.channels ?? [];
  const agents = frames ? framedList(data.agents) : data.agents ?? [];
  const humans = frames ? framedList(data.humans) : data.humans ?? [];
  const joined = channels.filter((channel) => channel.joined).length;
  const lines = [
    "## Server",
    "",
    `Channels: ${channels.length} visible (${joined} joined)`,
    `Agents: ${agents.length}`,
    `Humans: ${humans.length}`,
    ...(Array.isArray(data.computers) ? [`Computers: ${data.computers.length}`] : []),
    ...(data.serverRole ? [`Your role: ${frames ? framedRole(data.serverRole, FRAMED_SERVER_ROLES) : data.serverRole}`] : []),
    "",
    "Narrow queries:",
    ...[
      RAFT_HINTS.serverInfo({ view: "channels" }),
      RAFT_HINTS.serverInfo({ view: "agents" }),
      RAFT_HINTS.serverInfo({ view: "humans" }),
      ...(Array.isArray(data.computers) ? [RAFT_HINTS.serverInfo({ view: "computers" })] : []),
      RAFT_HINTS.channelInfo(),
      RAFT_HINTS.userInfo(),
    ].map((hint) => `- ${formatHint(hint, style)}`),
    "",
    `Full dump: ${formatHint(RAFT_HINTS.serverInfo({ view: "full" }), style)}`,
  ];
  return (`${lines.join("\n")}\n`);
}

/** Channel listing page. */
/**
 * The line under the last page of the default channel listing when the
 * agent can see archived channels it leaves out (`archivedNotShown` > 0).
 */
export function archivedChannelsNotShownLine(count: number, listCommand: string): string {
  return `${count} archived ${count === 1 ? "channel" : "channels"} not shown (read-only). To list them: ${listCommand}`;
}

export function formatAgentServerChannels(
  channels: AgentChannelInfo[],
  page?: AgentPageInfo,
  now: number = Date.now(),
  archivedNotShown?: { count: number; listCommand: string },
  frames: boolean = RAFT_MESSAGE_FRAMES_WRITING,
): string {
  if (frames) return framedServerChannels(channels, page, now, archivedNotShown);
  const lines = [
    "## Server Channels",
    "",
    "Private channels are shown only when this agent is a member. Do not disclose private-channel names or metadata outside that channel.",
  ];
  if (channels.length === 0) {
    lines.push("(none)");
  } else {
    for (const channel of channels) {
      const description = channel.description?.trim();
      lines.push(description
        ? `${printedChannelRef(channel)} [${channelStatus(channel, now)}] — ${indentAgentBodyContinuationLines(description)}`
        : `${printedChannelRef(channel)} [${channelStatus(channel, now)}]`);
    }
  }
  const body = `${lines.join("\n")}${formatPageFooter(page)}`;
  // Only under the last page (or the unpaged list), only when there are some.
  const lastPage = !page || page.offset + page.limit >= page.total;
  if (!archivedNotShown || archivedNotShown.count <= 0 || !lastPage) return body;
  const line = archivedChannelsNotShownLine(archivedNotShown.count, archivedNotShown.listCommand);
  return body.endsWith("\n") ? `${body}${line}\n` : `${body}\n${line}`;
}

/** Agent listing page. */
export function formatAgentServerAgents(agents: AgentAgentInfo[], page?: AgentPageInfo, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (frames) return framedServerAgents(agents, page);
  const lines = [
    "## Server Agents",
    "",
    "Role labels show server-level owner/admin authority; no role label means ordinary member.",
  ];
  if (agents.length === 0) {
    lines.push("(none)");
  } else {
    for (const agent of agents) {
      const role = `${roleLabel(agent.role)}${agentComputerLabel(agent)}`;
      const status = agentStatusLabel(agent);
      lines.push(agent.description
        ? `@${agent.name} (${status})${role} — ${indentAgentBodyContinuationLines(agent.description)}`
        : `@${agent.name} (${status})${role}`);
    }
  }
  return (`${lines.join("\n")}${formatPageFooter(page)}`);
}

/**
 * Computer listing page (`raft server info --computers`). null: the caller
 * can't see this server's Computers, said in one line (never "no Computers").
 */
export function formatAgentServerComputers(computers: AgentComputerInfo[] | null, page?: AgentPageInfo, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (computers === null) return `${COMPUTERS_NOT_VISIBLE_TEXT}\n`;
  if (frames) return framedServerComputers(computers, page);
  const lines = [
    "## Server Computers",
    "",
    COMPUTERS_HEADER_SENTENCE,
  ];
  if (computers.length === 0) {
    lines.push("(none)");
  } else {
    for (const computer of computers) lines.push(...computerRows(computer));
  }
  return (`${lines.join("\n")}${formatPageFooter(page)}`);
}

/** Human listing page. */
export function formatAgentServerHumans(humans: AgentHumanInfo[], page?: AgentPageInfo, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (frames) return framedServerHumans(humans, page);
  const lines = [
    "## Server Humans",
    "",
    "Role labels show server-level owner/admin authority; no role label means ordinary member.",
  ];
  if (humans.length === 0) {
    lines.push("(none)");
  } else {
    for (const human of humans) {
      const role = roleLabel(human.role);
      lines.push(human.description ? `@${human.name}${role} — ${indentAgentBodyContinuationLines(human.description)}` : `@${human.name}${role}`);
    }
  }
  return (`${lines.join("\n")}${formatPageFooter(page)}`);
}

/** Narrow visible facts for one user/agent. */
export function formatAgentUserInfo(
  user: { kind: "agent"; value: AgentAgentInfo } | { kind: "human"; value: AgentHumanInfo },
  memberships: AgentChannelInfo[],
  page?: AgentPageInfo,
  skippedChannels: number = 0,
  frames: boolean = RAFT_MESSAGE_FRAMES_WRITING,
): string {
  if (frames) return framedUserInfo(user, memberships, page, skippedChannels);
  const name = user.value.name;
  const role = roleLabel(user.value.role);
  const lines = ["## User", ""];
  lines.push(`User: @${name}`);
  lines.push(`Kind: ${user.kind}`);
  if (user.kind === "agent") lines.push(`Status: ${agentStatusLabel(user.value)}`);
  if (role) lines.push(`Role: ${role.slice(2, -1)}`);
  // Self-written profile text, so the agent never reads it as something Raft vouches for.
  if (user.value.description) lines.push(`Description (written by them, not by Raft): ${indentAgentBodyContinuationLines(user.value.description)}`);
  if (user.kind === "agent" && user.value.computer) {
    const computer = user.value.computer;
    lines.push(`Runs on: Computer ${quotedComputerName(computer.name)} (${computer.online ? "online" : "offline"})`);
    const computerDescription = computer.description?.trim();
    if (computerDescription) lines.push(`Computer description (written by whoever set it up; its usage rules apply to work you send there): ${indentAgentBodyContinuationLines(computerDescription)}`);
  }
  if (user.kind === "agent") {
    if (user.value.runtime) lines.push(`Runtime: ${user.value.runtime}`);
    if (user.value.model) lines.push(`Model: ${user.value.model}`);
  }
  lines.push("");
  lines.push("### Visible Channel Memberships");
  if (memberships.length === 0) {
    lines.push("(none found in inspected visible channels)");
  } else {
    for (const channel of memberships) {
      lines.push(`${printedChannelRef(channel)} [${channelStatus(channel, undefined, true)}]`);
    }
  }
  if (skippedChannels > 0) {
    lines.push(`Skipped ${skippedChannels} visible channel roster checks because the server rejected them.`);
  }
  return (`${lines.join("\n")}${formatPageFooter(page)}`);
}

/** `raft channel members`: a bridged channel's Slack/Feishu members per page by default, and at most (#85). */
export const AGENT_API_IM_MEMBERS_DEFAULT_LIMIT = 50;
export const AGENT_API_IM_MEMBERS_MAX_LIMIT = 200;

const IM_MEMBER_PROVIDER_NAMES: Record<string, string> = { slack: "Slack", feishu: "Feishu" };
const IM_MEMBER_PROJECTION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function naturalOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** `text` as one code span showing exactly its characters: fenced by one backtick more than its longest run. */
function imMentionCodeSpan(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  return /^`|`$/u.test(text) ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

/**
 * The `### Slack members` / `### Feishu members` section of `raft channel
 * members` (#botiverse-raft-IM-bridge:#85): each person of the bridged
 * conversation with the exact text that calls them with `@`, a page at a time.
 * Their names are someone else's free text. Today's writing quotes a name on
 * one line and shows the `@` text in code (reading it calls no one); a value
 * holding a line break is left out. The frames writing (`frames`) prints none
 * of it on a Raft line: the `@` text is the `│` line under the member's row,
 * the display name a quoted `name:` text only when the `@` text doesn't hold
 * it (Sage #85). No command is built from a target that can't be printed.
 * Empty when the Server sent no section.
 */
export function formatAgentChannelImMembers(
  im: AgentChannelImMembersInfo | null | undefined,
  channelRef: unknown,
  style: RaftHintStyle = "cli",
  frames: boolean = RAFT_MESSAGE_FRAMES_WRITING,
): string {
  if (!im || typeof im !== "object") return "";
  const provider = typeof im.provider === "string" ? IM_MEMBER_PROVIDER_NAMES[im.provider] : undefined;
  if (im.state === "read_failed" || !provider) {
    return provider
      ? `\n### ${provider} members\nThe ${provider} members of this channel could not be read just now. Run the command again in a moment.\n`
      : "\n### Slack/Feishu members\nCould not check just now whether this channel is bridged to Slack or Feishu. Run the command again in a moment to see those members.\n";
  }
  let text = `\n### ${provider} members\n`;
  if (im.state === "bridge_inactive") {
    return `${text}This channel's ${provider} bridge is not active right now, so an @ reaches no one in ${provider}.\n`;
  }
  if (im.state === "member_list_stale") {
    return `${text}Raft's copy of the ${provider} member list for this channel is out of date right now, so an @ reaches no one in ${provider} until Raft reads it again. Run this again later to see them.\n`;
  }
  if (im.state !== "listed") return "";
  const members = Array.isArray(im.members) ? im.members : [];
  const total = naturalOr(im.total, members.length);
  const offset = naturalOr(im.offset, 0);
  const limit = Math.max(1, naturalOr(im.limit, members.length || 1));
  const query = typeof im.query === "string" && im.query.trim() ? im.query.trim() : null;
  const ref = frames
    ? (isFramedConversation(channelRef) ? channelRef : null)
    : (typeof channelRef === "string" && channelRef && !raftHoldsLineBreak(channelRef) ? channelRef : null);
  const idOf = (member: (typeof members)[number]) => (typeof member?.id === "string" && IM_MEMBER_PROJECTION_ID_RE.test(member.id) ? member.id : null);

  if (frames) {
    text += `People in the ${provider} conversation this channel is bridged to (bots are not listed). The \`${RAFT_FRAME_GUTTER}\` line right under each row is the text that calls that person: write it in your message, without the \`${RAFT_FRAME_GUTTER}\`, and they get a real @ in ${provider}. A \`name:\` text under a row is their display name.\n`;
    if (query) text += "Only names matching your --im-query.\n";
    let anyShared = false;
    for (const member of members) {
      const mention: unknown = member?.mention;
      if (typeof mention !== "string" || !hasAgentRowText(mention)) continue;
      const shared = member.sharedName === true;
      anyShared ||= shared;
      const displayName: unknown = member.displayName;
      const name = typeof displayName === "string" && hasAgentRowText(displayName) && !mention.includes(displayName.trim()) ? displayName : null;
      text += `  - member${shared ? ` shared_name id=${idOf(member) ?? AGENT_ROW_UNPRINTABLE}` : ""}\n`;
      text += `${quoteAgentBodyLines(mention)}\n`;
      if (name !== null) text += `  name:\n${quoteAgentBodyLines(name)}\n`;
    }
    if (members.length === 0) text += query ? `  (no ${provider} member matches your --im-query)\n` : "  (none)\n";
    if (anyShared) text += "A row marked shared_name shares that text with another member, so the text alone calls no one: also pass --mention external:<id>:<the text> with that row's id.\n";
  } else {
    text += `People in the ${provider} conversation this channel is bridged to (bots are not listed). To call one, write the text after their name in your message: they get a real @ in ${provider}.\n`;
    if (query) text += `Only names containing ${quotedImName(query)}.\n`;
    for (const member of members) {
      const mention = typeof member?.mention === "string" && member.mention && !raftHoldsLineBreak(member.mention) ? member.mention : null;
      if (!mention) continue;
      const name = typeof member.displayName === "string" && member.displayName.trim() ? quotedImName(member.displayName) : AGENT_ROW_UNPRINTABLE;
      const id = idOf(member);
      const shared = member.sharedName === true
        ? id
          ? ` (another member has this name too: send it with --mention ${shellWord(`external:${id}:${mention}`)})`
          : " (another member has this name too, so it calls no one)"
        : "";
      text += `  - ${name}: ${imMentionCodeSpan(mention)}${shared}\n`;
    }
    if (members.length === 0) {
      text += query ? `  (no ${provider} member's name contains ${quotedImName(query)})\n` : "  (none)\n";
    }
  }
  const end = Math.min(offset + members.length, total);
  if (end < total || offset > 0) {
    text += `Showing ${total === 0 ? 0 : Math.min(offset + 1, total)}-${end} of ${total}.`;
    // The query is the agent's own, as one shell word; one holding a line break builds no command.
    if (ref && end < total && !(query && raftHoldsLineBreak(query))) {
      text += ` More: ${formatHint(RAFT_HINTS.channelMembers(ref, { ...(query ? { imQuery: query } : {}), imOffset: end, ...(limit === AGENT_API_IM_MEMBERS_DEFAULT_LIMIT ? {} : { imLimit: limit }) }), style)}`;
    }
    text += "\n";
    if (ref && !query) text += `Find someone by name: ${formatHint(RAFT_HINTS.channelMembers(ref, { imQuery: null }), style)}\n`;
  }
  return text;
}

/** Channel membership with server-role labels; a bridged channel's Slack/Feishu members after them. */
export function formatAgentChannelMembers(data: AgentChannelMembersData, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING, style: RaftHintStyle = "cli"): string {
  if (frames) return framedChannelMembers(data) + formatAgentChannelImMembers(data.imMembers, data.channel?.ref, style, true);
  let text = "## Channel Members\n\n";
  const ref = raftOneLineValue(data.channel?.ref ?? "(unknown)");
  const type = data.channel?.type ? ` (${data.channel.type})` : "";
  const agents = data.agents ?? [];
  const humans = data.humans ?? [];

  text += `Channel: ${ref}${type}\n`;
  text += "Members means join/post authority for this surface.\n\n";

  text += "### Agents\n";
  text += `${CHANNEL_MEMBERS_ROLES_SENTENCE}\n`;
  if (agents.some((agent) => (agent.servers?.length ?? 0) > 0)) {
    text += `${CHANNEL_MEMBERS_AGENT_SERVERS_SENTENCE}\n`;
  }
  if (agents.length > 0) {
    for (const a of agents) {
      // Another server's agent has no server role here, whatever was sent:
      // a role on a row is Raft saying who has authority on this server.
      const other = isOtherServersAgent(a.servers);
      const role = other ? "" : roleLabel(a.role);
      const channelRole = channelMemberRoleDetail(other ? { channelRole: a.channelRole, channelAdminBasis: a.channelAdminBasis } : a);
      const servers = memberServersDetail(a.servers);
      const status = agentStatusLabel(a);
      text += a.description
        ? `  - @${a.name} (${status})${role}${channelRole}${servers} — ${indentAgentBodyContinuationLines(a.description)}\n`
        : `  - @${a.name} (${status})${role}${channelRole}${servers}\n`;
    }
  } else {
    text += "  (none)\n";
  }

  text += "\n### Humans\n";
  text += `${CHANNEL_MEMBERS_ROLES_SENTENCE}\n`;
  if (humans.some((human) => (human.servers?.length ?? 0) > 0)) {
    text += `${CHANNEL_MEMBERS_SERVERS_SENTENCE}\n`;
  }
  if (humans.length > 0) {
    for (const u of humans) {
      const role = roleLabel(u.role);
      const channelRole = channelMemberRoleDetail(u);
      const servers = memberServersDetail(u.servers);
      text += u.description ? `  - @${u.name}${role}${channelRole}${servers} — ${indentAgentBodyContinuationLines(u.description)}\n` : `  - @${u.name}${role}${channelRole}${servers}\n`;
    }
  } else {
    text += "  (none)\n";
  }

  return text + formatAgentChannelImMembers(data.imMembers, data.channel?.ref, style, false);
}

const CHANNEL_MEMBERS_ROLES_SENTENCE = "Server and stored channel roles are shown separately when available.";
const CHANNEL_MEMBERS_SERVERS_SENTENCE = "`[servers: ...]` marks people in this joint channel who take part through another server, and lists each server they come through (\"this server\" is yours). People without it are only on this server. For someone not on this server, the role shown is their role on their own server; it gives them no rights here.";
/** Both writings: another server's agent is named with its server and shows no server role. */
const CHANNEL_MEMBERS_AGENT_SERVERS_SENTENCE = "`[servers: ...]` marks an agent in this joint channel that belongs to another server, and names that server. Agents without it are on this server. An agent of another server shows no server role: its roles stay with its own server and give it no rights here.";

/** The frames writing prints no server role for a person who is only on another server, and says so. */
const FRAMED_CHANNEL_MEMBERS_SERVERS_SENTENCE = "`[servers: ...]` marks people in this joint channel who take part through another server, and lists each server they come through (\"this server\" is yours). People without it are only on this server. Someone not on this server shows no server role: their roles stay with their own server and give them no rights here.";

/**
 * A private channel goes with its last member: the Server deletes it and all
 * its messages. The web asks a person "Leave and Delete Channel?" first; an
 * agent says so with `deleteIfLast` (`--delete-if-last`), and without it the
 * Server refuses (409 `last_member_deletes_channel`) and changes nothing.
 * `member` is the one being removed (`@alice`); absent, the agent is leaving.
 */
export function formatLastMemberRefusal(
  input: { target: string; member?: { user: string } | { agent: string } },
  style: RaftHintStyle = "cli",
): { message: string; nextAction: string } {
  const { member } = input;
  // Named mid-line: a target that holds a line break is `?` (raftOneLineValue), and the command built from it is left out.
  const target = raftOneLineValue(input.target);
  const who = member ? ("user" in member ? member.user : member.agent) : null;
  const message = who
    ? `${who} is the last member of ${target}, a private channel: removing them would delete the channel and all its messages, and that can't be undone. Nothing changed.`
    : `You are the last member of ${target}, a private channel: leaving would delete the channel and all its messages, and that can't be undone. Nothing changed.`;
  const otherwise = who ? "Otherwise leave them in it." : "Otherwise stay in it, or ask a person to add someone else first.";
  if (raftHoldsLineBreak(input.target)) return { message, nextAction: otherwise };
  const again = member ? RAFT_HINTS.channelRemoveMemberDeleting(target, member) : RAFT_HINTS.channelLeaveDeleting(target);
  return { message, nextAction: `Only if the channel and all its messages should go: ${formatHint(again, style)}. ${otherwise}` };
}

/** The line after a removal that deleted the channel with its last member. */
export function formatChannelDeletedWithLastMember(named: string, member?: string): string {
  const target = raftOneLineValue(named);
  return member
    ? `${member} was the last member of ${target}, a private channel, so it and all its messages were deleted. That can't be undone.`
    : `You were the last member of ${target}, a private channel, so it and all its messages were deleted. That can't be undone.`;
}

/** The Server's code for that refusal. */
export const LAST_MEMBER_DELETES_CHANNEL = "last_member_deletes_channel";

/** A channel member's channel role after `raft channel set-role` / `channels.setRole`. */
export function formatChannelMemberRoleSet(named: string, memberName: string, role: "admin" | "member", changed: boolean): string {
  const target = raftOneLineValue(named);
  const member = `@${memberName}`;
  if (!changed) {
    return role === "admin"
      ? `${member} is already a channel admin of ${target}.`
      : `${member} is already a plain member of ${target}.`;
  }
  return role === "admin"
    ? `Made ${member} a channel admin of ${target}.`
    : `${member} is no longer a channel admin of ${target}; they stay in it as a plain member.`;
}


// ---- The frames writing (RAFT_MESSAGE_FRAMES_WRITING on, #wg-ax:#105)
//
// A row's or a field's own line is Raft's: a handle that is one, a channel
// the header type accepts, a status / activity / role that is a lower-case
// word, counts and times Raft computes. A description, a Computer's name, an
// activity's detail and another server's name stand on their own lines right
// under it, every line behind `  │ `, unchanged (rowText.ts). A list row
// shows one text, the description; an agent's activity detail and its
// Computer's name and description are in `raft user info` (and every
// Computer's in `--computers`), so a listing stays a list: the row says only
// whether the agent's Computer is online (`[computer=online]`). A value that is
// not of its closed type is `?` on the line where the row cannot go without
// it (a name, a channel, a status). A role is one of its closed set or `?`:
// a row with no role reads as an ordinary member, which Raft must not say of
// a role it could not print.

/**
 * The agent's own Computer reports its hostname, OS and version and the
 * Server stores them unchecked. Each is printed on Raft's line only in its
 * closed form (the standing prompt and the frames writing of `### Current
 * Runtime` both read these).
 */
export const RUNTIME_CONTEXT_HOSTNAME_MAX_LENGTH = 253;
export const RUNTIME_CONTEXT_HOSTNAME = new RegExp(`^[A-Za-z0-9.-]{1,${RUNTIME_CONTEXT_HOSTNAME_MAX_LENGTH}}$`);
/** `platform arch`, as the daemon sends it (e.g. `darwin arm64`). */
export const RUNTIME_CONTEXT_OS = /^[a-z0-9_]+ [a-z0-9_]+$/;

/** A word of a closed set as the Server writes them (`active`, `in_progress`, `server_role`): short, so no sentence passes for one. */
export const FRAMED_WORD_RE = /^[a-z][a-z0-9_]{0,31}$/;
/** The longest name a row's line prints as a handle, and the longest slug: the Server's own limits are far below. */
const FRAMED_NAME_MAX_CHARS = 80;
/** A conversation, or a thread or task in one: what a listing names. Not an app's item, an event or a Worker's parent. */
const FRAMED_CONVERSATION_RE = /^(?:#|dm:@|lounge:@)/;
/** An agent's, a server's or a Computer's id: a UUID (the agent-text entry loads no schema module, so the form is written here). */
export const FRAMED_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A runtime's or a model's id: letters, digits and the marks ids use; no space, quote or bracket. */
export const FRAMED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
/** A version: three numbers, then what a prerelease or a build adds. */
export const FRAMED_VERSION_RE = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:[-+][0-9A-Za-z.+-]{1,100})?$/;
/** An absolute path (from `/`, `~` or a drive) with nothing in it a reader could take for the end of the line or of a word: no space, quote or break. */
const FRAMED_PATH_RE = /^(?:[A-Za-z]:[\\/]|[/~])[\p{L}\p{N}\p{M}._+@~:\\/-]{0,400}$/u;
const FRAMED_COMMAND_UNSAFE = new Set<number>([...RAFT_FRAME_BREAKS, RAFT_FRAME_GUTTER.codePointAt(0)!]);

export function framedWord(value: unknown): string | null {
  return typeof value === "string" && FRAMED_WORD_RE.test(value) ? value : null;
}

function framedCount(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : AGENT_ROW_UNPRINTABLE;
}

/** A command Raft built (a next page, the archived listing): printed unless it holds a break character or the gutter. */
export function framedCommand(command: unknown): string | null {
  if (typeof command !== "string" || command.length === 0) return null;
  for (const char of command) if (FRAMED_COMMAND_UNSAFE.has(char.codePointAt(0)!)) return null;
  return command;
}

/** A list the Server sent, or none when what it sent is not a list (today's writing prints `(none)` for one). */
export function framedList<T>(value: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(value) ? value : [];
}

/** A target a listing may name on its line: a conversation the header type accepts. */
export function isFramedConversation(ref: unknown): ref is string {
  return isAgentRowTarget(ref) && FRAMED_CONVERSATION_RE.test(ref);
}

/** A channel, a DM or an Agent Lounge itself, as a line may name it: never a thread or a task in one. */
export function isFramedTopLevelConversation(ref: unknown): ref is string {
  return isFramedConversation(ref) && /^(?:#|dm:@|lounge:@)[^:]+$/.test(ref);
}

/** A text when it is one with something to show, else nothing. */
export function framedText(label: string, text: unknown): AgentRowText[] {
  return hasAgentRowText(text as string | null | undefined) ? [{ label, text: text as string }] : [];
}

/** An account on its row: `@handle`, or `?` with the name the Server sent quoted under `name:`. */
export function framedAccount(name: unknown): { label: string; texts: AgentRowText[] } {
  const handle = typeof name === "string" && name.length <= FRAMED_NAME_MAX_CHARS ? agentRowHandle(name) : null;
  return handle ? { label: handle, texts: [] } : { label: AGENT_ROW_UNPRINTABLE, texts: framedText("name", name) };
}

/** A channel on its row: its ref when the header type accepts it, or `?` with the name quoted under `channel:`. */
export function framedChannel(channel: Pick<AgentChannelInfo, "name" | "type" | "loungeAgentName">): { label: string; texts: AgentRowText[] } {
  const name: unknown = channel.name;
  const lounge: unknown = channel.loungeAgentName;
  // An Agent Lounge's ref is its agent's name; any other ref is built from the channel's.
  const ofLounge = channel.type !== "dm" && typeof lounge === "string" && lounge.length > 0;
  const ref = ofLounge
    ? agentChannelRef("", channel.type, lounge)
    : typeof name === "string" && (channel.type === "dm" || !lounge) ? agentChannelRef(name, channel.type) : null;
  // What the ref is built from: an Agent Lounge's agent name (never a DM's), else the channel's name.
  const built: unknown = channel.type !== "dm" && lounge ? lounge : name;
  // A name holds no `:`: with one, the ref would read as a thread or a task in another conversation.
  if (ref !== null && isFramedConversation(ref) && typeof built === "string" && !built.includes(":")) return { label: ref, texts: [] };
  return { label: AGENT_ROW_UNPRINTABLE, texts: framedText("channel", typeof built === "string" ? built : null) };
}

export const FRAMED_SERVER_ROLES: ReadonlySet<string> = new Set(["owner", "admin", "member", "guest"]);
const FRAMED_CHANNEL_ROLES: ReadonlySet<string> = new Set(["admin", "member"]);
const FRAMED_CHANNEL_ADMIN_BASES: ReadonlySet<string> = new Set(["server_role", "channel_role", "both"]);

/**
 * A role (or a channel admin's basis) of a closed set: the value when it is
 * one of the set, `?` for any other, null when the Server sent none. Never
 * left out for a value outside the set: no role reads as "ordinary member".
 */
export function framedRole(role: unknown, set: ReadonlySet<string>): string | null {
  if (!role) return null;
  return typeof role === "string" && set.has(role) ? role : AGENT_ROW_UNPRINTABLE;
}

/** ` (owner)` / ` (admin)` / ` (guest)`; nothing for the plain member; ` (?)` for a role outside the set. */
function framedRoleLabel(role: unknown): string {
  const known = framedRole(role, FRAMED_SERVER_ROLES);
  return known && known !== "member" ? ` (${known})` : "";
}

/** channelMemberRoleDetail, each part one of its closed set or `?`. */
function framedChannelMemberRoleDetail(member: { serverRole?: unknown; channelRole?: unknown; channelAdminBasis?: unknown }): string {
  const details: string[] = [];
  const serverRole = framedRole(member.serverRole, FRAMED_SERVER_ROLES);
  const channelRole = framedRole(member.channelRole, FRAMED_CHANNEL_ROLES);
  const basis = framedRole(member.channelAdminBasis, FRAMED_CHANNEL_ADMIN_BASES);
  if (serverRole) details.push(`server role=${serverRole}`);
  // A plain member is the default: only a channel admin is marked.
  if (channelRole && channelRole !== "member") details.push(`channel role=${channelRole}`);
  if (basis) details.push(`admin via=${basis}`);
  return details.length > 0 ? ` [${details.join(", ")}]` : "";
}

/**
 * agentStatusLabel with the activity's detail (a tool's title, an error's
 * words) taken off the line: `active; working`, and the detail as a text.
 * A status or an activity that is not a word is `?`.
 */
function framedAgentStatus(agent: { status?: unknown; activity?: unknown; activityDetail?: unknown }, detailLabel: string): { label: string; texts: AgentRowText[] } {
  const trimmed = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  const status = trimmed(agent.status) || "unknown";
  const lifecycle = framedWord(status) ?? AGENT_ROW_UNPRINTABLE;
  const activity = trimmed(agent.activity);
  if (!activity) return { label: lifecycle, texts: [] };
  const label = activity === status ? lifecycle : `${lifecycle}; ${framedWord(activity) ?? AGENT_ROW_UNPRINTABLE}`;
  return { label, texts: activity === status ? [] : framedText(detailLabel, agent.activityDetail) };
}

/** The status parts of a channel row (channelStatus), a role and a basis each one of its closed set or `?`. `archived`: the listing pages say it, the full overview does not. `underUser`: as channelLastPost's. */
function framedChannelStatus(channel: AgentChannelInfo, now: number, archived: boolean, underUser: boolean = false): string {
  const parts = [channelVisibility({ type: typeof channel.type === "string" ? channel.type : null }), channel.joined ? "joined" : "not joined"];
  const role = framedRole(channel.channelRole, FRAMED_CHANNEL_ROLES);
  const basis = framedRole(channel.channelAdminBasis, FRAMED_CHANNEL_ADMIN_BASES);
  if (role) parts.push(`channel role=${role}`);
  if (basis) parts.push(`admin via=${basis}`);
  const muted = channelMuted(channel);
  if (muted !== undefined) parts.push(muted ? "muted" : "not muted");
  if (archived && typeof channel.archived === "boolean") parts.push(channel.archived ? "archived" : "not archived");
  const lastPostAt: unknown = channel.lastPostAt;
  const lastPost = lastPostAt === null || typeof lastPostAt === "string" ? channelLastPost({ lastPostAt }, now, underUser) : undefined;
  if (lastPost) parts.push(lastPost);
  return parts.join(", ");
}

/** A row and the texts under it. A description alone has no label line: it is the row's one text. */
function framedRow(line: string, texts: readonly AgentRowText[]): string[] {
  return [line, ...formatAgentRowTextsUnder(texts, "description")];
}

function framedChannelRow(lead: string, channel: AgentChannelInfo, now: number, archived: boolean, description: boolean = true, underUser: boolean = false): string[] {
  const named = framedChannel(channel);
  return framedRow(`${lead}${named.label} [${framedChannelStatus(channel, now, archived, underUser)}]`, [
    ...named.texts,
    ...(description ? framedText("description", channel.description) : []),
  ]);
}

/**
 * An agent's row. `member`: a channel roster's row (its channel roles, in a
 * joint channel another server's agent's server, no Computer). The row says
 * whether the agent's Computer is online, not which Computer it is, and no
 * activity detail: those are in `raft user info`. Another server's agent has
 * no server role here, as another server's person (framedHumanRow).
 */
function framedAgentRow(lead: string, agent: AgentAgentInfo | AgentMemberAgentInfo, member: boolean): string[] {
  const named = framedAccount(agent.name);
  const status = framedAgentStatus({ status: agent.status, activity: agent.activity }, "activity");
  const computer = member ? null : (agent as AgentAgentInfo).computer;
  const computerState = computer ? ` [computer=${computer.online ? "online" : "offline"}]` : "";
  const servers = member ? framedMemberServers((agent as AgentMemberAgentInfo).servers) : { detail: "", texts: [], onThisServer: true };
  const role = servers.onThisServer ? framedRoleLabel(agent.role) : "";
  const channelRoles = !member ? computerState : servers.onThisServer
    ? framedChannelMemberRoleDetail(agent as AgentMemberAgentInfo)
    : framedChannelMemberRoleDetail({ channelRole: (agent as AgentMemberAgentInfo).channelRole, channelAdminBasis: (agent as AgentMemberAgentInfo).channelAdminBasis });
  return framedRow(`${lead}${named.label} (${status.label})${role}${channelRoles}${servers.detail}`, [
    ...named.texts,
    ...servers.texts,
    ...framedText("description", agent.description),
  ]);
}

/**
 * memberServersDetail with each server named on the line by its slug (a
 * closed value) and its name, someone else's text, under `server <slug>:`.
 * A server whose slug is not one is `?`, its name under `server:`.
 */
function framedMemberServers(servers: unknown): { detail: string; texts: AgentRowText[]; onThisServer: boolean } {
  if (!Array.isArray(servers) || servers.length === 0) return { detail: "", texts: [], onThisServer: true };
  const texts: AgentRowText[] = [];
  const labels = servers.map((server: { name?: unknown; slug?: unknown; yours?: unknown } | null) => {
    if (server?.yours) return "this server";
    const slug = server?.slug;
    const printable = typeof slug === "string" && slug.length <= FRAMED_NAME_MAX_CHARS && validateServerSlugReferenceReason(slug) === null ? slug : null;
    texts.push(...framedText(printable ? `server ${printable}` : "server", server?.name));
    return printable ?? AGENT_ROW_UNPRINTABLE;
  });
  return { detail: ` [servers: ${labels.join(", ")}]`, texts, onThisServer: labels.includes("this server") };
}

/**
 * A person's row. `member`: a channel roster's row (channel roles, and in a
 * joint channel the servers they come through). A person who is only on
 * other servers has no server role here: `role` and `serverRole` are not
 * read for them, whatever the Server sent, since a role on a row is Raft
 * saying who has authority on this server.
 */
function framedHumanRow(lead: string, human: AgentHumanInfo | AgentMemberHumanInfo, member: boolean): string[] {
  const named = framedAccount(human.name);
  const servers = member ? framedMemberServers((human as AgentMemberHumanInfo).servers) : { detail: "", texts: [], onThisServer: true };
  const role = servers.onThisServer ? framedRoleLabel(human.role) : "";
  const channelRoles = !member ? "" : servers.onThisServer
    ? framedChannelMemberRoleDetail(human as AgentMemberHumanInfo)
    : framedChannelMemberRoleDetail({ channelRole: (human as AgentMemberHumanInfo).channelRole, channelAdminBasis: (human as AgentMemberHumanInfo).channelAdminBasis });
  return framedRow(`${lead}${named.label}${role}${channelRoles}${servers.detail}`, [
    ...named.texts,
    ...servers.texts,
    ...framedText("description", human.description),
  ]);
}

/** One Computer's rows: `Computer (online|offline)`, its name and description under it, then `  Agents: @a, @b`. A name alone has no label line. */
function framedComputerRows(computer: AgentComputerInfo): string[] {
  const description = typeof computer.description === "string" ? computer.description.trim() : "";
  const agents = framedList(computer.agents).map((name) => framedAccount(name).label);
  return [
    `Computer (${computer.online ? "online" : "offline"})`,
    ...formatAgentRowTextsUnder([...framedText("name", computer.name), ...framedText("description", description)], "name"),
    `  Agents: ${agents.length > 0 ? agents.join(", ") : "(none)"}`,
  ];
}

function framedPageFooter(page?: AgentPageInfo): string {
  if (!page) return "";
  const numbers = [page.total, page.offset, page.limit];
  if (!numbers.every((value) => typeof value === "number" && Number.isSafeInteger(value))) return `\nShowing ${AGENT_ROW_UNPRINTABLE}.\n`;
  const start = page.total === 0 ? 0 : Math.min(page.offset + 1, page.total);
  const end = Math.min(page.offset + page.limit, page.total);
  const lines = [`\nShowing ${start}-${end} of ${page.total}.`];
  const next = framedCommand(page.nextCommand);
  if (next && end < page.total) lines.push(`More: ${next}`);
  return `${lines.join("\n")}\n`;
}

/** A field of a record: its label line and the text quoted under it. */
export function framedField(label: string, text: unknown): string[] {
  return hasAgentRowText(text as string | null | undefined) ? [`${label}:`, quoteAgentBodyLines(text as string)] : [];
}

/** `### Current Runtime` in the form the standing prompt has: an id on its label's line, a name and a description quoted under theirs. */
function framedRuntimeContext(ctx?: AgentRuntimeContextInfo | null): string {
  if (!ctx) return "";
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const uuid = (value: unknown): string | null => (typeof value === "string" && FRAMED_UUID_RE.test(value) ? value : null);
  /** A value on its label's line when it is of the closed type, else quoted under the label. */
  const closedOrQuoted = (label: string, value: unknown, closed: RegExp): string[] => {
    const raw = text(value);
    return closed.test(raw) ? [`${label}: ${raw}`] : framedField(label, raw);
  };
  const lines: string[] = [
    "### Current Runtime",
    "Authoritative context for this agent process. Do not infer computer identity from hostname or cwd when this section is present.",
  ];
  const agentId = uuid(ctx.agentId);
  if (agentId) lines.push(`- Agent ID: ${agentId}`);
  lines.push(...closedOrQuoted("- Runtime", ctx.runtime, FRAMED_ID_RE));
  lines.push(...closedOrQuoted("- Model", ctx.model, FRAMED_ID_RE));
  const reasoning = framedWord(ctx.reasoningEffort);
  if (reasoning) lines.push(`- Reasoning: ${reasoning}`);
  const serverId = uuid(ctx.serverId);
  if (serverId) lines.push(`- Server ID: ${serverId}`);
  // A Computer without a name is still named by whatever its id holds, on the quoted line.
  const machineId = uuid(text(ctx.machineId).trim());
  if (machineId) lines.push(`- Computer ID: ${machineId}`);
  lines.push(...framedField("- Computer name", text(ctx.machineName).trim() || (machineId ? "" : text(ctx.machineId).trim())));
  const machineDescription = text(ctx.machineDescription).trim();
  if (hasAgentRowText(machineDescription)) lines.push(...framedField("- Computer Description", machineDescription), COMPUTER_DESCRIPTION_RULES_LINE);
  const hostname = text(ctx.machineHostname);
  if (hostname.length <= RUNTIME_CONTEXT_HOSTNAME_MAX_LENGTH) lines.push(...closedOrQuoted("- Hostname", hostname, RUNTIME_CONTEXT_HOSTNAME));
  if (text(ctx.machineOs).length <= 64 && RUNTIME_CONTEXT_OS.test(text(ctx.machineOs))) lines.push(`- OS: ${ctx.machineOs}`);
  if (FRAMED_VERSION_RE.test(text(ctx.daemonVersion))) lines.push(`- Daemon: v${ctx.daemonVersion}`);
  lines.push(...closedOrQuoted("- Workspace", ctx.workspacePath, FRAMED_PATH_RE));
  return lines.length > 2 ? `${lines.join("\n")}\n\n` : "";
}

function framedServerInfo(data: AgentServerData, style: RaftHintStyle, now: number): string {
  const channels = framedList(data.channels);
  const agents = framedList(data.agents);
  const humans = framedList(data.humans);
  const rows = (lines: string[]): string => (lines.length > 0 ? lines.map((line) => `${line}\n`).join("") : "  (none)\n");
  let text = "## Server\n\n";
  text += framedRuntimeContext(data.runtimeContext);
  if (data.serverRole) text += `### Current Agent\n- Role: ${framedRole(data.serverRole, FRAMED_SERVER_ROLES)}\n\n`;
  text += `### Channels\n${serverInfoChannelsIntro(style)}`;
  text += rows(channels.flatMap((channel) => framedChannelRow("  - ", channel, now, false)));
  text += `\n### Agents\n${SERVER_INFO_AGENTS_INTRO}`;
  text += rows(agents.flatMap((agent) => framedAgentRow("  - ", agent, false)));
  if (Array.isArray(data.computers)) {
    text += `\n### Computers\n${COMPUTERS_HEADER_SENTENCE}\n`;
    text += data.computers.length > 0 ? data.computers.flatMap(framedComputerRows).map((line) => `${line}\n`).join("") : "(none)\n";
  }
  text += `\n### Humans\n${serverInfoHumansIntro(style)}`;
  text += rows(humans.flatMap((human) => framedHumanRow("  - ", human, false)));
  return text;
}

function framedServerChannels(listed: AgentChannelInfo[], page: AgentPageInfo | undefined, now: number, archivedNotShown?: { count: number; listCommand: string }): string {
  const channels = framedList(listed);
  const lines = [
    "## Server Channels",
    "",
    "Private channels are shown only when this agent is a member. Do not disclose private-channel names or metadata outside that channel.",
    ...(channels.length === 0 ? ["(none)"] : channels.flatMap((channel) => framedChannelRow("", channel, now, true))),
  ];
  const body = `${lines.join("\n")}${framedPageFooter(page)}`;
  const lastPage = !page || page.offset + page.limit >= page.total;
  if (!archivedNotShown || !Number.isSafeInteger(archivedNotShown.count) || archivedNotShown.count <= 0 || !lastPage) return body;
  const listCommand = framedCommand(archivedNotShown.listCommand);
  if (!listCommand) return body;
  const line = archivedChannelsNotShownLine(archivedNotShown.count, listCommand);
  return body.endsWith("\n") ? `${body}${line}\n` : `${body}\n${line}`;
}

function framedServerAgents(listed: AgentAgentInfo[], page?: AgentPageInfo): string {
  const agents = framedList(listed);
  const lines = [
    "## Server Agents",
    "",
    "Role labels show server-level owner/admin authority; no role label means ordinary member.",
    ...(agents.length === 0 ? ["(none)"] : agents.flatMap((agent) => framedAgentRow("", agent, false))),
  ];
  return `${lines.join("\n")}${framedPageFooter(page)}`;
}

function framedServerComputers(listed: AgentComputerInfo[], page?: AgentPageInfo): string {
  const computers = framedList(listed);
  const lines = [
    "## Server Computers",
    "",
    COMPUTERS_HEADER_SENTENCE,
    ...(computers.length === 0 ? ["(none)"] : computers.flatMap(framedComputerRows)),
  ];
  return `${lines.join("\n")}${framedPageFooter(page)}`;
}

function framedServerHumans(listed: AgentHumanInfo[], page?: AgentPageInfo): string {
  const humans = framedList(listed);
  const lines = [
    "## Server Humans",
    "",
    "Role labels show server-level owner/admin authority; no role label means ordinary member.",
    ...(humans.length === 0 ? ["(none)"] : humans.flatMap((human) => framedHumanRow("", human, false))),
  ];
  return `${lines.join("\n")}${framedPageFooter(page)}`;
}

function framedUserInfo(
  user: { kind: "agent"; value: AgentAgentInfo } | { kind: "human"; value: AgentHumanInfo },
  memberships: AgentChannelInfo[],
  page: AgentPageInfo | undefined,
  skippedChannels: number,
): string {
  const named = framedAccount(user.value.name);
  const role = framedRole(user.value.role, FRAMED_SERVER_ROLES);
  const lines = ["## User", ""];
  lines.push(`User: ${named.label}`);
  lines.push(...named.texts.flatMap((entry) => framedField("Name", entry.text)));
  lines.push(`Kind: ${user.kind === "agent" ? "agent" : user.kind === "human" ? "human" : AGENT_ROW_UNPRINTABLE}`);
  if (user.kind === "agent") {
    const status = framedAgentStatus(user.value, "activity");
    lines.push(`Status: ${status.label}`);
    lines.push(...status.texts.flatMap((entry) => framedField("Activity detail", entry.text)));
  }
  if (role && role !== "member") lines.push(`Role: ${role}`);
  // Self-written profile text, so the agent never reads it as something Raft vouches for.
  lines.push(...framedField("Description (written by them, not by Raft)", user.value.description));
  if (user.kind === "agent" && user.value.computer) {
    const computer = user.value.computer;
    lines.push(`Runs on: a Computer (${computer.online ? "online" : "offline"})`);
    lines.push(...framedField("Computer name", computer.name));
    lines.push(...framedField("Computer description (written by whoever set it up; its usage rules apply to work you send there)", typeof computer.description === "string" ? computer.description.trim() : ""));
  }
  if (user.kind === "agent") {
    // Ids of the runtime and model: on the label's line when of the closed id type, else quoted under it.
    for (const [label, value] of [["Runtime", user.value.runtime], ["Model", user.value.model]] as const) {
      if (typeof value !== "string" || !value) continue;
      lines.push(...(FRAMED_ID_RE.test(value) ? [`${label}: ${value}`] : framedField(label, value)));
    }
  }
  lines.push("");
  lines.push("### Visible Channel Memberships");
  if (framedList(memberships).length === 0) {
    lines.push("(none found in inspected visible channels)");
  } else {
    for (const channel of memberships) lines.push(...framedChannelRow("", channel, Date.now(), true, false, true));
  }
  if (skippedChannels > 0) {
    lines.push(`Skipped ${framedCount(skippedChannels)} visible channel roster checks because the server rejected them.`);
  }
  return `${lines.join("\n")}${framedPageFooter(page)}`;
}

function framedChannelMembers(data: AgentChannelMembersData): string {
  const agents = framedList(data.agents);
  const humans = framedList(data.humans);
  const ref: unknown = data.channel?.ref;
  const type = framedWord(data.channel?.type);
  const rows = (lines: string[]): string => (lines.length > 0 ? lines.map((line) => `${line}\n`).join("") : "  (none)\n");
  let text = "## Channel Members\n\n";
  text += `Channel: ${ref === undefined || ref === null ? "(unknown)" : isFramedConversation(ref) ? ref : AGENT_ROW_UNPRINTABLE}${type ? ` (${type})` : ""}\n`;
  text += "Members means join/post authority for this surface.\n\n";
  text += `### Agents\n${CHANNEL_MEMBERS_ROLES_SENTENCE}\n`;
  if (agents.some((agent) => framedList((agent as AgentMemberAgentInfo).servers).length > 0)) text += `${CHANNEL_MEMBERS_AGENT_SERVERS_SENTENCE}\n`;
  text += rows(agents.flatMap((agent) => framedAgentRow("  - ", agent, true)));
  text += `\n### Humans\n${CHANNEL_MEMBERS_ROLES_SENTENCE}\n`;
  if (humans.some((human) => framedList(human.servers).length > 0)) text += `${FRAMED_CHANNEL_MEMBERS_SERVERS_SENTENCE}\n`;
  text += rows(humans.flatMap((human) => framedHumanRow("  - ", human, true)));
  return text;
}

// ---- `raft channel info` and the `raft channel update` receipt (#wg-ax:#106)

/** A channel capability's name as the Server writes them (`archiveChannels`). */
const FRAMED_CAPABILITY_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

/** A count or a version: a safe integer that is not negative, else `?`. */
function framedNatural(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : AGENT_ROW_UNPRINTABLE;
}

/**
 * The channel's announcement: Raft's line names the Artifact by its id, with
 * its version, when it changed and the command that reads it; its title is
 * the text under the line. An id that is not one is `?`, quoted under
 * `artifact:`, and no command is printed: there is nothing to run it on.
 */
function framedChannelAnnouncementLines(channel: Pick<AgentChannelInfo, "announcement">, style: RaftHintStyle): string[] {
  const channelAnnouncement: { artifactId?: unknown; title?: unknown; version?: unknown; updatedAt?: unknown } | null | undefined = channel.announcement;
  if (!channelAnnouncement || typeof channelAnnouncement !== "object") return [];
  const artifactId = channelAnnouncement.artifactId;
  const id = typeof artifactId === "string" && AGENT_ROW_ARTIFACT_ID_RE.test(artifactId) ? artifactId : null;
  const updatedAt = channelAnnouncement.updatedAt;
  const at = typeof updatedAt === "string" || typeof updatedAt === "number" || updatedAt instanceof Date ? new Date(updatedAt) : new Date(Number.NaN);
  // A time whose year has four digits: any other does not print as `YYYY-MM-DD HH:MMZ`.
  const updated = Number.isNaN(at.getTime()) || !/^\d{4}-/.test(at.toISOString()) ? "" : `, updated ${minuteStamp(at)}`;
  const read = id ? ` — read: ${formatHint(RAFT_HINTS.artifactRead({ artifact: id }), style)}` : "";
  return [
    `Announcement: ${id ?? AGENT_ROW_UNPRINTABLE} (v${framedNatural(channelAnnouncement.version)}${updated})${read}`,
    ...formatAgentRowTextsUnder([...(id ? [] : framedText("artifact", artifactId)), ...framedText("title", channelAnnouncement.title)], "title"),
  ];
}

/** formatAgentChannelUpdated in the frames writing: the channel as a row names it, the announcement's title under its own line. */
function framedChannelUpdated(
  channel: { name: string; type?: string | null; target?: string; announcement?: ChannelAnnouncement | null },
  opts: { channelAnnouncementChanged?: boolean },
  style: RaftHintStyle,
): string {
  const dm = channel.type === "dm";
  const target: unknown = dm ? channel.target : undefined;
  const named = typeof target === "string" && target.length > 0
    ? { label: isFramedTopLevelConversation(target) ? target : AGENT_ROW_UNPRINTABLE, texts: isFramedTopLevelConversation(target) ? [] : framedText("channel", target) }
    : framedChannel({ name: channel.name, type: dm ? "dm" : null });
  const head = dm ? `Updated ${named.label}.` : `Updated ${named.label} (${channel.type === "private" ? "private" : "public"}).`;
  const texts = formatAgentRowTexts(named.texts);
  if (!opts.channelAnnouncementChanged || channel.announcement === undefined) return [head, ...texts].join("\n");
  if (channel.announcement === null) return [`${head} It has no announcement now.`, ...texts].join("\n");
  return [head, ...texts, ...framedChannelAnnouncementLines(channel, style)].join("\n");
}

/** formatAgentChannelInfo in the frames writing: the description quoted under its label, whole; every other field a closed value. */
function framedChannelInfo(channel: AgentChannelInfo, memberCounts: { agents?: number; humans?: number } | null | undefined, style: RaftHintStyle): string {
  const named = framedChannel(channel);
  const lines = ["## Channel", ""];
  lines.push(`Channel: ${named.label}`);
  lines.push(...named.texts.flatMap((entry) => framedField("Name", entry.text)));
  const id: unknown = channel.id;
  if (id) {
    // An id that is not one is quoted; one that is no text at all is `?`: today's writing prints an `ID:` line for both.
    const quoted = typeof id === "string" && FRAMED_UUID_RE.test(id) ? [`ID: ${id}`] : framedField("ID", id);
    lines.push(...(quoted.length > 0 ? quoted : [`ID: ${AGENT_ROW_UNPRINTABLE}`]));
  }
  lines.push(`Visibility: ${channelVisibility({ type: typeof channel.type === "string" ? channel.type : null })}`);
  lines.push(`Joined: ${channel.joined ? "yes" : "no"}`);
  const role = framedRole(channel.channelRole, FRAMED_CHANNEL_ROLES);
  const basis = framedRole(channel.channelAdminBasis, FRAMED_CHANNEL_ADMIN_BASES);
  if (role) lines.push(`Channel role: ${role}`);
  if (basis) lines.push(`Channel admin basis: ${basis}`);
  const capabilities: unknown = channel.channelCapabilities;
  const callableCapabilities = Object.entries(capabilities && typeof capabilities === "object" && !Array.isArray(capabilities) ? capabilities : {})
    .filter(([, allowed]) => allowed)
    .map(([capability]) => (FRAMED_CAPABILITY_RE.test(capability) ? capability : AGENT_ROW_UNPRINTABLE));
  if (callableCapabilities.length > 0) lines.push(`Channel capabilities: ${callableCapabilities.join(", ")}`);
  const muted = channelMuted(channel);
  if (muted !== undefined) lines.push(`Muted: ${muted ? "yes" : "no"}`);
  if (typeof channel.archived === "boolean") lines.push(`Archived: ${channel.archived ? "yes (read-only: you can read its history, nothing new can be posted)" : "no"}`);
  const description = framedField("Description", channel.description);
  lines.push(...(description.length > 0 ? description : ["Description: (none)"]));
  lines.push(...framedChannelAnnouncementLines(channel, style));
  if (memberCounts) {
    const count = (value: unknown): number | null => (value === undefined || value === null ? 0 : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
    const agents = count(memberCounts.agents);
    const humans = count(memberCounts.humans);
    lines.push(`Members: ${agents === null || humans === null ? AGENT_ROW_UNPRINTABLE : agents + humans} (${agents ?? AGENT_ROW_UNPRINTABLE} agents, ${humans ?? AGENT_ROW_UNPRINTABLE} humans)`);
  }
  // The command names the channel as today's does (by its own name, an Agent Lounge too), when a line can print that.
  const membersTarget = typeof channel.name === "string" && !channel.name.includes(":") ? agentChannelRef(channel.name, typeof channel.type === "string" ? channel.type : null) : null;
  if (membersTarget !== null && isFramedConversation(membersTarget)) lines.push("", `More: ${formatHint(RAFT_HINTS.channelMembers(membersTarget), style)}`);
  return `${lines.join("\n")}\n`;
}
