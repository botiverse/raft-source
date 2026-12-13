import { joinSystemText, plainSystemText, quoted, raftAgentIdToken, raftChannelNameToken, raftLine, raftMessageIdToken, raftRuntimeNameToken, raftServerSlugToken, raftTaskRefToken, raftTokenMatching, raftTrustedOrigin, raftUrlToken, systemText, systemTextLines, type RaftLine, type RaftToken, type SystemText, ANTHROPIC_VERIFICATION_PORTAL_URL, getRuntimeDisplayName, isGuestRole, type RuntimeErrorRequiredAction } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import { getAppUrl } from "../config/appUrl";
import { getDb } from "../db/index";
import { machines, servers } from "../db/schema";
import { getActorServerRoleInServer } from "../lib/actorPermissions";
import type { AgentInboxPushPausedCause } from "./agentInboxPushService";
import type { AgentOrchestrator } from "./agentOrchestrator";
import type { MigrationCannotRespondReason } from "./agentMigrationLanding";
import { deliveryHeldLongNoticeText, deliveryHoldNoticeMetadata, deliveryHoldRecoveredNoticeText, type DeliveryHoldOwnerNoticeMessage } from "./deliveryHoldOwnerNotice";
import type { MemberDepartureReason } from "./computerKeyRevocation";
import * as agentService from "./agentService";
import * as channelService from "./channelService";
import * as messageService from "./messageService";

/**
 * Tells an agent's owner, once, that the agent stopped on an error only they
 * can fix (a rejected credential, a model the plan does not allow) and that
 * automatic wakes are paused until they act. Before this the agent failed
 * quietly on every wake and the owner learned of it only by opening the agent
 * page (WangHuning, humanverse, 2026-10-13). The notice lands in the DM
 * between the owner and the agent, unread for the owner. It is born-read for
 * the agent and not delivered to it: the agent cannot run until the owner acts,
 * and must not take the notice as a message on its next start.
 *
 * The text is fixed per action and never quotes the runtime's error: the
 * agent can read this DM's history, and the error is shown on the agent page.
 *
 * `runtime_unavailable`: the agent's runtime could not start because the
 * computer does not have it (no CLI there). Same notice, other remedy.
 *
 * `runtime_start_timeout`: the runtime started but never answered, several
 * starts in a row (a model queued or rate-limited by its provider). The pause
 * tries again by itself, so the notice says when, and how to resume now.
 *
 * `start_failure_paused`: such a pause's own try then failed for a reason
 * that does not retry by itself (a login, a model, the configuration). Raft
 * stops trying, and the owner, told earlier that it would, hears that it
 * will not and what to fix. Named by reason, never by the runtime's text.
 *
 * `pause_retry_capped`: a pause from a runtime that kept failing after it
 * started (`runtime_repeated_failure`, reconciler step 12) retries by itself
 * with a doubling cooldown, and the owner is not told when it begins (a
 * provider outage would tell every owner at once). Once the cooldown reaches
 * its cap (8 hours) the failure has lasted most of a day: the owner hears it
 * once, with the last failure named by reason, that Raft keeps trying every
 * 8 hours, and what gets it going sooner. Not again while it stays at the
 * cap; again after the cooldown has started over (wakeCrashLoopBreaker.ts
 * `pauseRetryCapNotified`).
 *
 * `computer_detached`: the computer the agent runs on was detached (its key
 * revoked: web, `raft-computer detach`, or the mailed link), so the agent is
 * offline until its owner moves it to another computer. Sent to the owners
 * other than whoever detached it (computerDetachedNotices.ts); in a shared
 * server members can host agents on someone else's computer. Reason
 * `member_left`: it was revoked because whoever attached it is no longer in
 * the server (left, removed, account deleted); its own copy, sent to the
 * agents' creators who stay or else to every owner, one notice per owner
 * listing the Computer's agents (`agentNames`). The text is made here, so a
 * client of any age shows it as it shows the other copy.
 *
 * `computer_owner_leaving`: the owner of the computer the agent runs on asked
 * for it to be moved: their account deletion is blocked until it is (and
 * takes that computer offline; services/accountDeletion/ownerNotices.ts). A
 * system notice: it names the computer, and the person only as "the
 * computer's owner" (Tenny, #triage:d10ace06).
 *
 * `computer_detach_requested`: someone who may remove the computer the agent
 * runs on (whoever attached it, or a server admin) wants to detach it, and
 * the detach is refused while the agent is on it (routes/servers.ts
 * revoke-computer-key). Same shape: names the computer, not the person.
 *
 * `handed_over`: the agent's creator deleted their account and the cleanup
 * gave it to this server's owner, stopped (services/accountDeletion). Same
 * facts as the handover email, which is easy to miss (Tenny, #triage:d10ace06).
 *
 * `inbox_push_paused`: an External Agent's inbox push registration stopped
 * (agentInboxPushService.ts), so nothing wakes the agent for new messages:
 * its runtime's endpoint kept refusing notices (Raft probes it and resumes by
 * itself), or someone other than the owner revoked the credential the
 * registration is bound to. At most once per agent per 24 hours.
 *
 * `automatic_wake_paused`: the server's early-exit breaker paused automatic
 * wakes after several early exits in a row (wakeCrashLoopBreaker.ts). Facts
 * only: the count, the open tasks assigned to the agent in channels the owner
 * can see (others only counted), and what the owner can do. Once per trip
 * (automaticWakePausedNotice.ts).
 *
 * `readiness_blocked` (#proj-raft-computer:#68): a blocked login fact appeared
 * in the Computer's readiness report (runtimeReadinessService.ts), e.g. its
 * machine login's account must be verified. One notice per fact, listing
 * every agent it holds (`agentNames`): a machine login's to the Computer's
 * owner, an agent's own login's to its owner. Copy by code; the generic
 * sentence for a code this server has no copy for.
 *
 * `delivery_held_long` / `delivery_hold_recovered` (deliveryHoldOwnerNotice.ts):
 * the Computer's daemon has held its agents' deliveries for over an hour,
 * one notice per Computer and cause to the Computer's owner (else whoever
 * connected it), listing the agents; and, in the same DM, a follow-up once
 * none of them is held any more. Their text is the English record; their
 * `actionMetadata` (shared DeliveryHoldNotice) lets a client say it in the
 * reader's language and time zone.
 */
