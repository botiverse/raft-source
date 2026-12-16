import { useIntl } from "react-intl";
import { Check, CircleCheck, CircleDashed, Undo2 } from "lucide-react";
import { Badge, DropdownMenuItem, Spinner } from "@botiverse/raft-ui";
import type { ArtifactCard, ArtifactSettled } from "@botiverse/raft-shared";

import Tooltip from "../../components/ui/Tooltip";
import { artifactAuthorText, useArtifactReaderId } from "./artifactAuthorText";
import { ArtifactActorInlineLink } from "./ArtifactActorLink";
import { artifactSettledLine, shortSettledDateTime } from "./artifactSettled";
import type { ArtifactSettle } from "./useArtifactSettle";

/**
 * Settled (#334) as drawn: the tag, ⋯'s Settle or Unsettle, the details' Status.
 *
 * The tag: one small tag, the same on every surface: after the version tag in the viewer's head and on a chat
 * card, after the title on the home page. Soft success, so it reads as done and stays quieter than the pink sticker,
 * the one "something is new for you" signal. Its tooltip says who, when and at which version, as the app's other tags
 * with a tooltip (AppBadge, ChannelBridgeSyncBadge): no tab stop of its own on every settled tile and row; a screen
 * reader reads the same words with the tag, and the viewer's details say them in Status. Raised over a card's
 * covering link (`relative z-raised`), so hovering it shows the tooltip instead of opening the card.
 */
export function ArtifactSettledTag({ settled }: { settled: ArtifactSettled }) {
  const intl = useIntl();
  const readerId = useArtifactReaderId();
  const line = artifactSettledLine(settled, readerId, intl);
  return (
    <Tooltip content={line}>
      <Badge appearance="soft" variant="success" className="relative z-raised shrink-0 cursor-default" data-artifact-settled-tag="" data-testid="artifact-settled-tag">
        <Check aria-hidden />
        {intl.formatMessage({ id: "artifacts.settled.tag" })}
        <span className="sr-only">{intl.formatMessage({ id: "artifacts.settled.tagDetail" }, { line })}</span>
      </Badge>
    </Tooltip>
  );
}

/** ⋯'s Settle or Unsettle, leading the Artifact-itself group (ArtifactViewerMenu). */
export function ArtifactSettleMenuItem({ settle, testId }: { settle: ArtifactSettle; testId: string }) {
  const { formatMessage } = useIntl();
  return (
    <DropdownMenuItem onClick={settle.toggle} disabled={settle.busy} data-testid={testId} data-settle={settle.settled ? "unsettle" : "settle"}>
      {settle.settled ? <Undo2 /> : <CircleCheck />}
      {formatMessage({ id: settle.settled ? "artifacts.settled.unsettle" : "artifacts.settled.settle" })}
    </DropdownMenuItem>
  );
}

function SettledByLine({ settled, readerId, onOpened }: { settled: ArtifactSettled; readerId: string | null; onOpened?: () => void }) {
  const { formatMessage, locale } = useIntl();
  const name = artifactAuthorText(settled.by, readerId, formatMessage).name;
  return (
    <>
      {formatMessage(
        { id: "artifacts.settled.line" },
        {
          name: (
            <ArtifactActorInlineLink key="name" actor={settled.by} onOpened={onOpened}>
              {name}
            </ArtifactActorInlineLink>
          ),
          time: shortSettledDateTime(settled.at, locale),
          version: settled.version,
        },
      )}
    </>
  );
}

/**
 * The details' Status (#334): single status pill (Working or green Settled) plus optional metadata underneath
 * (settled-by line or reopened-after note, zero filler copy). Readers who may comment get a hover/focus-to-toggle
 * pill ("Settle" / "Unsettle") with zero width jitter; read-only readers see the same pill without toggle affordance.
 */
export function ArtifactStatusSection({ card, settle, onOpened }: { card: ArtifactCard; settle: ArtifactSettle | null; onOpened?: () => void }) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const readerId = useArtifactReaderId();
  const { settled, reopened } = card;
  const statusLabel = formatMessage({ id: settled ? "artifacts.settled.tag" : "artifacts.settled.working" });
  const actionLabel = formatMessage({ id: settle?.settled ? "artifacts.settled.unsettle" : "artifacts.settled.settle" });
  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5" data-testid="artifact-details-status-body" data-state={settled ? "settled" : reopened ? "reopened" : "working"}>
      {settle ? (
        <Badge
          appearance="soft"
          variant={settled ? "success" : "default"}
          render={<button type="button" disabled={settle.busy} />}
          aria-busy={settle.busy || undefined}
          onClick={settle.toggle}
          data-testid="artifact-details-settle"
          data-settle={settle.settled ? "unsettle" : "settle"}
          className={[
            "group/status cursor-pointer",
            settled
              ? "enabled:hover:bg-fill-muted enabled:hover:text-foreground"
              : "inset-ring inset-ring-line-hairline enabled:hover:bg-success-soft enabled:hover:text-success-strong enabled:hover:inset-ring-0",
          ].join(" ")}
        >
          <span className="inline-grid items-center">
            <span
              aria-hidden="true"
              className={`col-start-1 row-start-1 inline-flex items-center justify-center gap-1 ${settle.busy ? "opacity-0" : "opacity-100 group-hover/status:opacity-0 group-focus-visible/status:opacity-0"}`}
            >
              {settled ? <Check aria-hidden /> : <CircleDashed aria-hidden className="text-foreground-hint" />}
              {statusLabel}
            </span>
            <span
              className={`col-start-1 row-start-1 inline-flex items-center justify-center gap-1 ${settle.busy ? "opacity-100" : "opacity-0 group-hover/status:opacity-100 group-focus-visible/status:opacity-100"}`}
            >
              {settle.busy ? <Spinner size="xs" aria-hidden="true" /> : settle.settled ? <Undo2 aria-hidden /> : <CircleCheck aria-hidden />}
              {actionLabel}
            </span>
          </span>
        </Badge>
      ) : settled ? (
        <Badge appearance="soft" variant="success" className="cursor-default" data-testid="artifact-settled-tag">
          <Check aria-hidden />
          {statusLabel}
        </Badge>
      ) : (
        <Badge appearance="soft" variant="default" className="cursor-default">
          <CircleDashed aria-hidden className="text-foreground-hint" />
          {statusLabel}
        </Badge>
      )}
      {settled ? (
        <p className="m-0 text-caption text-foreground-muted">
          <SettledByLine settled={settled} readerId={readerId} onOpened={onOpened} />
        </p>
      ) : reopened ? (
        <p className="m-0 text-caption text-foreground-muted" data-testid="artifact-details-reopened">
          {formatMessage(
            { id: "artifacts.settled.reopened" },
            {
              version: reopened.version,
              was: <SettledByLine key="was" settled={reopened.was} readerId={readerId} onOpened={onOpened} />,
            },
          )}
        </p>
      ) : null}
    </div>
  );
}
