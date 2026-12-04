import { useEffect, useState } from "react";
import { Drawer, DrawerContent } from "@botiverse/raft-ui";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactViewerData } from "@botiverse/raft-shared";
import ArtifactCommentsPanel from "../src/apps/artifacts/ArtifactCommentsPanel";
import { ArtifactCommentsProvider } from "../src/apps/artifacts/ArtifactCommentsContext";
import { ArtifactFilesPanel } from "../src/apps/artifacts/ArtifactFilesPanel";
import { ArtifactPhoneTalkProvider } from "../src/apps/artifacts/ArtifactPhoneTalkBar";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";

// #proj-workspace:#434: an Artifact's comment list and Files panel as the phone's bottom sheets,
// laid out as ArtifactSurface's CommentsSheet and FilesSheet lay them out, on the fake data source
// (two comments on the launch plan, with the phone's talk bar at the sheet's foot; the bundle
// report's files). The sheet is one surface from its grab handle down: the panel, its head and its
// foot paint nothing of their own over the sheet's.

export const ARTIFACT_COMMENTS_SHEET_CASE_IDS = [
  "components.artifacts.comments-sheet.phone",
  "components.artifacts.comments-sheet.phone.dark",
  "components.artifacts.files-sheet.phone.dark",
] as const;
type CaseId = (typeof ARTIFACT_COMMENTS_SHEET_CASE_IDS)[number];

function noop() {}

function useViewerData(id: string): ArtifactViewerData | null {
  const [data, setData] = useState<ArtifactViewerData | null>(null);
  useEffect(() => {
    setArtifactSourceForTests(fakeArtifactSource);
    let live = true;
    void fakeArtifactSource.viewer({ id: asArtifactId(id), version: null }).then((result) => {
      if (live && result.status === "ok") setData(result.data);
    });
    return () => {
      live = false;
    };
  }, [id]);
  return data;
}

/** A page under the sheet, as the Artifact's page is there. */
function Page() {
  return (
    <div className="min-h-screen bg-layer-canvas px-6 pt-20 text-foreground">
      <h1 className="text-title1 font-bold">Launch plan</h1>
      <p className="mt-3 text-body">Everything we need before the public beta opens next week.</p>
    </div>
  );
}

function CommentsSheet() {
  const data = useViewerData("pt_fake-launch-plan");
  if (!data) return <Page />;
  return (
    <ArtifactCommentsProvider data={data}>
      {/* A phone has the talk bar: the sheet's foot is its sheet bar, not the list's own composer. */}
      <ArtifactPhoneTalkProvider data={data} enabled onOpenVersions={noop}>
        <Page />
        <Drawer open>
          <DrawerContent aria-label="Comments" data-testid="artifact-page-comments-sheet">
            <div className="flex h-[max(70dvh,15rem)] min-h-0 flex-col">
              <ArtifactCommentsPanel onClose={noop} />
            </div>
          </DrawerContent>
        </Drawer>
      </ArtifactPhoneTalkProvider>
    </ArtifactCommentsProvider>
  );
}

function FilesSheet() {
  const data = useViewerData("pt_fake-bundle-report");
  if (!data) return <Page />;
  return (
    <>
      <Page />
      <Drawer open>
        <DrawerContent aria-label="Files" data-testid="artifact-page-files-sheet">
          <div className="flex max-h-[max(70dvh,15rem)] min-h-0 flex-col">
            <ArtifactFilesPanel data={data} onClose={noop} onDownloadAll={noop} jump={null} closeOnOpen />
          </div>
        </DrawerContent>
      </Drawer>
    </>
  );
}

export function ArtifactCommentsSheetCase({ caseId }: { caseId: CaseId }) {
  return (
    <main className="font-display" data-visual-case={caseId}>
      {caseId === "components.artifacts.files-sheet.phone.dark" ? <FilesSheet /> : <CommentsSheet />}
    </main>
  );
}