export type AgentActionRequiredNotice =
  | { kind: "runtime_error"; requiredAction: RuntimeErrorRequiredAction }
  | { kind: "readiness_blocked"; code: string; runtime: string; computerName: string; machineLogin: boolean; agentNames: readonly string[] }
  | { kind: "model_unavailable"; runtime: string; model: string; computerName: string; advisory: boolean }
  | { kind: "runtime_unavailable"; runtime: string; machineId: string }
  | { kind: "runtime_start_timeout"; runtime: string; model: string | null; failedStarts: number; retryInMs: number | null }
  | { kind: "start_failure_paused"; runtime: string; reason: string }
  | { kind: "pause_retry_capped"; runtime: string; reason: string; retryEveryMs: number }
  | {
    kind: "computer_detached";
    computerName: string;
    removed?: boolean;
    /** Revoked with its attacher's membership (serverService.ts removeMember). */
    reason?: "member_left";
    /** With `member_left`: the revoke's departure reason; `account_deleted` reads the deletion text. */
    departureReason?: MemberDepartureReason;
    /** With `member_left` to an owner: every agent on the Computer, this notice's own agent among them. */
    agentNames?: readonly string[];
    /** To an owner or admin (computerDetachedNotices.ts `managers`): the display name of the person who left (deleting their account, or removed). */
    departedName?: string;
    /** With `departedName`, a removal: who removed them, having disconnected the Computers they named. */
    removedByName?: string;
  }
  | { kind: "computer_owner_leaving"; computerName: string }
  | { kind: "computer_detach_requested"; computerName: string }
  /**
   * #proj-raft-computer:#135: the agent was moved to `computerName` and could
   * not answer there (agentMigrationLanding.ts): once per move, to the person
   * who started it and to that Computer's owner. A plain system message, so a
   * client of any age shows it.
   */
  | { kind: "migration_cannot_respond"; computerName: string; runtime: string; reason: MigrationCannotRespondReason }
  | DeliveryHoldOwnerNoticeMessage
  | { kind: "handed_over"; deletedName: string; machineCleared: boolean; hosted: boolean }
  | { kind: "inbox_push_paused"; cause: AgentInboxPushPausedCause }
  /** #proj-runtime:#62: the repeated-wake guard stopped the agent's process; `messageRef` names the message (a `#channel msg=` ref), null when it can't. */
  | { kind: "repeated_wake_stopped"; emptyTurns: number; messageRef: string | null; excluded: boolean }
  /**
   * #proj-runtime:#108: the daemon's wake-loop guard paused one message and
   * its trial an hour (or more) later changed nothing (`waitNotice`
   * `wake_loop_parked`). Told once per agent and message, apart from
   * `repeated_wake_stopped` (the process being stopped is its own news).
   */
  | { kind: "wake_loop_parked"; messageRef: string | null }
  /** #proj-runtime:#108: a changed config has waited past its cap for the agent's running turn (`waitNotice` `config_waiting`). */
  | { kind: "config_waiting"; heldMs: number }
  | {
    kind: "automatic_wake_paused";
    earlyExits: number;
    /** Open tasks assigned to the agent in channels the owner can see, at most AUTOMATIC_WAKE_PAUSED_LISTED_TASKS. */
    tasks: ReadonlyArray<{ ref: string; title: string }>;
    /** Further visible open tasks not listed. */
    moreTasks: number;
    /** Open tasks assigned to the agent in channels the owner can't see: counted, never named. */
    hiddenTasks: number;
  };

