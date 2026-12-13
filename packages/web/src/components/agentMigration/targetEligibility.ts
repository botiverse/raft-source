import { useEffect, useState } from "react";
import type { IntlShape } from "react-intl";
import { agentMigrationTargetReasonSchema, agentMigrationTargetUsageSchema, currentTimeMs } from "@botiverse/raft-shared";
import type { AgentMigrationTargetEligibility, AgentMigrationTargetReason, AgentMigrationTargetReasonOwner, AgentMigrationTargetUsage } from "@botiverse/raft-shared";
import api from "../../api/client";
import { offlineDuration } from "./targetComputerInfo";
import type { MessageId } from "../../i18n/messages";

/*
 * #wg-agent-migration:#36 (Miles): the Server's answer, per target computer,
 * to "would a move of this agent there be refused, and why", from the same
 * checks the move itself runs (AgentMigrationTargetsResponse, shared
 * agentMigrationTargets.ts; the endpoint is server #17633). An older Server
 * answers 404: the dialog then judges the targets itself.
 *
 * `reasons` lists every blocking reason first, in the check's order, then the
 * ones that don't block (TARGET_RUNTIME_NOT_READY and TARGET_NEEDS_OWNER_ACTION:
 * the person may Move anyway past them); `ok` is false only when a blocking
 * reason exists. The list follows `blocking` as sent.
 */

/**
 * The answer by machine id, or null when there is none to read (an older
 * Server, or a body this build can't read). A reason this build doesn't know
 * (a newer Server) is left out; its target keeps the Server's `ok`.
 */
export function parseMigrationTargets(data: unknown): Map<string, AgentMigrationTargetEligibility> | null {
  const list = data && typeof data === "object" ? (data as { targets?: unknown }).targets : undefined;
  if (!Array.isArray(list)) return null;
  const byMachine = new Map<string, AgentMigrationTargetEligibility>();
  for (const entry of list as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const { machineId, eligibility } = entry as { machineId?: unknown; eligibility?: { ok?: unknown; reasons?: unknown } };
    if (typeof machineId !== "string" || typeof eligibility?.ok !== "boolean" || !Array.isArray(eligibility.reasons)) continue;
    const reasons = eligibility.reasons.flatMap((reason): AgentMigrationTargetReason[] => {
      const parsed = agentMigrationTargetReasonSchema.safeParse(reason);
      return parsed.success ? [parsed.data] : [];
    });
    byMachine.set(machineId, { ok: eligibility.ok, reasons });
  }
  return byMachine;
}

/**
 * Each target's `usage` from the Server's answer (#wg-agent-migration:#46):
 * the agent's windows of the Computer's account, already picked. Only targets
 * that carry one this build can read; null when the body is no answer.
 */
export function parseMigrationTargetUsage(data: unknown): Map<string, AgentMigrationTargetUsage> | null {
  const list = data && typeof data === "object" ? (data as { targets?: unknown }).targets : undefined;
  if (!Array.isArray(list)) return null;
  const byMachine = new Map<string, AgentMigrationTargetUsage>();
  for (const entry of list as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const { machineId, usage } = entry as { machineId?: unknown; usage?: unknown };
    if (typeof machineId !== "string" || usage === undefined) continue;
    const parsed = agentMigrationTargetUsageSchema.safeParse(usage);
    if (parsed.success) byMachine.set(machineId, parsed.data);
  }
  return byMachine;
}

/** The Server's answer as the dialog holds it: `loaded` once the first read ended; `targets` null for no answer. */
export interface MigrationTargetsState {
  loaded: boolean;
  targets: Map<string, AgentMigrationTargetEligibility> | null;
  /** Each target's usage as the Server picked it; null with no answer, or from a Server that sends none (the dialog then picks it from its own reads). */
  usage: Map<string, AgentMigrationTargetUsage> | null;
}

const NOT_LOADED: MigrationTargetsState = { loaded: false, targets: null, usage: null };

/** No answer to read: the endpoint isn't there (an older Server), as opposed to a read that failed this time. */
function isNoAnswer(error: unknown): boolean {
  return (error as { response?: { status?: number } } | null)?.response?.status === 404;
}

/**
 * GET /agents/:agentId/migration-targets, once per opening and again when a
 * target's status changes (`refreshKey`). A 404 or a body this build can't
 * read is no answer (null): the dialog judges the targets itself. Any other
 * failure keeps the last answer it had.
 */
