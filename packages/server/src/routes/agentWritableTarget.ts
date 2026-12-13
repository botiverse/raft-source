import { parseAgentTaskRef, parseDmPeerRef } from "@botiverse/raft-shared";
import { AGENT_API_RATE_LIMITED_CODE, APP_SERVER_ADMINS_GROUP } from "@botiverse/raft-shared";
import { admitAppBotHandleDmOpen, resolveAppBotDmPeerUserId, resolveAppBotHandleDmPeer, resolveAppBotMemberRefDmPeer } from "../services/appBotIdentityService";
import { SERVER_ADMINS_NOT_GRANTED_CODE } from "../services/appOutboundProjectionService";
import type { RefusalInput } from "../lib/refusal";
import { type AppSubject, parseAppSubject } from "../services/appSubjectService";
import { DmTargetResolutionError } from "../services/dmTargetResolutionError";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { getMemberRoleIncludingRetired } from "../services/serverService";
import { tasks } from "../db/schema";
import * as channelService from "../services/channelService";
import { ensureTaskConversation, resolveLocalTaskConversationId } from "../services/taskConversationService";
import { broadcastCreatedTaskConversation } from "../services/taskMutationBroadcast";
import { isHistoricalJointTaskReadOnly, resolveTaskChannelSurface } from "../services/taskChannelSurface";
import type { Response } from "express";
import { refuse } from "../lib/refusal";
import type { Server as SocketServer } from "socket.io";
import { AGENT_REMINDERS_DM_PEER } from "../services/agentPrivateSurfaces";
import { conversationPersonAccountGone, isLiveUser } from "../platform/actors";
import { findThreadTargetParentMessage, parseThreadTarget, resolveOrCreateThreadTarget } from "../services/agentThreadTarget";

export { isThreadTarget } from "../services/agentThreadTarget";

export type ResolvedWritableAgentTarget =
  | { channelId: string; type: "channel" | "private" | "joint" | "dm" | "thread" }
  | "forbidden"
  | UnwritableTaskConversation
  | "peer-not-found"
  | "self-dm"
  /** A DM (or a thread in one) with a person whose account no longer exists: no one would receive the message. */
  | "person-account-gone"
  | null;

/**
 * Task v2: the task conversation a task ref (`#channel:#7`, `dm:@peer:#7`,
 * `lounge:@agent:#7`) names, as this agent's server sees it (a joint channel's local projection).
 * This is how every message target — `message send`, `message read`, action
 * cards — reaches a task conversation, so daemons and CLIs from before task
 * v2, which copy the delivered target `#parent:#7`, keep working; newer CLIs
 * use `raft task reply|read` instead.
 *
 * - `{ kind: "conversation" }`: it exists (`create`: created now, lazily,
 *   also for a task from before task v2).
 * - `{ kind: "pending" }` (`create: false`): no conversation yet.
 * - `"forbidden"` (`create`): the agent may not post in the task's channel.
 * - `"person-account-gone"` (`create`, and only when the task has no
 *   conversation yet): the task is in a DM whose person's account no longer
 *   exists (conversationPersonAccountGone), so none is created. An existing
 *   conversation is judged by the caller that posts in it.
 * - `"read-only"` (`create`): a historical joint task, from a participant
 *   workspace; `"archived"` (`create`): its channel is archived. Neither
 *   creates a conversation.
 * - null: no such task.
 */
export type AgentTaskRefConversation =
  | { kind: "conversation"; channelId: string; taskId: string; boardChannelId: string; ref: string; created: boolean }
  | { kind: "pending"; taskId: string; boardChannelId: string; ref: string }
  | "forbidden"
  | "person-account-gone"
  | UnwritableTaskConversation
  | null;

/** A task conversation no one may post in from here (see `resolveAgentTaskRefConversation`). */
export type UnwritableTaskConversation = "read-only" | "archived";

/** Answers a send to an unwritable task conversation: 403 read-only, 409 archived. True when it answered. */
export function rejectUnwritableTaskConversation(resolved: unknown, res: Response): resolved is UnwritableTaskConversation {
  if (resolved === "read-only") {
    refuse(res, 403, { code: "joint_task_read_only", error: "Historical tasks are read-only from a participant workspace" });
    return true;
  }
  if (resolved === "archived") {
    refuse(res, 409, { code: "channel_archived", error: "This channel is archived" });
    return true;
  }
  return false;
}

