/**
 * Embedded-WebView contract.
 *
 *   ?embed=raft-settings-v1&shell=host
 *
 * The mobile app renders Marketplace / Billing / Administration inside an in-app
 * WebView that draws its OWN native title bar. Web must therefore not draw a second
 * one. Before this contract the client hid ours by injecting CSS and running a
 * `MutationObserver` over our DOM — a "contract" web never agreed to, that cannot be
 * tested, and that silently misaligns the day we change our markup. It never errors;
 * it only rots. This replaces it with a real interface web owns and can pin.
 *
 * ── Why two dimensions (@MingQi) ───────────────────────────────────────────
 * `embed` says "I am embedded". `shell` says "who owns the title bar". Collapsing
 * them (my first cut used a bare `embed=1`) silently assumes every embed is
 * host-shell, so a future embed WITHOUT a native title bar would have no way to keep
 * our header without corrupting the meaning of `embed`.
 *
 * ── Why this is read synchronously, at module load ──────────────────────────
 * If the decision lived in a `useEffect`, the first frame would paint the header and
 * then remove it — a visible flash — while every functional test stayed green,
 * because the header IS gone by the time the test asserts. The URL is available
 * synchronously; there is no reason to defer it, and every reason not to.
 *
 * ── Why it is latched, and ALSO preserved in the URL ────────────────────────
 * React Router navigation drops the query string by default (`navigate("/x")`), and
 * stale or replacing `setSearchParams` writes can wipe params owned by other surfaces —
 * this repo has been bitten more than once (#760 / #780 / #795 / #2249). So
 * a navigation would silently un-embed the app and the header would grow back.
 *   - LATCH (module-level, read once): survives any navigation that drops the query.
 *   - PRESERVE (in the URL): survives a WebView cold start / reload / OS kill —
 *     the URL is the only thing that lives through that, and a latch does not.
 * `lang=<tag>` (i18n/locale.ts, #proj-workspace:#388): preserved alongside the
 * embed params on both `shell=host` and `shell=web` when present at entry so an
 * SPA version switch (`/v/<n>`) followed by a reload keeps the host's language.
 * Drop either half and you get a bug that never errors: one day the header appears.
 *
 * ── Who honours it ─────────────────────────────────────────────────────────
 * The settings surfaces above, and the signed-in Artifact page (`/artifacts/<id>`,
 * `/v/<n>`; ArtifactStandalonePage, mobile #3866): the App opens an Artifact with
 * this same value, draws Back, the title and the version natively, and the page
 * keeps only its toolbar (where it lives, its original message, Comments, ⋯). Not a
 * new version: the meaning ("the native shell owns the title bar") is the same.
 * `back=host` with the host shell (#proj-workspace:#264): the App draws no title bar
 * over the Artifact page after all, so the page's toolbar starts with Back, which asks
 * the App to close it by setting the hash to `#host=close` (artifactPageOpening). Latched
 * and kept in the URL with the rest.
 *
 * `hostMenu=desktop-mode,open-in-browser` with the host shell (Lagoon, artin: one top bar in the App's Artifact
 * viewer, mobile #4635; temporary 1.30 exception #proj-mobile:#364): the App offers these items of its own, and lets
 * the page draw the only bar once it says it does. The page's toolbar then carries the title and version too, renders
 * `open-in-browser` at the header's end (`hostOpenInBrowser=1` once mounted) and `desktop-mode` in ⋯ (each asks the
 * App through `#host=<item>`), and once drawn the page writes `hostToolbar=1`; the App drops its own bar after that.
 * `hostDesktop=on|off` is the App's Desktop mode, and `hostExpanded=on|off` is whether the App's split-pane Artifact
 * column (`row-expand`, #proj-mobile:#636) is expanded to fill the row; the App keeps both current in the query and
 * announces changes with a `raft:host-state` event on the window. Kept in the URL by the keeper: a navigation that
 * dropped `hostToolbar` would bring the App's bar back over the page's.
 *
 * `hostLoaded=1` (#proj-workspace:#302, Lagoon, mobile #4829): with the host shell, the page writes it into its
 * address once, the moment the Artifact's loading splash would start its ending (the page in the frame, or the file
 * Raft draws, has arrived) or leaves for a screen of its own (a failure: no splash left on screen). The App draws the
 * same splash natively over the WebView from the start (artifactSplash.ts) and plays its ending when it sees this, so
 * one splash is seen, never two. Not kept by the keeper: it reports a moment, not a mode, and a document that starts
 * with it in its address (a reload) drops it first. The App also keeps a limit of its own: a page whose script never
 * runs says nothing.
 *
 * `hostConversation=<conversation id>` with the host shell (#proj-workspace:#309, Lagoon): the conversation the App
 * opened the Artifact from (its message card, its Files). The page's own bar (`hostMenu`) then makes the title the
 * menu of the Artifacts recently opened there, as the side card beside a conversation does (#proj-workspace:#291).
 * Latched with the rest and kept in the URL by the keeper, so picking another one (a new address) keeps it.
 *
 * `hostHead=<px>` with the host shell (#proj-workspace:#383, Lagoon, xxchan): when the App opens the page in a
 * side-by-side split pane (tablet touch 56, pointer-fine 44; valid range 36–96), the host supplies its header height
 * instead of letting the page guess from viewport width (`768px`) or `isHostShell()`. The page locks its toolbar and
 * loading placeholder to that height (using desktop 28px controls when <= 48) and draws the desktop one-line head
 * while keeping mobile sheets for the narrow pane. Latched and kept in the URL by the keeper.
 *
 * `hostOpen=message` with the host shell (#proj-workspace:#351, Lagoon): the App opens a message natively, over the
 * Artifact page, which stays as it is (no route change, so no blank frame before the App's conversation covers it).
 * A link to a message there (the original message, in the bar and in the title's details; a "Linked from" message)
 * then asks the App with `#host=open&to=<encoded address>` (artifactPageOpening) instead of going there. Any other
 * value is ignored (the page goes there itself, as before); a comma list naming `message` counts. Latched with the rest and kept in the URL by the keeper.
 *
 * `hostOpen=person` with the host shell (#proj-workspace:#523 / #524; artin, Lagoon, Tenny): the App opens an agent's
 * or member's native profile card over the Artifact page when asked with `#host=open&to=<encoded /s/<slug>/(agent|human)/<id>>`
 * (artifactPageOpening), leaving the Artifact page and sandbox mounted underneath. Only emitted when `person` is in
 * `hostOpen` (e.g. `hostOpen=message,person`); in a host shell that does not declare `person` (shipped `1.39.1` / `1.40.0`
 * Apps, which treat leaving `/artifacts/<id>` as a close), `useOpenPerson` returns `null` so actor names and avatars stay
 * plain text. Latched with the rest and kept in the URL by the keeper.
 *
 * `#host=open-external&to=<encoded http(s) URL>` with the host shell, on any page (#proj-workspace:#355; Lagoon,
 * Tenny): a link to another site asks the App to open it outside its WebView, as the person's link setting says,
 * instead of opening a window or going there (embed/hostOpenExternal.ts; the App pages' homepage link today). Not
 * latched: the settings WebView handles it from mobile 1.28 and an older App ignores it, so such a link also offers
 * Copy link.
 *
 * `hostOpen=app` with the host shell (#proj-workspace:#356, Lagoon): the App opens an App's homepage itself, knowing it
 * is an App's and not any other site. The App pages' homepage link then asks the App with `#host=open-app&to=<encoded
 * https URL>` (embed/hostOpenExternal.ts) instead of `#host=open-external`, which can't say so: mobile 1.28 drops that
 * request when it carries anything more. An address that isn't https still asks with `#host=open-external`, as before.
 * Any other value is ignored; a comma list naming `app` counts (`message,app`). Latched with the rest and kept in the
 * URL by the keeper.
 *
 * `hostBar=apps` with the host shell (#proj-workspace:#503, Lagoon 6a35aef3): the App's own bottom bar draws the Apps
 * a person adds to their navigation bar. Mobile 1.35.0+ (Android and iOS phones and tablets, not Desktop Compose)
 * opens the Apps page with it; only then, and with tab_bar_places_v0 and tab_bar_apps_v1 on, does the Apps page offer
 * Add to / Remove from navigation bar (features/apps/useAppNavigationBar.ts). An App that doesn't declare it (1.34.0,
 * whose bar can't draw them) gets no such entry whatever the flags say. Any other value is ignored; a comma list
 * naming `apps` counts. Latched with the rest and kept in the URL by the keeper.
 *
 * Legacy `embed=1` is deliberately NOT supported (@artin: 不用兼容). An old client
 * therefore falls back to a normal page — one extra web header, not a double header.
 */

