import { getEmbedMode } from "../embed";
import { hasRaftHostEventBridge } from "./hostBridge";
import { isNativeOnboardingPath, readNativeOnboardingGeneration } from "./nativeOnboarding";

/**
 * True when this document is running inside one of Raft's own native app
 * WebViews (mobile or desktop) — whether it entered via the layout-embed
 * contract (`?embed=raft-settings-v1`), carries the document-start `RaftHost`
 * bridge (`window.RaftHost`), or is on the app-only native onboarding route
 * (`/s/:slug/onboarding?generation=…`).
 *
 * Distinct from `isHostShell()` in `../embed.ts`: `isHostShell()` governs
 * layout chrome ownership (`embed=raft-settings-v1&shell=host`), whereas this
 * helper answers "is this document already inside a Raft native app?" so
 * browser-only prompts (in-app browser guide, open-in-app offers, desktop app
 * banner, PWA install prompts) stay off inside every Raft native WebView —
 * including full-screen native WebViews such as mobile onboarding.
 */
export function isRaftNativeWebView(): boolean {
  if (typeof window === "undefined") return false;
  if (getEmbedMode().embedded || hasRaftHostEventBridge()) return true;
  const pathname = typeof window.location?.pathname === "string" ? window.location.pathname : "";
  const search = typeof window.location?.search === "string" ? window.location.search : "";
  return isNativeOnboardingPath(pathname) && readNativeOnboardingGeneration(search) !== null;
}