export async function resolveAgentTaskRefConversation(
  serverId: string,
  agentId: string,
  target: string,
  opts: { create: boolean; io?: SocketServer | null },
): Promise<AgentTaskRefConversation> {
  const parsed = parseAgentTaskRef(target);
  if (!parsed) return null;
  const board = await channelService.resolveChannelByName(serverId, agentId, parsed.target);
  if (!board || board.type === "thread") return null;
  return taskRefOnBoard(serverId, agentId, board, parsed, opts);
}

/** A task by its number on the board its ref named (`agentId`: who would post, only with `create`). */
async function taskRefOnBoard(
  serverId: string,
  agentId: string | null,
  board: { channelId: string; type: string },
  parsed: NonNullable<ReturnType<typeof parseAgentTaskRef>>,
  opts: { create: boolean; io?: SocketServer | null },
): Promise<AgentTaskRefConversation> {
  let storageChannelId = board.channelId;
  if (board.type === "joint") {
    const access = await channelService.resolveChannelAccess({ serverId, channelId: board.channelId });
    if (access?.kind !== "joint") return null;
    storageChannelId = access.canonicalChannelId;
  }
  const [task] = await getDb()
    .select({ id: tasks.id, conversationChannelId: tasks.conversationChannelId, createdAt: tasks.createdAt })
    .from(tasks)
    .where(and(eq(tasks.channelId, storageChannelId), eq(tasks.taskNumber, parsed.taskNumber)))
    .limit(1);
  if (!task) return null;
  if (opts.create) {
    // Before a conversation is created: in a DM whose person's account is gone no one would receive the post.
    if (!task.conversationChannelId && board.type === "dm" && await conversationPersonAccountGone(board.channelId)) return "person-account-gone";
    if (agentId === null || !await channelService.canAgentPostToChannel(board.channelId, agentId)) return "forbidden";
    // Before a conversation is created: a task that is read-only here, or one
    // in an archived channel, gets none. (Posting in an existing one under an
    // archived channel is refused by the send's own archive check.)
    const surface = await resolveTaskChannelSurface(serverId, board.channelId);
    if (surface && isHistoricalJointTaskReadOnly(surface, task.createdAt)) return "read-only";
    if (!task.conversationChannelId && await channelService.isChannelArchived(board.channelId)) return "archived";
  }
  let created = false;
  if (!task.conversationChannelId) {
    if (!opts.create) return { kind: "pending", taskId: task.id, boardChannelId: board.channelId, ref: parsed.ref };
    const ensured = await ensureTaskConversation(task.id, { initiatingServerId: serverId });
    if (!ensured) return null;
    created = ensured.created;
    if (created) await broadcastCreatedTaskConversation(opts.io, task.id);
  }
  const channelId = await resolveLocalTaskConversationId(task.id, board.channelId);
  if (!channelId) return opts.create ? null : { kind: "pending", taskId: task.id, boardChannelId: board.channelId, ref: parsed.ref };
  return { kind: "conversation", channelId, taskId: task.id, boardChannelId: board.channelId, ref: parsed.ref, created };
}

/** `#parent:#7`, or `#parent:#7:<8 hex>` (a pre-v2 CLI's per-row reply target), as the task ref. */
/**
 * The task ref a message target names: the ref itself (`#parent:#7`), or the
 * reply target a CLI from before task v2 prints for each row it read there
 * (`#parent:#7:<msg short id>`), which is the same conversation.
 */
export function taskRefOfMessageTarget(target: string): string | null {
  const trimmed = target.trim();
  if (parseAgentTaskRef(trimmed)) return trimmed;
  const rowTarget = /^(.+):[0-9a-f]{8}$/i.exec(trimmed);
  return rowTarget && parseAgentTaskRef(rowTarget[1]!) ? rowTarget[1]! : null;
}

