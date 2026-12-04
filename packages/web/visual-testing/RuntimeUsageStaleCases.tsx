import { RuntimeUsageCardStates } from "./runtime-usage-card/RuntimeUsageCardStates";

// The stale runtime usage card (#proj-mobile:5a898db3, artin): an orange-soft notice over the accounts, dimmed
// together (`opacity-dimmed`, 0.6) as an offline Computer's rack card and the App's stale card (mobile #6050)
// dim, with no sunken `fill-muted` surface; the footer (Updated … / Check again) stays at full strength. Its
// fixture draws 61%, 24% and 0% windows, so the Meter tracks (translucent `fill-medium` since raft-ui 0.107.0)
// show through the dim. React only, no parity gate.

export const RUNTIME_USAGE_STALE_CASE_IDS = ["components.runtime-usage-card.stale", "components.runtime-usage-card.stale.dark"] as const;

export function RuntimeUsageStaleCase({ caseId }: { caseId: string }) {
  return (
    <div data-visual-case={caseId}>
      <RuntimeUsageCardStates caseId="stale" />
    </div>
  );
}
