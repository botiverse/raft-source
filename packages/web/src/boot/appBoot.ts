/**
 * What every app entry starts before its first render, so the two entries
 * cannot drift apart: the web's (main.tsx) and Raft Desktop's
 * (apps/desktop/frontend/src/main.tsx), which mounts the same App but is an
 * entry of its own. Anything that only fits one of them stays in that entry.
 */
import { preloadArtifactsDashboardForRoute } from "../apps/artifacts";
import { preloadSavedPanelForRoute } from "../components/saved/savedPanelChunk";
import { preloadTasksPageForRoute } from "../components/task/tasksPage/tasksPageChunk";
import { preloadComputersRackForRoute } from "../features/computer/computersRackChunk";
import { preloadMembersPageForRoute } from "../features/members/membersPageChunk";
import { preloadThreadPanelForLocation } from "../features/thread/threadPanelChunk";
import { preloadThreadsInboxForRoute } from "../features/thread/threadsInboxChunk";
import { preloadLandingPageForLocation, preloadPublicServerPageEarly, preloadSignInPageEarly } from "../pages/landingPages";
import { refreshExpiredTokenAtBoot, useAuthStore } from "../store/authStore";
import { hydrateLocalTables } from "../store/localTables/persistence";
import { localTableSession, startMeWriter } from "../store/localTables/storeWriters";
import { requestServerListEarly } from "../store/serverStore";
import { followSignedInUser } from "../store/signedInUser";
import { applyBootServerTheme } from "../theme/serverTheme";
import { onStoredSessionRejected } from "../utils/authSessionPolicy";
import { observePreBundleBootRefreshTrace } from "../utils/webHttpClientTrace";
import { RUNTIME_API_BASE } from "../runtimeEndpoints";
import { readBootRefreshHandle } from "./bootRefresh";
import { isBootTimingReported, markBootMilestone, markBootTablesRestored } from "./bootTiming";
import { armFirstScreenGate, openFirstScreenGate } from "./deferredUi";
import { fetchDeferredUiAfterFirstScreen } from "./deferredUiStart";
import { openArtifactFromDevice, startArtifactPermalink } from "./openArtifactFromDevice";
import { openServerFromDevice } from "./openServerFromDevice";
import { startCachedFirstPaint } from "./cachedFirstPaint";
import { bootRequestsServerListEarly, isAuthHandoffPage } from "./serverFrame";
import { noteLocalTablesHydrationPromise } from "./localTablesReadiness";
import { tryHydrateServerViewFromBootstrapSnapshot } from "./serverViewBootstrap";

/**
 * The session and the first requests: what the device kept, the server and
 * conversation the address names, an expired token refreshed first, the code
 * the address needs. Resolves when the device's tables are back.
 */
export function startSessionBoot(location: Location): Promise<unknown> {
  applyBootServerTheme(location.pathname);
  // The messages store reads replies for whoever the auth store has signed in,
  // from before the first request (store/signedInUser.ts).
  followSignedInUser();
  // A secondary desktop server view can receive the verified session & server
  // list synchronously from main-process memory so its first screen starts now.
  const hydratedFromSnapshot = tryHydrateServerViewFromBootstrapSnapshot(location);
  // The local tables (store/localTables): the stored session's are put back from
  // the device, and the person's own row follows the auth store from now on.
  // Its callers wait for the moment only; the row count is boot timing's.
  const localTablesHydrated = hydrateLocalTables(localTableSession());
  // Boot timing's tables_ms and its coarse row bucket; beside the boot, not in its way.
  void localTablesHydrated.then(markBootTablesRestored, () => {});
  // Secondary server views wait on the same moment (boot/localTablesReadiness).
  noteLocalTablesHydrationPromise(localTablesHydrated);
  // A server link opens its server from them, before GET /servers answers.
  if (!hydratedFromSnapshot) void openServerFromDevice(location, localTablesHydrated);
  // Raft Desktop's cached first paint (boot/cachedFirstPaint), step 0: reads its kept page, reports only.
  startCachedFirstPaint(location, localTablesHydrated);
  // A page that opens on a non-home core route (Computers, Tasks, Activity,
  // Artifacts, Saved, Members) starts its code now, alongside the first
  // requests, not once MainLayout has rendered.
  preloadComputersRackForRoute(location.pathname);
  preloadTasksPageForRoute(location.pathname);
  preloadThreadsInboxForRoute(location.pathname);
  preloadArtifactsDashboardForRoute(location.pathname);
  preloadSavedPanelForRoute(location.pathname);
  preloadMembersPageForRoute(location.pathname);
  // A link to a landing page (sign-in setup, an invite, a reset email...) starts that page's code now too.
  preloadLandingPageForLocation(location);
  // No stored session, or `/auth/me` turns it down: the sign-in page's code too
  // (not on a Public Server page, whose Sign in starts it; a signed-in boot never downloads it).
  // Not waited for: it races the locale and styles the first render waits for;
  // still on its way then, the page draws its frame until it lands (SignInPageFrame.tsx).
  preloadSignInPageEarly(location, !!useAuthStore.getState().accessToken);
  // The same two moments at a server's address: the Public Server page is that visitor's first screen.
  preloadPublicServerPageEarly(location, !!useAuthStore.getState().accessToken);
  // Only the boot's restore: a later /auth/me 401 (a recovery check) is usually refreshed away.
  onStoredSessionRejected(() => {
    onStoredSessionRejected(() => {});
    if (useAuthStore.getState().user) return;
    preloadSignInPageEarly(location, false);
    preloadPublicServerPageEarly(location, false);
  });
  // So does an address with a thread open: the thread panel is deferred (features/thread/threadPanelChunk.ts).
  preloadThreadPanelForLocation(location);
  // An expired access token held every early request until refresh, /auth/me
  // and the server list had run one after another (+1.7 s median for a third of
  // boots). Refresh now, then send them alongside /auth/me: a canonical Artifact
  // link's `open` too, and the list its page enters the server from.
  if (!isAuthHandoffPage(location)) {
    observePreBundleBootRefreshTrace(readBootRefreshHandle(), RUNTIME_API_BASE);
    if (!hydratedFromSnapshot) {
      void refreshExpiredTokenAtBoot().then((refreshed) => {
        if (!refreshed) return;
        void openServerFromDevice(location, localTablesHydrated);
        const openedArtifact = openArtifactFromDevice(location);
        if (bootRequestsServerListEarly(location) || openedArtifact) requestServerListEarly();
      });
    }
  }
  // A canonical Artifact link starts its page, and its one call (`open`) with the stored token, alongside /auth/me.
  startArtifactPermalink(location);
  startMeWriter(useAuthStore.subscribe);
  return localTablesHydrated;
}

const FIRST_SCREEN_GATE_FALLBACK_MS = 4_000;

export function startFirstScreen(): void {
  // First-screen-optional requests wait for the content milestone; a load that
  // shows no conversation lets them go after this.
  armFirstScreenGate();
  // Its content milestone: the first conversation's first page is in. Then the
  // UI kept out of the first download is fetched (boot/deferredUi); a load that
  // shows no conversation fetches it after a while anyway.
  // A load reported earlier (a landing that isn't a conversation reports at
  // its frame, a hidden tab when hidden) still opens the first-screen gate when
  // a conversation's first page comes in.
  fetchDeferredUiAfterFirstScreen(() => {
    if (!isBootTimingReported()) markBootMilestone("content");
  });
  setTimeout(openFirstScreenGate, FIRST_SCREEN_GATE_FALLBACK_MS);
}
