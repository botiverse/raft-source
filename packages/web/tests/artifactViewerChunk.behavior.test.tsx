import "./helpers/domSetup";
import { describe, expect, it } from "vitest";

import {
  loadArtifactFrame,
  loadArtifactViewer,
  loadArtifactViewerHost,
  loadedArtifactFrame,
  loadedArtifactViewer,
  loadedArtifactViewerHost,
  preloadArtifactFrameCode,
  preloadArtifactViewerCode,
} from "../src/apps/artifacts/artifactViewerChunk";

describe("artifactViewerChunk shared preload", () => {
  it("resolves and caches viewer host, viewer, and frame components so lazy wrappers skip Suspense once preloaded", async () => {
    preloadArtifactViewerCode(true);
    const [hostMod, viewerMod, frameMod] = await Promise.all([
      loadArtifactViewerHost(),
      loadArtifactViewer(),
      loadArtifactFrame(),
    ]);

    expect(loadedArtifactViewerHost()).toBe(hostMod.default);
    expect(loadedArtifactViewer()).toBe(viewerMod.default);
    expect(loadedArtifactFrame()).toBe(frameMod.default);
  });

  it("populates the frame component cache on standalone frame preload", async () => {
    preloadArtifactFrameCode();
    const frameMod = await loadArtifactFrame();
    expect(loadedArtifactFrame()).toBe(frameMod.default);
  });
});
