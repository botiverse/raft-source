import { Suspense } from "react";
import type { ComponentProps } from "react";
import { Skeleton } from "@botiverse/raft-ui";
import type { ActionCardMetadata } from "@botiverse/raft-shared";
import { deferredPanel } from "../../boot/deferredUi";
import { useListSkeletonShown } from "../ui/useListSkeletonShown";
import type { ActionCard as ActionCardComponent } from "./ActionCard";

type ActionCardProps = ComponentProps<typeof ActionCardComponent>;

const DeferredActionCardContent = deferredPanel<ActionCardProps>(() =>
  import("./ActionCard").then((m) => ({ default: m.ActionCard })),
);

/**
 * Whether this card opens unfolded by default (`ActionCardSpecCard`): active
 * cards (`prepared` before `expiresAt`, `frozen`, `reconfirm_required`, or a
 * legacy card stored without a state) wait on a person and render their body;
 * `executed`, `expired` (including closed question cards), `withdrawn`, and
 * unknown states fold to their header. Kept inline so `DeferredActionCard`
 * never pulls runtime action-card helpers into the first download.
 */
function isActionCardLikelyExpanded(
  metadata: (Pick<ActionCardMetadata, "state" | "expiresAt"> & { action?: { type: string } }) | undefined,
): boolean {
  if (!metadata) return false;
  const { state, expiresAt } = metadata;
  if (state === "frozen" || state === "reconfirm_required") return true;
  if (state !== undefined && state !== "prepared") return false;
  // A question card past its time stays open (soft expiry, #triage:#763).
  if (expiresAt && metadata.action?.type !== "question:ask") {
    const at = Date.parse(expiresAt);
    if (Number.isFinite(at) && Date.now() > at) return false;
  }
  return true;
}

/**
 * Fallback while the deferred `ActionCard` chunk loads: reserves the real
 * `MessageActionCard` outer box (`mt-2`, `w-full max-w-100 max-md:max-w-none`,
 * expanded height for waiting cards and folded header height for ended ones)
 * from frame 0 so fast loads never shift the list, and only paints the
 * `rounded-container` skeleton once the wait passes 1 second (raft-design
 * Feedback). Exported for tests.
 */
export function ActionCardLoadingPlaceholder({
  metadata,
  delay,
}: {
  metadata?: Pick<ActionCardMetadata, "state" | "expiresAt"> & { action?: { type: string } };
  delay?: number;
}) {
  const shown = useListSkeletonShown(delay);
  const expanded = isActionCardLikelyExpanded(metadata);
  return (
    <div
      aria-hidden="true"
      className={`mt-2 w-full max-w-100 max-md:max-w-none ${expanded ? "h-48" : "h-17"}`}
      data-testid="action-card-loading"
      data-card-layout={expanded ? "expanded" : "folded"}
      data-shown={shown}
      data-select-screenshot-transient-state="true"
    >
      {shown ? (
        <Skeleton
          variant="block"
          className="size-full rounded-container data-[variant=block]:rounded-container"
        />
      ) : null}
    </div>
  );
}

/**
 * Inline operation card (`actionMetadata.kind === "action-card"`), kept out
 * of the first download (boot/deferredUi): prefetched after the first screen
 * so it is usually ready before an action card renders; if a channel opens
 * directly on one, a sized placeholder holds its box until the chunk arrives
 * (showing a skeleton only after 1 second), and a failed download shows Try
 * again in place.
 */
export function ActionCard(props: ActionCardProps) {
  return (
    <Suspense fallback={<ActionCardLoadingPlaceholder metadata={props.metadata} />}>
      <DeferredActionCardContent {...props} />
    </Suspense>
  );
}
