import { useIntl } from "react-intl";
import { Check, CircleCheck } from "lucide-react";

import Tooltip from "../../components/ui/Tooltip";
import { useSignedInNoticeLife, useSignedInNoticeStore } from "./signedInNoticeStore";
import type { SignedInNotice } from "./signedInNoticeStore";

/** In and out over SIGNED_IN_NOTICE_FADE_MS (200ms). */
const FADE = "transition-opacity duration-200 ease-out motion-reduce:transition-none";

/**
 * "✓ Signed in with Raft" in the row above a built-in browser tab's page, after Raft signed that page in without
 * asking (the consent sheet skipped: DesktopBrowserSignInHost; #proj-workspace:#496, Kirby c0992fb0 / f1c95da2).
 * Never over the page, which stays usable the whole time. A small success check and the words (body ink, callout size: raft-ui keeps grey text for helper text), as
 * tall as the row's other controls, no fill; no Manage yet (there is nowhere yet to withdraw a sign-in consent). It
 * fades in, and out after SIGNED_IN_NOTICE_MS, held while the pointer is on it. The App's name is already in the row,
 * so the eye gets none; the screen reader hears the host's one announcement, so this is hidden from it. In a row too
 * narrow for the words (under 480px; the row is the `address` container) only the check stays, the words in its
 * tooltip.
 */
export function SignedInWithRaftNotice({ tabId }: { tabId: string }) {
  const notice = useSignedInNoticeStore((s) => s.byPlace[tabId]);
  // Keyed by the sign-in: a second one on the same tab starts over.
  return notice ? <ShownNotice key={notice.key} tabId={tabId} notice={notice} /> : null;
}

function ShownNotice({ tabId, notice }: { tabId: string; notice: SignedInNotice }) {
  const { formatMessage } = useIntl();
  const { phase, hold } = useSignedInNoticeLife(tabId, notice.key);
  const words = formatMessage({ id: "desktopBrowserSignIn.signedInNotice" });
  return (
    <div
      className={`${FADE} flex h-8 shrink-0 items-center ${phase === "shown" ? "opacity-100" : "opacity-0"}`}
      onPointerEnter={() => hold(true)}
      onPointerLeave={() => hold(false)}
      aria-hidden
      data-testid="signed-in-notice"
    >
      <Tooltip content={words}>
        <span className="flex items-center gap-1.5 px-1 text-callout text-foreground" data-testid="signed-in-notice-words">
          <CircleCheck className="size-4 shrink-0 text-success-strong" />
          <span className="whitespace-nowrap @max-[480px]/address:hidden">{words}</span>
        </span>
      </Tooltip>
    </div>
  );
}

/**
 * The same notice for an App in the main area (Kirby f1c95da2, option B): its page on its own origin has no Raft bar
 * over it, so a small success check on the App's rail item, where its ↗ would be, for SIGNED_IN_NOTICE_MS. The item's tooltip says "Signed in to <App> with Raft" meanwhile (AppPlaceButton).
 * The page is untouched. Mount it keyed by the notice.
 */
export function RailAppSignedInCheck({ owner, notice }: { owner: string; notice: SignedInNotice }) {
  const { phase } = useSignedInNoticeLife(owner, notice.key);
  return (
    <span
      aria-hidden="true"
      className={`${FADE} absolute -right-1.5 -bottom-1.5 flex size-3 items-center justify-center rounded-full bg-success text-success-foreground ${phase === "shown" ? "opacity-100" : "opacity-0"}`}
      data-testid="left-rail-app-place-signed-in"
    >
      <Check className="!size-2.5" strokeWidth={3.5} />
    </span>
  );
}
