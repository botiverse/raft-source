import { useEffect, useState } from "react";
import type { ReactNode, Ref } from "react";
import { useIntl } from "react-intl";
import { clearClockTimeout, setClockTimeout } from "@botiverse/raft-shared";
import { Button, TextLink } from "@botiverse/raft-ui";
import Banner from "../ui/Banner";

/**
 * How long an older Computer (one that reports no runtime detection state)
 * may be online without listing its runtimes before Screen B says so. The
 * intent of the old setup-gate timeout (389c65077f, 15 s): only a long-lived
 * "not reported yet" is actionable; a short one is the normal gap between
 * online and the runtime list. A Computer that reports detection says
 * pending / incomplete itself and needs no timer.
 */
const RUNTIMES_NOT_REPORTED_HINT_MS = 15_000;

/**
 * Screen B, Computer online, no usable runtime list: say why and offer a way
 * on while online (Check again for people who may ask the Computer, whom to
 * ask for everyone else; Start Over where the server allows a reset).
 * `reason`: `incomplete` (the Computer said its detection did not finish) shows
 * at once; `quiet` (an older Computer said nothing) shows after the wait,
 * or at once when a Check again just came back without an answer.
 */
export function RuntimesNotReportedHint({
  reason,
  immediate = false,
  computerName,
  canCheckAgain,
  onCheckAgain,
  checkAgainRef,
  onStartOver,
}: {
  reason: "incomplete" | "quiet";
  immediate?: boolean;
  computerName: string;
  /** Creator or Edit Machines: the rescan route's own rule. */
  canCheckAgain: boolean;
  onCheckAgain?: () => void;
  /** Gets Check again when it mounts (focus after a press). */
  checkAgainRef?: Ref<HTMLButtonElement>;
  onStartOver?: () => void;
}) {
  const { formatMessage } = useIntl();
  const [waited, setWaited] = useState(false);
  const wait = reason === "quiet" && !immediate;
  useEffect(() => {
    if (!wait) return;
    const timer = setClockTimeout(() => setWaited(true), RUNTIMES_NOT_REPORTED_HINT_MS);
    return () => clearClockTimeout(timer);
  }, [wait]);
  if (wait && !waited) return null;
  return (
    <Banner
      intent="warning"
      density="sm"
      withIcon
      data-testid="onboarding-runtimes-not-reported"
      actions={onCheckAgain && canCheckAgain ? (
        <Button type="button" size="sm" variant="ghost" onClick={onCheckAgain} ref={checkAgainRef} data-testid="onboarding-runtimes-check-again">
          {formatMessage({ id: "statusLine.recheck" })}
        </Button>
      ) : undefined}
    >
      <p>
        {reason === "incomplete"
          ? formatMessage({ id: "onboarding.computerRuntime.runtimeDetectionIncomplete" })
          : formatMessage({ id: "onboarding.computerRuntime.runtimesNotReported" }, { computer: computerName })}
        {onCheckAgain && !canCheckAgain ? (
          <>
            {" "}
            <span data-testid="onboarding-runtimes-check-again-not-allowed">
              {formatMessage({ id: "onboarding.computerRuntime.runtimesCheckAgainNotAllowed" })}
            </span>
          </>
        ) : null}
      </p>
      {onStartOver ? (
        <p>
          {formatMessage(
            { id: "onboarding.computerRuntime.runtimesNotReportedStartOver" },
            {
              link: (chunks: ReactNode) => (
                <TextLink
                  key="start-over"
                  variant="strong"
                  nativeButton={false}
                  onClick={onStartOver}
                  data-testid="onboarding-runtimes-start-over"
                >
                  {chunks}
                </TextLink>
              ),
            },
          )}
        </p>
      ) : null}
    </Banner>
  );
}
