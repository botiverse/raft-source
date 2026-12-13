import { useCallback, useEffect } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { trackUploadLimitHit } from "../../analytics/paywall";
import type { UploadLimitEntry } from "../../analytics/paywall";
import { attachmentRejectionPlan } from "../../utils/attachmentLimitPresentation";
import type { NotAttachedReason } from "../../utils/attachmentLimitPresentation";
import { currentServerIsFree, resolveAttachmentUploadLimits } from "../../utils/attachmentUploadLimit";
import { decideMessageAttachmentSelection } from "../../utils/messageAttachmentLimits";
import { openUploadUpgrade } from "../../utils/uploadUpgrade";
import type { PendingFile } from "./composerTypes";

/**
 * Why files are being checked: just picked; asked again by someone (Retry),
 * like a fresh pick; or asked again by itself (the browser back online), a
 * silent try: what attaches attaches, everything else stays as it was ("Not
 * checked", with Retry), recording nothing and opening no dialog. A Retry
 * records no second upload_limit_hit for a ceiling it still couldn't check.
 */
export type AttachmentCheck = "pick" | "retry" | "online";

/**
 * The composer's check of picked files against the server's upload ceiling
 * (GET /attachments/upload-capabilities), and the check again of a file it
 * couldn't do: Retry on that file's chip, or the browser coming back online.
 * MessageInput owns the state; this owns the order the checks apply in.
 */
