import { StrictMode, useCallback, useLayoutEffect, useMemo } from "react";
import ReactDOM from "react-dom/client";
import { TooltipProvider } from "@botiverse/raft-ui";
import { AppThemeProvider } from "../theme/AppThemeProvider";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { IntlProviderWrapper } from "../i18n/IntlProviderWrapper";
import LocalizedToastProvider from "../components/LocalizedToastProvider";
import { preloadInitialLocaleMessages } from "../i18n/preloadLocaleMessages";
import { RootErrorBoundary } from "../components/errors/RootErrorBoundary";
import { NewWebVersionBanner } from "../components/errors/NewWebVersionBanner";
import { assertOfflineBundleStart } from "../utils/offlineBundleHost";
import { installAppUpdateGate } from "../utils/appUpdateGate";
import { installWebVersionCheck } from "../utils/webVersionCheck";
import { installGlobalClientErrorReporters } from "../utils/clientErrorTrace";
import { installExternalTranslationGuard } from "../utils/externalTranslationGuard";
import { trackVisualViewport } from "../utils/visualViewport";
import { installMachineInfo } from "../observability/machineInfo";
import { startWebVitals } from "../observability/webVitals";
import "../buildIdentity";
import { markBootMilestone, startBootTiming } from "./bootTiming";
import { handoffToFullApp, parseCanonicalArtifactBootPath } from "./bootRouteDecision";
import { artifactPagePath, artifactPermalinkTarget, PublicArtifactPage } from "../apps/artifacts/public";

const TOOLTIP_DELAY_MS = 600;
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

function OfflineBundleStartGate() {
  assertOfflineBundleStart();
  return null;
}

function PublicArtifactBootRoot({ id, version }: { id: string; version: string | undefined }) {
  useLayoutEffect(() => markBootMilestone("mounted"), []);
  const handoff = useCallback(() => {
    handoffToFullApp(id);
  }, [id]);
  const handleSettled = useCallback(() => {
    markBootMilestone("content");
  }, []);
  const reader = useMemo(() => ({ kind: "visitor" as const, onSignIn: handoff }), [handoff]);

  return (
    <AppThemeProvider>
      <TooltipProvider delay={TOOLTIP_DELAY_MS}>
        <LocaleProvider>
          <IntlProviderWrapper>
            <LocalizedToastProvider>
              <div className="flex min-h-0 flex-1 flex-col">
                <PublicArtifactPage
                  id={id}
                  version={version}
                  reader={reader}
                  onUnavailable={handoff}
                  onSettled={handleSettled}
                />
              </div>
              <NewWebVersionBanner />
            </LocalizedToastProvider>
          </IntlProviderWrapper>
        </LocaleProvider>
      </TooltipProvider>
    </AppThemeProvider>
  );
}

/**
 * Lightweight boot entry for anonymous canonical Artifact URLs (`/artifacts/:id`).
 * Carries error boundary, telemetry, version check, locale catalogs, and Porthole
 * rendering without loading workspace stores, router, sockets, or markdown editors.
 * Signing in or hitting a non-public Artifact hands off to the full app via a full reload.
 */
export function startPublicArtifactBoot(): void {
  const initialParsed = parseCanonicalArtifactBootPath(window.location.pathname);
  if (!initialParsed) {
    handoffToFullApp("*");
    return;
  }
  const target = artifactPermalinkTarget(initialParsed.id, initialParsed.version);
  if (target) {
    const short = artifactPagePath(target.id, target.version);
    if (short !== window.location.pathname.replace(/\/$/, "")) {
      window.history.replaceState(window.history.state, "", `${short}${window.location.search}${window.location.hash}`);
    }
  }
  const parsed = parseCanonicalArtifactBootPath(window.location.pathname) ?? initialParsed;

  const e2eHooksReady = import.meta.env.VITE_E2E === "true"
    ? import("../testHooks").then(() => {}, (error: unknown) => {
      console.error("[e2e] window.__SLOCK_E2E__ hooks failed to load; rendering without them", error);
    })
    : null;

  installAppUpdateGate();
  installWebVersionCheck();
  trackVisualViewport();
  installExternalTranslationGuard();
  startBootTiming(window.location, { bootEntry: "public" });
  startWebVitals(window.location, { bootEntry: "public" });
  installGlobalClientErrorReporters();
  installMachineInfo();

  const renderRoot = () => {
    markBootMilestone("locale");
    ReactDOM.createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <RootErrorBoundary>
          <OfflineBundleStartGate />
          <PublicArtifactBootRoot id={parsed.id} version={parsed.version} />
        </RootErrorBoundary>
      </StrictMode>
    );
  };

  const initialLocaleReady = preloadInitialLocaleMessages();
  const initialStylesReady = stylesheetsReady();
  const startRoot = () => (initialLocaleReady || initialStylesReady
    ? void Promise.all([initialLocaleReady, initialStylesReady]).then(renderRoot)
    : renderRoot());

  if (e2eHooksReady) {
    void e2eHooksReady.then(startRoot);
  } else {
    startRoot();
  }
}