export async function resolveWritableAgentTarget(
  serverId: string,
  agentId: string,
  target: string,
  opts: WritableAgentTargetOptions = {},
): Promise<ResolvedWritableAgentTarget> {
  const resolved = await resolveWritableAgentTargetBeforePersonCheck(serverId, agentId, target, opts);
  // The one judgment of where the post would land, whatever spelling found it
  // (a thread's short id resolves server-wide, whatever name precedes it): a
  // DM, or a thread or task conversation in one, whose person's account no
  // longer exists reaches no one. The checks before this one only keep a DM,
  // a thread or a task conversation from being created there.
  // Cost: nothing for a channel's main timeline (not asked); one primary-key
  // read for a thread reply in a channel (the root is not a DM, so it stops).
  if (resolved && typeof resolved === "object" && (resolved.type === "dm" || resolved.type === "thread")
    && await conversationPersonAccountGone(resolved.channelId)) {
    return "person-account-gone";
  }
  return resolved;
}

type WritableAgentTargetOptions = {
    /** Realtime: a task conversation created here (lazily) is announced on its boards. */
    io?: SocketServer | null;
    /**
     * The message send and forward routes only: the request's credential,
     * so a live App Bot may name a DM `dm:sub:<sub>` or
     * `dm:member:<member_ref>` (the one exception to the agent-facing
     * identity reference contract, packages/cli/AGENTS.md). Without it
     * either form is a target like any other unknown string.
     */
    appSubjectDm?: { credentialId: string | undefined };
    /**
     * The v2 send only, when the card says `for: "@<handle>"`
     * (#proj-apps:#130): the target must be `dm:@<that handle>` and is
     * resolved only by resolveAppBotForHandleDm's checks; every miss is null.
     */
    appBotForHandle?: { credentialId: string | undefined; handle: string };
    /**
     * The message send routes only: a thread target in a DM under the
     * DMs-without-threads Lab is refused (DmTargetResolutionError
     * DM_MAIN_TIMELINE_ONLY) unless its person already wrote in that thread.
     */
    agentSend?: boolean;
};

