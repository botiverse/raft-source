import { RadioGroup, RadioGroupItem } from "@botiverse/raft-ui";
import { FEEDBACK_DIAGNOSTICS_BUNDLE_RANGES } from "@botiverse/raft-shared";
import type { FeedbackDiagnosticsBundleRange } from "@botiverse/raft-shared";
import { useCallback } from "react";
import { useIntl } from "react-intl";
import type { MessageId } from "../../i18n/messages";

const DIAGNOSTICS_BUNDLE_RANGE_LABELS: Record<FeedbackDiagnosticsBundleRange, MessageId> = {
  report_window: "agent.reportIssue.diagnosticsBundleRange.reportWindow",
  last_24h: "agent.reportIssue.diagnosticsBundleRange.last24h",
  last_7d: "agent.reportIssue.diagnosticsBundleRange.last7d",
};

/**
 * #132: the time range for Report issue's Computer diagnostics bundle, shown
 * once its checkbox is ticked. The checkbox, and who is offered it (only the
 * person the machine's Computer is attached by; the server re-checks), stay
 * in ReportIssueDialog.
 */
export function ReportIssueDiagnosticsBundleRange({
  checked,
  range,
  onRangeChange,
  loading,
  transcriptIncluded,
}: {
  /** Whether the bundle option is ticked; the range shows only then. */
  checked: boolean;
  range: FeedbackDiagnosticsBundleRange;
  onRangeChange: (range: FeedbackDiagnosticsBundleRange) => void;
  loading: boolean;
  /** The bundle rides on the session-record request, so it needs the transcript. */
  transcriptIncluded: boolean;
}) {
  const { formatMessage } = useIntl();
  const handleRangeChange = useCallback((value: unknown) => {
    if ((FEEDBACK_DIAGNOSTICS_BUNDLE_RANGES as readonly unknown[]).includes(value)) {
      onRangeChange(value as FeedbackDiagnosticsBundleRange);
    }
  }, [onRangeChange]);

  if (!checked || !transcriptIncluded) return null;
  return (
    <RadioGroup
      aria-label={formatMessage({ id: "agent.reportIssue.diagnosticsBundleRange" })}
      value={range}
      onValueChange={handleRangeChange}
      disabled={loading}
      className="ml-7 grid gap-1.5"
      data-testid="report-issue-diagnostics-bundle-range"
    >
      {FEEDBACK_DIAGNOSTICS_BUNDLE_RANGES.map((option) => (
        <label key={option} className="flex cursor-pointer items-center gap-2">
          <RadioGroupItem value={option} />
          <span className="text-subhead font-semibold">{formatMessage({ id: DIAGNOSTICS_BUNDLE_RANGE_LABELS[option] })}</span>
        </label>
      ))}
    </RadioGroup>
  );
}