export type EmbedShell = "host" | "web";

export interface EmbedMode {
  /** True when this document is rendered inside a client WebView. */
  embedded: boolean;
  /**
   * Who draws the title bar.
   *  - "host": the native shell already draws one ⇒ web must not draw a second.
   *  - "web":  no native title bar ⇒ web keeps its PanelHeader.
   */
  shell: EmbedShell;
  /**
   * `chrome=none` with the host shell: the native shell draws the page's
   * toolbar too (an Artifact's place, presence and actions, #proj-workspace:#127),
   * so the page draws only its content. Latched with the rest.
   */
  chromeless?: true;
  /**
   * `back=host` with the host shell: the App draws no Back of its own, so the page's
   * toolbar does, and its tap asks the App to close the page (`#host=close`,
   * #proj-workspace:#264). Latched with the rest, and kept in the URL by the keeper.
   */
  hostBack?: true;
  /**
   * `hostMenu=<items>` with the host shell: the App's own menu items, for the page's ⋯ (known names only, in the
   * App's order). Present only when at least one is known. Latched with the rest, and kept in the URL by the keeper.
   */
  hostMenu?: readonly HostMenuItem[];
  /**
   * `hostConversation=<id>` with the host shell: the conversation the App opened the Artifact from (an id's
   * characters only, else ignored). Latched with the rest, and kept in the URL by the keeper.
   */
  hostConversation?: string;
  /**
   * `hostOpen=message` with the host shell: the App opens a message over the page when asked with
   * `#host=open&to=<address>` (#proj-workspace:#351). Latched with the rest, and kept in the URL by the keeper.
   */
  hostOpensMessages?: true;
  /**
   * `hostOpen=app` with the host shell: the App opens an App's homepage itself when asked with
   * `#host=open-app&to=<https URL>` (#proj-workspace:#356). Latched with the rest, and kept in the URL by the keeper.
   */
  hostOpensApps?: true;
  /**
   * `hostOpen=person` with the host shell: the App opens an agent/human profile card over the page when asked with
   * `#host=open&to=<encoded /s/<slug>/(agent|human)/<id>>` (#proj-workspace:#524). Latched with the rest, and kept in
   * the URL by the keeper.
   */
  hostOpensPeople?: true;
  /**
   * `hostBar=apps` with the host shell: the App's bottom bar draws the Apps a person adds to their navigation bar
   * (#proj-workspace:#503). Latched with the rest, and kept in the URL by the keeper.
   */
  hostBarApps?: true;
  /**
   * `hostHead=<px>` with the host shell (#proj-workspace:#383): integer header height in px (`36..96`),
   * supplied by a split-pane host so the embedded Artifact page draws its one-line head at that exact height.
   * Latched with the rest, and kept in the URL by the keeper.
   */
  hostHead?: number;
  /**
   * `lang=<tag>` (i18n/locale.ts, #proj-workspace:#388): host-requested display locale (`BCP 47` tag
   * or `system`, trimmed), latched at entry and kept in the URL by the keeper across SPA navigations
   * such as Artifact version switches (`/v/<n>`).
   */
  lang?: string;
}

