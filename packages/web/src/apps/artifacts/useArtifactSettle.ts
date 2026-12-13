import { useCallback, useMemo, useState } from "react";
import type { RefObject } from "react";
import { useIntl } from "react-intl";
import type { ArtifactSettled, ArtifactViewerData, ArtifactWebSettlement } from "@botiverse/raft-shared";

import { useToast } from "@botiverse/raft-ui";
import { artifactErrorCode, artifactErrorDetails } from "./artifactApi";
import { reportOwnFollow } from "./artifactOwnFollows";
import { reportOwnSettle } from "./artifactOwnSettles";
import { settleRefusal, settledShown, withSettled } from "./artifactSettled";
import { artifactSource } from "./artifactSource";
import type { SettleOpenCommentsPrompt } from "./ArtifactSettleOpenCommentsDialog";
import { POLITE_ERROR } from "./artifactToasts";

/**
 * Bridge from `SurfaceState` (inside `ArtifactCommentsProvider`) back into `useArtifactSettle`
 * (which lives beside `useArtifactViewerActions` above the provider): lets settle inspect already-loaded
 * open threads, open the comments panel from the confirmation dialog, and reload after `resolve_all`.
 */
export interface ArtifactSettleCommentsBridge {
  /** Non-null when all comments are loaded and at least one thread is unresolved. */
  getLoadedOpenSummary: () => { openThreadCount: number; canResolveAll: boolean } | null;
  openComments: () => void;
  reloadComments: () => void;
}

/**
 * Settle or Unsettle (#334, #516): ⋯'s item in the Artifact-itself group and the details' Status section,
 * one button each, for whoever may comment on it, where the card says `settled` (non-outsider).
 */
export interface ArtifactSettle {
  /** Who settled it, when and at which version; null while it is Working. */
  settled: ArtifactSettled | null;
  /** Asking the server: the buttons say so, and another press waits for it. */
  busy: boolean;
  /** Settle it if it is Working (opening the open-comments confirmation when unresolved threads exist), else take it back to Working. */
  toggle: () => void;
  /** Open-comments confirmation dialog state, or null when closed. */
  confirm: SettleOpenCommentsPrompt | null;
  /** Close the confirmation dialog without settling. */
  closeConfirm: () => void;
  /** Close the confirmation dialog and open the comments pane. */
  showComments: () => void;
  /** Confirm settling from the dialog (`resolveAll`: resolve all open threads atomically, or leave them open). */
  confirmSettle: (resolveAll: boolean) => void;
}

/**
 * The viewer's Settle or Unsettle (useArtifactViewerActions): its answer goes on the data shown at once (the head's
 * tag, the details and ⋯ follow it), kept on the data it was made on (`data`, whichever version: the state is the
 * Artifact's), so a read of new data takes the server's word again, and is reported to the home page under it
 * (reportOwnSettle: the reader's own act moves its row there). `view` is the data shown with the reader's other
 * writes. A settle may follow it (the server follows whoever never unfollowed it), so the follow state is read again
 * after one and given to `onFollowed`. A refusal says why in a toast (or inside the confirmation dialog when open).
 */