export async function postAgentActionRequiredNotice(
  io: SocketServer,
  agentOrchestrator: AgentOrchestrator,
  input: {
    agentId: string;
    notice: AgentActionRequiredNotice;
    /** Whom to tell, when the caller resolved the agent's owner itself (a personal assistant's person); else its creator. */
    ownerUserId?: string;
  },
): Promise<boolean> {
  const agent = await agentService.getAgent(input.agentId, false, { dbCallsite: "agent_action_required_notice.get_agent" });
  if (!agent) return false;
  const ownerUserId = input.ownerUserId ?? (agent.creatorType === "user" ? agent.creatorId : null);
  if (!ownerUserId) return false;
  // #proj-notification:#8 (Warden): never open/reopen a DM for someone who has
  // left the server or been demoted to Guest (Guests see only their bound channel).
  const ownerRole = await getActorServerRoleInServer(agent.serverId, "user", ownerUserId);
  if (!ownerRole || isGuestRole(ownerRole)) return false;
  const { notice } = input;
  const [dm, [server], [machine]] = await Promise.all([
    channelService.findOrCreateDM(agent.serverId, ownerUserId, agent.id),
    getDb().select({ slug: servers.slug }).from(servers).where(eq(servers.id, agent.serverId)),
    notice.kind === "runtime_unavailable"
      ? getDb().select({ name: machines.name }).from(machines).where(eq(machines.id, notice.machineId))
      : Promise.resolve([]),
  ]);
  if (!dm) return false;
  const agentUrl = server
    ? new URL(`/s/${encodeURIComponent(server.slug)}/agent/${agent.id}`, getAppUrl()).toString()
    : null;
  // The same page as a token: what a notice's `Agent page:` line takes, so the line can be one of Raft's own.
  const agentPage = server && agentUrl ? agentPageUrlToken({ appUrl: getAppUrl(), serverSlug: server.slug, agentId: agent.id, agentUrl }) : null;
  const actionMetadata = notice.kind === "delivery_held_long" || notice.kind === "delivery_hold_recovered" ? deliveryHoldNoticeMetadata(notice) : null;
  await messageService.broadcastSystemMessage(
    io,
    agentOrchestrator,
    dm.id,
    notice.kind === "runtime_error"
      ? agentActionRequiredNoticeText({ agentName: agent.name, requiredAction: notice.requiredAction, agentPage })
      : notice.kind === "runtime_start_timeout"
        ? agentStartTimeoutPausedNoticeText({ agentName: agent.name, ...notice, agentPage })
        : notice.kind === "start_failure_paused"
          ? agentStartFailurePausedNoticeText({ agentName: agent.name, runtime: notice.runtime, reason: notice.reason, agentPage })
        : notice.kind === "pause_retry_capped"
          ? agentPauseRetryCappedNoticeText({ agentName: agent.name, ...notice, agentPage })
        : notice.kind === "computer_detached"
          ? (notice.reason === "member_left"
            ? (notice.departedName
              ? agentComputerAttacherDeletedNoticeText({ agentNames: notice.agentNames?.length ? notice.agentNames : [agent.name], computerName: notice.computerName, departedName: notice.departedName, removedByName: notice.removedByName, agentPage })
              : agentComputerMemberLeftNoticeText({ agentNames: notice.agentNames?.length ? notice.agentNames : [agent.name], computerName: notice.computerName, accountDeleted: notice.departureReason === "account_deleted", agentPage }))
            : agentComputerDetachedNoticeText({ agentName: agent.name, computerName: notice.computerName, removed: notice.removed === true, agentPage }))
        : notice.kind === "computer_owner_leaving"
          ? agentComputerOwnerLeavingNoticeText({ agentName: agent.name, computerName: notice.computerName, agentPage })
        : notice.kind === "computer_detach_requested"
          ? agentComputerDetachRequestedNoticeText({ agentName: agent.name, computerName: notice.computerName, agentPage })
        : notice.kind === "migration_cannot_respond"
          ? agentMigrationCannotRespondNoticeText({ agentName: agent.name, ...notice, agentPage })
        : notice.kind === "handed_over"
          ? agentHandedOverNoticeText({ agentName: agent.name, ...notice, agentPage })
        : notice.kind === "inbox_push_paused"
          ? agentInboxPushPausedNoticeText({ agentName: agent.name, cause: notice.cause, agentPage })
        : notice.kind === "automatic_wake_paused"
          ? agentAutomaticWakePausedNoticeText({ agentName: agent.name, ...notice, agentPage })
        : notice.kind === "repeated_wake_stopped"
          ? agentRepeatedWakeStoppedNoticeText({ agentName: agent.name, ...notice, agentPage })
        : notice.kind === "wake_loop_parked"
          ? agentWakeLoopParkedNoticeText({ agentName: agent.name, messageRef: notice.messageRef, agentPage })
        : notice.kind === "config_waiting"
          ? agentConfigWaitingNoticeText({ agentName: agent.name, heldMs: notice.heldMs, agentPage })
        : notice.kind === "delivery_held_long"
          ? deliveryHeldLongNoticeText(notice)
        : notice.kind === "delivery_hold_recovered"
          ? deliveryHoldRecoveredNoticeText(notice)
        : notice.kind === "readiness_blocked"
          ? agentReadinessBlockedNoticeText({ ...notice, agentPage: notice.agentNames.length <= 1 ? agentPage : null })
        : notice.kind === "model_unavailable"
          ? agentModelUnavailableNoticeText({ agentName: agent.name, ...notice, agentPage })
        : agentRuntimeUnavailableNoticeText({ agentName: agent.name, runtime: notice.runtime, computerName: machine?.name ?? null, agentPage }),
    {
      inboxFactPolicy: {
        mode: "record",
        producer: "agent.runtime_action_required",
        reason: notice.kind === "handed_over"
          ? "the agent was handed to its server's owner when its creator deleted their account; it is stopped"
          : notice.kind === "computer_detached"
          ? "the agent's computer was detached; it is offline until its owner moves it"
          : notice.kind === "computer_owner_leaving"
          ? "the computer's owner asked for the agent to be moved off their computer; their account deletion is blocked until it is"
          : notice.kind === "computer_detach_requested"
          ? "someone wants to detach the computer the agent runs on and asked for the agent to be moved first"
          : notice.kind === "migration_cannot_respond"
          ? "the agent was moved to another computer and can't reply there until its runtime can run"
          : notice.kind === "inbox_push_paused"
            ? "the agent's inbox push stopped; its runtime is not woken for new messages until push resumes"
          : notice.kind === "automatic_wake_paused"
            ? "the agent exited early several times in a row; automatic wakes are paused"
          : notice.kind === "repeated_wake_stopped"
            ? "the agent kept being woken by one message without doing anything; Raft stopped its process and no longer offers it that message"
          : notice.kind === "wake_loop_parked"
            ? "the agent kept being woken by one message without doing anything; Raft pauses offering it that message and retries later"
          : notice.kind === "config_waiting"
            ? "the agent's changed settings wait for its long-running turn to end"
          : notice.kind === "pause_retry_capped"
            ? "the agent's runtime keeps failing; automatic wakes are paused and Raft keeps trying again by itself"
          : notice.kind === "readiness_blocked"
            ? "the agent can't reply until someone fixes what its computer reported; messages are kept"
          : notice.kind === "model_unavailable"
            ? "the agent's configured model is no longer offered on its computer"
          : notice.kind === "delivery_held_long"
            ? "the agent's computer has held its messages for over an hour (a sign-in or provider limit); messages are kept"
          : notice.kind === "delivery_hold_recovered"
            ? "the hold on the agent's messages has ended; it can reply again"
          : "the agent stopped on an error only its owner can fix; automatic wakes are paused",
        causalActor: { type: "agent", id: agent.id },
      },
      // Not for the agent: it cannot run until the owner acts.
      targetAgentIds: [],
      ...(actionMetadata ? { actionMetadata } : {}),
    },
  );
  return true;
}