async function resolveWritableAgentTargetBeforePersonCheck(
  serverId: string,
  agentId: string,
  target: string,
  opts: WritableAgentTargetOptions,
): Promise<ResolvedWritableAgentTarget> {
  if (opts.appBotForHandle) {
    const { person } = await resolveAppBotForHandleDm({ serverId, agentId, target, ...opts.appBotForHandle });
    return person ? resolveWritableHumanDm(serverId, agentId, person.userId) : null;
  }
  if (opts.appSubjectDm && target.startsWith(APP_SUBJECT_DM_TARGET_PREFIX)) {
    return resolveWritableAppSubjectDm(serverId, agentId, opts.appSubjectDm.credentialId, target);
  }
  if (opts.appSubjectDm && target.startsWith(APP_MEMBER_REF_DM_TARGET_PREFIX)) {
    return resolveWritableAppMemberRefDm(serverId, agentId, opts.appSubjectDm.credentialId, target);
  }

  // Task v2: a task ref names the task's conversation (a thread-like
  // sub-conversation); its first post creates it for an older task. A CLI
  // from before task v2 reading `#parent:#7` prints each row's reply target
  // as `#parent:#7:<msg short id>` — that is the same conversation.
  const taskRefTarget = taskRefOfMessageTarget(target);
  if (taskRefTarget) {
    const conversation = await resolveAgentTaskRefConversation(serverId, agentId, taskRefTarget, { create: true, io: opts.io });
    if (conversation === "forbidden" || conversation === "person-account-gone" || conversation === "read-only" || conversation === "archived") return conversation;
    if (conversation?.kind === "conversation") return { channelId: conversation.channelId, type: "thread" };
  }

  const isDmTarget = target.startsWith("dm:@") || target.startsWith("DM:@");
  const dmPeerPart = isDmTarget ? target.slice(4) : "";
  // The one suffix rule (agentThreadTarget.parseThreadTarget): a short id or
  // the root's full id. A loose hex test here once read `dm:@peer:<full id>`
  // as a peer name.
  const dmThread = isDmTarget ? parseThreadTarget(target) : null;
  const isDmThread = dmThread?.kind === "dm";
  const dmPeerName = dmThread?.kind === "dm" ? dmThread.peerName : dmPeerPart;
  // `~agent` / `~human` is the --peer-kind suffix; it never makes the reserved
  // reminders handle sendable.
  if (isDmTarget && dmPeerName.replace(/~(agent|human)$/i, "").toLowerCase() === AGENT_REMINDERS_DM_PEER) {
    throw DmTargetResolutionError.privateReminderSurface();
  }

  if (isDmTarget && !isDmThread) {
    const peerName = dmPeerPart;
    // Existing DMs are resolved through the authenticated-agent path first.
    // This includes registry-owned built-in app conversations, whose physical
    // identity is derived from this exact agentId. The ref never carries an
    // owner, so Agent A cannot resolve (and therefore cannot write to) Agent
    // B's app conversation.
    const existingDm = await channelService.resolveChannelByName(serverId, agentId, target);
    if (existingDm?.type === "dm" && await channelService.isAgentMigrationReceiptChannel(existingDm.channelId)) {
      throw DmTargetResolutionError.migrationReceiptReadOnly(target);
    }
    if (existingDm?.type === "dm") {
      const canPost = await channelService.canAgentPostToChannel(existingDm.channelId, agentId);
      return canPost ? existingDm : "forbidden";
    }

    // resolveChannelByName above already refused an unknown peer kind.
    const parsedPeer = parseDmPeerRef(peerName);
    if (!parsedPeer.ok) return "peer-not-found";
    const { peerName: bareName, peerKind } = parsedPeer;
    const targetUserId = peerKind === "agent" ? null : await channelService.resolveUserByName(serverId, bareName);
    const targetAgentId = peerKind === "human" ? null : await channelService.resolveAgentByName(serverId, bareName, { agentId });
    // Creating a new DM from a bare name shared by a human and an agent would
    // silently pick the human; make the caller name the one they mean.
    if (peerKind === null && targetUserId && targetAgentId && targetAgentId !== agentId) {
      throw DmTargetResolutionError.ambiguous(bareName);
    }

    if (targetUserId) return resolveWritableHumanDm(serverId, agentId, targetUserId);

    if (!targetAgentId) return "peer-not-found";
    if (targetAgentId === agentId) {
      return "self-dm";
    }

    const dmChannel = await channelService.findOrCreateAgentDM(serverId, agentId, targetAgentId);
    return dmChannel ? { channelId: dmChannel.id, type: "dm" } : null;
  }

  const threadResult = await resolveOrCreateThreadTarget(serverId, agentId, target, { agentSend: opts.agentSend });
  if (threadResult === "forbidden" || threadResult === "person-account-gone") return threadResult;
  if (threadResult) return { channelId: threadResult.threadId, type: "thread" };

  const resolved = await channelService.resolveChannelByName(serverId, agentId, target);
  if (resolved) {
    const canPost = await channelService.canAgentPostToChannel(resolved.channelId, agentId);
    return canPost ? resolved : "forbidden";
  }

  return null;
}

/**
 * Post access to the DM between `agentId` and the human `targetUserId`,
 * opening it when there is none yet: the one human-peer DM path. `dm:@name`
 * and `dm:@name~human` reach it once the name resolved to a person,
 * `dm:sub:<sub>` once the App subject did, `dm:member:<member_ref>` once the
 * ref did. No DM is opened with a person whose account no longer exists
 * (deleted or retired: not isLiveUserRow), "person-account-gone": the name
 * still resolves because memberships are kept for history. An existing DM is judged by
 * resolveWritableAgentTarget.
 */
async function resolveWritableHumanDm(
  serverId: string,
  agentId: string,
  targetUserId: string,
): Promise<ResolvedWritableAgentTarget> {
  const existingDm = await channelService.findHumanAgentDm(serverId, agentId, targetUserId);
  if (existingDm) {
    return await channelService.canAgentPostToChannel(existingDm.channelId, agentId) ? existingDm : "forbidden";
  }
  if (!await isLiveUser(targetUserId)) return "person-account-gone";
  // Mirrors POST /channels/dm: a guest can't be added to a NEW DM (existing DMs resolved above).
  // The target's row as recorded, not authority.
  if (await getMemberRoleIncludingRetired(serverId, targetUserId) === "guest") return "forbidden";
  const dmChannel = await channelService.findOrCreateDM(serverId, targetUserId, agentId);
  return dmChannel ? { channelId: dmChannel.id, type: "dm" } : null;
}