export function useArtifactSettle(
  data: ArtifactViewerData | null,
  view: ArtifactViewerData | null,
  onFollowed: (following: boolean) => void,
  commentsBridgeRef?: RefObject<ArtifactSettleCommentsBridge | null>,
): { view: ArtifactViewerData | null; settle: ArtifactSettle | null } {
  const { formatMessage } = useIntl();
  // The nearest provider's toasts: the window the viewer is drawn in (an object window's own, #337 PR3).
  const toast = useToast();
  const [answered, setAnswered] = useState<{ on: ArtifactViewerData; settled: ArtifactSettled | null } | null>(null);
  const [confirmState, setConfirmState] = useState<{ on: ArtifactViewerData; prompt: SettleOpenCommentsPrompt } | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = useMemo(
    () => (view && answered && answered.on === data ? { ...view, card: withSettled(view.card, answered.settled) } : view),
    [view, answered, data],
  );
  const id = shown?.card.id ?? null;
  // Undefined: the card says nothing of Settled (the flag off), so nothing is offered.
  const settled = shown && settledShown(shown.card) ? shown.card.settled ?? null : undefined;
  const confirm = confirmState && confirmState.on === data ? confirmState.prompt : null;

  const applySettlement = useCallback((on: ArtifactViewerData, settling: boolean, answer: ArtifactWebSettlement) => {
    const targetId = on.card.id;
    setAnswered({ on, settled: answer.settled });
    reportOwnSettle(targetId, answer.settled);
    if (answer.resolvedCount && answer.resolvedCount > 0) {
      commentsBridgeRef?.current?.reloadComments();
    }
    if (!settling || !answer.changed) return;
    // Whether it follows now is the server's to say (not if the reader once unfollowed it): the viewer's read says.
    void artifactSource().viewer({ id: targetId, version: null }).then((result) => {
      if (result.status === "ok") {
        onFollowed(result.data.following);
        reportOwnFollow(targetId, result.data.following);
      }
    }, () => {});
  }, [commentsBridgeRef, onFollowed]);

  const toggle = useCallback(() => {
    const source = artifactSource();
    if (!source.setSettled || !id || !data || settled === undefined || busy) return;
    const on = data;
    const settling = settled === null;
    if (settling) {
      const localOpen = commentsBridgeRef?.current?.getLoadedOpenSummary() ?? null;
      if (localOpen && localOpen.openThreadCount > 0) {
        setConfirmState({ on, prompt: { ...localOpen, error: null } });
        return;
      }
    }
    setBusy(true);
    void source.setSettled(id, settling, settling ? { openComments: "require_none" } : undefined).then(
      (answer) => {
        applySettlement(on, settling, answer);
      },
      (error: unknown) => {
        if (settling) {
          const openDetails = artifactErrorDetails(error, "OPEN_COMMENTS");
          if (openDetails) {
            setConfirmState({
              on,
              prompt: {
                openThreadCount: openDetails.openThreadCount,
                canResolveAll: openDetails.canResolveAll,
                error: null,
              },
            });
            return;
          }
        }
        toast.error(formatMessage({ id: settleRefusal(artifactErrorCode(error)) }), POLITE_ERROR);
      },
    ).finally(() => setBusy(false));
  }, [id, data, settled, busy, commentsBridgeRef, applySettlement, formatMessage, toast]);

  const closeConfirm = useCallback(() => {
    if (!busy) setConfirmState(null);
  }, [busy]);

  const showComments = useCallback(() => {
    setConfirmState(null);
    commentsBridgeRef?.current?.openComments();
  }, [commentsBridgeRef]);

  const confirmSettle = useCallback((resolveAll: boolean) => {
    const source = artifactSource();
    if (!source.setSettled || !id || !data || busy) return;
    const on = data;
    setBusy(true);
    setConfirmState((current) => (current && current.on === on ? { ...current, prompt: { ...current.prompt, error: null } } : current));
    void source.setSettled(id, true, { openComments: resolveAll ? "resolve_all" : "ignore" }).then(
      (answer) => {
        setConfirmState(null);
        applySettlement(on, true, answer);
      },
      (error: unknown) => {
        const forbidden = artifactErrorDetails(error, "OPEN_COMMENTS_RESOLVE_FORBIDDEN");
        if (forbidden) {
          setConfirmState((current) => {
            if (!current || current.on !== on) return current;
            return {
              on,
              prompt: {
                openThreadCount: forbidden.openThreadCount,
                canResolveAll: false,
                error: formatMessage(
                  { id: "artifacts.settled.openComments.resolveForbidden" },
                  { unresolvable: forbidden.unresolvableCount },
                ),
              },
            };
          });
          return;
        }
        const message = formatMessage({ id: settleRefusal(artifactErrorCode(error)) });
        setConfirmState((current) => (current && current.on === on ? { ...current, prompt: { ...current.prompt, error: message } } : current));
      },
    ).finally(() => setBusy(false));
  }, [id, data, busy, applySettlement, formatMessage]);

  const may = settled !== undefined && shown?.capabilities.comment === true;
  const settle = useMemo<ArtifactSettle | null>(
    () => (may ? { settled: settled ?? null, busy, toggle, confirm, closeConfirm, showComments, confirmSettle } : null),
    [may, settled, busy, toggle, confirm, closeConfirm, showComments, confirmSettle],
  );
  return { view: shown, settle };
}
