import { useMemo, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { DesktopWebPreviewBounds, DesktopWebPreviewTabIntent, DesktopWebPreviewTabList, DesktopWebPreviewTabState, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { Route, Routes } from "react-router-dom";
import MainLayout from "../src/components/layout/MainLayout";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { applyRailPlacesResponse, resetRailPlacesForTests, showUnavailableRailApp } from "../src/store/railPlacesStore";
import { useUIStore } from "../src/store/uiStore";
import { setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// The person's places on the desktop rail (task #415 step 2): the real
// MainLayout on the fixture server, its rail drawn from places primed into
// railPlacesStore as GET /servers/:id/sidebar-order answers them: Tasks,
// Members, Computers, Apps, then the Apps Stamp, Notes and Linear (Raft's own
// and Apps as equals), with Figma installed and not on the list.
// `.more`: a 500px window, too short for every place; the case's interaction
// opens More (the places that didn't fit, in order, then More places and Edit
// navigation bar). `.help` (light and `.help.dark`): Help & resources opened
// from Help above Settings. `.edit`: Edit navigation bar opened from More.
// `.unavailable`: Notes clicked after it stopped being usable:
// the main area's empty state, nothing on the rail selected. `.rail` (light and `.dark`): the rail in a
// conversation, Chat selected; an App's place is never selected in this step
// and, on the web, ends in ↗.
//
// Step 3 (an App in the main area, Raft Desktop on a shell with rail-owned
// browsers: `list.railTabs`, stubbed here): `.app` (light and `.app.dark`):
// Stamp's page fills the area right of the rail, no sidebar, Stamp's item
// selected. The page is the shell's native view, laid over the placeholder at
// the bounds the web reports; here a stand-in page is drawn there.
// `.app.menu`: Stamp's right-click menu over it (Reload, Copy link, App
// details, then the list's actions). `.app.back`: Chat clicked from Stamp's
// page: the conversation with its sidebar back, as it was left (expanded).
// `.icons` (light and `.icons.dark`): Stamp's icon has transparent corners and
// loads (the icon alone, no plate), Notes's fails to load and Linear has none
// (initials on the sticker). `.edit.short`: Edit navigation bar in a 500px
// window, whose list scrolls under the head. `.app.offorigin` (light and
// `.app.offorigin.dark`): the App sent its page to a sign-in on another site:
// the domain header above it (Back to Stamp, the host). `.app.prompt`: the
// App's page asks for the microphone: the prompt above it.
// `.app.offorigin.long`: an 800px window, an http host too long for the
// head and an App with a long name: the name shrinks first, the host loses
// its start (its end stays), Not secure before it.
// `.monochrome` (light and `.monochrome.dark`, #proj-apps:#152): Apps with a
// monochrome icon on the web rail: Stamp's and Linear's are drawn in the item's
// colour, Stamp's corner cut away under the ↗ (its mask intersected with the
// cut-out's); Notes's monochrome icon fails to load (simulated: an address on
// another origin, which the fixture host aborts; a CDN that sends no
// Access-Control-Allow-Origin fails the same preload): its logo instead.
// `.monochrome.more`: a 500px
// window with More open: Linear's and Figma's at More's icon size, muted like
// Raft's own. `.monochrome.edit`: Edit navigation bar, at its rows' icon size.
// `.app.monochrome` (light and dark): Raft Desktop, Stamp's page in the main
// area: its monochrome icon on the selected sticker.
// `.app.opening` (light and `.app.opening.dark`, #proj-workspace:#441): the
// shell holds Stamp's page hidden until its first document (`opening`): its
// place says Opening Stamp under the spinner. `.app.offorigin.loading` (light
// and dark): off the App's origin while the page loads: the loading line
// along the head's bottom edge.

const slug = fixtureData.server.slug;
const SERVER_ID = fixtureData.server.id;
const CHANNEL_PATH = `/s/${slug}/channel/channel-home`;

const app = (clientId: string, name: string, iconUrl: string | null = null) => ({ clientId, name, iconUrl, monochromeIconUrl: null as string | null, homepageUrl: `https://${name.toLowerCase()}.example.com/` });
const STAMP = app("a0000000-0000-4000-8000-000000000001", "Stamp");
const NOTES = app("a0000000-0000-4000-8000-000000000002", "Notes");
const LINEAR = app("a0000000-0000-4000-8000-000000000003", "Linear");
const FIGMA = app("a0000000-0000-4000-8000-000000000004", "Figma");

// A round logo on a transparent square: its corners show whatever is behind the icon.
const ROUND_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="19" fill="#e5484d"/><path d="M12 21l6 6 11-13" stroke="#fff" stroke-width="4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>')}`;

/**
 * Monochrome icons as the server stores them (#proj-apps:#152): white with the shape's alpha, the shape inside the
 * centred 5/6 of the square (2 of 24 units clear a side), drawn with 2-unit strokes like Raft's own icons.
 */
const monochromeIcon = (shape: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${shape}</svg>`)}`;
const STAMP_MONOCHROME = monochromeIcon('<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M8 12.5l2.5 2.5 5.5-6"/>');
const LINEAR_MONOCHROME = monochromeIcon('<path d="M4 20L20 4"/><path d="M4 13l7 7"/><path d="M11 4l9 9"/>');
const FIGMA_MONOCHROME = monochromeIcon('<circle cx="12" cy="12" r="8"/><path d="M12 4v16M4 12h16"/>');
/**
 * Notes's monochrome icon fails to load: an address on another origin, which the fixture host aborts. It stands for a
 * CDN that sends no Access-Control-Allow-Origin (cdn.raft.build before raft-cdn-worker#17), whose CORS preload fails
 * the same way.
 */
const NOTES_MONOCHROME_UNREADABLE = "https://cdn.example.test/integration-logos/a0000000-0000-4000-8000-000000000002/0123456789abcdef0123456789abcdef.webp";

export const RAIL_PLACES_CASE_IDS = [
  "screens.rail.places.rail",
  "screens.rail.places.rail.dark",
  "screens.rail.places.more",
  "screens.rail.places.help",
  "screens.rail.places.help.dark",
  "screens.rail.places.edit",
  "screens.rail.places.edit.short",
  "screens.rail.places.unavailable",
  "screens.rail.places.app",
  "screens.rail.places.app.dark",
  "screens.rail.places.app.menu",
  "screens.rail.places.app.back",
  "screens.rail.places.app.offorigin",
  "screens.rail.places.app.offorigin.dark",
  "screens.rail.places.app.offorigin.long",
  "screens.rail.places.app.opening",
  "screens.rail.places.app.opening.dark",
  "screens.rail.places.app.offorigin.loading",
  "screens.rail.places.app.offorigin.loading.dark",
  "screens.rail.places.app.prompt",
  "screens.rail.places.icons",
  "screens.rail.places.icons.dark",
  "screens.rail.places.monochrome",
  "screens.rail.places.monochrome.dark",
  "screens.rail.places.monochrome.more",
  "screens.rail.places.monochrome.edit",
  "screens.rail.places.app.monochrome",
  "screens.rail.places.app.monochrome.dark",
] as const;

type RailPlacesCaseId = (typeof RAIL_PLACES_CASE_IDS)[number];

export function isRailPlacesCase(caseId: string): caseId is RailPlacesCaseId {
  return (RAIL_PLACES_CASE_IDS as readonly string[]).includes(caseId);
}

const APP_PATH = `/s/${slug}/app/${STAMP.clientId}`;
const isAppCase = (caseId: RailPlacesCaseId) => caseId.startsWith("screens.rail.places.app");
const isIconsCase = (caseId: RailPlacesCaseId) => caseId.startsWith("screens.rail.places.icons");
const isMonochromeCase = (caseId: RailPlacesCaseId) => caseId.startsWith("screens.rail.places.monochrome") || caseId.startsWith("screens.rail.places.app.monochrome");

export function railPlacesCaseRoute(caseId: string): { path: string } {
  return { path: isRailPlacesCase(caseId) && isAppCase(caseId) ? APP_PATH : CHANNEL_PATH };
}

/** Where the shell would lay Stamp's native view: the bounds the placeholder reports, while the web presents it. */
let viewBounds: DesktopWebPreviewBounds | null = null;
let viewPresented = false;
const boundsListeners = new Set<() => void>();
const subscribeBounds = (listener: () => void) => {
  boundsListeners.add(listener);
  return () => {
    boundsListeners.delete(listener);
  };
};
const readBounds = () => (viewPresented ? viewBounds : null);
const changed = () => {
  for (const listener of boundsListeners) listener();
};

/** Raft Desktop's bridge on a shell that keeps rail-owned browsers, with a tab list in memory. */
/** Where the App's page is in an off-origin case: a sign-in the App sent it to. */
const OFF_ORIGIN_URL = "https://accounts.example.net/sign-in?client=stamp";
/** `.long`: an http sign-in on a host too long for the head, with a name too long for its button. */
const LONG_OFF_ORIGIN_URL = "http://accounts.google.com.sign-in.secure-identity-verification-service.account-recovery.evil-example.net/challenge";
const isOffOriginCase = (caseId: RailPlacesCaseId) => caseId.startsWith("screens.rail.places.app.offorigin");

const isOpeningCase = (caseId: RailPlacesCaseId) => caseId.startsWith("screens.rail.places.app.opening");

function installRailShell({ offOrigin, prompt, opening = false, loading = false }: { offOrigin: string | null; prompt: boolean; opening?: boolean; loading?: boolean }) {
  let stateHandler: ((state: DesktopWebPreviewTabState) => void) | null = null;
  let list: DesktopWebPreviewTabList = { revision: 1, browsers: [] };
  const tabs = {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {}, reload: () => {},
    setBounds: (bounds: DesktopWebPreviewBounds) => {
      viewBounds = bounds;
      changed();
    },
    setVisible: async () => null,
    onState: (handler: (state: DesktopWebPreviewTabState) => void) => {
      stateHandler = handler;
      return () => {
        stateHandler = null;
      };
    },
    answerPermission: () => {},
    list: {
      get: async () => list,
      dispatch: async (intent: DesktopWebPreviewTabIntent) => {
        if (intent.type === "open" && !list.browsers.some((each) => each.owner === intent.owner)) {
          list = { revision: (list.revision ?? 1) + 1, browsers: [...list.browsers, { owner: intent.owner, activeId: "stamp", tabs: [{ id: "stamp", url: offOrigin ?? intent.url, title: "Stamp", loading }] }] };
        }
        return list;
      },
      present: (owner: string | null, showing: boolean) => {
        viewPresented = owner !== null && showing;
        changed();
        // `.app.opening`: the shell holds the page until its first document (`opening` on the tab's state).
        if (opening && viewPresented) {
          setTimeout(() => stateHandler?.({ tabId: "stamp", url: "", title: "Stamp", canGoBack: false, canGoForward: false, loading: true, opening: true }), 0);
        }
        // `.app.prompt`: the App's page asks for the microphone (the shell's prompt on the tab's state).
        if (prompt && viewPresented) {
          setTimeout(() => stateHandler?.({
            tabId: "stamp", url: STAMP.homepageUrl, title: "Stamp", canGoBack: false, canGoForward: false, loading: false,
            permissionPrompt: { id: "mic", origin: "https://stamp.example.com", kinds: ["microphone"] },
          }), 0);
        }
      },
      onChange: () => () => {},
      pins: true as const,
      railTabs: true as const,
    },
  } satisfies DesktopWebPreviewTabsBridge;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { tabs } };
}

/**
 * A stand-in for Stamp's page where the shell's native view would be (it is drawn by the shell over the DOM, so a
 * browser shows only the placeholder). Under the app's popups, as the still the shell shows while one covers it.
 */
function StandInAppPage({ offOrigin }: { offOrigin: boolean }) {
  const bounds = useSyncExternalStore(subscribeBounds, readBounds, readBounds);
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
  if (offOrigin) {
    return createPortal(
      <div
        data-testid="stand-in-app-page"
        style={{ position: "fixed", left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height, background: "#f3f4f6", color: "#111827", fontFamily: "-apple-system, system-ui, sans-serif", display: "flex", alignItems: "center", justifyContent: "center" }}
      >
        <div style={{ width: 320, padding: 28, background: "#ffffff", borderRadius: 8, boxShadow: "0 1px 3px rgba(0,0,0,0.12)" }}>
          <div style={{ fontSize: 18, fontWeight: 600, marginBottom: 16 }}>Sign in to continue</div>
          <div style={{ height: 36, border: "1px solid #d1d5db", borderRadius: 6, marginBottom: 12 }} />
          <div style={{ height: 36, border: "1px solid #d1d5db", borderRadius: 6, marginBottom: 16 }} />
          <div style={{ height: 36, borderRadius: 6, background: "#2563eb" }} />
        </div>
      </div>,
      document.body,
    );
  }
  const rows = ["Fix rail drag refusal", "Open Apps in the main area", "Edit navigation bar divider", "App icon placeholder"];
  return createPortal(
    <div
      data-testid="stand-in-app-page"
      style={{ position: "fixed", left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height, background: "#ffffff", color: "#1f2328", fontFamily: "-apple-system, system-ui, sans-serif", overflow: "hidden" }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, height: 52, padding: "0 20px", borderBottom: "1px solid #d0d7de", background: "#f6f8fa" }}>
        <img src={ROUND_ICON} alt="" width={24} height={24} />
        <strong style={{ fontSize: 15 }}>Stamp</strong>
        <span style={{ marginLeft: "auto", fontSize: 13, color: "#57606a" }}>Signed in with Raft</span>
      </div>
      <div style={{ padding: "16px 20px" }}>
        <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10 }}>Waiting for your review</div>
        {rows.map((title, index) => (
          <div key={title} style={{ display: "flex", gap: 12, padding: "10px 0", borderBottom: "1px solid #eaeef2", fontSize: 14 }}>
            <span style={{ color: "#1a7f37" }}>#{16690 + index}</span>
            <span>{title}</span>
          </div>
        ))}
      </div>
    </div>,
    document.body,
  );
}