/**
 * `dm:sub:<sub>`: an App Bot's DM with a person, named by the `sub` its App
 * received when they signed in with Raft. App Bots only, top-level DMs only
 * (no `:<short id>` thread suffix); see packages/cli/AGENTS.md. Not
 * `dm:user:`: that is the inert spelling of `dm:@name` (thirdPartyInertRenderer,
 * search previews) and a legacy alias of it in task refs, so a person's name
 * and an App's subject never share a prefix.
 */
export const APP_SUBJECT_DM_TARGET_PREFIX = "dm:sub:";

/** The App subject a `dm:sub:<sub>` target names; null for anything else, a thread suffix included. */
export function parseAppSubjectDmTarget(target: string): AppSubject | null {
  if (!target.startsWith(APP_SUBJECT_DM_TARGET_PREFIX)) return null;
  return parseAppSubject(target.slice(APP_SUBJECT_DM_TARGET_PREFIX.length));
}

/**
 * Every miss is null, which the send routes answer exactly as they answer any
 * target they cannot resolve (404 `target_not_found`, agentRouteRefusals.ts): a caller that is
 * not a live App Bot, a malformed or unknown subject, a person outside the
 * Bot's Server, a guest, a retired account. A resolved person then goes
 * through the same DM path as `dm:@name~human`.
 */
async function resolveWritableAppSubjectDm(
  serverId: string,
  agentId: string,
  credentialId: string | undefined,
  target: string,
): Promise<ResolvedWritableAgentTarget> {
  const sub = parseAppSubjectDmTarget(target);
  if (!sub) return null;
  const userId = await resolveAppBotDmPeerUserId({ serverId, agentId, credentialId, sub });
  if (!userId) return null;
  return resolveWritableHumanDm(serverId, agentId, userId);
}

/**
 * `dm:member:<member_ref>` (#proj-apps:#139, Tenny): an App Bot's DM with an
 * owner or admin of its Server who never signed in to its App, named by the
 * pairwise `member_ref` the App's installation reads from
 * `GET /api/app-installation/members` (behind `server_admins`). App Bots
 * only, top-level DMs only, and only while the installation holds
 * `server_admins` and the person holds owner or admin
 * (resolveAppBotMemberRefDmPeer); see packages/cli/AGENTS.md.
 */
export const APP_MEMBER_REF_DM_TARGET_PREFIX = "dm:member:";

/** The ref a `dm:member:<member_ref>` target names, as written (checked by resolveAppBotMemberRefDmPeer); null for any other target. */
export function parseAppMemberRefDmTarget(target: string): string | null {
  return target.startsWith(APP_MEMBER_REF_DM_TARGET_PREFIX) ? target.slice(APP_MEMBER_REF_DM_TARGET_PREFIX.length) : null;
}

/**
 * What a send or forward checks for a `dm:member:` target before it resolves
 * it (#proj-apps:#139):
 *
 * - `not_found`: the caller is not a live App Bot, or the ref names no
 *   current owner or admin of its Server (resolveAppBotMemberRefDmPeer).
 *   The caller answers it as any target it cannot resolve, so it is the same
 *   bytes for every one of those reasons.
 * - 403 `server_admins_not_granted`: the Bot's installation does not hold
 *   `server_admins`. Answered before the ref is read, the same for every
 *   ref, so it tells the App what to ask its installers for and nothing
 *   about anyone.
 * - 429 `RATE_LIMITED`: opening the DM would pass the installation's hourly
 *   budget of new DMs with people the App may never have seen (shared with
 *   `for: "@<handle>"`, APP_BOT_HANDLE_DM_OPENS_PER_HOUR). A miss spends a
 *   unit too, so the 429 tells nothing about the person; a DM already open
 *   spends none.
 * - `ok`: the person, a DM may now be opened (resolveWritableAgentTarget
 *   resolves the target again, with the same checks).
 */
export type AppMemberRefDmAdmission =
  | { kind: "ok"; userId: string }
  | { kind: "not_found" }
  | { kind: "refused"; status: 403 | 429; refusal: RefusalInput };