/*
 * The later lines of the notices below. A notice is its sentence and its
 * later lines joined by a line break (joinSystemText). A later line is one of
 * Raft's own (`raftLine`, shared systemText.ts): its words, numbers and
 * validated tokens, so an agent reading the DM's history in the frames
 * writing sees it behind the lead of Raft's lines. A later line still given
 * as a plain string holds a value that no token and no quoted key covers yet
 * (a person's name, a fixed outside URL): the stored string is the same, and
 * a notice with such a line stores no line marks at all, so it prints as it
 * did before.
 *
 * A later line that names the runtime is built by runtimeNameLine: one of
 * Raft's own for a runtime of the catalog, and for any other id the plain
 * string the notices always printed, which keeps that notice unmarked.
 */

/**
 * A later line (or a piece of one) that names the runtime, from the one
 * template `line` holds. For an id of the runtime catalog the name is a token
 * (raftRuntimeNameToken: the catalog's display name) and the line is Raft's
 * own. For any other id there is no token: the line is the plain string of
 * the same template with what getRuntimeDisplayName gives (the id itself),
 * and the notice stores no line marks. The text is the same string in both
 * cases, byte for byte what the notices printed before.
 *
 * These templates are `systemText`, not `raftLine`, because the one template
 * must also take the plain name. So here (and in the `systemText` wrapper of
 * a start failure's remedy) the type no longer forbids a plain string: one
 * would compile. A plain string in such a line never marks it. It does the
 * opposite: the builder records it as plain text, and the whole notice then
 * stores no line marks and prints as it did before. What holds the rule here
 * is that run-time check, and agentActionRequiredNoticeLines.test.ts, which
 * requires every notice outside its UNMARKED list to be marked and pins how
 * many are (47): a plain string added to one of these lines fails it.
 */
function runtimeNameLine(runtime: string, line: (name: RaftToken | string) => SystemText): SystemText | string {
  const name = getRuntimeDisplayName(runtime);
  const token = raftRuntimeNameToken(runtime);
  return token ? line(raftTokenMatching(token, name)) : line(name).content;
}

/** A notice's last line: the agent's page (agentPageUrlToken), when there is one. */
function agentPageLine(page: RaftToken | null): RaftLine[] {
  return page ? [raftLine`Agent page: ${page}`] : [];
}

/** `migration_cannot_respond`: where the agent went, why it can't answer there, and who fixes it. */
export function agentMigrationCannotRespondNoticeText(input: {
  agentName: string;
  computerName: string;
  runtime: string;
  reason: MigrationCannotRespondReason;
  /** The agent's page, from agentPageUrlToken: a token, never a URL string (so in every notice below). */
  agentPage: RaftToken | null;
}): SystemText {
  const runtimeName = getRuntimeDisplayName(input.runtime);
  const where = `the computer "${input.computerName}"`;
  const why = input.reason === "needs_login"
    ? `${runtimeName} is not signed in there`
    : input.reason === "credential_invalid"
      ? `the ${runtimeName} sign-in there was rejected`
      : input.reason === "usage_limit"
        ? `the ${runtimeName} account there has reached its usage limit`
        : input.reason === "not_ready"
          ? `${runtimeName} can't run there right now`
          : `its first turn there failed`;
  // The sign-in fix names the runtime (runtimeNameLine): Raft's own line for a runtime of the catalog, a plain string for any other id.
  const fix = input.reason === "needs_login" || input.reason === "credential_invalid"
    ? runtimeNameLine(input.runtime, (name) => systemText`Sign in to ${name} on that computer (its Computer page), or move the agent to another computer.`)
    : input.reason === "usage_limit"
      ? raftLine`It answers again once the limit resets, or move the agent to another computer.`
      : input.reason === "not_ready"
        ? raftLine`Ask the computer's owner to check it, or move the agent to another computer.`
        : raftLine`The agent page shows the error.`;
  return joinSystemText([`@${input.agentName} moved to ${where} but can't reply there: ${why}. Messages are kept.`, fix, ...agentPageLine(input.agentPage)], "\n");
}

