import { Badge } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { RuntimeBrandIcon } from "../src/components/icons/RuntimeBrandIcon";
import { DeprecatedRuntimeInfo } from "../src/features/agent/DeprecatedRuntimeInfo";
import { RUNTIME_CHIP_CLASS } from "../src/features/agent/agentDetailClassNames";
import { formatRuntimeLabelWithStatus } from "../src/utils/runtimeAvailabilityLabel";
import { ChineseIntl } from "./ChineseIntl";

// An agent on Pi (Legacy SDK): the profile header's runtime chip with its
// "(deprecated)" marker and the ⓘ beside it, as AgentDetailPanel draws them.
// The case clicks the ⓘ (the pointer stays on it) so the tooltip is open: the
// one-sentence explanation (cindyz, cs87). en and zh-CN.

const CASE_LOCALES = {
  "components.agent.pi-sdk-deprecated-info": "en",
  "components.agent.pi-sdk-deprecated-info.zh": "zh-cn",
} as const;

export const DEPRECATED_RUNTIME_INFO_CASE_IDS = Object.keys(CASE_LOCALES) as ReadonlyArray<keyof typeof CASE_LOCALES>;

export function isDeprecatedRuntimeInfoCase(caseId: string): caseId is keyof typeof CASE_LOCALES {
  return Object.hasOwn(CASE_LOCALES, caseId);
}

function RuntimeChipWithInfo() {
  const { formatMessage } = useIntl();
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <Badge appearance="soft" variant="information" className={RUNTIME_CHIP_CLASS}>
        <RuntimeBrandIcon runtimeId="pi-sdk" className="size-3.5" />
        {formatRuntimeLabelWithStatus("pi-sdk", formatMessage, true)}
      </Badge>
      <DeprecatedRuntimeInfo runtimeId="pi-sdk" testId="agent-profile-runtime-deprecated-info" />
    </span>
  );
}

export function DeprecatedRuntimeInfoCase({ caseId }: { caseId: keyof typeof CASE_LOCALES }) {
  const body = <RuntimeChipWithInfo />;
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <section data-visual-case={caseId} className="w-full px-5 py-4">
        {CASE_LOCALES[caseId] === "zh-cn" ? <ChineseIntl>{body}</ChineseIntl> : body}
      </section>
    </main>
  );
}