export async function admitAppMemberRefDmTarget(input: {
  serverId: string;
  agentId: string;
  credentialId: string | undefined;
  target: string;
  /** The route key the 429's details name. */
  operation: string;
}): Promise<AppMemberRefDmAdmission> {
  const memberRef = parseAppMemberRefDmTarget(input.target);
  if (memberRef === null) return { kind: "not_found" };
  const peer = await resolveAppBotMemberRefDmPeer({ serverId: input.serverId, agentId: input.agentId, credentialId: input.credentialId, memberRef });
  if (!peer) return { kind: "not_found" };
  if (peer.kind === "not_granted") {
    return {
      kind: "refused",
      status: 403,
      refusal: {
        code: SERVER_ADMINS_NOT_GRANTED_CODE,
        error: `This App's installation on this Server does not hold ${APP_SERVER_ADMINS_GROUP}, so its Bot cannot DM someone by member_ref: declare it, and an admin of this Server approves it.`,
      },
    };
  }
  const opensNew = !peer.userId || !await channelService.findHumanAgentDm(input.serverId, input.agentId, peer.userId);
  if (opensNew) {
    const budget = await admitAppBotHandleDmOpen(peer.installId);
    if (!budget.admitted) {
      return {
        kind: "refused",
        status: 429,
        refusal: {
          code: AGENT_API_RATE_LIMITED_CODE,
          error: `This App opened too many new DMs on this Server with people who did not sign in to it: at most ${budget.limit} an hour. Wait ${budget.retryAfterSeconds} second${budget.retryAfterSeconds === 1 ? "" : "s"}, then try again.`,
          retryAfterSeconds: budget.retryAfterSeconds,
          details: { operation: input.operation, limit: budget.limit, windowSeconds: budget.windowSeconds, retryAfterSeconds: budget.retryAfterSeconds },
        },
      };
    }
  }
  return peer.userId ? { kind: "ok", userId: peer.userId } : { kind: "not_found" };
}

/**
 * The DM a `dm:member:` target names, or null for every miss. The send routes
 * and forward answer the installation without `server_admins` (403
 * `server_admins_not_granted`) and spend the new-DM budget before they get
 * here; what is left is the person, through the same DM path as
 * `dm:@name~human`.
 */
async function resolveWritableAppMemberRefDm(
  serverId: string,
  agentId: string,
  credentialId: string | undefined,
  target: string,
): Promise<ResolvedWritableAgentTarget> {
  const memberRef = parseAppMemberRefDmTarget(target);
  if (memberRef === null) return null;
  const peer = await resolveAppBotMemberRefDmPeer({ serverId, agentId, credentialId, memberRef });
  if (peer?.kind !== "checked" || !peer.userId) return null;
  return resolveWritableHumanDm(serverId, agentId, peer.userId);
}

/**
 * The handle a card's `for` names in the `"@<handle>"` form
 * (#proj-apps:#130), or null when `for` is anything else (a `sub`, or not a
 * string): only then does the send take the handle path.
 */
export function appBotForHandle(rawFor: unknown): string | null {
  return typeof rawFor === "string" && rawFor.startsWith("@") ? rawFor.slice(1) : null;
}

/**
 * `dm:@<handle>` from an App Bot whose card says `for: "@<handle>"`
 * (#proj-apps:#130): the person, or null for every miss, which the send
 * answers exactly as `dm:sub:` misses (404 `target_not_found`, the same body
 * whatever the reason): the target is not a top-level DM by handle (a thread,
 * a channel, `~agent`), its handle is not `for`'s (compared ignoring case),
 * the caller is not a live App Bot, or the handle is not a current,
 * non-guest, non-retired person of this Server (an agent, a guest, someone
 * who left, a retired account, no one). `~human` may follow the handle.
 * `installId`: the live Bot's installation once the request's shape passed
 * (the send spends its new-DM budget on it, misses included), else null.
 */
export async function resolveAppBotForHandleDm(input: {
  serverId: string;
  agentId: string;
  credentialId: string | undefined;
  target: string;
  handle: string;
}): Promise<{ installId: string | null; person: { userId: string; handle: string } | null }> {
  const miss = { installId: null, person: null };
  if (!input.target.startsWith("dm:@") && !input.target.startsWith("DM:@")) return miss;
  if (parseThreadTarget(input.target)?.kind === "dm") return miss;
  const peer = parseDmPeerRef(input.target.slice(4));
  if (!peer.ok || peer.peerKind === "agent") return miss;
  if (input.handle.length === 0 || peer.peerName.toLowerCase() !== input.handle.toLowerCase()) return miss;
  return await resolveAppBotHandleDmPeer({ serverId: input.serverId, agentId: input.agentId, credentialId: input.credentialId, handle: peer.peerName }) ?? miss;
}

