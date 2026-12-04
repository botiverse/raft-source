import type { PendingMentionAction } from "../../store/messageStore";
import AvatarSlot from "../ui/AvatarSlot";
import { AgentAvatar } from "../agent/PixelAvatar";

/** The initial of the name the row shows (its `label`, pendingMentionTargetLabel). */
function pendingMentionTargetInitial(label: string): string {
  return (label.replace(/^@/, "").trim()[0] || "?").toUpperCase();
}

export function PendingMentionTargetAvatar({ action, label }: { action: PendingMentionAction; label: string }) {
  if ((action.targetType === "agent" || action.targetType === "user") && action.targetAvatarUrl) {
    return (
      <span data-testid="pending-mention-target-avatar">
        <AvatarSlot
          context="compact-list"
          type={action.targetType === "agent" ? "agent" : "human"}
          agentAvatarUrl={action.targetAvatarUrl}
          humanAvatarUrl={action.targetAvatarUrl}
        >
          <AgentAvatar avatarUrl={action.targetAvatarUrl} />
        </AvatarSlot>
      </span>
    );
  }

  return (
    <span
      className="absolute left-0 top-0"
      data-testid="pending-mention-target-initial"
    >
      <AvatarSlot context="compact-list" type="app" appInitials={pendingMentionTargetInitial(label)} />
    </span>
  );
}