export function useAttachmentSelectionValidation({
  pendingFilesRef,
  setPendingFiles,
  setError,
  submittedDraftIntentRef,
  generationRef,
  abortRef,
  queueRef,
  uploadOnAccept,
  startAttachmentUpload,
}: {
  pendingFilesRef: RefObject<PendingFile[]>;
  setPendingFiles: Dispatch<SetStateAction<PendingFile[]>>;
  setError: (error: string) => void;
  submittedDraftIntentRef: RefObject<string | null>;
  /** A channel switch bumps it: a check that answers later doesn't apply. */
  generationRef: RefObject<number>;
  abortRef: RefObject<AbortController>;
  queueRef: RefObject<Promise<void>>;
  /** Upload accepted files at once (false: they wait, queued, for Send). */
  uploadOnAccept: boolean;
  startAttachmentUpload: (pending: PendingFile) => Promise<unknown>;
}) {
  /**
   * Checks "validating" files against the server's ceiling, in the order they
   * were queued: the accepted ones go on to upload, the rest stay failed saying
   * why (or open the upgrade dialog). A picked selection and a re-check of
   * files whose ceiling couldn't be checked both come through here, one batch
   * each. `entries`: the batch's files (by id), each with how it was picked.
   */
  const queueAttachmentValidation = useCallback((entries: ReadonlyMap<string, UploadLimitEntry>, check: AttachmentCheck) => {
    const selectionGeneration = generationRef.current;
    const selectionSignal = abortRef.current.signal;
    // Back online: a fresh request, not one still hanging from while it was offline.
    const attachmentLimitsPromise = resolveAttachmentUploadLimits(undefined, { fresh: check === "online" });

    const validateSelection = async () => {
      let handleAbort: (() => void) | null = null;
      const aborted = new Promise<"aborted">((resolve) => {
        if (selectionSignal.aborted) resolve("aborted");
        else {
          handleAbort = () => resolve("aborted");
          selectionSignal.addEventListener("abort", handleAbort, { once: true });
        }
      });
      const attachmentLimits = await Promise.race([attachmentLimitsPromise, aborted]);
      if (handleAbort) selectionSignal.removeEventListener("abort", handleAbort);
      if (
        attachmentLimits === "aborted"
        || selectionSignal.aborted
        || selectionGeneration !== generationRef.current
      ) return;

      const currentFiles = pendingFilesRef.current;
      const currentProvisionalFiles = currentFiles.filter((file) => (
        entries.has(file.id) && file.uploadStatus === "validating"
      ));
      if (currentProvisionalFiles.length === 0) return;

      // Validation batches are applied in selection order. Later provisional
      // rows do not consume earlier batches' slots, and a rejected/removed row
      // releases its slot before the next batch is decided.
      const existingCount = currentFiles.filter((file) => (
        !entries.has(file.id) && file.uploadStatus !== "validating" && !file.notAttached
      )).length;
      // Stryker disable next-line all: pass-through into the tested selection decision.
      const decision = decideMessageAttachmentSelection(
        existingCount,
        currentProvisionalFiles.map((file) => file.file),
        attachmentLimits,
      );
      const remainingAccepted = [...decision.accepted];
      const acceptedFiles = currentProvisionalFiles.filter((pending) => {
        const index = remainingAccepted.indexOf(pending.file);
        if (index < 0) return false;
        remainingAccepted.splice(index, 1);
        return true;
      });
      const acceptedIds = new Set(acceptedFiles.map((file) => file.id));
      // Pro would take it: the upgrade dialog. No plan would: it stays, failed, saying why.
      // Back online by itself: whatever didn't attach stays "Not checked", quietly.
      const silent = check === "online";
      const plan = decision.rejection && !silent ? attachmentRejectionPlan(decision.rejection, currentServerIsFree()) : null;
      const keptReason = new Map<File, NotAttachedReason>(silent
        ? currentProvisionalFiles.filter((file) => !acceptedIds.has(file.id)).map((file) => [file.file, "unchecked"])
        : plan?.keep.map(({ file, reason }) => [file, reason]) ?? []);
      const maxBytes = silent ? null : decision.rejection?.limits?.maxBytes ?? null;
      for (const rejected of currentProvisionalFiles) {
        if (!acceptedIds.has(rejected.id) && !keptReason.has(rejected.file) && rejected.preview) URL.revokeObjectURL(rejected.preview);
      }

      const applyDecision = (filesToUpdate: PendingFile[]) => filesToUpdate.flatMap((file) => {
        const entry = entries.get(file.id);
        if (!entry || file.uploadStatus !== "validating") return [file];
        const reason = keptReason.get(file.file);
        if (reason) return [{ ...file, uploadStatus: "error" as const, uploadCanRetry: false, notAttached: { reason, maxBytes, entry }, recheckOf: undefined }];
        if (!acceptedIds.has(file.id)) return [];
        return [{ ...file, uploadStatus: "queued" as const, recheckOf: undefined }];
      });
      pendingFilesRef.current = applyDecision(currentFiles);
      setPendingFiles(applyDecision);
      // By itself it leaves the composer's error as it was.
      if (!silent) setError("");
      // A pick or a Retry is one entry (only the silent online batch mixes them).
      const [entry] = entries.values();
      for (const hit of plan?.hits ?? []) {
        // Recorded the first time it couldn't be checked, not again for a Retry.
        if (check !== "pick" && hit.limit === "limit_unknown") continue;
        trackUploadLimitHit({ ...hit, entry });
      }
      if (plan?.upgradeGate) openUploadUpgrade(plan.upgradeGate, plan.upgradeContext ?? undefined);

      if (uploadOnAccept) {
        for (const pending of acceptedFiles) void startAttachmentUpload(pending);
      }
    };
    queueRef.current = queueRef.current.then(
      validateSelection,
      validateSelection,
    );
  }, [abortRef, generationRef, pendingFilesRef, queueRef, setError, setPendingFiles, startAttachmentUpload, uploadOnAccept]);

  /**
   * Files kept unattached because the ceiling couldn't be checked (the
   * upload-capabilities request failed or timed out) ask again, in one batch:
   * they go back to "validating", and on an answer they attach (and upload)
   * as if just picked; otherwise they stay unattached (see AttachmentCheck).
   * `ids`: the files asked about (the others are left as they are).
   */
  const recheckAttachments = useCallback((ids: Iterable<string>, check: Exclude<AttachmentCheck, "pick">) => {
    const asked = new Set(ids);
    const entries = new Map<string, UploadLimitEntry>();
    for (const pf of pendingFilesRef.current) {
      if (asked.has(pf.id) && pf.notAttached?.reason === "unchecked") entries.set(pf.id, pf.notAttached.entry);
    }
    if (entries.size === 0) return;
    submittedDraftIntentRef.current = null;
    if (check !== "online") setError("");
    const recheck = (files: PendingFile[]) => files.map((file) => {
      const entry = entries.get(file.id);
      return entry ? { ...file, uploadStatus: "validating" as const, uploadError: undefined, uploadCanRetry: undefined, notAttached: undefined, recheckOf: entry } : file;
    });
    pendingFilesRef.current = recheck(pendingFilesRef.current);
    setPendingFiles(recheck);
    queueAttachmentValidation(entries, check);
  }, [pendingFilesRef, queueAttachmentValidation, setError, setPendingFiles, submittedDraftIntentRef]);

  /** Retry on a file's chip: someone asking, so like a fresh pick (the upgrade dialog included). */
  const recheckAttachment = useCallback((id: string) => recheckAttachments([id], "retry"), [recheckAttachments]);

  // Back online: files whose ceiling couldn't be checked ask again, once, together, silently.
  useEffect(() => {
    const recheckUnchecked = () => recheckAttachments(pendingFilesRef.current.map((pf) => pf.id), "online");
    window.addEventListener("online", recheckUnchecked);
    return () => window.removeEventListener("online", recheckUnchecked);
  }, [pendingFilesRef, recheckAttachments]);

  return { queueAttachmentValidation, recheckAttachment };
}
