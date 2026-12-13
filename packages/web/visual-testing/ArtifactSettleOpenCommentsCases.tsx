import { ArtifactSettleOpenCommentsDialog } from "../src/apps/artifacts/ArtifactSettleOpenCommentsDialog";
import type { SettleOpenCommentsPrompt } from "../src/apps/artifacts/ArtifactSettleOpenCommentsDialog";
import { ChineseIntl } from "./ChineseIntl";

export const ARTIFACT_SETTLE_OPEN_COMMENTS_CASE_IDS = [
  "components.artifacts.settle-open-comments.choice",
  "components.artifacts.settle-open-comments.question",
  "components.artifacts.settle-open-comments.error",
  "components.artifacts.settle-open-comments.zh",
] as const;

type CaseId = (typeof ARTIFACT_SETTLE_OPEN_COMMENTS_CASE_IDS)[number];

const PROMPTS: Record<CaseId, SettleOpenCommentsPrompt> = {
  "components.artifacts.settle-open-comments.choice": {
    openThreadCount: 3,
    canResolveAll: true,
    error: null,
  },
  "components.artifacts.settle-open-comments.question": {
    openThreadCount: 2,
    canResolveAll: false,
    error: null,
  },
  "components.artifacts.settle-open-comments.error": {
    openThreadCount: 4,
    canResolveAll: false,
    error: "You can't resolve 1 of them. Settle without resolving, or show comments.",
  },
  "components.artifacts.settle-open-comments.zh": {
    openThreadCount: 3,
    canResolveAll: true,
    error: null,
  },
};

function noop() {}

export function ArtifactSettleOpenCommentsCase({ caseId }: { caseId: CaseId }) {
  const prompt = PROMPTS[caseId];
  const dialog = (
    <div className="min-h-screen w-full bg-layer-canvas">
      <ArtifactSettleOpenCommentsDialog
        prompt={prompt}
        busy={false}
        onClose={noop}
        onShowComments={noop}
        onSettle={noop}
      />
    </div>
  );
  return caseId === "components.artifacts.settle-open-comments.zh" ? <ChineseIntl>{dialog}</ChineseIntl> : dialog;
}