export function agentActionRequiredNoticeText(input: {
  agentName: string;
  requiredAction: RuntimeErrorRequiredAction;
  agentPage: RaftToken | null;
}): SystemText {
  const what = input.requiredAction === "user_model_access"
    ? "its model is not available on the current plan"
    : "its model credential was rejected";
  return joinSystemText([
    `@${input.agentName} stopped because ${what}. The agent page shows the error.`,
    raftLine`Messages and reminders wait until you fix it: change the agent's model, provider, API key or environment variables, or start it manually once the credential works again.`,
    ...agentPageLine(input.agentPage),
  ], "\n");
}

/**
 * `readiness_blocked`: what is stuck, which agents it holds, who fixes it and
 * how; messages are kept. The verification link is the fixed portal, never
 * one from the provider's text.
 */
export function agentReadinessBlockedNoticeText(input: {
  code: string;
  runtime: string;
  computerName: string;
  machineLogin: boolean;
  agentNames: readonly string[];
  agentPage: RaftToken | null;
}): SystemText {
  const names = input.agentNames.map((name) => `@${name}`);
  const list = names.length <= 1 ? (names[0] ?? "The agent") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  const runtimeName = getRuntimeDisplayName(input.runtime);
  const whose = input.machineLogin
    ? `the ${runtimeName} account signed in on the computer "${input.computerName}"`
    : `the ${runtimeName} account this agent signs in with`;
  if (input.code === "verification_required") {
    return joinSystemText([
      `${list} can't reply right now: ${whose} can't receive replies until it is verified.`,
      // The portal's URL is a constant of another site's, no token of Raft's: a plain string, so this notice stores no marks.
      `The account holder must finish the step in the Anthropic Verification Portal (${ANTHROPIC_VERIFICATION_PORTAL_URL}), then choose Retry on the agent. Messages are kept and will be delivered.`,
      ...agentPageLine(input.agentPage),
    ], "\n");
  }
  return joinSystemText([`${list} can't reply right now: something on the computer "${input.computerName}" needs attention. Messages are kept and will be delivered once it is fixed.`, ...agentPageLine(input.agentPage)], "\n");
}

/**
 * #proj-notification:#8: one-time notice to the agent's owner when its
 * configured model leaves the Computer's closed runtime model catalog.
 */
export function agentModelUnavailableNoticeText(input: {
  agentName: string;
  runtime: string;
  model: string;
  computerName: string;
  advisory: boolean;
  agentPage: RaftToken | null;
}): SystemText {
  const runtimeName = getRuntimeDisplayName(input.runtime);
  const where = input.computerName ? `the computer "${input.computerName}"` : "its computer";
  // The model's name stands in the sentence only; the later lines are Raft's words and the page.
  const change = input.agentPage ? [raftLine`Change model: ${input.agentPage}`] : [];
  return input.advisory
    ? joinSystemText([
      `@${input.agentName}'s model (${input.model}) is no longer offered by ${runtimeName} on ${where}.`,
      raftLine`It is still working for now, but its next session won't start until you pick another model.`,
      ...change,
    ], "\n")
    : joinSystemText([
      `@${input.agentName} can't start: ${runtimeName} on ${where} no longer offers ${input.model}.`,
      raftLine`Pick another model to resume. Messages are kept.`,
      ...change,
    ], "\n");
}

/** `runtime_unavailable`: its second line names the runtime (runtimeNameLine); the computer's name stands in the sentence only. */
export function agentRuntimeUnavailableNoticeText(input: {
  agentName: string;
  runtime: string;
  computerName: string | null;
  agentPage: RaftToken | null;
}): SystemText {
  const runtimeName = getRuntimeDisplayName(input.runtime);
  const where = input.computerName ? `the computer "${input.computerName}"` : "its computer";
  return joinSystemText([
    `@${input.agentName} could not start: ${runtimeName} is not available on ${where}.`,
    // Neutral like the agent page (task #735): the lookup may not have proven
    // the CLI is absent (permission denied, or an old daemon with no reason).
    runtimeNameLine(input.runtime, (name) => systemText`Messages and reminders wait until you fix it: make ${name} available on that computer, move the agent to a computer that has it, or switch the agent's runtime.`),
    ...agentPageLine(input.agentPage),
  ], "\n");
}

export function agentComputerDetachedNoticeText(input: {
  agentName: string;
  computerName: string;
  /** The computer was deleted (its owner's account was deleted), not only detached. */
  removed?: boolean;
  agentPage: RaftToken | null;
}): SystemText {
  return joinSystemText([
    `@${input.agentName} is offline: the computer "${input.computerName}" it runs on was ${input.removed ? "deleted" : "detached from this server"}.`,
    raftLine`Messages and reminders wait until you move the agent to another computer.`,
    ...agentPageLine(input.agentPage),
  ], "\n");
}

/**
 * `computer_detached` with `member_left` (copy: Warden, 2026-11-09). One agent
 * reads as written; several on the one Computer are named together. The agent
 * page link only for one.
 */
