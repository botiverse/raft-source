import { useCallback } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Badge, TextLink } from "@botiverse/raft-ui";

import type { ArtifactHomeStatusFilter } from "./artifactHomeDateGroups";

/**
 * Collapsible "For you" section heading (aligned on `--column-margin`, count sticker, zero helper tagline).
 */
export function ArtifactForYouHead({ count, open, onToggle, controls }: {
  count: number;
  open: boolean;
  onToggle: () => void;
  controls: string;
}) {
  const { formatMessage } = useIntl();
  const shownCount = count > 99 ? "99+" : count;
  return (
    <h2 className="m-0 flex min-w-0 items-center px-(--column-margin) pt-3 pb-0">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={open ? controls : undefined}
        className="group relative inline-flex min-h-6 items-center gap-1.5 rounded-sticker border-0 bg-transparent p-0 font-sans text-footnote font-bold text-foreground-hint outline-none hover:text-foreground keyboard:focus-visible:outline-2 keyboard:focus-visible:outline-solid keyboard:focus-visible:outline-offset-2 keyboard:focus-visible:outline-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2.5"
        data-testid="artifacts-group-foryou"
      >
        <span>{formatMessage({ id: "artifacts.dashboard.group.forYou" })}</span>
        <Badge variant="accent" data-testid="artifacts-group-foryou-count">{shownCount}</Badge>
        {open ? <ChevronDown aria-hidden className="size-3.5 text-foreground-hint group-hover:text-foreground" /> : <ChevronRight aria-hidden className="size-3.5 text-foreground-hint group-hover:text-foreground" />}
      </button>
    </h2>
  );
}

/** Date group heading ("Today", "Yesterday", "This week", "Last week", "Earlier", or weekday + date). */
export function ArtifactDateGroupHead({ label }: { label: string }) {
  return (
    <h2
      className="m-0 px-(--column-margin) pt-3 pb-0 font-sans text-footnote font-bold text-foreground-hint"
      data-testid="artifacts-date-group-heading"
    >
      {label}
    </h2>
  );
}

function SettledStripLink({ onPress, children }: { onPress: () => void; children: ReactNode }) {
  return (
    <TextLink
      variant="strong"
      onClick={onPress}
      className="cursor-pointer font-medium text-foreground-link"
      data-testid="artifacts-settled-strip-action"
    >
      {children}
    </TextLink>
  );
}

/**
 * Inline quiet settled strip (#362):
 * `{count} settled hidden · Show` (switches status to "all") or
 * `{count} settled shown dimmed · Hide` (switches status back to "unsettled").
 * Omitted when settled is off, 0 settled items apply, or status === "settled".
 */
export function ArtifactSettledStrip({ status, hiddenCount, dimmedCount, onStatusChange }: {
  status: ArtifactHomeStatusFilter;
  hiddenCount: number;
  dimmedCount: number;
  onStatusChange: (next: ArtifactHomeStatusFilter) => void;
}) {
  const { formatMessage } = useIntl();
  const showAll = useCallback(() => onStatusChange("all"), [onStatusChange]);
  const hideSettled = useCallback(() => onStatusChange("unsettled"), [onStatusChange]);
  const renderShowAll = useCallback(
    (chunks: ReactNode) => <SettledStripLink key="action" onPress={showAll}>{chunks}</SettledStripLink>,
    [showAll],
  );
  const renderHideSettled = useCallback(
    (chunks: ReactNode) => <SettledStripLink key="action" onPress={hideSettled}>{chunks}</SettledStripLink>,
    [hideSettled],
  );

  if (status === "settled") return null;

  if (status === "unsettled" && hiddenCount > 0) {
    return (
      <p
        className="m-0 px-(--column-margin) pt-2 text-caption text-foreground-hint"
        data-testid="artifacts-settled-strip"
        data-mode="hidden"
      >
        {formatMessage({ id: "artifacts.dashboard.settledHiddenNote" }, { count: hiddenCount, action: renderShowAll })}
      </p>
    );
  }

  if (status === "all" && dimmedCount > 0) {
    return (
      <p
        className="m-0 px-(--column-margin) pt-2 text-caption text-foreground-hint"
        data-testid="artifacts-settled-strip"
        data-mode="dimmed"
      >
        {formatMessage({ id: "artifacts.dashboard.settledDimmedNote" }, { count: dimmedCount, action: renderHideSettled })}
      </p>
    );
  }

  return null;
}
