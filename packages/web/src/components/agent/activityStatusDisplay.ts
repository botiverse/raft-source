import type { AgentActivity, AgentActivityDetailKind } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import { freshnessHoldLabelId } from "../../utils/activity";

// The raw activity log's status rows (AgentActivityLog StatusEntry): the label
// for an activity and its detail kind, and which detail is worth a second line.

const ACTIVITY_LABEL_IDS: Record<string, MessageId> = {
  online: "activity.log.status.idle",
  thinking: "activity.log.status.thinking",
  working: "activity.log.status.working",
  // A live error with no more specific label: the same translated "Error" the
  // member list uses, never the raw status value (#proj-raft-ui:9815555f).
  error: "activity.status.error",
};


// "Stopped" is reserved for manual/reconcile-driven stops. Other offline causes
// (machine disconnect, crash, unknown) show their own labels so a transient
// disconnect doesn't look like a terminal state in the activity log.
function resolveOfflineLabelId(detailKind?: AgentActivityDetailKind): MessageId {
  if (detailKind === "stopped") return "activity.log.status.stopped";
  if (detailKind === "machine_disconnected") return "activity.log.status.disconnected";
  if ((detailKind === "runtime_crashed" || detailKind === "claude_root_privileges")) return "activity.log.status.crashed";
  return "activity.log.status.offline";
}

/** What a status row of the raw log says: a label (or the raw status) and the detail under it, if any. */
export function resolveStatusDisplay(
  activity: AgentActivity,
  detail: string,
  detailKind?: AgentActivityDetailKind,
): { primary: MessageId | { raw: string }; secondary: string } {
  if (activity === "working" && detailKind === "starting") {
    return { primary: "activity.log.status.starting", secondary: "" };
  }

  if (detailKind === "freshness_hold") {
    return { primary: freshnessHoldLabelId(detail) ?? "activity.log.freshnessHold.send", secondary: "" };
  }

  if (activity === "online") {
    const lifecycleLabel: MessageId | null = detailKind === "computer_started"
      ? "activity.log.status.started"
      : detailKind === "computer_restarted"
        ? "activity.log.status.restarted"
        : detailKind === "computer_upgraded"
          ? "activity.log.status.upgraded"
          : null;
    if (lifecycleLabel) return { primary: lifecycleLabel, secondary: "" };
  }

  if (activity === "error" && detailKind === "computer_operation_failed") {
    return { primary: "activity.log.status.computerOperationFailed", secondary: detail };
  }

  if (activity === "offline") {
    const primary = resolveOfflineLabelId(detailKind);
    const primaryFallback = detailKind === "stopped"
      ? "Stopped"
      : detailKind === "machine_disconnected"
        ? "Disconnected"
        : (detailKind === "runtime_crashed" || detailKind === "claude_root_privileges")
          ? "Crashed"
          : "Offline";
    const stoppedReason = detailKind === "stopped" && detail && detail !== primaryFallback ? detail : "";
    // For most offline rows, the label already encodes the cause, so detail would
    // duplicate. Stopped rows now carry a second-level reason that distinguishes
    // user stop from Computer shutdown without adding a new detailKind enum.
    return {
      primary,
      secondary: (detailKind === "runtime_crashed" || detailKind === "claude_root_privileges")
        ? detail
        : stoppedReason,
    };
  }

  return { primary: ACTIVITY_LABEL_IDS[activity] || { raw: activity }, secondary: detail };
}