export function agentComputerMemberLeftNoticeText(input: {
  agentNames: readonly string[];
  computerName: string;
  /** The person who set it up is deleting their account (Warden, Tenny, 2026-11-09): cancelling does not reconnect it. */
  accountDeleted: boolean;
  agentPage: RaftToken | null;
}): SystemText {
  const names = input.agentNames.map((name) => `@${name}`);
  const why = input.accountDeleted
    ? "the person who set it up is deleting their account. It stays disconnected even if they cancel."
    : "the person who set it up is no longer in this server.";
  if (names.length <= 1) {
    return joinSystemText([
      `${names[0] ?? "The agent"} is offline: the computer "${input.computerName}" it runs on was disconnected because ${why} `
        + "Move the agent to another computer to get it running again; it keeps its settings.",
      ...agentPageLine(input.agentPage),
    ], "\n");
  }
  // Two: "@a and @b"; three or more: "@a, @b and @c" (Warden).
  const list = `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return plainSystemText(`${list} are offline: the computer "${input.computerName}" they run on was disconnected because ${why} `
    + "Move the agents to another computer to get them running again; they keep their settings.");
}

/**
 * `computer_detached` with `member_left` to an owner or admin, for an account
 * deletion or a removal that disconnected the Computers the remover named
 * (Tenny, Warden, 2026-11-23): names the person, who removed them, the
 * Computer and how many agents. The agent page link only for one.
 */
export function agentComputerAttacherDeletedNoticeText(input: {
  agentNames: readonly string[];
  computerName: string;
  departedName: string;
  removedByName?: string;
  agentPage: RaftToken | null;
}): SystemText {
  const names = input.agentNames.map((name) => `@${name}`);
  const why = input.removedByName
    ? `${input.removedByName} removed ${input.departedName} from this server, and the computer "${input.computerName}" they attached was disconnected with them. It can't be reconnected: setting it up again adds a new computer.`
    : `${input.departedName} is deleting their account, so the computer "${input.computerName}" they attached was disconnected. It stays disconnected even if they cancel.`;
  if (names.length <= 1) {
    return joinSystemText([`${names[0] ?? "The agent"} is offline: ${why} Move the agent to another computer to get it running again; it keeps its settings.`, ...agentPageLine(input.agentPage)], "\n");
  }
  const list = `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return plainSystemText(`${names.length} agents are offline (${list}): ${why} Move the agents to another computer to get them running again; they keep their settings.`);
}

export function agentComputerOwnerLeavingNoticeText(input: {
  agentName: string;
  computerName: string;
  agentPage: RaftToken | null;
}): SystemText {
  return joinSystemText([
    `Please move @${input.agentName} to another computer. The computer's owner can't delete their account while the agent runs on the computer "${input.computerName}".`,
    raftLine`When they do, that computer goes offline: the agent stops and can no longer be moved with its files.`,
    ...agentPageLine(input.agentPage),
  ], "\n");
}

export function agentComputerDetachRequestedNoticeText(input: {
  agentName: string;
  computerName: string;
  agentPage: RaftToken | null;
}): SystemText {
  return joinSystemText([
    `Please move @${input.agentName} to another computer. The computer "${input.computerName}" it runs on is about to be detached from this server.`,
    raftLine`When it is, the agent stops and can no longer be moved with its files.`,
    ...agentPageLine(input.agentPage),
  ], "\n");
}

export function agentHandedOverNoticeText(input: {
  agentName: string;
  deletedName: string;
  machineCleared: boolean;
  hosted: boolean;
  agentPage: RaftToken | null;
}): SystemText {
  return joinSystemText([
    `@${input.agentName} is yours now: ${input.deletedName} deleted their account, and you own this server. It is stopped and won't run until you start it.`,
    // This line names the person who left, and no quoted key is a person's name: a plain string, so a notice with it stores no marks.
    ...(input.machineCleared ? [`It ran on ${input.deletedName}'s own computer: choose one of your computers when you start it. Files it kept on that computer did not come along.`] : []),
    ...(input.hosted ? [raftLine`It is hosted by Raft: start it, or delete it from its page if you don't need it.`] : []),
    ...agentPageLine(input.agentPage),
  ], "\n");
}

export function agentInboxPushPausedNoticeText(input: {
  agentName: string;
  cause: AgentInboxPushPausedCause;
  agentPage: RaftToken | null;
}): SystemText {
  const stillInInbox = "New messages still reach its inbox, but it may not reply until it checks in on its own.";
  return joinSystemText([
    input.cause === "credential_revoked"
      ? `@${input.agentName} isn't being woken up for new messages right now: the credential its runtime registered push delivery with was revoked, so Raft paused push delivery. ${stillInInbox} `
        + "Push delivery resumes when its runtime registers its push endpoint again with an active credential."
      : `@${input.agentName} isn't being woken up for new messages right now: its runtime's push endpoint kept failing, so Raft paused push delivery. ${stillInInbox} `
        + "Raft keeps checking the endpoint and resumes push delivery by itself once it answers again. If it stays paused, check the runtime's push endpoint; registering it again resumes delivery at once.",
    ...agentPageLine(input.agentPage),
  ], "\n");
}

/**
 * An agent's page URL as a token for a line of Raft's own (shared
 * systemText.ts): the app's origin from this Server's configuration, the
 * path's words written here, the server's slug and the agent's id as
 * validated tokens. The string is always `agentUrl` (what the notices have
 * always printed); the token is valid, and the line Raft's, only when the URL
 * built here is that string.
 */
export function agentPageUrlToken(input: { appUrl: string; serverSlug: string; agentId: string; agentUrl: string }): RaftToken {
  const built = raftUrlToken(raftTrustedOrigin(input.appUrl))`/s/${raftServerSlugToken(input.serverSlug)}/agent/${raftAgentIdToken(input.agentId)}`;
  return raftTokenMatching(built, input.agentUrl);
}