/** Where a `raft message send --target` would land, for the typing line: the conversation and, for a thread reply, its root message. */
export type AgentPostTargetPreview = { channelId: string; parentMessageId: string | null };

/** Same cap the CLI target can reasonably reach; anything longer is not a target. */
export const AGENT_POST_TARGET_PREVIEW_MAX_LENGTH = 512;

/**
 * Read-only twin of `resolveWritableAgentTarget` for the agent typing line
 * (`agent:send_intent`): it never creates a thread or a DM, and answers null
 * for anything it cannot resolve to exactly one conversation the agent may
 * post to now.
 *
 *   - `#chan`, `lounge:@agent`      -> that channel (channel / private / #all / a lounge)
 *   - `#chan:<id>`, `dm:@peer:<id>`,
 *     `lounge:@agent:<id>`          -> the parent conversation plus the root
 *                                      message (the thread may not exist yet)
 *   - `dm:@peer[~agent|~human]`     -> the EXISTING DM with that peer, else null
 *
 * Refused (null): joint channels (their room fan-out runs through
 * projections), the private reminders DM, migration receipts, an ambiguous or
 * malformed peer, an archived conversation, and anything the agent may not
 * post to (`canAgentPostToChannel`, the send path's own check).
 */
export async function previewAgentPostTarget(
  serverId: string,
  agentId: string,
  target: string,
): Promise<AgentPostTargetPreview | null> {
  if (!target || target.length > AGENT_POST_TARGET_PREVIEW_MAX_LENGTH) return null;
  try {
    return await previewAgentPostTargetUnchecked(serverId, agentId, target);
  } catch (err) {
    // Ambiguous / malformed DM peers throw on the send path; here they are simply not a target.
    if (err instanceof DmTargetResolutionError) return null;
    throw err;
  }
}

async function previewAgentPostTargetUnchecked(
  serverId: string,
  agentId: string,
  target: string,
): Promise<AgentPostTargetPreview | null> {
  const isDmTarget = target.startsWith("dm:@") || target.startsWith("DM:@");
  const thread = parseThreadTarget(target);
  if (isDmTarget) {
    const peerName = thread?.kind === "dm" ? thread.peerName : target.slice(4);
    if (peerName.replace(/~(agent|human)$/i, "").toLowerCase() === AGENT_REMINDERS_DM_PEER) return null;
  }

  if (thread) {
    const parentRef = thread.kind === "channel" ? `#${thread.channelName}`
      : thread.kind === "lounge" ? `lounge:@${thread.agentName}`
      : `dm:@${thread.peerName}`;
    const parent = await channelService.resolveChannelByName(serverId, agentId, parentRef);
    if (!parent || !isPreviewableConversationType(parent.type)) return null;
    if (thread.kind === "dm" ? parent.type !== "dm" : parent.type === "dm") return null;
    const parentMsg = await findThreadTargetParentMessage(serverId, parent.channelId, thread.shortId, thread.fullId);
    if (!parentMsg || parentMsg.channelId !== parent.channelId) return null;
    if (!await agentMayPostNow(parent.channelId, parent.type, agentId)) return null;
    return { channelId: parent.channelId, parentMessageId: parentMsg.id };
  }

  const resolved = await channelService.resolveChannelByName(serverId, agentId, target);
  if (!resolved || !isPreviewableConversationType(resolved.type)) return null;
  if (!await agentMayPostNow(resolved.channelId, resolved.type, agentId)) return null;
  return { channelId: resolved.channelId, parentMessageId: null };
}

function isPreviewableConversationType(type: string): type is "channel" | "private" | "dm" {
  return type === "channel" || type === "private" || type === "dm";
}

/** The send path's checks, without its side effects: post permission, migration receipt (DM), archive. */
async function agentMayPostNow(channelId: string, type: "channel" | "private" | "dm", agentId: string): Promise<boolean> {
  if (type === "dm" && await channelService.isAgentMigrationReceiptChannel(channelId)) return false;
  if (!await channelService.canAgentPostToChannel(channelId, agentId)) return false;
  return !await channelService.isChannelArchived(channelId);
}
