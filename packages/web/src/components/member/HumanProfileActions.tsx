import { Button, Separator } from "@botiverse/raft-ui";
import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { Trash2, UserPlus } from "lucide-react";
import ConfirmDialog from "../ConfirmDialog";
import SectionEyebrow from "../ui/SectionEyebrow";
import { MemberRemovalImpactNote } from "./MemberRemovalImpactNote";
import { refreshesOnMemberHasComputer, removalBlockedByComputers, useMemberRemovalImpact } from "./useMemberRemovalImpact";

/**
 * The Actions section of a person's profile (HumanDetailPanel): Promote to
 * Server Member for a Guest (design D2, above Remove), then Remove Member,
 * each behind its confirmation. The panel decides who sees which.
 */
export function HumanProfileActions({
  serverId,
  memberId,
  personName,
  serverName,
  canPromote,
  canRemove,
  promoting,
  onPromote,
  onRemove,
}: {
  serverId: string | undefined;
  /** The person's user id: the remove confirmation reads what removing them takes offline. */
  memberId: string;
  personName: string;
  serverName: string;
  canPromote: boolean;
  canRemove: boolean;
  /** The role change is in flight (the panel's own role save). */
  promoting: boolean;
  /** Guest → member, the same role change as the Role picker; the server checks the seat. */
  onPromote: () => Promise<void>;
  /** `revokeComputerIds`: the Computers the member is the Attached by of, disconnected with the removal. */
  onRemove: (options?: { revokeComputerIds?: readonly string[] }) => Promise<void>;
}) {
  const { formatMessage } = useIntl();
  const [confirming, setConfirming] = useState<"promote" | "remove" | null>(null);
  const [removing, setRemoving] = useState(false);
  const openPromote = useCallback(() => setConfirming("promote"), []);
  const openRemove = useCallback(() => setConfirming("remove"), []);
  const close = useCallback(() => {
    if (!promoting && !removing) setConfirming(null);
  }, [promoting, removing]);
  const confirmPromote = useCallback(async () => {
    await onPromote();
    setConfirming(null);
  }, [onPromote]);
  const confirmRemove = useCallback(async (revokeComputerIds: readonly string[]) => {
    setRemoving(true);
    try {
      await onRemove(revokeComputerIds.length > 0 ? { revokeComputerIds } : undefined);
    } finally {
      setRemoving(false);
    }
  }, [onRemove]);

  if (!canPromote && !canRemove) return null;
  return (
    <>
      <Separator />
      <div className="px-(--surface-inset) py-4">
        <SectionEyebrow as="div" className="mb-3">
          {formatMessage({ id: "member.detail.actions" })}
        </SectionEyebrow>
        <div className="stack-y-2">
          {canPromote && (
            <Button size="lg" variant="default" onClick={openPromote} disabled={promoting} className="w-full" data-testid="human-promote-guest">
              <UserPlus size={18} aria-hidden="true" />
              {formatMessage({ id: "member.detail.promoteToMember" })}
            </Button>
          )}
          {canRemove && (
            <Button size="lg" variant="danger" onClick={openRemove} className="w-full">
              <Trash2 size={18} aria-hidden="true" />
              {formatMessage({ id: "member.detail.removeMember" })}
            </Button>
          )}
        </div>
      </div>
      {confirming === "promote" && (
        <ConfirmDialog
          title={formatMessage({ id: "member.detail.promoteTitle" }, { name: personName, server: serverName })}
          message={formatMessage({ id: "member.detail.promoteMessage" }, { server: serverName })}
          confirmLabel={formatMessage({ id: "member.detail.promoteConfirm" })}
          loadingLabel={formatMessage({ id: "member.detail.promoting" })}
          confirmVariant="accent"
          chromeLocale="active"
          onConfirm={confirmPromote}
          onClose={close}
          confirmTestId="human-promote-guest-confirm"
        />
      )}
      {confirming === "remove" && (
        <RemoveMemberConfirmDialog
          serverId={serverId}
          memberId={memberId}
          personName={personName}
          onConfirm={confirmRemove}
          onClose={close}
        />
      )}
    </>
  );
}

/**
 * Remove member: its danger banner also says what the removal involves, read
 * when it opens. While the person is the Attached by of Computers here the
 * banner lists them (agents, other people's agents, can't be reconnected)
 * and the one confirm is Disconnect these Computers and remove: it names
 * exactly those Computers, whose keys the server revokes as Revoke Computer
 * key does (agents stay, offline), then removes the person; a different live
 * set refuses and nothing happens. The confirm waits for that read, which gives up after a few
 * seconds, and stays available when it fails.
 */
function RemoveMemberConfirmDialog({
  serverId,
  memberId,
  personName,
  onConfirm,
  onClose,
}: {
  serverId: string | undefined;
  memberId: string;
  personName: string;
  onConfirm: (revokeComputerIds: readonly string[]) => Promise<void>;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const [revision, setRevision] = useState(0);
  const impact = useMemberRemovalImpact(serverId, memberId, revision);
  const blocking = removalBlockedByComputers(impact);
  const reload = useCallback(() => setRevision((n) => n + 1), []);
  const confirm = useCallback(
    () => onConfirm(blocking.map((computer) => computer.id)).catch((err: unknown) => refreshesOnMemberHasComputer(err, reload)),
    [blocking, onConfirm, reload],
  );
  return (
    <ConfirmDialog
      title={formatMessage({ id: "member.detail.removeMemberTitle" })}
      message={(
        <>
          {formatMessage({ id: "member.detail.removeMemberConfirmMessage" }, { name: personName })}
          <MemberRemovalImpactNote state={impact} memberName={personName} disconnectsOnConfirm />
        </>
      )}
      confirmLabel={formatMessage({ id: blocking.length > 0 ? "member.detail.removeWithComputersAction" : "member.detail.removeAction" })}
      loadingLabel={formatMessage({ id: "member.detail.removing" })}
      confirmDisabled={impact.kind === "loading"}
      confirmTestId="human-remove-member-confirm"
      chromeLocale="active"
      outageCopy="revoke"
      onConfirm={confirm}
      onClose={onClose}
    />
  );
}