export function agentAutomaticWakePausedNoticeText(input: {
  agentName: string;
  earlyExits: number;
  tasks: ReadonlyArray<{ ref: string; title: string }>;
  moreTasks: number;
  hiddenTasks: number;
  /** The agent's page, from agentPageUrlToken: a token, never a URL string. */
  agentPage: RaftToken | null;
}): SystemText {
  const hasTasks = input.tasks.length + input.moreTasks + input.hiddenTasks > 0;
  // Each task's title is its author's text: a quoted value of the notice (shared systemText.ts).
  // Every line after the first is Raft's own (raftLine): its words, numbers, a task's ref and the page's URL as tokens, a title as a quoted value.
  return systemTextLines(
    `@${input.agentName} is no longer woken automatically: it exited early ${input.earlyExits} times in a row.`,
    [
      ...(input.tasks.length > 0
        ? [
          raftLine`Open tasks assigned to it:`,
          ...input.tasks.map((task) => raftLine`- ${raftTaskRefToken(task.ref)} ${quoted("title", task.title)}`),
          ...(input.moreTasks > 0 ? [raftLine`and ${input.moreTasks} more`] : []),
        ]
        : []),
      ...(input.hiddenTasks > 0
        ? [raftLine`${input.tasks.length > 0 ? raftLine`Also ` : raftLine``}${input.hiddenTasks} ${input.hiddenTasks === 1 ? raftLine`open task` : raftLine`open tasks`} assigned to it in channels you can't see.`]
        : []),
      hasTasks
        ? raftLine`Restarting it from its page resumes automatic wakes. Its tasks can be reassigned.`
        : raftLine`Restarting it from its page resumes automatic wakes.`,
      ...(input.agentPage ? [raftLine`Agent page: ${input.agentPage}`] : []),
    ],
  );
}

/**
 * `repeated_wake_stopped` (#proj-runtime:#62, agentRepeatedWakeGuard.ts):
 * what happened, which message, that nothing is lost, what still wakes it
 * and how to hand it the message again.
 */
export function agentRepeatedWakeStoppedNoticeText(input: {
  agentName: string;
  emptyTurns: number;
  messageRef: string | null;
  /** Raft no longer offers the message on its own (a delivery or a wake); false for an unread backlog, which keeps flowing. */
  excluded: boolean;
  agentPage: RaftToken | null;
}): SystemText {
  return joinSystemText([
    `Raft stopped @${input.agentName}: it was woken ${input.emptyTurns} times in a row by the same message and did nothing with it.`,
    thatMessageStaysUnread(input.messageRef, input.excluded
      ? raftLine`, and Raft no longer offers it to the agent until you start the agent from its page. New messages still wake it as usual.`
      : raftLine`. New messages still wake it as usual; if it keeps getting stuck, start it again from its page.`),
    ...agentPageLine(input.agentPage),
  ], "\n");
}

/**
 * The line that begins "That message (#general msg=abcd1234) stays unread"
 * and goes on with `rest`. `messageRef` is the string the orchestrator made.
 * Only the one shape it makes, `#<channel> msg=<8 hex>`, is rebuilt here from
 * a channel-name token and a message-id token (the same string, byte for
 * byte), so the line can be one of Raft's own; a name that is no token keeps
 * the notice unmarked. A ref of any other shape (a DM's, a thread's, a bare
 * target, anything else) is not taken apart: the line is the plain string it
 * always was, and the notice stores no line marks.
 */
function thatMessageStaysUnread(messageRef: string | null, rest: RaftLine): RaftLine | string {
  if (!messageRef) return raftLine`That message stays unread${rest}`;
  const ref = /^#(.+) msg=([0-9a-f]{8})$/su.exec(messageRef);
  return ref
    ? raftLine`That message (#${raftChannelNameToken(ref[1]!)} msg=${raftMessageIdToken(ref[2]!)}) stays unread${rest}`
    : `That message (${messageRef}) stays unread${rest.content}`;
}

/**
 * `wake_loop_parked` (#proj-runtime:#108, the daemon's agentWakeLoopGuard.ts):
 * which message, that nothing is lost, that the pause ends by itself, what
 * ends it now. No count: the trial makes it one more than the guard's limit.
 */
export function agentWakeLoopParkedNoticeText(input: { agentName: string; messageRef: string | null; agentPage: RaftToken | null }): SystemText {
  return joinSystemText([
    `Raft paused waking @${input.agentName} for one message: it was woken by it again and again and did nothing with it, and a retry later changed nothing.`,
    thatMessageStaysUnread(input.messageRef, raftLine`. Raft offers it again by itself later, waiting longer each time (at most a day); the agent reading it, or stopping and starting the agent from its page, ends the pause at once. New messages still wake it as usual.`),
    ...agentPageLine(input.agentPage),
  ], "\n");
}

/** `config_waiting` (#proj-runtime:#108, the daemon's agentIdleHold.ts): the change waits for a turn, and how to apply it now. */
export function agentConfigWaitingNoticeText(input: { agentName: string; heldMs: number; agentPage: RaftToken | null }): SystemText {
  return joinSystemText([
    `@${input.agentName}'s changed settings are not in use yet: they have waited ${formatRetryDelay(input.heldMs)} for its current turn to end, and Raft applies them when it does.`,
    raftLine`To apply them now, stop and start the agent from its page (the running turn is ended).`,
    ...agentPageLine(input.agentPage),
  ], "\n");
}

/** A delay in words ("1 minute", "90 minutes", "3 hours"), for a later line of Raft's own: a number and Raft's words. */
function retryDelayLine(ms: number): RaftLine {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 120) return minutes === 1 ? raftLine`${minutes} minute` : raftLine`${minutes} minutes`;
  return raftLine`${Math.round(minutes / 60)} hours`;
}