const HOST_HEAD_MIN_PX = 36;
const HOST_HEAD_MAX_PX = 96;
const HOST_HEAD_VALUE = /^[1-9]\d{1,2}$/;
const EMBED_LANG_VALUE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Something the App does itself when the page asks through `#host=<item>` (artifactPageOpening): `desktop-mode` and
 * `float-window` are items of the page's ⋯; `open-in-browser` renders at the end of the page's header for 1.30
 * (#proj-mobile:#364); `copy-link` is the page's own Copy link, done with the system clipboard (a WebView may refuse
 * the page's clipboard write; Lagoon, mobile #4870); `share-link` opens the native share sheet for the Artifact's link
 * from the phone Share drawer (#proj-workspace:#375); `row-expand` renders the Expand / Restore window control at the
 * end of the embedded Artifact header after ⋯ so an iPad split-pane Artifact column can expand to fill the row
 * (#proj-mobile:#636, state in `hostExpanded=on|off`).
 */
export type HostMenuItem = "desktop-mode" | "open-in-browser" | "copy-link" | "share-link" | "float-window" | "row-expand";

const HOST_MENU_ITEMS: readonly HostMenuItem[] = ["desktop-mode", "open-in-browser", "copy-link", "share-link", "float-window", "row-expand"];

function parseHostMenu(value: string | null): HostMenuItem[] {
  if (!value) return [];
  const named = value.split(",").map((item) => item.trim());
  return named.filter((item, index): item is HostMenuItem => (HOST_MENU_ITEMS as readonly string[]).includes(item) && named.indexOf(item) === index);
}

/** The only value we recognise. An unknown version falls back to a normal page. */
const SUPPORTED_EMBED = "raft-settings-v1";

const NOT_EMBEDDED: EmbedMode = { embedded: false, shell: "web" };

export function parseEmbedMode(search: string): EmbedMode {
  const params = new URLSearchParams(search);
  const embed = params.get("embed");
  // Unknown/absent version ⇒ normal page. Forward-compat: a future client can ship a
  // v2 value against an older web build and get a plain page, never a broken one.
  if (embed !== SUPPORTED_EMBED) return NOT_EMBEDDED;
  const shell = params.get("shell") === "web" ? "web" : "host";
  if (shell === "web") return { embedded: true, shell, ...embedLangOf(params) };
  return {
    embedded: true,
    shell,
    ...(params.get("chrome") === "none" ? { chromeless: true as const } : {}),
    ...(params.get("back") === "host" ? { hostBack: true as const } : {}),
    ...(hostOpenNames(params.get("hostOpen"), "message") ? { hostOpensMessages: true as const } : {}),
    ...(hostOpenNames(params.get("hostOpen"), "app") ? { hostOpensApps: true as const } : {}),
    ...(hostOpenNames(params.get("hostOpen"), "person") ? { hostOpensPeople: true as const } : {}),
    ...(hostBarNames(params.get("hostBar"), "apps") ? { hostBarApps: true as const } : {}),
    ...hostMenuOf(params),
    ...hostConversationOf(params),
    ...hostHeadOf(params),
    ...embedLangOf(params),
  };
}

/** A conversation id as the App writes it (a UUID; letters, digits, `-` and `_`, at most 64): anything else is ignored. */
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,64}$/;

function hostConversationOf(params: URLSearchParams): { hostConversation?: string } {
  const value = params.get("hostConversation");
  return value !== null && CONVERSATION_ID.test(value) ? { hostConversation: value } : {};
}

function hostMenuOf(params: URLSearchParams): { hostMenu?: readonly HostMenuItem[] } {
  const items = parseHostMenu(params.get("hostMenu"));
  return items.length > 0 ? { hostMenu: items } : {};
}

function hostHeadOf(params: URLSearchParams): { hostHead?: number } {
  const raw = params.get("hostHead");
  if (raw === null || !HOST_HEAD_VALUE.test(raw)) return {};
  const px = Number.parseInt(raw, 10);
  return px >= HOST_HEAD_MIN_PX && px <= HOST_HEAD_MAX_PX ? { hostHead: px } : {};
}

function embedLangOf(params: URLSearchParams): { lang?: string } {
  const raw = params.get("lang")?.trim();
  return raw !== undefined && EMBED_LANG_VALUE.test(raw) ? { lang: raw } : {};
}

/**
 * The LATCH. Computed on first read from the ENTRY url, then frozen for the session.
 *
 * Memoised rather than computed at module-load only so tests can isolate cases; it is
 * still SYNCHRONOUS, and the first read happens during the first render, so the very
 * first frame already knows. That is the whole point: a `useEffect` would paint the
 * header on frame 1 and delete it on frame 2 — a flash the user sees and every
 * "final DOM" assertion happily calls green.
 *
 * Latched (rather than re-read per navigation) because React Router drops the query
 * string on `navigate("/x")`, and stale or replacing `setSearchParams` writes can wipe
 * params owned by other surfaces — this repo has been bitten more than once
 * (#760/#780/#795/#2249). Without the latch, one navigation silently un-embeds the app.
 */
let latched: EmbedMode | null = null;

export function getEmbedMode(): EmbedMode {
  if (latched === null) {
    latched = typeof window === "undefined" ? NOT_EMBEDDED : parseEmbedMode(window.location.search);
    if (latched.embedded && latched.shell === "host") dropStaleHostLoaded();
  }
  return latched;
}

/**
 * `hostLoaded=1` says a moment of THIS document (markHostPageShown), and `hostOpenInBrowser=1` says THIS document's
 * header mounted the App's Open in browser button (markHostOpenInBrowserShown). A reload or a restored WebView loads
 * the address they were written into, so both are dropped as the document starts: the App then sees them only when
 * this load writes them again.
 */
function dropStaleHostLoaded(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("hostLoaded") && !url.searchParams.has("hostOpenInBrowser")) return;
  url.searchParams.delete("hostLoaded");
  url.searchParams.delete("hostOpenInBrowser");
  window.history.replaceState(window.history.state, "", url);
}

/** Test seam: force the latched mode, and get back a function that restores it. */
export function __setEmbedModeForTests(mode: EmbedMode | null): () => void {
  const previous = latched;
  latched = mode;
  return () => {
    latched = previous;
  };
}

/** True when the native shell owns the title bar ⇒ web renders no header chrome. */
export function isHostShell(): boolean {
  const mode = getEmbedMode();
  return mode.embedded && mode.shell === "host";
}

/** True when the native shell also draws the page's toolbar (`chrome=none`) ⇒ web renders only the content. */
export function isChromeless(): boolean {
  const mode = getEmbedMode();
  return mode.embedded && mode.shell === "host" && mode.chromeless === true;
}

/** True when the page draws Back for the App (`back=host` with the host shell) ⇒ its tap sets `#host=close`. */
export function hasHostBack(): boolean {
  const mode = getEmbedMode();
  return mode.embedded && mode.shell === "host" && mode.hostBack === true;
}

/** True when the App opens a message over the page (`hostOpen=message` with the host shell) ⇒ a message link sets `#host=open&to=`. */
export function hostOpensMessages(): boolean {
  const mode = getEmbedMode();
  return mode.embedded && mode.shell === "host" && mode.hostOpensMessages === true;
}

/** True when the App opens an App's homepage itself (`hostOpen=app` with the host shell) ⇒ the homepage link sets `#host=open-app&to=`. */
export function hostOpensApps(): boolean {
  const mode = getEmbedMode();
  return mode.embedded && mode.shell === "host" && mode.hostOpensApps === true;
}

/** True when the App opens an agent/human profile card over the page (`hostOpen=person` with the host shell) ⇒ actor links set `#host=open&to=`. */
export function hostOpensPeople(): boolean {
  const mode = getEmbedMode();
  return mode.embedded && mode.shell === "host" && mode.hostOpensPeople === true;
}

/** What the App opens itself, as `hostOpen=` names it: a message (`#host=open&to=`), an App's homepage (`#host=open-app&to=`), a person/agent profile (`#host=open&to=`). */
type HostOpenName = "message" | "app" | "person";

/** `hostOpen=` names what the App opens itself, a comma list (`message`, `app`, `person`, maybe more later): whether it names `name`. */
function hostOpenNames(value: string | null, name: HostOpenName): boolean {
  return value !== null && value.split(",").includes(name);
}

/** What the App named in `hostOpen=` at entry, as the keeper writes it back: all in one value (`message,app,person`). */
function declaredHostOpen(mode: EmbedMode): HostOpenName[] {
  const names: HostOpenName[] = [];
  if (mode.hostOpensMessages) names.push("message");
  if (mode.hostOpensApps) names.push("app");
  if (mode.hostOpensPeople) names.push("person");
  return names;
}

const NO_HOST_MENU: readonly HostMenuItem[] = [];

/** True when the App's bottom bar draws the Apps a person adds (`hostBar=apps` with the host shell) ⇒ the Apps page may offer Add to navigation bar. */
export function hostBarDrawsApps(): boolean {
  const mode = getEmbedMode();
  return mode.embedded && mode.shell === "host" && mode.hostBarApps === true;
}

/** What the App's own bar draws, as `hostBar=` names it: the Apps a person adds to their navigation bar. */
type HostBarName = "apps";

/** `hostBar=` names what the App's bar draws, a comma list (`apps`, maybe more later): whether it names `name`. */
function hostBarNames(value: string | null, name: HostBarName): boolean {
  return value !== null && value.split(",").some((item) => item.trim() === name);
}

/** The App's own items for the page's ⋯ (`hostMenu=`, with the host shell): none when it declared none. */
export function hostMenuItems(): readonly HostMenuItem[] {
  const mode = getEmbedMode();
  return mode.embedded && mode.shell === "host" ? mode.hostMenu ?? NO_HOST_MENU : NO_HOST_MENU;
}

/** The conversation the App opened the Artifact from (`hostConversation=`, with the host shell): null when it named none. */
export function hostConversationId(): string | null {
  const mode = getEmbedMode();
  return mode.embedded && mode.shell === "host" ? mode.hostConversation ?? null : null;
}

/** The split-pane header height (`hostHead=<px>`, with the host shell): null when none or invalid. */
export function hostHeadHeight(): number | null {
  const mode = getEmbedMode();
  return mode.embedded && mode.shell === "host" ? mode.hostHead ?? null : null;
}

/**
 * Whether the page has drawn the only bar (title, version and the App's items), so the App may drop its own:
 * `hostToolbar=1`, written once the toolbar is up and kept by the keeper from then on. Only for an App that
 * declared `hostMenu`; an older one draws its own bar whatever the page writes.
 */
let toolbarDrawn = false;

export function hostToolbarDrawn(): boolean {
  return toolbarDrawn;
}

/** Marks the page's bar drawn: the keeper then writes `hostToolbar=1` (and keeps it). A no-op without `hostMenu`. */
export function markHostToolbarDrawn(): boolean {
  if (toolbarDrawn || hostMenuItems().length === 0) return false;
  toolbarDrawn = true;
  return true;
}

/**
 * Whether the page's own bar has mounted the App's Open in browser button (`hostMenu` includes `open-in-browser`,
 * #proj-mobile:#364): `hostOpenInBrowser=1`, written once the button mounts on screen and kept by the keeper across
 * SPA version switches so mobile 1.30 records `{ action: "shown", surface: "web_bar" }` only when the button is shown.
 */
let openInBrowserShown = false;

export function hostOpenInBrowserShown(): boolean {
  return openInBrowserShown;
}

export function markHostOpenInBrowserShown(): boolean {
  if (openInBrowserShown || isChromeless() || !hostMenuItems().includes("open-in-browser") || typeof window === "undefined") {
    return false;
  }
  openInBrowserShown = true;
  const url = new URL(window.location.href);
  url.searchParams.set("hostOpenInBrowser", "1");
  window.history.replaceState(window.history.state, "", url);
  return true;
}

/** Whether this document has told the App its Artifact is on screen (`hostLoaded=1`). */
let pageShown = false;

/**
 * Tells the App, once per document and only with the host shell, that the Artifact's loading is over: `hostLoaded=1`
 * in the address (replaceState: the Artifact page takes no router; another param or the hash is never touched).
 */
export function markHostPageShown(): boolean {
  if (pageShown || !isHostShell() || typeof window === "undefined") return false;
  pageShown = true;
  const url = new URL(window.location.href);
  url.searchParams.set("hostLoaded", "1");
  window.history.replaceState(window.history.state, "", url);
  return true;
}

/**
 * The App's Desktop mode as last seen (`hostDesktop=on|off`): read from the address as it is now, which the App
 * keeps current, and remembered so the keeper can put it back where a navigation dropped the query. null: the App
 * never said (or declared no `desktop-mode` item).
 */
let lastHostDesktop: boolean | null = null;

export function readHostDesktop(search: string): boolean | null {
  if (!hostMenuItems().includes("desktop-mode")) return null;
  const value = new URLSearchParams(search).get("hostDesktop");
  if (value === "on" || value === "off") lastHostDesktop = value === "on";
  return lastHostDesktop;
}

/**
 * Whether the App's split-pane Artifact column is expanded to fill the row (`hostExpanded=on|off`, #proj-mobile:#636):
 * read from the address as it is now, which the App keeps current alongside `raft:host-state`. Absent (`null`) means
 * expand is not currently available (e.g. no other column beside the Artifact, or `row-expand` not declared), so the
 * page hides the button and clears the remembered value so the keeper never re-injects a stale `hostExpanded`. Only
 * when an SPA navigation strips the embed query (`embed` absent) is the last value remembered for the keeper.
 */
let lastHostExpanded: boolean | null = null;

export function readHostExpanded(search: string): boolean | null {
  if (!hostMenuItems().includes("row-expand")) return null;
  const params = new URLSearchParams(search);
  const value = params.get("hostExpanded");
  if (value === "on" || value === "off") {
    lastHostExpanded = value === "on";
    return lastHostExpanded;
  }
  if (params.get("embed") === SUPPORTED_EMBED) {
    lastHostExpanded = null;
    return null;
  }
  return lastHostExpanded;
}

/** The window event the App fires after changing `hostDesktop` or `hostExpanded` in the address. */
export const HOST_STATE_EVENT = "raft:host-state";

/**
 * MERGE the embed params into an existing query string — never overwrite it.
 *
 * @铁根: overwriting is the bug this repo already fixed three times. The bare-object
 * form of `setSearchParams` replaces the WHOLE query, silently dropping params owned
 * by other surfaces (`thread`, `profile`, `agentTab`, …) — #760 / #780 / #795 / #2249.
 * So we take the caller's params and add ours, touching nothing else.
 *
 * Returns the SAME instance when nothing changed. NOTE: that is NOT enough to skip a
 * write — React Router navigates inside `setSearchParams` regardless of what the
 * updater returns. Callers must gate on `needsEmbedRepair()` BEFORE calling the setter.
 */
export function withEmbedParams(current: URLSearchParams): URLSearchParams {
  const mode = getEmbedMode();
  if (!mode.embedded) return current;
  if (!needsEmbedRepair(`?${current.toString()}`)) return current;
  const next = new URLSearchParams(current); // copy — every other param survives
  next.set("embed", SUPPORTED_EMBED);
  next.set("shell", mode.shell);
  // `back=host` too: a reload after a navigation that dropped the query must still draw the page's Back
  // (the App draws none, so without it there would be no way out).
  if (mode.hostBack) next.set("back", "host");
  // `hostOpen=` too: after a reload, a message link (`message`) or an App's homepage (`app`) must still ask the App
  // rather than leave the page. All it named goes back in one value, so putting one back never drops the other.
  const opens = declaredHostOpen(mode);
  if (opens.some((name) => !hostOpenNames(next.get("hostOpen"), name))) next.set("hostOpen", opens.join(","));
  // `hostBar=apps` too: after a reload, the Apps page must still know the App's bar draws Apps.
  if (mode.hostBarApps && !hostBarNames(next.get("hostBar"), "apps")) next.set("hostBar", "apps");
  // The App's items and the bar's flag, so a reload keeps one bar; Desktop mode only where the query lost it (the App
  // writes it, and a value it wrote is never overwritten with an older one).
  if (mode.hostMenu && !next.has("hostMenu")) next.set("hostMenu", mode.hostMenu.join(","));
  if (mode.hostConversation && !next.has("hostConversation")) next.set("hostConversation", mode.hostConversation);
  if (mode.hostHead !== undefined && !next.has("hostHead")) next.set("hostHead", String(mode.hostHead));
  if (mode.lang && !next.has("lang")) next.set("lang", mode.lang);
  if (toolbarDrawn) next.set("hostToolbar", "1");
  if (openInBrowserShown) next.set("hostOpenInBrowser", "1");
  if (lastHostDesktop !== null && !next.has("hostDesktop")) next.set("hostDesktop", lastHostDesktop ? "on" : "off");
  if (lastHostExpanded !== null && !next.has("hostExpanded")) next.set("hostExpanded", lastHostExpanded ? "on" : "off");
  return next;
}

/**
 * Does this query string NEED the embed params written into it?
 *
 * This exists to be checked BEFORE calling `setSearchParams`, and that is not a
 * micro-optimisation — it is the difference between one write and an unbounded stream
 * of them (@MingQi).
 *
 * React Router's `setSearchParams` calls `navigate("?" + params, options)` INSIDE the
 * setter, unconditionally: returning `prev` unchanged from a functional updater does
 * NOT skip the write. And the setter's own identity churns on every location change,
 * so an effect that lists it in deps re-fires after each write. An earlier version of
 * this file claimed "same instance ⇒ no write, no history churn" — that is simply not
 * true in React Router, and nothing could have caught it, because the tests asserted
 * the final URL and no test counted Router writes.
 *
 * So the guard has to live OUT HERE, in a pure function over the current search string,
 * where a test can count exactly how many times we ask the Router to do anything.
 */
export function needsEmbedRepair(search: string): boolean {
  const mode = getEmbedMode();
  if (!mode.embedded) return false; // not embedded ⇒ never touch the URL, ever
  const params = new URLSearchParams(search);
  return params.get("embed") !== SUPPORTED_EMBED || params.get("shell") !== mode.shell || (mode.hostBack === true && params.get("back") !== "host")
    || declaredHostOpen(mode).some((name) => !hostOpenNames(params.get("hostOpen"), name))
    || (mode.hostBarApps === true && !hostBarNames(params.get("hostBar"), "apps"))
    || (mode.hostMenu !== undefined && !params.has("hostMenu"))
    || (mode.hostConversation !== undefined && !params.has("hostConversation"))
    || (mode.hostHead !== undefined && !params.has("hostHead"))
    || (mode.lang !== undefined && !params.has("lang"))
    || (toolbarDrawn && params.get("hostToolbar") !== "1")
    || (openInBrowserShown && params.get("hostOpenInBrowser") !== "1")
    || (lastHostDesktop !== null && !params.has("hostDesktop"))
    || (lastHostExpanded !== null && !params.has("hostExpanded"));
}

/** Test seam. Production never resets: the mode is decided once, at entry. */
export const __embedTestInternals = {
  parseEmbedMode,
  SUPPORTED_EMBED,
  reset: () => { latched = null; toolbarDrawn = false; openInBrowserShown = false; lastHostDesktop = null; lastHostExpanded = null; pageShown = false; },
};

/**
 * Whether this document shows the chat surfaces (sidebar, rail, channels, inbox).
 *
 * A host-shell embed renders one settings surface inside a native app: Computers,
 * a computer, or a settings tab. None of them reads the channel list, DMs, unread
 * counts, the inbox, saved messages, followed threads, the sidebar order or
 * announcements, so the startup loads for those are skipped there. On a phone that
 * is most of the requests the page used to issue before its own data.
 */
export function hasChatSurfaces(): boolean {
  return !isHostShell();
}

/**
 * Sets the hash to a `#host=` request so that a hashchange fires every time, even when it already is (the App didn't
 * act on the last tap): then it is first taken off without an event (replaceState), and set again. Replaced, never
 * pushed: a tap leaves no history entry behind if the App stays open. Shared by the Artifact page's requests
 * (artifactPageOpening), `#host=open-external` and `#host=open-app` (embed/hostOpenExternal).
 */
export function setHostHash(hash: string): void {
  const url = new URL(window.location.href);
  if (url.hash === hash) {
    url.hash = "";
    window.history.replaceState(window.history.state, "", url);
  }
  url.hash = hash;
  window.location.replace(url.href);
}
