import { useCallback, useEffect, useRef, useState } from "react";
import type { AnnotationReport } from "@botiverse/porthole";
import { asArtifactId, WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { ArtifactViewerData } from "@botiverse/raft-shared";
import ArtifactCommentsPanel from "../src/apps/artifacts/ArtifactCommentsPanel";
import { ArtifactCommentsProvider } from "../src/apps/artifacts/ArtifactCommentsContext";
import { ArtifactPhoneTalkBar, ArtifactPhoneTalkComposer, ArtifactPhoneTalkProvider } from "../src/apps/artifacts/ArtifactPhoneTalkBar";
import { ArtifactReviewProvider, useArtifactReview } from "../src/apps/artifacts/ArtifactReviewContext";
import { ArtifactReviewLayer } from "../src/apps/artifacts/ArtifactReviewParts";
import { ArtifactTouchSelectionToolbar } from "../src/apps/artifacts/ArtifactSelectionComposer";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { setServerFeatureFlagForTests, VOICE_DICTATION_FEATURE_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";

// #proj-workspace:#462: Raft's dictation in the Artifact comment box (artin, 2026-11-27) on the fake data source, with
// voice_dictation_v1 on for a member: the desktop comment list (its foot box and an open discussion's reply box,
// the mic after the image button), and the phone's talk bar with its mic at the end, alone and with a selection's
// quote strip on it. Pressing the bar opens the reply box on the keyboard, mic before Send.

export const ARTIFACT_COMMENT_VOICE_CASE_IDS = [
  "components.artifacts.comment-voice.desktop",
  "components.artifacts.comment-voice.desktop.dark",
  "components.artifacts.comment-voice.phone",
  "components.artifacts.comment-voice.phone.dark",
  "components.artifacts.comment-voice.phone-selection",
  "components.artifacts.comment-voice.phone-selection.dark",
  // #proj-workspace:#469: the reply box with four lines typed, grown to them.
  "components.artifacts.comment-voice.phone-multiline",
  "components.artifacts.comment-voice.phone-multiline.dark",
] as const;
type CaseId = (typeof ARTIFACT_COMMENT_VOICE_CASE_IDS)[number];

const SERVER_ID = "visual-voice-server";

function noop() {}

/** A member of a server with dictation on (the gate: voice_dictation_v1, not a guest). */
function primeDictation() {
  useServerStore.setState({ current: { id: SERVER_ID, name: "Raft", avatarUrl: null, slug: "raft", ownerId: "u_owner", plan: "pro", role: "member" } } as never);
  setServerFeatureFlagForTests(SERVER_ID, VOICE_DICTATION_FEATURE_FLAG_KEY, true);
  // Artifacts on (comment on a selection needs it).
  setServerFeatureFlagForTests(SERVER_ID, WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
}

function useViewerData(): ArtifactViewerData | null {
  const [data, setData] = useState<ArtifactViewerData | null>(null);
  useEffect(() => {
    setArtifactSourceForTests(fakeArtifactSource);
    let live = true;
    void fakeArtifactSource.viewer({ id: asArtifactId("pt_fake-launch-plan"), version: null }).then((result) => {
      if (live && result.status === "ok") setData(result.data);
    });
    return () => {
      live = false;
    };
  }, []);
  return data;
}

function Page() {
  return (
    <div className="flex-1 overflow-hidden bg-layer-canvas px-6 pt-10 text-foreground" data-testid="voice-case-page">
      <h1 className="text-title1 font-bold">Launch plan</h1>
      <p className="mt-3 text-body">Everything we need before the public beta opens next week: the date, the scope and who signs off.</p>
    </div>
  );
}

/** A selection in the page, as the frame reports one (the quote strip shows it on the talk bar). */
function Selected() {
  const review = useArtifactReview();
  const reported = useRef(false);
  useEffect(() => {
    if (!review || reported.current) return;
    reported.current = true;
    review.frame.onAnnotation({
      type: "selected",
      anchor: { kind: "text", selectors: [{ type: "TextQuoteSelector", exact: "the date, the scope and who signs off" }, { type: "TextPositionSelector", start: 52, end: 89 }] },
      rect: { x: 24, y: 120, width: 300, height: 22 },
      lastLineDocumentRect: { x: 24, y: 120, width: 300, height: 22 },
      scroll: { x: 0, y: 0 },
    } as unknown as AnnotationReport, { left: 0, top: 0, width: 390, height: 760 });
  }, [review]);
  return null;
}

function Phone({ selection }: { selection: boolean }) {
  const data = useViewerData();
  const viewer = useRef<HTMLDivElement | null>(null);
  const viewerEl = useCallback(() => viewer.current, []);
  if (!data) return null;
  return (
    <ArtifactCommentsProvider data={data}>
      <ArtifactReviewProvider>
        <ArtifactPhoneTalkProvider data={data} enabled onOpenVersions={noop}>
          <div ref={viewer} tabIndex={-1} data-artifact-focus="" className="flex h-dvh flex-col">
            <Page />
            {selection ? <Selected /> : null}
            <ArtifactTouchSelectionToolbar talkBar />
            <ArtifactPhoneTalkBar author={data.card.author} variant="page" />
            <ArtifactReviewLayer viewer={viewerEl} />
            <ArtifactPhoneTalkComposer author={data.card.author} viewer={viewerEl} />
          </div>
        </ArtifactPhoneTalkProvider>
      </ArtifactReviewProvider>
    </ArtifactCommentsProvider>
  );
}

function Desktop() {
  const data = useViewerData();
  if (!data) return null;
  return (
    <ArtifactCommentsProvider data={data}>
      <div className="flex h-screen">
        <Page />
        <aside className="flex w-[400px] shrink-0 flex-col border-s border-line-seam bg-layer-card" data-testid="voice-case-list">
          <ArtifactCommentsPanel />
        </aside>
      </div>
    </ArtifactCommentsProvider>
  );
}

export function ArtifactCommentVoiceCase({ caseId }: { caseId: CaseId }) {
  const [primed] = useState(() => {
    primeDictation();
    return true;
  });
  return (
    <main className="font-display" data-visual-case={caseId} data-primed={primed}>
      {caseId.startsWith("components.artifacts.comment-voice.desktop")
        ? <Desktop />
        : <Phone selection={caseId.startsWith("components.artifacts.comment-voice.phone-selection")} />}
    </main>
  );
}
