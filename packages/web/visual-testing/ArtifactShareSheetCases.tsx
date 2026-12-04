import { useEffect, useState } from "react";
import { ToastProvider } from "@botiverse/raft-ui";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactViewerData } from "@botiverse/raft-shared";

import { ArtifactShareSheet } from "../src/apps/artifacts/ArtifactShareMenu";
import { ArtifactSurfaceProvider } from "../src/apps/artifacts/ArtifactSurface";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { setArtifactsEmbedOrigin } from "../src/store/artifactsEmbedOrigin";
import { useServerStore } from "../src/store/serverStore";

// #proj-workspace:#435: the phone Share drawer for a single-file PDF Artifact
// (which shows "Send file to other apps" right under "Share to other apps") and
// for an HTML Artifact (which stays link-only, showing "Share to other apps"
// without "Send file to other apps"). Headless Chromium lacks Web Share, so the
// fixture installs stub navigator.share / navigator.canShare while mounted.

export const ARTIFACT_SHARE_SHEET_CASE_IDS = [
  "components.artifacts.share-sheet.phone.pdf",
  "components.artifacts.share-sheet.phone.html",
] as const;
type CaseId = (typeof ARTIFACT_SHARE_SHEET_CASE_IDS)[number];

function noop() {}

function primeShareSheetEnvironment(): () => void {
  const shareDesc = Object.getOwnPropertyDescriptor(window.navigator, "share");
  const canShareDesc = Object.getOwnPropertyDescriptor(window.navigator, "canShare");
  Object.defineProperty(window.navigator, "share", {
    configurable: true,
    value: async () => {},
  });
  Object.defineProperty(window.navigator, "canShare", {
    configurable: true,
    value: (data?: ShareData) => Boolean(data?.files && data.files.length > 0),
  });
  useServerStore.setState({
    current: { id: "server-acme", slug: "acme", name: "Acme", avatarUrl: null, role: "owner" } as never,
  });
  setArtifactsEmbedOrigin("https://embed.raftusercontent.com");
  setArtifactSourceForTests(fakeArtifactSource);
  return () => {
    if (shareDesc) Object.defineProperty(window.navigator, "share", shareDesc);
    else Reflect.deleteProperty(window.navigator, "share");
    if (canShareDesc) Object.defineProperty(window.navigator, "canShare", canShareDesc);
    else Reflect.deleteProperty(window.navigator, "canShare");
  };
}

function useViewerData(id: string): ArtifactViewerData | null {
  const [data, setData] = useState<ArtifactViewerData | null>(null);
  useEffect(() => {
    const restore = primeShareSheetEnvironment();
    let live = true;
    void fakeArtifactSource.viewer({ id: asArtifactId(id), version: null }).then((result) => {
      if (live && result.status === "ok") setData(result.data);
    });
    return () => {
      live = false;
      restore();
    };
  }, [id]);
  return data;
}

/** A page under the sheet, as the Artifact's page is there. */
function Page({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="min-h-screen bg-layer-canvas px-6 pt-20 text-foreground">
      <h1 className="text-title1 font-bold">{title}</h1>
      <p className="mt-3 text-body text-ink-2">{subtitle}</p>
    </div>
  );
}

function ShareSheet({ artifactId, subtitle }: { artifactId: string; subtitle: string }) {
  const data = useViewerData(artifactId);
  if (!data) {
    return <Page title={artifactId === "pt_fake-contract" ? "Vendor contract" : "Daemon bundle report"} subtitle={subtitle} />;
  }
  return (
    <ToastProvider>
      <ArtifactSurfaceProvider
        data={data}
        shownKey={`${data.card.id}@${data.card.version}`}
        onDeleted={noop}
        kind="page"
        phone
        fit="sheet"
        initialShareOpen
        onPickVersion={noop}
        onShowLatest={noop}
      >
        <Page title={data.card.title} subtitle={subtitle} />
        <ArtifactShareSheet />
      </ArtifactSurfaceProvider>
    </ToastProvider>
  );
}

export function ArtifactShareSheetCase({ caseId }: { caseId: CaseId }) {
  const isPdf = caseId === "components.artifacts.share-sheet.phone.pdf";
  return (
    <main className="font-display" data-visual-case={caseId}>
      <ShareSheet
        artifactId={isPdf ? "pt_fake-contract" : "pt_fake-bundle-report"}
        subtitle={isPdf ? "6 pages · PDF document" : "Interactive HTML report · 2 files"}
      />
    </main>
  );
}
