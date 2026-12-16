import { ArtifactFrameFallback } from "../src/apps/artifacts/ArtifactFrameState";
import { ChineseIntl } from "./ChineseIntl";

// #customer-support:#354: the screen in the frame's place when its page never spoke (Porthole's
// `framing`: a network or a proxy answered instead), in the Artifact viewer's box: the title, why
// with the way out, and Retry, the one action.

export const ARTIFACT_FRAME_BLOCKED_CASE_IDS = [
  "components.artifacts.frame-blocked.desktop",
  "components.artifacts.frame-blocked.zh-cn",
] as const;

type CaseId = (typeof ARTIFACT_FRAME_BLOCKED_CASE_IDS)[number];

const BLOCKED = { status: "fallback", kind: "needs-tab" } as const;
const noop = () => {};

export function ArtifactFrameBlockedCase({ caseId }: { caseId: CaseId }) {
  const body = (
    <div className="flex h-[420px] w-[640px] flex-col overflow-hidden rounded-panel border border-line-seam bg-layer-surface">
      <ArtifactFrameFallback state={BLOCKED} retry={noop} />
    </div>
  );
  return (
    <main data-visual-case={caseId} className="inline-block bg-layer-canvas p-6 font-display text-foreground">
      {caseId === "components.artifacts.frame-blocked.zh-cn" ? <ChineseIntl>{body}</ChineseIntl> : body}
    </main>
  );
}
