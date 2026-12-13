import { useMemo } from "react";
import { ListRowGroup } from "@botiverse/raft-ui";

import { HowWebLinksOpenSetting } from "../src/features/webPreview/HowWebLinksOpenSetting";
import { WebLinkChoiceDialog } from "../src/features/webPreview/WebLinkChoiceDialog";
import { writeWebLinkOpenPreference } from "../src/store/webLinkOpenPreference";
import { ChineseIntl } from "./ChineseIntl";

// How web links open answers only "in Raft or the system browser" (#proj-workspace:#506); where in Raft (a workspace
// tab, or beside the conversation) is layout. So the first-time question (WebLinkChoiceDialog, the one WebLinkRouter
// shows on the first plain, middle or Shift click of a web link, workspace tabs on or off) no longer says "beside",
// and the Settings row's choice reads "In Raft".
// - first-time-question.wide: the question in a 1440px window, English, over a stand-in workspace with tabs;
// - first-time-question.narrow: the question in a 420px window, Chinese;
// - row / row.zh: Settings › Appearance › How web links open in Raft Desktop (its bridge installed), In Raft chosen.
// React only, no parity gate.

export const WEB_LINK_CHOICE_CASE_IDS = [
  "components.web-links.first-time-question.wide",
  "components.web-links.first-time-question.narrow",
  "components.settings.how-web-links-open.row",
  "components.settings.how-web-links-open.row.zh",
] as const;

type WebLinkChoiceCaseId = (typeof WEB_LINK_CHOICE_CASE_IDS)[number];

export function isWebLinkChoiceCase(caseId: string): caseId is WebLinkChoiceCaseId {
  return (WEB_LINK_CHOICE_CASE_IDS as readonly string[]).includes(caseId);
}

const noop = () => {};

/** A stand-in for the workspace behind the question: a conversation with a tab strip beside it. */
function Backdrop() {
  return (
    <main className="flex min-h-dvh bg-layer-canvas font-display text-foreground">
      <section className="flex min-w-0 flex-1 flex-col gap-3 p-6 text-body">
        <div className="text-callout font-semibold"># launch</div>
        <p>The spec is on the wiki: cwiki.apache.org/confluence/display/KAFKA/Index</p>
      </section>
      <aside className="hidden w-[480px] shrink-0 flex-col border-l border-line-seam md:flex">
        <div className="flex h-10 items-center gap-2 border-b border-line-seam px-3 text-callout">
          <span className="rounded-md bg-layer-surface px-2 py-1">Plan</span>
          <span className="px-2 py-1">Tasks</span>
        </div>
      </aside>
    </main>
  );
}

function FirstTimeQuestion() {
  return (
    <>
      <Backdrop />
      <WebLinkChoiceDialog onChoose={noop} onDismiss={noop} />
    </>
  );
}

/** Raft Desktop's bridge (the row shows only there), and In Raft chosen. */
function primeRow() {
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: {} };
  writeWebLinkOpenPreference("beside");
}

function SettingsRow({ caseId }: { caseId: WebLinkChoiceCaseId }) {
  useMemo(() => primeRow(), []);
  return (
    <main className="min-h-dvh bg-layer-canvas p-6 font-display text-foreground">
      <div data-visual-case={caseId} className="w-[640px]">
        <ListRowGroup className="@container">
          <HowWebLinksOpenSetting />
        </ListRowGroup>
      </div>
    </main>
  );
}

export function WebLinkChoiceCase({ caseId }: { caseId: WebLinkChoiceCaseId }) {
  switch (caseId) {
    case "components.web-links.first-time-question.wide":
      return <FirstTimeQuestion />;
    case "components.web-links.first-time-question.narrow":
      return <ChineseIntl><FirstTimeQuestion /></ChineseIntl>;
    case "components.settings.how-web-links-open.row":
      return <SettingsRow caseId={caseId} />;
    case "components.settings.how-web-links-open.row.zh":
      return <ChineseIntl><SettingsRow caseId={caseId} /></ChineseIntl>;
  }
}