export function useMigrationTargetEligibility(agentId: string, refreshKey: string): MigrationTargetsState {
  const [state, setState] = useState<MigrationTargetsState & { agentId: string }>({ agentId, ...NOT_LOADED });
  useEffect(() => {
    let cancelled = false;
    api.get<unknown>(`/agents/${agentId}/migration-targets`)
      .then(({ data }) => {
        if (!cancelled) setState({ agentId, loaded: true, targets: parseMigrationTargets(data), usage: parseMigrationTargetUsage(data) });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState((current) => ({
          agentId,
          loaded: true,
          targets: isNoAnswer(error) || current.agentId !== agentId ? null : current.targets,
          usage: isNoAnswer(error) || current.agentId !== agentId ? null : current.usage,
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, refreshKey]);
  return state.agentId === agentId ? state : NOT_LOADED;
}

/**
 * What the list says of a target: `blocked` puts it under Can't move here
 * with `reason` as its line (none for a reason this build doesn't know);
 * `warning` is a reason it can still be chosen past.
 */
export interface TargetVerdict {
  blocked: boolean;
  reason: AgentMigrationTargetReason | null;
  warning: AgentMigrationTargetReason | null;
}

const OFFLINE: TargetVerdict = { blocked: true, reason: { code: "TARGET_COMPUTER_OFFLINE", blocking: true, owner: { kind: "self" } }, warning: null };

/**
 * A target's verdict from the Server's answer. The Server's `ok` decides the
 * group; the row's line is its first reason. A computer this tab has seen go
 * offline since is offline whatever the answer said, and one the answer
 * doesn't list is judged by that alone.
 */
export function targetVerdict(eligibility: AgentMigrationTargetEligibility | undefined, online: boolean): TargetVerdict {
  if (eligibility && !eligibility.ok) return { blocked: true, reason: eligibility.reasons[0] ?? null, warning: null };
  if (!online) return OFFLINE;
  const first = eligibility?.reasons[0] ?? null;
  return { blocked: false, reason: null, warning: first && !first.blocking ? first : null };
}

/** Who can take the step: the viewer ("You can …"), or the person the Server named; null when it named no one. */
function actorOf(owner: AgentMigrationTargetReasonOwner | null | undefined): { self: boolean; who: string } | null {
  if (!owner) return null;
  return owner.kind === "self" ? { self: true, who: "" } : { self: false, who: owner.name };
}

/** "in 6 days", coarse like the offline time: hours under a day, then days. */
function untilText(resetAt: string | undefined, formatMessage: IntlShape["formatMessage"]): string | null {
  const at = resetAt ? new Date(resetAt).getTime() : Number.NaN;
  // Unknown, or already past (an old report): no "back in" at all.
  if (Number.isNaN(at) || at <= currentTimeMs()) return null;
  const hours = Math.max(1, Math.round((at - currentTimeMs()) / 3_600_000));
  return hours < 24
    ? formatMessage({ id: "agent.migration.target.durationHours" }, { count: hours })
    : formatMessage({ id: "agent.migration.target.durationDays" }, { count: Math.round(hours / 24) });
}

/**
 * The reason's line, the step first and then who can take it (Raft DS ›
 * Status: say the step, name who can act): "Offline · last seen 2 hours ago",
 * "Computer update required · Tao can update it", "Claude Code isn't
 * installed · Remy can install it", "Claude Code signed out · Miles can sign
 * in".  */
export function targetReasonText(
  reason: AgentMigrationTargetReason,
  context: {
    /** The agent's runtime, by name ("Claude Code"). */
    runtimeName: string;
    lastHeartbeat: string | null | undefined;
    offlineObservedAtMs?: number | null;
  },
  formatMessage: IntlShape["formatMessage"],
): string | null {
  const runtime = context.runtimeName;
  const actor = actorOf(reason.owner);
  // The step, then "· {who} can …" when the Server named who can take it.
  const step = (text: string, actionId: MessageId) => (actor
    ? formatMessage({ id: "agent.migration.target.reason.withActor" }, { step: text, actor: formatMessage({ id: actionId }, { self: String(actor.self), who: actor.who }) })
    : text);
  switch (reason.code) {
    case "TARGET_COMPUTER_OFFLINE": {
      const duration = offlineDuration(context.offlineObservedAtMs ?? null, context.lastHeartbeat, formatMessage);
      return duration
        ? formatMessage({ id: "agent.migration.target.reason.offlineSince" }, { duration })
        : formatMessage({ id: "agent.migration.target.offline" });
    }
    case "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED":
      return step(formatMessage({ id: "agent.status.computerTooOld" }), "agent.migration.target.reason.canUpdate");
    case "COMPUTER_CAPABILITY_INSUFFICIENT":
      return reason.detail === "computer_too_old"
        ? step(formatMessage({ id: "agent.status.computerTooOld" }), "agent.migration.target.reason.canUpdate")
        : step(formatMessage({ id: "agent.migration.target.reason.runtimeMissing" }, { runtime }), "agent.migration.target.reason.canInstall");
    case "TARGET_RUNTIME_DETECTION_PENDING":
      return formatMessage({ id: "agent.migration.target.reason.runtimeDetecting" }, { runtime });
    case "TARGET_RUNTIME_NOT_READY": {
      if (reason.detail === "usage_limit") {
        // Not a person's step: it comes back by itself.
        const until = untilText(reason.resetAt, formatMessage);
        const usedUp = formatMessage({ id: "agent.migration.target.reason.usageLimit" }, { runtime });
        return until
          ? formatMessage({ id: "agent.migration.target.reason.withActor" }, { step: usedUp, actor: formatMessage({ id: "agent.migration.target.reason.backIn" }, { duration: until }) })
          : usedUp;
      }
      if (reason.detail === "rejected") {
        return step(formatMessage({ id: "agent.migration.target.reason.rejected" }, { runtime }), "agent.migration.target.reason.canSignInAgain");
      }
      return step(formatMessage({ id: "agent.migration.target.reason.signedOut" }, { runtime }), "agent.migration.target.reason.canSignIn");
    }
    case "MIGRATION_TARGET_DISK_FULL":
      return formatMessage({ id: "agent.migration.target.reason.diskFull" });
    case "TARGET_NEEDS_OWNER_ACTION":
      return actor
        ? formatMessage({ id: "agent.migration.target.reason.canFix" }, { self: String(actor.self), who: actor.who })
        : formatMessage({ id: "agent.migration.target.reason.needsAction" });
  }
}

/**
 * Without the Server's answer, the one reason the dialog can tell itself
 * besides offline: the computer lacks the agent's runtime (a move keeps it),
 * or is still detecting its runtimes. No one is named: the dialog doesn't
 * know who could act.
 */
export function localRuntimeReasonText(
  detecting: boolean,
  runtimeName: string,
  formatMessage: IntlShape["formatMessage"],
): string {
  return formatMessage(
    { id: detecting ? "agent.migration.target.reason.runtimeDetecting" : "agent.migration.target.reason.runtimeMissing" },
    { runtime: runtimeName },
  );
}
