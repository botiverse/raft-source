import { Suspense, lazy } from "react";
import { useDownloadsPanel } from "./downloadsPanelStore";

// The Downloads panel (#triage:#786) is only in Raft Desktop and only while open: its code loads the first time it
// opens, never with the app's first screen.
const DownloadsPanel = lazy(() => import("./DownloadsPanel").then((module) => ({ default: module.DownloadsPanel })));

export function DownloadsPanelGate() {
  const { open } = useDownloadsPanel();
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <DownloadsPanel />
    </Suspense>
  );
}
