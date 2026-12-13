import type { RefObject } from "react";
import { useIntl } from "react-intl";
import type { DialogContentProps } from "@botiverse/raft-ui";
import type { ArtifactViewerData } from "@botiverse/raft-shared";

import ConfirmDialog from "../../components/ConfirmDialog";
import { ArtifactNarrowHomeDialogs } from "./ArtifactNarrowHome";
import { ArtifactRenameDialog } from "./ArtifactRenameDialog";
import { ArtifactSettleOpenCommentsDialog } from "./ArtifactSettleOpenCommentsDialog";
import { artifactShareHost } from "./artifactShareHost";
import type { ArtifactViewerActions } from "./ArtifactViewerMenu";

/** What Share and ⋯'s items open: Send to conversation, home confirmations, Rename Artifact, Settle open comments, Delete's. */
export function ArtifactViewerDialogs({ data, actions, finalFocus, menuFocus }: {
  data: ArtifactViewerData;
  actions: ArtifactViewerActions;
  /** Where focus goes back when a home confirmation closes: the open Share panel's Who can open Select, else its header trigger. */
  finalFocus: DialogContentProps["finalFocus"];
  /** Where focus goes back when Rename Artifact closes: ⋯, which opened it. */
  menuFocus: RefObject<HTMLElement | null>;
}) {
  const { formatMessage } = useIntl();
  const { dialogs, readHomeAgain, rename } = actions;
  // Core's Forward dialog, with this Artifact as what it forwards (#proj-workspace:#99).
  const { ForwardDialog } = artifactShareHost();
  return (
    <>
      {dialogs.sharing ? (
        <ForwardDialog data={data} onClose={dialogs.closeSharing} onShared={dialogs.handleShared} onStale={readHomeAgain} />
      ) : null}
      <ArtifactNarrowHomeDialogs
        to={dialogs.narrowing}
        data={data}
        finalFocus={finalFocus}
        onClose={dialogs.closeNarrowing}
        onMoved={dialogs.narrowed}
        onStale={readHomeAgain}
        onUnpublish={dialogs.unpublishNow}
        onWidenPublic={dialogs.widenPublicNow}
        embed={dialogs.embedding}
      />
      {/* Mounted per opening: its field starts from the title shown then. */}
      {rename?.open ? <ArtifactRenameDialog title={data.card.title} rename={rename} finalFocus={menuFocus} /> : null}
      {actions.settle?.confirm ? (
        <ArtifactSettleOpenCommentsDialog
          prompt={actions.settle.confirm}
          busy={actions.settle.busy}
          onClose={actions.settle.closeConfirm}
          onShowComments={actions.settle.showComments}
          onSettle={actions.settle.confirmSettle}
          finalFocus={menuFocus}
        />
      ) : null}
      {dialogs.confirmDelete ? (
        <ConfirmDialog
          title={formatMessage({ id: "artifacts.delete.title" })}
          message={formatMessage({ id: "artifacts.delete.body" }, { title: data.card.title })}
          confirmLabel={formatMessage({ id: "artifacts.menu.delete" })}
          onConfirm={dialogs.confirmDeleteNow}
          onClose={dialogs.cancelDelete}
        />
      ) : null}
    </>
  );
}
