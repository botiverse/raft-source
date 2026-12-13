import "./index.css";
import {
  isAnonymousCanonicalArtifactBoot,
  safeLocalStorage,
  safeSessionStorage,
} from "./boot/bootRouteDecision";

// Single index.html entry: synchronously branch anonymous canonical Artifact visits
// (`/artifacts/<id>`) into the lightweight PublicArtifactPage entry while all signed-in
// and workspace visits boot the full app directly (modulepreloaded in <head>).
const useLightweightPublicArtifact = isAnonymousCanonicalArtifactBoot(
  window.location,
  safeLocalStorage(),
  safeSessionStorage(),
  {
    isDesktopHost: Boolean((window as unknown as { raftDesktop?: unknown }).raftDesktop),
    useFakeArtifacts: import.meta.env.DEV === true && import.meta.env.VITE_ARTIFACTS_SOURCE === "fake",
  },
);

if (useLightweightPublicArtifact) {
  void import("./boot/publicArtifactEntry").then(({ startPublicArtifactBoot }) => startPublicArtifactBoot());
} else {
  void import("./boot/fullAppEntry").then(({ startFullAppBoot }) => startFullAppBoot());
}
