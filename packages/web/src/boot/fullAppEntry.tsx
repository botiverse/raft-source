import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { installGlobalClientErrorReporters } from "../utils/clientErrorTrace";
import { preloadInitialLocaleMessages } from "../i18n/preloadLocaleMessages";
import { AppProviders } from "../AppProviders";
import { WindowControlsOverlayShell } from "../components/topbar/windowControlsOverlay";
import App from "../App";
import ServiceWorkerNavigationBridge from "../components/pwa/ServiceWorkerNavigationBridge";
import { registerPushServiceWorker, supportsPushNotifications } from "../utils/pushNotifications";
import { assertOfflineBundleStart } from "../utils/offlineBundleHost";
import { installExternalTranslationGuard } from "../utils/externalTranslationGuard";
import { RootErrorBoundary } from "../components/errors/RootErrorBoundary";
import { installAppUpdateGate } from "../utils/appUpdateGate";
import "../utils/reloadSafety";
import { installWebVersionCheck } from "../utils/webVersionCheck";
import { NewWebVersionBanner } from "../components/errors/NewWebVersionBanner";
import { ServiceNoticeBanner } from "../components/errors/ServiceNoticeBanner";
import { installServiceProbe } from "../store/serviceNotice";
import { probePrimary } from "../api/primaryProbe";
import "../buildIdentity";
import { trackVisualViewport } from "../utils/visualViewport";
import { installViewSwitchTracking } from "../observability/viewSwitchSpan";
import { installMachineInfo } from "../observability/machineInfo";
import { startWebJank } from "../observability/webJank";
import { startWebMemory } from "../observability/webMemory";
import { startWebVitals } from "../observability/webVitals";
import { captureLandingPage } from "../analytics/publicVisits";
import { rememberSignupCampaign } from "../analytics/signupCampaign";
import { noteDeviceLoginLanding } from "../analytics/deviceLogin";
import { captureMessageLinkLanding } from "../utils/messageLinkLanding";
import { captureMessageNotFoundBoot, noteServerSwitch } from "../utils/messageNotFoundTrace";
import { applyBootServerTheme } from "../theme/serverTheme";
import { startFirstScreen, startSessionBoot } from "./appBoot";
import { markBootMilestone, startBootTiming } from "./bootTiming";
import { consumeFullAppHandoff } from "./bootRouteDecision";
import { shortenArtifactAddress } from "./openArtifactFromDevice";
import { flushLocalTables } from "../store/localTables/persistence";
import { startOfflineSession } from "../store/offlineSession";
import { useAuthStore } from "../store/authStore";
import { useServerStore } from "../store/serverStore";

// index.html puts the app stylesheet after the boot frame so it does not hold
// the first paint; wait for it here instead, so the first render is styled.
const STYLESHEET_WAIT_MAX_MS = 3000;

function stylesheetsReady(): Promise<void> | null {
  const loading = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))
    .filter((link) => !link.sheet);
  if (loading.length === 0) return null;
  return Promise.race([
    Promise.all(loading.map((link) => new Promise<void>((resolve) => {
      link.addEventListener("load", () => resolve(), { once: true });
      link.addEventListener("error", () => resolve(), { once: true });
    }))).then(() => undefined),
    new Promise<void>((resolve) => {
      setTimeout(resolve, STYLESHEET_WAIT_MAX_MS);
    }),
  ]);
}

// A host injection that is present but invalid is a failed offline start: show the
// root error screen instead of running as an ordinary page. The host's own
// timeout then falls back to the last good bundle.
function OfflineBundleStartGate() {
  assertOfflineBundleStart();
  return null;
}

export function startFullAppBoot(): void {
  // Local dev tools must be installed before React's first render. Gate the render
  // on them rather than using top-level await: any TLA in the module graph makes
  // Rolldown turn off common-chunk merging for the whole production build.
  const localDevToolsReady = import.meta.env.DEV
    ? import("../devtools/localReactDevTools").then(({ installLocalReactDevTools }) => installLocalReactDevTools())
    : null;

  const e2eHooksReady = import.meta.env.VITE_E2E === "true"
    ? import("../testHooks").then(() => {}, (error: unknown) => {
      console.error("[e2e] window.__SLOCK_E2E__ hooks failed to load; rendering without them", error);
    })
    : null;

  const fakeArtifactsReady = import.meta.env.DEV === true && import.meta.env.VITE_ARTIFACTS_SOURCE === "fake"
    ? import("../apps/artifacts").then(({ installFakeArtifactSourceForDev }) => installFakeArtifactSourceForDev())
      .catch((error: unknown) => { console.error("[artifacts] the fake data source failed to load", error); })
    : null;

  if (supportsPushNotifications()) {
    void registerPushServiceWorker();
  }

  installAppUpdateGate();
  installWebVersionCheck();
  // While the "Raft is temporarily unavailable" notice shows, a light probe clears it after recovery (#proj-deploy:#50).
  installServiceProbe(probePrimary);
  trackVisualViewport();
  installExternalTranslationGuard();
  shortenArtifactAddress(window.location, window.history);
  captureLandingPage();
  rememberSignupCampaign();
  noteDeviceLoginLanding();
  captureMessageLinkLanding();
  captureMessageNotFoundBoot();
  useServerStore.subscribe((state, previous) => {
    if (previous.current && state.current?.id !== previous.current.id) noteServerSwitch();
  });
  applyBootServerTheme(window.location.pathname);
  const handoff = consumeFullAppHandoff();
  const bootEntry = handoff.wasHandoff ? "full_handoff" : "full";
  startBootTiming(window.location, { bootEntry });
  startWebVitals(window.location, { bootEntry });
  startWebJank();
  startWebMemory();
  const localTablesHydrated = startSessionBoot(window.location);
  startOfflineSession(useAuthStore.subscribe, useAuthStore.getState, localTablesHydrated);
  window.addEventListener("pagehide", flushLocalTables);
  startFirstScreen();
  installGlobalClientErrorReporters();
  installViewSwitchTracking();
  installMachineInfo();

  const renderRoot = () => {
    markBootMilestone("locale");
    ReactDOM.createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <RootErrorBoundary>
          <OfflineBundleStartGate />
          <AppProviders insideRouter={<ServiceWorkerNavigationBridge />}>
            <WindowControlsOverlayShell>
              <App />
            </WindowControlsOverlayShell>
            <NewWebVersionBanner />
            <ServiceNoticeBanner />
          </AppProviders>
        </RootErrorBoundary>
      </StrictMode>
    );
  };

  const initialLocaleReady = preloadInitialLocaleMessages();
  const initialStylesReady = stylesheetsReady();
  const startRoot = () => (initialLocaleReady || initialStylesReady
    ? void Promise.all([initialLocaleReady, initialStylesReady]).then(renderRoot)
    : renderRoot());

  if (localDevToolsReady || e2eHooksReady || fakeArtifactsReady) {
    void Promise.all([localDevToolsReady, e2eHooksReady, fakeArtifactsReady]).then(startRoot);
  } else {
    startRoot();
  }
}