/** The same words as a string, for a notice's sentence. */
function formatRetryDelay(ms: number): string {
  return retryDelayLine(ms).content;
}

export function agentStartTimeoutPausedNoticeText(input: {
  agentName: string;
  runtime: string;
  model: string | null;
  failedStarts: number;
  retryInMs: number | null;
  agentPage: RaftToken | null;
}): SystemText {
  const runtimeName = getRuntimeDisplayName(input.runtime);
  const cause = input.model
    ? `its model (${input.model}) may be slow, queued or rate-limited by its provider`
    : "its model provider may be slow, queued or rate-limited";
  return joinSystemText([
    `@${input.agentName} could not start: ${runtimeName} did not respond ${input.failedStarts} times in a row; ${cause}.`,
    input.retryInMs !== null
      ? raftLine`Automatic wakes are paused. Raft tries again by itself in about ${retryDelayLine(input.retryInMs)}, then less often while it keeps failing; messages and reminders wait until then.`
      : raftLine`Automatic wakes are paused; messages and reminders wait.`,
    raftLine`To resume now, restart the agent, or switch it to another model.`,
    ...agentPageLine(input.agentPage),
  ], "\n");
}

/**
 * What happened and what gets the agent going again, by reason (enum and
 * display names only). The remedy stands on a later line of the notice: a
 * piece of a line of Raft's own; where it names the runtime, what
 * runtimeNameLine gives (a plain string for a runtime this build does not know).
 */
function startFailureCopy(reason: string, runtime: string): { cause: string; remedy: SystemText | string } {
  const runtimeName = getRuntimeDisplayName(runtime);
  const fixThenRestart = raftLine`Messages and reminders wait until you fix it and restart the agent, or change its model or runtime.`;
  switch (reason) {
    case "runtime_login_required":
      return { cause: `${runtimeName} needs you to log in on its computer`, remedy: fixThenRestart };
    case "model_not_configured":
    case "model_not_found":
      return { cause: `its model is not available for ${runtimeName} on its computer`, remedy: fixThenRestart };
    case "runtime_config_invalid":
      return { cause: `${runtimeName}'s configuration on its computer is invalid`, remedy: fixThenRestart };
    case "provider_api_key_invalid":
      return { cause: "its provider API key is malformed", remedy: fixThenRestart };
    case "env_var_not_allowed":
      return {
        cause: "its settings set an environment variable its computer no longer accepts from the server (such as PATH or NODE_OPTIONS)",
        remedy: raftLine`Messages and reminders wait until you remove that variable from the agent's environment variables and restart the agent.`,
      };
    case "runtime_version_too_old":
      return {
        cause: `the ${runtimeName} version on its computer is known not to work with Raft`,
        remedy: runtimeNameLine(runtime, (name) => systemText`Messages and reminders wait until you update ${name} on that computer and restart the agent.`),
      };
    case "session_needs_reset":
      // Restarting resumes the same session (the web says the same).
      return {
        cause: "its saved runtime session cannot be resumed",
        remedy: raftLine`Messages and reminders wait until you choose Reset Session & Restart on the agent page (members see Reset Model); a plain restart resumes the same session.`,
      };
    case "session_runtime_mismatch":
      return {
        cause: `its saved runtime session was made by another ${runtimeName} version line`,
        remedy: runtimeNameLine(runtime, (name) => systemText`Messages and reminders wait until you choose Reset Session & Restart on the agent page (members see Reset Model), or install the ${name} version line the session was made with on that computer and restart the agent; a plain restart resumes the same session.`),
      };
    default:
      return { cause: `${runtimeName} failed to start`, remedy: fixThenRestart };
  }
}

export function agentStartFailurePausedNoticeText(input: {
  agentName: string;
  runtime: string;
  reason: string;
  agentPage: RaftToken | null;
}): SystemText {
  const copy = startFailureCopy(input.reason, input.runtime);
  return joinSystemText([
    `@${input.agentName} still could not start: ${copy.cause}. The agent page shows the error.`,
    typeof copy.remedy === "string" ? `Raft no longer tries again by itself. ${copy.remedy}` : systemText`Raft no longer tries again by itself. ${copy.remedy}`,
    ...agentPageLine(input.agentPage),
  ], "\n");
}

/** The last failure of a self-retrying pause's try, by reason (enum and display names only). */
function pauseRetryLastErrorCopy(reason: string, runtime: string): string {
  const runtimeName = getRuntimeDisplayName(runtime);
  switch (reason) {
    case "runtime_repeated_failure":
      return `${runtimeName} kept failing after it started (the same error again and again, or crashes in a row)`;
    case "runtime_start_timeout":
      return `${runtimeName} did not respond`;
    default:
      return startFailureCopy(reason, runtime).cause;
  }
}

export function agentPauseRetryCappedNoticeText(input: {
  agentName: string;
  runtime: string;
  /** The reason of the last failure. */
  reason: string;
  retryEveryMs: number;
  agentPage: RaftToken | null;
}): SystemText {
  return joinSystemText([
    `@${input.agentName} still can't run: its automatic tries keep failing. Last error: ${pauseRetryLastErrorCopy(input.reason, input.runtime)}. The agent page shows the error.`,
    raftLine`Raft keeps trying again automatically every ${retryDelayLine(input.retryEveryMs)}; messages and reminders wait until a try works.`,
    raftLine`To get it going sooner, change its model or settings, or restart it.`,
    ...agentPageLine(input.agentPage),
  ], "\n");
}
