import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { useImmediateSave } from "./ImmediateSetting";
import { useLinkPreviewConsentStore } from "../../store/linkPreviewConsentStore";
import type { LinkPreviewAnswerResult } from "../../store/linkPreviewConsentStore";
import { findLinkPreviewChoice, useLinkPreviewChoicesStore } from "../../store/linkPreviewChoicesStore";
import type { LinkPreviewChoice } from "../../store/linkPreviewChoicesStore";

/** An answer the server didn't take: `failed` (offline, 5xx) or `unavailable` (the App can't be answered for here). */
class LinkPreviewAnswerRefused extends Error {
  constructor(readonly result: Exclude<LinkPreviewAnswerResult, "allowed" | "declined">) {
    super(result);
  }
}

/**
 * One App's link previews for the viewer as a switch, a setting that applies at once (Raft DS ›
 * Forms): on is the first-view prompt's Allow (`POST /integrations/clients/:id/link-preview-consent`),
 * off its decline (`.../link-preview-decline`), through linkPreviewConsentStore so open
 * conversations hear about it, then the shared list is read again. A refused answer puts the
 * switch back and `feedback` says why (ImmediateSaveStatus). Settings › App authorizations' rows
 * (LinkPreviewSwitches) and an installed App's details (LinkPreviewAppSwitch) both use it.
 */
export function useLinkPreviewSwitch(choice: LinkPreviewChoice, viewerKey: string) {
  const { formatMessage } = useIntl();
  const { app } = choice;
  const recorded = choice.kind === "allowed";
  // The value flipped to and the list's value then: shown while the list's value is still the one
  // it was flipped over (the answer on its way, or a re-read that failed). A list with another
  // value is shown instead; a later list that still has the old value (say another device turned
  // it back after the re-read failed) is not, until the next flip or remount. A refused answer,
  // or a re-read that has the asked value, clears it.
  const [flipped, setFlipped] = useState<{ value: boolean; over: boolean } | null>(null);
  const { feedback, saving, run } = useImmediateSave();
  const checked = flipped && flipped.over === recorded ? flipped.value : recorded;

  const onCheckedChange = useCallback((next: boolean) => {
    setFlipped({ value: next, over: recorded });
    const answer = async () => {
      const consent = useLinkPreviewConsentStore.getState();
      const result = next ? await consent.allow(viewerKey, app) : await consent.decline(viewerKey, app);
      // An App that can't be answered for any more may have left the list: read it either way.
      if (result !== "failed") await useLinkPreviewChoicesStore.getState().read(viewerKey, { quiet: true });
      if (result === "failed" || result === "unavailable") throw new LinkPreviewAnswerRefused(result);
    };
    const failure = (error: unknown) => {
      if (error instanceof LinkPreviewAnswerRefused && error.result === "unavailable") {
        return formatMessage({ id: "settings.linkPreviews.unavailable" }, { app: app.name });
      }
      return formatMessage({ id: next ? "settings.linkPreviews.allowFailed" : "settings.linkPreviews.revokeFailed" }, { app: app.name });
    };
    void run(answer, failure).then((stored) => {
      // Stored and the list read again says so: the list is the truth again. Stored but the
      // re-read failed (the list still has the old value): the asked value stays shown.
      const load = useLinkPreviewChoicesStore.getState().byViewer[viewerKey];
      const now = load?.kind === "ready" ? findLinkPreviewChoice(load.choices, app.id) : null;
      if (!stored || (now?.kind === "allowed") === next) setFlipped(null);
    });
  }, [app, formatMessage, recorded, run, viewerKey]);

  return { checked, saving, feedback, onCheckedChange };
}
