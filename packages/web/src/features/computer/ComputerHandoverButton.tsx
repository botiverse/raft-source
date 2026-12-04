/**
 * Hand over a Computer (#599 PR B): the Hand over button beside who it is
 * attached by on the Computer page, for those the server lets designate (its
 * Attached by, a server owner/admin: `canDesignate`). Not shown while the
 * Computer is below the handover version: ComputerHandoverNotice says to
 * upgrade it first in its place. Opens HandOverComputerDialog.
 */
import { Button } from "@botiverse/raft-ui";
import { useCallback, useState } from "react";
import { useIntl } from "react-intl";

import { useAuthStore } from "../../store/authStore";
import type { Machine } from "../../store/machineStore";
import { useServerStore } from "../../store/serverStore";
import { HandOverComputerDialog } from "./HandOverComputerDialog";
import type { ComputerHandover } from "./useComputerHandover";

export function ComputerHandoverButton({ machine, handover }: { machine: Machine; handover: ComputerHandover }) {
  const { formatMessage } = useIntl();
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const members = useServerStore((s) => s.members);
  const serverSlug = useServerStore((s) => s.current?.slug ?? "");
  const [open, setOpen] = useState(false);
  const openDialog = useCallback(() => setOpen(true), []);
  const closeDialog = useCallback(() => setOpen(false), []);
  const { state, designate } = handover;
  const handOver = useCallback(async (toUserId: string) => {
    await designate(toUserId);
    setOpen(false);
  }, [designate]);

  const attacher = machine.creator;
  if (!state?.canDesignate || state.upgradeRequired || !attacher) return null;
  return (
    <>
      <Button size="md" variant="default" onClick={openDialog} data-testid="computer-hand-over">
        {formatMessage({ id: "machine.handover.button" })}
      </Button>
      {open ? (
        <HandOverComputerDialog
          computerName={machine.name}
          serverSlug={serverSlug}
          attacherUserId={attacher.id}
          attacherName={attacher.displayName || attacher.name}
          registrantMoves={machine.userId === attacher.id}
          currentUserId={currentUserId}
          members={members}
          onHandOver={handOver}
          onClose={closeDialog}
        />
      ) : null}
    </>
  );
}