function prime(caseId: RailPlacesCaseId, primeShell: () => void) {
  primeShell();
  resetRailPlacesForTests();
  // The person's places are behind workspace_tabs_v0: these cases draw them on.
  setServerFeatureFlagForTests(SERVER_ID, WORKSPACE_TABS_FLAG_KEY, true);
  if (isAppCase(caseId)) {
    const offOrigin = caseId === "screens.rail.places.app.offorigin.long" ? LONG_OFF_ORIGIN_URL : isOffOriginCase(caseId) ? OFF_ORIGIN_URL : null;
    installRailShell({ offOrigin, prompt: caseId === "screens.rail.places.app.prompt", opening: isOpeningCase(caseId), loading: caseId.startsWith("screens.rail.places.app.offorigin.loading") });
    // Chat's sidebar was left expanded: Chat shows it so again.
    useUIStore.getState().setSidebarHidden(false);
  }
  const icons = isIconsCase(caseId);
  const monochrome = isMonochromeCase(caseId);
  const stamp = icons ? { ...STAMP, iconUrl: ROUND_ICON }
    : monochrome ? { ...STAMP, iconUrl: ROUND_ICON, monochromeIconUrl: STAMP_MONOCHROME }
    : caseId === "screens.rail.places.app.offorigin.long" ? { ...STAMP, name: "Stamp Quarterly Review Board" } : STAMP;
  const notes = icons ? { ...NOTES, iconUrl: "https://notes.example.com/missing-icon.png" }
    : monochrome ? { ...NOTES, iconUrl: ROUND_ICON, monochromeIconUrl: NOTES_MONOCHROME_UNREADABLE } : NOTES;
  const linear = monochrome ? { ...LINEAR, monochromeIconUrl: LINEAR_MONOCHROME } : LINEAR;
  const figma = monochrome ? { ...FIGMA, monochromeIconUrl: FIGMA_MONOCHROME } : FIGMA;
  // `.unavailable`: the read that found Notes unusable has taken it off the list.
  const unavailable = caseId === "screens.rail.places.unavailable";
  const apps = unavailable ? [stamp, linear] : [stamp, notes, linear];
  applyRailPlacesResponse(SERVER_ID, {
    places: [
      { kind: "built_in", key: "tasks" },
      { kind: "built_in", key: "members" },
      { kind: "built_in", key: "computers" },
      { kind: "built_in", key: "apps" },
      ...apps.map((entry) => ({ kind: "app", key: `app:${entry.clientId}`, app: entry })),
    ],
    placesVersion: 4,
    placeableApps: unavailable ? [figma, linear, stamp] : [figma, linear, notes, stamp],
  });
  if (unavailable) {
    showUnavailableRailApp({ serverId: SERVER_ID, clientId: NOTES.clientId, name: NOTES.name });
  }
}

export function RailPlacesCase({ caseId, primeShell }: { caseId: RailPlacesCaseId; primeShell: () => void }) {
  useMemo(() => prime(caseId, primeShell), [caseId, primeShell]);
  if (window.location.pathname !== railPlacesCaseRoute(caseId).path && !(caseId === "screens.rail.places.app.back" && window.location.pathname.startsWith(`/s/${slug}/`))) return null;
  return (
    <LocalizedToastProvider>
      <main className="h-dvh bg-layer-canvas p-0 font-display text-foreground">
        <div data-visual-case={caseId} className="flex h-full w-full flex-col overflow-hidden">
          <Routes>
            <Route path="/s/:serverSlug/*" element={<MainLayout />} />
          </Routes>
          {isAppCase(caseId) && !isOpeningCase(caseId) ? <StandInAppPage offOrigin={isOffOriginCase(caseId)} /> : null}
        </div>
      </main>
    </LocalizedToastProvider>
  );
}
