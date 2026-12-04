import { useId, useState } from "react";
import { useIntl } from "react-intl";
import { Button } from "@botiverse/raft-ui";
import Banner from "../ui/Banner";
import LegalAcceptanceCheckbox, { LegalAcceptanceUsageDataNotice } from "./LegalAcceptanceCheckbox";

/**
 * The terms a new account accepts after a provider sign-in: the web's callback
 * page and Raft Desktop's own step show the same one.
 */
export function LegalAcceptanceForm({ warning, busy, onContinue }: { warning: string; busy: boolean; onContinue: () => void }) {
  const { formatMessage } = useIntl();
  const [accepted, setAccepted] = useState(false);
  const usageDataNoticeId = useId();
  return (
    <div className="stack-y-4">
      {warning && (
        <Banner intent="warning">
          {warning}
        </Banner>
      )}
      <LegalAcceptanceCheckbox
        checked={accepted}
        onChange={setAccepted}
        disabled={busy}
      />
      <Button
        type="button"
        disabled={!accepted || busy}
        onClick={onContinue}
        aria-describedby={usageDataNoticeId}
        size="xl"
        variant="accent"
        className="w-full"
      >
        {busy ? formatMessage({ id: "pages.socialCallback.finishing" }) : formatMessage({ id: "pages.socialCallback.continue" })}
      </Button>
      <LegalAcceptanceUsageDataNotice id={usageDataNoticeId} />
    </div>
  );
}
