// The shape of `window.raftDesktop`: what Raft Desktop's preload
// (apps/desktop/src/app/preload.ts) exposes to the web app it runs, through
// contextBridge. The preload declares its object with `satisfies
// RaftDesktopBridge`, and the web reads it through one typed accessor
// (packages/web src/utils/desktopBridge.ts), so a renamed or reshaped
// capability is a type error on both sides instead of a silent no-op.
//
// Types only: no runtime, so the preload (sandboxed) and the web share it
// without either loading the other's code. Every value crosses the
// contextBridge structured clone: plain data, functions and promises only.
//
// Add new members as optional, and have the web check for them: older
// installed apps lack them. Each desktop publish reports whether the published
// app's bridge still serves this one (apps/desktop/scripts/bridgeCompat.mjs).

import type { DesktopNotificationKind } from "./desktopNotifications";
import type { DesktopInstallSourceReason } from "./productEventConstants";

/** The window's visibility and the user's presence, as the shell sees them. */
export interface DesktopWindowActivity {
  revision: number;
  visible: boolean;
  minimized: boolean;
  focused: boolean;
  /**
   * No keyboard/mouse input for ACTIVE_INPUT_WINDOW_MS (AWAY_AFTER_IDLE_SECONDS
   * in the shell; 10 minutes in shells before the computer-active protocol),
   * or the screen is locked.
   */
  away: boolean;
  /**
   * The screen is locked (powerMonitor lock / unlock and the idle state).
   * Absent in older shells: the web then reads `away` as possibly locked.
   */
  locked?: boolean;
  /**
   * Epoch ms of the last system-wide keyboard/mouse input, sampled by the
   * shell whatever window has focus. Absent or null when unknown. Only the
   * presence report (phone alert routing) reads it.
   */
  lastInputAt?: number | null;
}

/**
 * The machine woke from sleep (powerMonitor `resume`) or the screen was
 * unlocked (`unlock-screen`). A closed window only hides, so the page may see
 * no focus or visibilitychange: the web reconnects and re-reads on this.
 */
export interface DesktopSystemResume {
  reason: "resume" | "unlock-screen";
}

/**
 * How the shell draws the title bar. "overlay": the window controls (macOS
 * traffic lights, Windows/Linux caption buttons) are laid over the page's top
 * row under the Window Controls Overlay (navigator.windowControlsOverlay, CSS
 * env(titlebar-area-*)); "native": the window manager's own frame (Linux opt-out).
 */
export type DesktopTitleBarMode = "overlay" | "native";

/**
 * Raft Desktop's per-launch id (DesktopLaunchInfo.launchId): a random v4 UUID, minted
 * only by the desktop preload's shape check (apps/desktop/src/main/launchId.ts).
 */
export type DesktopLaunchId = string & { readonly __brand: "DesktopLaunchId" };

/**
 * Which launch and which of its app pages this is, to group boot telemetry.
 * Main passes both or neither (an older shell: neither).
 */
export type DesktopLaunchIds =
  | {
      /**
       * A random id the shell made when this app process started (crypto.randomUUID),
       * the same for every page of the launch. In memory only: never written to disk
       * or any store, gone when the process exits; not derived from the user,
       * machine, install or time. Only for grouping boot-phase telemetry
       * (slock.web.boot_timing and the boot /auth/refresh, /auth/me requests): not a
       * long-term identifier, never sent to third parties.
       */
      launchId: DesktopLaunchId;
      /**
       * Which of the launch's app pages this is: 0 for the first the process
       * created, then one more per page across all windows (each main window's
       * page and each server's page). A page keeps its number across its own
       * reloads (crash recovery, frontend update), so one seq can cover more
       * than one boot of that page.
       */
      windowSeq: number;
    }
  | { launchId?: never; windowSeq?: never };

/** How the shell opened this window (preload, read synchronously at boot). */
export type DesktopLaunchInfo = {
  /**
   * The in-app route (pathname + search) the window's first load reopened
   * after an update restart, or null for a normal launch. That load arrives
   * with no referrer like a link from outside, but the person was already
   * there: the web treats it like a reload, not a message-link landing.
   */
  resumedRoute: string | null;
  /**
   * What kind of launch this is (apps/desktop/src/main/launchHistory.ts), for
   * boot_timing only: the first run of this install, the first of a new
   * version, or a repeat. Absent on an older shell.
   */
  launchAfter?: DesktopLaunchAfter;
  /** Roughly how long since the previous launch (none: unknown, or the clock went back). Absent on an older shell. */
  sinceLastLaunch?: DesktopSinceLastLaunch;
} & DesktopLaunchIds;

export type DesktopLaunchAfter = "install" | "update" | "same_version";
export type DesktopSinceLastLaunch = "lt_1m" | "lt_1h" | "lt_1d" | "ge_1d" | "none";

/** Where this install was downloaded from, as far as Raft Desktop could read it (main/installSource.ts). */
export interface DesktopInstallSource {
  os: "windows" | "macos" | "linux";
  store: "raft_download" | "unknown";
  /** No Raft data was on this machine before. */
  fresh_install: boolean;
  /** Nobody signed in here yet and the download is recent: a sign-up now came from it. */
  signup: boolean;
  /**
   * macOS and Windows, when no values were read: `dmg_not_mounted` (macOS: the
   * Raft dmg was not mounted at the first launch), `installer_path_unreadable`
   * (Windows: the installer left no readable path of itself beside the app),
   * `name_no_token` (the dmg's or the installer's file name has no source
   * token), `token_unknown` (the server does not know the token),
   * `lookup_unanswered` (the server could not be asked before someone signed
   * in or the week was over).
   */
  reason?: DesktopInstallSourceReason;
  /** The download link's own values, unchecked: pass them through the campaign rules. */
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  ref_domain?: string;
}

export interface DesktopInstallSourceBridge {
  /** Null once it was reported, and on installs older than this. */
  get(): Promise<DesktopInstallSource | null>;
  signedIn(): void;
  reported(): void;
}

/** The caption-button overlay's colours (#rrggbb). */
export interface DesktopTitleBarOverlayColors {
  color: string;
  symbolColor: string;
}

/** What the web reports for the window controls: the top bar's colours and height (CSS px). */
export interface DesktopTitleBarOverlay extends DesktopTitleBarOverlayColors {
  height?: number;
}

export interface DesktopServerMenuEntry {
  id: string;
  name: string;
}

/** The servers the native Server menu names (switcher order) and the current one. */
export interface DesktopServerMenuState {
  servers: DesktopServerMenuEntry[];
  currentId: string | null;
}

/** ⌘1…⌘9 picks a server; ⌘⇧[ / ⌘⇧] steps through them. */
export type DesktopServerSwitchRequest = { serverId: string } | { delta: -1 | 1 };

/**
 * A native input the web cannot receive itself, translated by the shell into
 * what the user asked for; the web executes it. Main sends every native entry
 * point through the one `commands` channel:
 * - history: the History menu (⌘[ ⌘] / Alt+← →), a macOS swipe, a Windows /
 *   Linux mouse side button or media key (`app-command`)
 * - open-settings: the app menu's Settings… (⌘,)
 * - open-downloads: View › Downloads (⌘⇧J / Ctrl+Shift+J) and the quit
 *   prompt's Wait for Downloads: the Downloads panel (#triage:#786)
 * - switch-server: the Server menu (⌘1…⌘9 by id, ⌘⇧[ ⌘⇧] by delta)
 * - open-route: a raft:// link or a notification click; main has already
 *   checked the path against DESKTOP_DEEP_LINK_ROUTE_PREFIXES (desktopRoutes.ts)
 * - object-window: about one object window (DesktopObjectWindowsBridge),
 *   always sent to the MAIN window's web app, which owns every object window's
 *   document: Window › Open in Main Window ("open-in-main"), and View › Reload
 *   with that object window focused ("reload": remount its object; the main
 *   renderer is not reloaded)
 * - close-tab: ⌘W / Ctrl+W pressed in the window's own page while its
 *   workspace tabs take the tab keys (DesktopPaneFocusBridge.setTabKeys). The
 *   shell keeps the key from the menu's Close (it would close the window) and
 *   hands it back; the web runs it as that key pressed where the focus is: a
 *   lightbox or dialog first, then the front tab, never the window
 */
export type HostCommand =
  | { type: "history"; direction: "back" | "forward" }
  | { type: "open-settings" }
  | { type: "open-downloads" }
  | ({ type: "switch-server" } & DesktopServerSwitchRequest)
  | { type: "open-route"; path: string }
  // The tray menu's Pause notifications ▸ (Windows / Linux): the web PATCHes
  // the account pausedUntil. `tomorrow` = next 09:00 local time.
  | { type: "pause-notifications"; minutes: number | "tomorrow" }
  // The tray / Dock menu's "Open This Device…", Help › "Raft Computer
  // Troubleshooting…" and a Computer notification's click: the web opens this
  // machine's Computer panel (on the current server), with that section open.
  | { type: "open-this-device"; section?: DesktopThisDeviceSection }
  | { type: "object-window"; frameName: string; action: DesktopObjectWindowAction }
  | { type: "close-tab" };

/** What a host command asks of one object window. */
export type DesktopObjectWindowAction = "open-in-main" | "reload";

/** A section of the This device panel a host command opens. */
export type DesktopThisDeviceSection = "troubleshoot";

/** Facts about the shell the preload knows synchronously, before the web renders. */
export interface DesktopHostFacts {
  /** The shell opens a second in-app window or tab for window.open (Raft Desktop: no, it has none). */
  canOpenNewWindow: boolean;
  /**
   * The shell hosts object windows (DesktopObjectWindowsBridge): it allows
   * `window.open("about:blank", "raft-object-window-<n>", "popup")` from the
   * main window and gives the child a window of its own, which the web
   * renders into. Absent on shells that predate them.
   */
  objectWindows?: true;
}

/**
 * Object windows: a platform object (an Artifact first) in a window of its
 * own, its document rendered by the MAIN window's web app (a portal into the
 * child's about:blank document), so it shares the main window's login, live
 * data and state. The web opens one with
 * `window.open("about:blank", "raft-object-window-<n>", "popup")` (n from 1,
 * at most 8 open; a refused open returns null) and must use the main window's
 * bridge for everything: the child document has none. The shell keeps every
 * object window from navigating (own-app links become open-route commands for
 * the main window, outside links open in the system browser), closes them all
 * when the main window closes, reloads or crashes, and counts the app focused
 * while any Raft window is (isFocused, onFocusChange, getWindowActivity).
 */
export interface DesktopObjectWindowsBridge {
  /**
   * Bring a window forward: "main" or an object window's frame name. Resolves
   * true once it has the focus (at once when it already had it), false when
   * the shell did not focus it (unknown window, timeout, the app is not active).
   */
  raise(target: "main" | string): Promise<boolean>;
  /**
   * The object window a plain open reuses (its place is remembered for the
   * next one), or null when there is none.
   */
  setReusable(frameName: string | null): void;
  /**
   * An object window's own head row, the window's title bar (the Artifact
   * viewer's head): its background and icon colour and its height (CSS px).
   * Windows / Linux paint that window's caption buttons in them (never the
   * main window's frame colours once it has reported); macOS centres its
   * traffic lights in the row. Absent on shells that predate it.
   */
  setTitleBarOverlay?(frameName: string, overlay: DesktopTitleBarOverlay): void;
  /**
   * Trackpad pinch zoom (Chromium's visual zoom, as in Chrome) in an object
   * window: allowed (from 1x up to the shell's maximum) or not (the shell's
   * default, as in the main window). Either way the window's pinch zoom goes
   * back to 1x, so the web calls it each time the window shows a new object
   * (its open, a plain open replacing its object). Absent on shells that
   * predate it (no pinch zoom there).
   */
  setPinchZoom?(frameName: string, allowed: boolean): void;
  /**
   * An object window entered or left full screen (macOS hides its traffic
   * lights there, Windows / Linux its caption buttons), by frame name; also
   * sent when one is shown already in full screen. Object windows open out of
   * full screen otherwise, so there is no query. Returns the unsubscribe.
   * Absent on shells that predate it.
   */
  onFullScreenChange?(listener: (frameName: string, fullScreen: boolean) => void): () => void;
}

/** An OS notification the renderer asks the shell to post (the shell validates it). */
export interface DesktopNotificationRequest {
  /** Dedupe id, the same for both sources (`message:<messageId>`). */
  id: string;
  kind: DesktopNotificationKind;
  /** macOS title. Plain text. */
  title: string;
  /** macOS subtitle (usually the server name). Windows/Linux fold it into the title. */
  subtitle?: string;
  body: string;
  /** Windows group header (the server name). */
  groupTitle?: string;
  /** `<serverId>:<conversationId>`: macOS threadIdentifier / Windows Group. */
  groupKey: string;
  /** Replace a visible notification with the same key (task status bursts). */
  replaceKey?: string;
  /** In-app route opened on click (`/s/<slug>/...`). */
  route: string;
  /** Personally addressed: never folded into a burst. */
  mentioned: boolean;
  source: "local" | "server";
  /** The account sound setting is off. Older shells ignore it. */
  silent?: boolean;
  /** Source message seq in the group; clearGroup(groupKey, throughSeq) closes only seq <= throughSeq. */
  seq?: number | null;
  /** Answers POST /notifications/test: the shell resolves show() once the OS showed it (or failed). */
  testId?: string;
  /**
   * A user-initiated test notification: skips the shell's throttle (burst
   * coalescing and rate limit) only, so the result is truthful. Everything
   * else (validation, dedupe, display) is the same path.
   */
  test?: boolean;
}

/** What show() reports (shells from the unified notifications on; older ones return undefined). */
export interface DesktopNotificationShowResult {
  shown: boolean;
  /** Why it was not shown: invalid, duplicate, unsupported, failed, throttled, timeout (no OS confirmation within 10 s). */
  reason?: string;
}

/** An update of the local Computer, as its service records it. */
export interface DesktopComputerUpgrade {
  phase: string;
  percent: number | null;
  outcome: unknown | null;
  targetVersion: string;
  updatedAt?: string;
}

/** The local Computer's status (secret-free): the fields the web reads. */
export interface DesktopComputerStatus {
  /** The servers this machine is attached to; machineId is its id there. */
  servers?: { serverId: string; serverSlug: string | null; machineId?: string | null }[];
  service?: { running: boolean; version?: { version?: string | null } | null };
  upgrade?: DesktopComputerUpgrade | null;
}

/** Attach with a single-use `dvat_*` attach token (device-auth design v2 §3.3). */
export interface DesktopComputerEnableWithTokenInput {
  serverSlug: string;
  /** The server the token was approved for. */
  serverId: string;
  serverUrl: string;
  attachToken: string;
}

/** What the device-flow authorize carries about this machine. */
export interface DesktopComputerAttachGrantRequest {
  machineName: string;
  hostname: string;
  os: string;
}

/** A secret-free identity of the app's own web session (user, session family, SHA-256 of the refresh token). */
export interface DesktopOwnSessionIdentity {
  userId: string;
  sessionFamilyId: string | null;
  refreshTokenSha256: string;
}

/**
 * The one official Raft Computer on this machine, as Raft Desktop sees it.
 * Desktop does not embed Computer: it drives the install the official
 * installer made (`~/.local/bin/raft-computer`) through its CLI.
 */
export interface DesktopComputerHostState {
  /** The official install is present. */
  installed: boolean;
  /** Its version (`raft-computer --version`), when installed. */
  version: string | null;
  /**
   * What the installed Computer reports it can do (`status --json`
   * capabilities, COMPUTER_CLI_CAPABILITIES); [] for one too old to say, null
   * when not installed or not read yet. A feature that needs a missing one
   * says "Update Raft Computer to use …"; start / stop / restart always work.
   */
  capabilities: string[] | null;
  /** The installer supports this OS and architecture (Add This Mac can install it). */
  installSupported: boolean;
  /**
   * How it comes back after a restart: "login-item": Raft Desktop opens at
   * login (its login item) and starts it; "app-open": when Raft Desktop is
   * opened (no login item on this platform, or it is turned off).
   */
  startsWith: "login-item" | "app-open";
  /** Stopped from Raft Desktop: Desktop does not start it when it opens. */
  stoppedByUser: boolean;
  /** An update started from here is running (Computer's own `upgrade`). */
  updating: boolean;
  /**
   * The operation on the Computer running now (one at a time: the move, an
   * install, an update, Add This Mac, start / restart); null when idle.
   * Absent from an older Raft Desktop.
   */
  operation?: "migration" | "install" | "update" | "attach" | "start" | "restart" | null;
  /** The one-time move from an older Desktop's embedded Computer to the official install. */
  migration:
    | { state: "none" }
    | { state: "running"; step: string }
    | { state: "failed"; step: string; code: string; message: string };
  /**
   * Finished attempts of the move whose product event
   * (`desktop_computer_migration_finished`) has not reached the server and
   * that no window holds a lease on now (claimMigrationReports). Absent from
   * an older Raft Desktop.
   */
  migrationReportsPending?: number;
  /**
   * Installed, but `--version` or `status --json` failed: the secret-free
   * reason (null when it read fine, or nothing is installed). Its presence
   * also says this Raft Desktop runs diagnostics (`doctor --json`) and
   * Repair while what the Computer can do is unknown. Absent from an older
   * Raft Desktop.
   */
  readError?: string | null;
  /**
   * Nothing is installed at the official location, yet the Computer home
   * holds server attachments (and no K slots): an older Raft Desktop's
   * embedded Computer that never moved (Windows, Linux). Install then
   * finishes the move (asked, never automatic). Absent from an older Raft
   * Desktop.
   */
  leftoverAttachments?: boolean;
}

/**
 * One finished attempt of the move, as Desktop recorded it for the product
 * event `desktop_computer_migration_finished`: its properties only (closed
 * lists, versions and bounded integers). The web checks them against the
 * registry again before sending.
 */
export interface DesktopComputerMigrationReport {
  event: "desktop_computer_migration_finished";
  properties: Record<string, string | number>;
}

/**
 * The reports one claim leases to one window: no other window gets them
 * until the lease expires (or Desktop restarts). The window acks each one
 * once a batch with it was accepted; an unacked one is claimable again.
 */
export interface DesktopComputerMigrationLease {
  leaseId: string;
  reports: DesktopComputerMigrationReport[];
}

/** One step of Add This Mac as it happens: install (when missing or too old) → attach → start. */
export interface DesktopComputerEnableProgress {
  step: "install" | "attach" | "start";
  state: "active" | "done" | "failed" | "skipped";
  /** install done: the version installed (or already there). */
  version?: string;
  /** failed: the error code (secret-free), as the bridge rejects with. */
  error?: string;
}

/** Agent turns running on this machine's Computer now. */
export interface DesktopComputerTurnActivity {
  /** Agents in the middle of a turn. */
  busyAgents: number;
  /** Some server's runner could not report: there may be more. */
  unknown?: boolean;
}

/** What "Stop" (wait for the current turns) did. */
export type DesktopComputerStopWhenIdleResult = { outcome: "stopped" } | { outcome: "cancelled" };

/** One line of the diagnostics report (secret-redacted). */
export interface DesktopComputerDiagnosticsCheck {
  name: string;
  ok: boolean;
  /** Raw, secret-redacted detail: shown only under "Technical details". */
  detail: string;
  /** A heading line, not a check. */
  section?: boolean;
}

/** What "Run Diagnostics" found (`raft-computer doctor --json`), local only. */
export interface DesktopComputerDiagnosticsReport {
  checks: DesktopComputerDiagnosticsCheck[];
  allOk: boolean;
  /** A cleanup ran: how many leftovers it removed. */
  cleaned?: { removed: number } | null;
  /** The installed Computer's version. */
  installedVersion: string | null;
  ranAt: string;
}

/** This app drives the machine's official Raft Computer: its status and operations. */
export interface DesktopComputerBridge {
  /** A host-capable build. */
  hostCapable: boolean;
  /** The OS hostname, to match this machine to its row when no attachment names it. */
  getLocalInfo(): Promise<{ hostname: string }>;
  /** null: not installed, or its status could not be read. */
  getStatus(): Promise<DesktopComputerStatus | null>;
  /** Pushed on the shell's poll. Returns unsubscribe. */
  onStatus(handler: (status: DesktopComputerStatus | null) => void): () => void;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  // Optional: absent on shells before this model, where the web hides what each drives.
  getHostState?(): Promise<DesktopComputerHostState>;
  /** Pushed when the host state changes. Returns unsubscribe. */
  onHostState?(handler: (state: DesktopComputerHostState) => void): () => void;
  /** Install the official Computer when it is missing or older than the minimum (progress: the install step). */
  ensureInstalled?(): Promise<{ version: string }>;
  /** What the device-flow authorize asks approval for (the installed Computer answers). */
  getAttachGrantRequest?(): Promise<DesktopComputerAttachGrantRequest>;
  /** Attach with a one-time attach token, then start it (progress: attach, start). */
  enableWithToken?(input: DesktopComputerEnableWithTokenInput): Promise<unknown>;
  /** Add This Mac's steps as they happen. Returns unsubscribe. */
  onEnableProgress?(handler: (progress: DesktopComputerEnableProgress) => void): () => void;
  /** Delete a user-session.json an older Desktop copied from this session. */
  forgetOwnSessionCopy?(identity: DesktopOwnSessionIdentity): Promise<unknown>;
  /** Agent turns running now (null: cannot tell). */
  getTurnActivity?(): Promise<DesktopComputerTurnActivity | null>;
  /** Stop once the current agent turns finish (stop() stops now; cancelStopWhenIdle gives up waiting). */
  stopWhenIdle?(): Promise<DesktopComputerStopWhenIdleResult>;
  cancelStopWhenIdle?(): Promise<void>;
  /** Leave one server (`raft-computer detach`: revoked there, removed here). */
  detach?(serverId: string): Promise<void>;
  /** Run `raft-computer doctor` here (nothing is uploaded). */
  runDiagnostics?(options?: { cleanup?: boolean }): Promise<DesktopComputerDiagnosticsReport>;
  /** Raft Computer's log folder. */
  openComputerLogs?(): Promise<void>;
  /** Raft Desktop's own log folder. */
  openDesktopLogs?(): Promise<void>;
  /**
   * Computer's own update path (`raft-computer upgrade`); a Computer whose
   * status cannot be read is repaired with the bundled installer. Nothing
   * installed: installs it, and starts it when it is attached somewhere;
   * with leftoverAttachments, finishes the move from the embedded Computer.
   */
  updateComputer?(): Promise<void>;
  /** Retry a failed move from the embedded Computer (resumes where it stopped). */
  retryMigration?(): Promise<void>;
  /**
   * Lease the move's unsent reports (DesktopComputerHostState.migrationReportsPending)
   * to this window: while the lease lasts no other window gets them.
   */
  claimMigrationReports?(): Promise<DesktopComputerMigrationLease>;
  /** These reports (their `report_id`) reached the server: they are never sent again. */
  ackMigrationReports?(leaseId: string, reportIds: string[]): Promise<void>;
}

/** The app's own update, as the shell reports it. */
/** One update telemetry record on its way from main to the window that sends it. */
export interface DesktopUpdateTraceRecord {
  name: "desktop.update.check" | "desktop.update.download" | "desktop.update.install" | "desktop.update.applied" | "desktop.update.swap" | "desktop.update.swap_stage" | "desktop.window.recovery" | "desktop.memory";
  attrs: Record<string, string | number | boolean | null>;
  /** A download's span (epoch ms) and whether it succeeded; absent on the others, which are events. */
  startMs?: number;
  endMs?: number;
  ok?: boolean;
}

export type DesktopAppUpdateStatus = (
  | { state: "unsupported" }
  | { state: "idle" }
  | { state: "checking" }
  | { state: "available"; version: string }
  | { state: "none" }
  | { state: "downloading"; percent: number }
  /** macOS: downloaded, Squirrel is staging it in the background. */
  | { state: "staging"; version: string }
  | { state: "downloaded"; version: string; checkFailed?: boolean }
  /** "Restart to Update" was chosen: waiting for the download, preparing, or restarting. */
  | { state: "installing"; version: string; phase?: "waiting" | "preparing" | "restarting"; startedAt?: number; percent?: number }
  | { state: "error"; message: string; during?: "check" | "download" }
) & { required?: { minimum: string; running: string } };

export type DesktopStartupMark = "renderer-mounted" | "session-authenticated" | "workspace-ready";

export interface DesktopStartupMarkDetails {
  maxLongTaskMs?: number;
  longTaskCount?: number;
  totalBlockingTimeMs?: number;
}

/**
 * The loopback for desktop sign-in and account linking (RFC 8252 §7.3). The web
 * owns the flow — PKCE verifier and challenge, the `state`, the server's
 * /auth/mobile/oauth/* calls and the token exchange; the shell only receives
 * one HTTP callback on 127.0.0.1 and brings the window forward when it lands.
 * One attempt at a time; every call is scoped to its attempt id and to the
 * renderer that began it.
 */
export interface DesktopAuthBridge {
  /**
   * Bind 127.0.0.1 on a free port for one attempt. `state` ([A-Za-z0-9_-]{16,256})
   * travels in the redirect URI's fragment; the callback is accepted only with it.
   * Supersedes an earlier attempt.
   */
  beginLoopback(request: { state: string }): Promise<{ attemptId: string; redirectUri: string }>;
  /**
   * Open the provider's authorization URL in the system browser. Rejects (and
   * ends the attempt) unless it is an https URL on a sign-in provider's host.
   */
  openAuthorizationUrl(attemptId: string, authorizationUrl: string): Promise<void>;
  /**
   * Resolves with the one-time code and the state once the browser comes back.
   * Rejects on cancel, timeout (default and maximum 5 minutes) or a superseding
   * attempt, and with `oauth_provider_error:<reason>` when the provider leg failed.
   */
  awaitCallback(attemptId: string, options?: { timeoutMs?: number }): Promise<{ code: string; state: string }>;
  cancel(attemptId: string): void;
  /**
   * Passkey sign-in through the app-login handoff (server routes/appLogin.ts,
   * client `raft-desktop`): bind 127.0.0.1 on a free port for one attempt and
   * return `returnUri`, exactly `http://127.0.0.1:<port>/callback` (the
   * server's loopback rule: that path, no query, no fragment). The browser
   * comes back with a GET `/callback?requestId=…&code=…` (or `&error=…`).
   * Shares the one-attempt slot with beginLoopback; awaitCallback and cancel
   * work on it, awaitCallback resolving `{ code, state }` with `state` = the
   * callback's requestId, and rejecting with `oauth_provider_error:<error>`
   * on an error callback (`expired`, `access_denied`); for this attempt it
   * waits up to 10 minutes (the server request's lifetime). Absent on shells
   * without it: the web then offers no passkey sign-in in Desktop.
   */
  beginAppLoginLoopback?(): Promise<{ attemptId: string; returnUri: string }>;
  /**
   * Open the app-login confirm page in the system browser and accept the
   * attempt's callback only for `requestId`. Rejects (and ends the attempt)
   * unless `loginUrl` is https on the Raft app's host, path `/login/app`,
   * with `request=<requestId>` (and optionally `method=passkey`).
   */
  openAppLoginUrl?(attemptId: string, request: { requestId: string; loginUrl: string }): Promise<void>;
  /**
   * A managed MCP sign-in finished by the app (#proj-desktop:#63, server
   * managedMcpOAuthAppCompletion.ts): bind 127.0.0.1 on a free port for one
   * attempt; the server builds `http://127.0.0.1:<port>/mcp/done` from `port`
   * (start's `appCompletion.loopback`). The browser comes back with a GET
   * `/mcp/done?attempt=…&code=…` (or `&error=denied|failed`) and is sent on to
   * a page with no query. Shares the one-attempt slot with beginLoopback;
   * awaitCallback and cancel work on it, awaitCallback resolving `{ code,
   * state }` with `state` = the MCP attempt id, and rejecting with
   * `oauth_provider_error:denied|failed` on an error callback; it waits up to
   * 10 minutes (the server attempt's lifetime). Absent on shells without it:
   * the web then keeps Open in Browser.
   */
  beginMcpLoopback?(): Promise<{ attemptId: string; port: number }>;
  /**
   * Open the API's launch redirect for the MCP attempt in the system browser
   * and accept the attempt's callback only for `mcpAttemptId`. Rejects (and
   * ends the attempt) unless `launchUrl` is this build's API origin with the
   * path `/api/mcp/oauth/launch/<token>` and nothing else.
   */
  openMcpLaunchUrl?(attemptId: string, request: { mcpAttemptId: string; launchUrl: string }): Promise<void>;
}

/**
 * Where the web preview's native view sits: the web panel's placeholder box
 * in CSS px, relative to the window's content (getBoundingClientRect). The
 * shell converts it to DIP with the page's zoom.
 */
export interface DesktopWebPreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The native view's page, as the shell reports it after every navigation, title or loading change. */
export interface DesktopWebPreviewState {
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  /**
   * Counts the new documents the page started to load in its main frame. The tab strip shows its spinner only once a
   * load has gone on for a while, timed from the latest of these. Absent on shells that predate it: from `loading`.
   */
  loadStart?: number;
}

/**
 * What a tab's page asked for and the shell refused (packages/shared
 * linkRouter.ts: a page-initiated action is never dropped without a word):
 * - `raft`: a navigation to one of Raft's own pages (they open in the app);
 * - `raft-sign-in`: the same, for Raft's sign-in for another site
 *   (isRaftAuthorizeUrl), and a sign-in the app took and Raft's server then
 *   refused (`url` is then the tab's own page, never the address asked for);
 * - `scheme`: a link another application opens (mailto:, tel:, a custom
 *   protocol);
 * - `popup`: a window with no address of its own (window.open() then a
 *   script fills it), which the built-in browser has no place for yet.
 * - `download`: a file the page started to download, which the built-in
 *   browser does not save itself: the shell hands its address to the system
 *   browser, and the tab says so (`file`: its name, when the page gave one),
 *   so a click on a download is never answered by nothing
 *   (#proj-workspace:#292). A shell before it said nothing, and a web before
 *   it shows nothing for it (an unknown reason is no notice).
 * Or what the shell refused the tab itself:
 * - `storage`: no page is made for the tab (`url` is the address it would
 *   show), because the browser's saved site data could not be cleared for
 *   the account signed in; said on a tab that has no page.
 * - `media-system`: the person allowed the site the microphone or camera
 *   (`media`: which), but the operating system has not given Raft itself
 *   access (macOS System Settings > Privacy & Security): the page was told
 *   no. A web before it shows nothing for it.
 * `at` tells one refusal from the next (the web keeps a dismissal by it).
 */
export interface DesktopWebPreviewBlocked {
  url: string;
  reason: "raft" | "raft-sign-in" | "scheme" | "popup" | "storage" | "download" | "media-system";
  /** A download's file name (`download` only), at most 200 characters, when the page named one. */
  file?: string;
  /** What the system refused (`media-system` only). */
  media?: DesktopWebPreviewMediaKind[];
  at: number;
}

/** A device a page of the built-in browser may ask to use (a `media` permission: audio is the microphone, video the camera). */
export type DesktopWebPreviewMediaKind = "microphone" | "camera";

/** What a site may do with one device, as the person set it: always, never, or ask each time (the default). */
export type DesktopWebPreviewSiteSetting = "allow" | "block" | "ask";

/** A tab's site (its main frame's origin) and what it may do with each device. */
export interface DesktopWebPreviewSitePermissions {
  /** The origin the settings are kept for (`https://deck.raft.build`). */
  origin: string;
  microphone: DesktopWebPreviewSiteSetting;
  camera: DesktopWebPreviewSiteSetting;
}

/**
 * A page asked to use a device and the shell waits for the person (the prompt bar under the address row):
 * `kinds` are the devices it asks for that the site has no answer for yet. Answered with
 * DesktopWebPreviewTabsBridge.answerPermission, by `id`.
 */
export interface DesktopWebPreviewPermissionPrompt {
  id: string;
  origin: string;
  kinds: DesktopWebPreviewMediaKind[];
}

/** One tab of the built-in browser, as the shell reports it after every navigation, title or loading change. */
export interface DesktopWebPreviewTabState extends DesktopWebPreviewState {
  tabId: string;
  /** The last thing the page asked for that was refused, until its next navigation; absent on shells that predate it. */
  blocked?: DesktopWebPreviewBlocked | null;
  /** The device prompt waiting for the person in this tab, or null. Absent on shells that predate site permissions. */
  permissionPrompt?: DesktopWebPreviewPermissionPrompt | null;
  /** The tab's site and its device settings; null where the page is not one that may ask (not a secure origin). */
  site?: DesktopWebPreviewSitePermissions | null;
  /** The devices the page was given since its document loaded (the tab strip's and the address row's indicator). */
  media?: DesktopWebPreviewMediaKind[];
  /** Sound comes out of the page (the speaker on the tab). Absent on shells that predate it: no speaker shows. */
  audible?: boolean;
  /** The person muted the tab (`setMuted`). Absent on shells that predate it. */
  muted?: boolean;
  /**
   * The page's own icon (#proj-workspace:#420), as the shell fetched it in the tab's session: a PNG data URL
   * (`data:image/png;base64,…`, 32px square), never an address. Null: the page has none the shell could use; absent:
   * a shell that predates it. The web shows nothing else of it, and shows the globe without one.
   */
  favicon?: string | null;
  /**
   * The tab's page is held hidden until it has drawn its first document (a Raft App's page in the main area,
   * #proj-workspace:#441): the web shows its opening state in the page's place. Absent or false: the page shows as it
   * comes (and on shells that predate it).
   */
  opening?: boolean;
}

/**
 * What a tab's page asks the browser for, which only the web can do (it keeps
 * the tab list): `open-tab`, a new tab on `url` (a link opened in a new tab or
 * window, target=_blank, window.open), behind the tab in front when
 * `background`, placed after the tab that asked (`openerTabId`); or a
 * `command`.
 *
 * `outsideApp`: the tab that asked is a Raft App's, and `url` is outside that
 * App's own origin (a link, a form, a script or a window of the App's page that
 * leaves it). The App's tab keeps the App's page, and the web opens `url` as
 * How web links open says for another site (a tab of its own beside the
 * conversation, or the system browser), or as an installed App's tab when it
 * is one. A web that predates it opens a tab, as for any `open-tab`.
 */
export type DesktopWebPreviewTabRequest =
  | { type: "open-tab"; url: string; background: boolean; openerTabId: string; outsideApp?: boolean }
  /**
   * A browser command pressed with the keyboard focus in a tab's page
   * (`tabId`), which acts on the tab list: close that tab, a new tab, the
   * tab after / before the one in front, the address field, the tab at
   * `index` (-1: the last one). The shell decided the key (its one shortcut
   * table); the web only carries the command out.
   *
   * `find`, `find-next`, `find-previous`: the find field for that tab's
   * page, and the match after / before the one marked. The shell sends
   * `find` only to a page that listens for matches (`onFound`), and the
   * other two only while that tab's page has a search running; until then
   * the keys stay the page's own.
   */
  | { type: "command"; command: "close-tab" | "new-tab" | "next-tab" | "previous-tab" | "focus-address" | "select-tab" | "find" | "find-next" | "find-previous"; index?: number; tabId: string }
  /**
   * A tab key pressed in the page of a browser whose tab is a workspace tab
   * (a web page tab's own, `page:<tab id>`, or an App's, `rail:…`, while the
   * web says it shows as an App tab), sent only while the web's workspace
   * tabs take the tab keys (DesktopPaneFocusBridge.setTabKeys). The web acts on the
   * workspace tab that shows `owner`'s page: close it, the tab after / before
   * it in its pane, or reopen the last closed tab. The shell has already
   * given the keyboard to the window's page. Where `owner`'s page shows in no
   * tab by the time it arrives, the key does nothing.
   */
  | { type: "workspace-tab"; command: "close-tab" | "reopen-tab" | "next-tab" | "previous-tab"; owner: string };

/** A search's result in a tab's page (find in page): how many matches, and which one is marked (1-based; 0: none). */
export interface DesktopWebPreviewFound {
  tabId: string;
  matches: number;
  active: number;
}

/** One tab of the list the shell owns (DesktopWebPreviewTabListBridge): `url` null is an empty tab. */
export interface DesktopWebPreviewListedTab {
  id: string;
  url: string | null;
  title: string;
  loading: boolean;
  /** As DesktopWebPreviewState.loadStart. */
  loadStart?: number;
  /**
   * The tab's page went to Sign in with Raft while the person could not see it (behind another tab, hidden, covered),
   * and the shell holds that sign-in until the tab shows (#16962): the web marks the tab (a page tab's key mark,
   * workspace tabs #478) meanwhile. It ends once the tab shows (the sign-in asks then), with the page's next
   * navigation, or with its page. Absent: nothing held, or a shell from before it.
   */
  signInHeld?: true;
}

/** One conversation's browser in that list: its tabs in order and the one in front. */
export interface DesktopWebPreviewListedBrowser {
  /** The conversation the browser belongs to. */
  owner: string;
  tabs: DesktopWebPreviewListedTab[];
  /** The one of its own tabs last in front. */
  activeId: string;
  /** A pinned tab is in front of the conversation's own (DesktopWebPreviewPinnedTabs.activeId). */
  pinnedFront?: boolean;
}

/**
 * The window's pinned tabs (#proj-workspace:#297): they belong to the window, not to a conversation, lead every
 * conversation's strip, keep their pages when the window goes to another conversation, and are kept across a
 * restart.
 */
export interface DesktopWebPreviewPinnedTabs {
  tabs: DesktopWebPreviewListedTab[];
  /** The pinned tab last in front. */
  activeId: string;
  /** The pinned tabs show beside a conversation with no tabs of its own (the browser's panel is open there). */
  open: boolean;
}

/** The window's browsers, as the shell keeps them. */
export interface DesktopWebPreviewTabList {
  browsers: DesktopWebPreviewListedBrowser[];
  /** The window's pinned tabs. Absent: none (or a shell from before them). */
  pinned?: DesktopWebPreviewPinnedTabs;
  /**
   * Which change of the list this is: it only grows for the shell's life, over `get`, `dispatch` and `onChange`
   * alike, so of two lists the one with the larger number is the newer (an answer that arrives after a newer
   * change is dropped). Absent: not ordered, and taken as it comes.
   */
  revision?: number;
}

/**
 * What the kept pages of one conversation the window is not on are doing (DesktopWebPreviewTabListBridge.onInUse):
 * the sidebar's mark on its row. `audible`: sound comes out of one (not muted); `muted`: one plays and the person
 * muted it; `media`: the devices they use (in a fixed order: microphone, camera).
 */
export interface DesktopWebPreviewInUse {
  owner: string;
  audible: boolean;
  muted: boolean;
  media: DesktopWebPreviewMediaKind[];
}

/**
 * A tab of the built-in browser opened as a Raft App's (DesktopWebPreviewTabIntent `open` with `app`): `origin` is
 * the origin of the App's link that was opened (`new URL(url).origin`). While the tab is the App's,
 * its top-level navigations to that origin, and only those, carry the request header `Raft-Host: desktop`, so the
 * App's server can start its "Log in with Raft" at once (which the shell takes in the app: Sign in with Raft). The
 * header names the client, never the person; the User-Agent is unchanged. The shell refuses the mark (the tab opens
 * as an ordinary one) unless `origin` is the opened address's own, https (http only on loopback, in a build that is
 * not packaged), and not one of Raft's own hosts. The mark ends with the tab, with an address typed into it, and with
 * an ordinary open that lands on it; a tab restored after a restart is no App's.
 *
 * Only on the shell's list (DesktopWebPreviewTabListBridge): `DesktopWebPreviewTabsBridge.open` takes no such option,
 * as every shell that knows App tabs keeps the list itself, and a web uses the list wherever the shell has one.
 */
export interface DesktopWebPreviewAppTab {
  origin: string;
}

/**
 * What the web asks of the shell's tab list. The shell validates every part
 * (an address by the same rule as an open) and keeps its own caps:
 * - `open`: `url` in front, in the tab already on it, else a new tab (at the
 *   cap it takes the tab in front); makes the browser where there is none;
 * - `open-tab`: a new tab on `url` after `afterTabId` (else last), behind the
 *   one in front when `background`;
 * - `new-tab`: a new empty tab in front;
 * - `close-tab`: the last tab closes the browser; `close`: the whole browser;
 * - `move`: to where the tab `to` stands, or one place `left` or `right`; a
 *   pinned tab moves among the pinned ones only, any other among its own.
 *
 * On a shell with `pins` (DesktopWebPreviewTabListBridge), where `owner` is the
 * conversation the strip is beside and `tabId` may name a pinned tab in every
 * intent above:
 * - `pin`: the tab becomes the window's (last of the pinned ones); refused
 *   where a strip would pass the cap, which counts pinned and own tabs together;
 * - `unpin`: the pinned tab becomes the first of `owner`'s own tabs;
 * - `duplicate`: a new tab on the tab's address, in front, after it (a pinned
 *   tab's: first of `owner`'s own);
 * - `close-others`, `close-right`: close `owner`'s own tabs but this one, or
 *   after this one; a pinned tab is never closed by them.
 */
export type DesktopWebPreviewTabIntent =
  /**
   * `app`: the person opened a Raft App from Raft's own App entry (an App link card's link, or any link to an App
   * installed on the Server), so the tab the open lands on is that App's (DesktopWebPreviewAppTab). Absent: an
   * ordinary open, and the tab it lands on is no App's (any mark it had goes). Ignored on shells that predate it: the
   * tab opens as an ordinary one.
   * `explicit`: the person asked for this address (a link to it, wherever it was clicked), not for the App or page as
   * it was left (its rail icon). On a one-tab browser that is already there (a rail-owned App's, a web page tab's), its
   * tab in front goes to `url` unless it shows it already; absent, it lands there and loads nothing. Only on a shell
   * with `list.explicitOpen`; one before ignores it.
   * `byPage`: a page in a tab asked for this address (its `window.open`, a `target=_blank` link, a link out of an App's
   * tab: the shell's `open-tab` request), not Raft's own UI. A tab that already shows it loads it again as it comes to
   * the front, as a browser's new tab would (#proj-workspace:#518); absent, that tab only comes to the front ("Switch
   * to this tab"). A shell that predates it ignores it: the tab comes to the front, as before.
   */
  | { type: "open"; owner: string; url: string; app?: DesktopWebPreviewAppTab; explicit?: true; byPage?: true }
  | { type: "open-tab"; owner: string; url: string; background?: boolean; afterTabId?: string }
  | { type: "new-tab"; owner: string }
  | { type: "activate"; owner: string; tabId: string }
  | { type: "close-tab"; owner: string; tabId: string }
  | { type: "move"; owner: string; tabId: string; to: string }
  /**
   * Loads `url` in `tabId`. `app`: marks `tabId` as that Raft App's in place (e.g. launching an App or recent App page
   * from the New Tab page, #proj-workspace:#445); absent clears any App mark on a non-rail tab.
   */
  | { type: "navigate"; owner: string; tabId: string; url: string; app?: DesktopWebPreviewAppTab }
  | { type: "pin" | "unpin" | "duplicate" | "close-others" | "close-right"; owner: string; tabId: string }
  | { type: "close"; owner: string };

/**
 * One recently opened side-browser page (#proj-workspace:#445), kept locally by the shell per (account, server).
 * App pages carry `appOrigin` (their icon and name are read live from the Server's App list); other pages may carry
 * their decoded PNG data URL `favicon` (<= 64 KB).
 */
export interface DesktopWebPreviewRecentPage {
  url: string;
  title: string;
  favicon?: string;
  appOrigin?: string;
  at: number;
}

/** Updated recent-page list for one Server (DesktopWebPreviewRecentBridge.onChange). */
export interface DesktopWebPreviewRecentUpdate {
  serverId: string;
  pages: DesktopWebPreviewRecentPage[];
}

/**
 * Recently opened side-browser pages, owned by the shell per (account, server) and persisted in the encrypted tabs
 * file (#proj-workspace:#445). Never includes rail-owned main-area App pages, error pages, or credential-query URLs.
 */
export interface DesktopWebPreviewRecentBridge {
  /** Recent pages for `serverId`, newest first (up to 20). */
  get(serverId: string): Promise<DesktopWebPreviewRecentPage[]>;
  /** Removes the entry matching `url` in `serverId` and resolves with that Server's updated list. */
  remove(serverId: string, url: string): Promise<DesktopWebPreviewRecentPage[]>;
  /** Fires after any Server's recent list changes (record, title/favicon update, or remove). Sign-out clearing is handled by the web's own account reset. */
  onChange(handler: (update: DesktopWebPreviewRecentUpdate) => void): () => void;
}

/**
 * The built-in browser's tab list, owned by the shell (#proj-workspace:#295):
 * the shell names the tabs, keeps their order, the one in front, each one's
 * address, title and loading state, makes and destroys their views, and
 * keeps the list across a reload of the app's page and across a restart (a
 * tab that comes back is an address and a title until it is shown). The web
 * mirrors it and sends intents. With it, the web does not call `open`,
 * `activate`, `close` or `closeAll` of DesktopWebPreviewTabsBridge.
 */
export interface DesktopWebPreviewTabListBridge {
  /**
   * The window's list for the signed-in `account` (an opaque key: the user's
   * id). The shell keeps one account's list: asked for another account, the
   * list before is dropped. Called once per page load, before anything else
   * here.
   */
  get(account: string): Promise<DesktopWebPreviewTabList>;
  /**
   * Resolves with the list after the intent (unchanged where the shell refused it). Rejects when the shell does not
   * hold this page as the list's owner (before `get`, or after it dropped the list on a sign-out): nothing changed.
   */
  dispatch(intent: DesktopWebPreviewTabIntent): Promise<DesktopWebPreviewTabList>;
  /**
   * Which conversation's browser the window is on (`owner`; null: none, and
   * only the pinned tabs keep their views), and whether its panel is on screen (`showing`: the tab
   * in front shows; it may be a conversation with no tabs of its own, whose strip is the pinned ones).
   * Views exist only for that conversation's own tabs, and for the pinned ones.
   *
   * `options.backgroundMedia`: this web shows a speaker on a tab that plays and can mute it (`setMuted`), so a tab
   * behind plays on, heard, as a Chrome background tab, and a page of a conversation left that plays keeps playing
   * (#proj-workspace:#299). Absent (a web from before): every tab not in front is muted and the pages of a
   * conversation left are destroyed, as before. A shell from before ignores it.
   *
   * `options.inUseMarks`: this web marks a conversation whose kept pages play or use the microphone or the camera
   * on its sidebar row (`onInUse`), so a page of a conversation left that uses a device is kept (under the kept
   * pages' rules, its clock stopped while it does), but only while its conversation is one the web said it can mark
   * (`setMarkable`). Absent (a web from before): such a page is closed on leaving.
   */
  present(owner: string | null, showing: boolean, options?: { backgroundMedia?: boolean; inUseMarks?: boolean; serverId?: string | null }): void;
  /** The list after each change. Returns unsubscribe. */
  onChange(handler: (list: DesktopWebPreviewTabList) => void): () => void;
  /**
   * The conversations whose kept pages (off the strip the window is on) play or use a device, after each change and
   * once more on every `get` and `present`; an empty list: none. Returns unsubscribe. Absent on a shell from before
   * it: the web marks no row (and does not say `inUseMarks`).
   */
  onInUse?(handler: (inUse: DesktopWebPreviewInUse[]) => void): () => void;
  /**
   * The conversations this web can mark now: the ones with a row in the sidebar on screen (in a folded section too,
   * whose head shows the mark), the whole list each time it changes. With `inUseMarks`, a kept page using a device is
   * kept only while its conversation is in the latest list; one that drops out (another server, a DM closed, a
   * channel left) is closed then. None sent yet for this account: none (fail safe). The list stays across a reload
   * of the app's page until the new page sends its own. Absent on a shell from before it.
   */
  setMarkable?(owners: string[]): void;
  /**
   * The shell has pinned tabs (#proj-workspace:#297): `pin`, `unpin`, `duplicate`, `close-others` and `close-right`
   * are intents it knows, and its list carries `pinned`. Absent on a shell from before them: the web offers none
   * of the five (the shell would refuse them).
   */
  pins?: true;
  /**
   * The shell keeps rail-owned browsers (task #415 step 3; railBrowserOwner, `rail:<serverId>:<clientId>`): an App
   * opened from the rail into the main area, attached to no conversation. Its strip is its own tabs only (the pinned
   * tabs never lead it, and it never counts against a pin); an `open` on one that is already there lands on its tab
   * in front without loading it again (marking it the App's when `app` is given, wherever the App's page went); a
   * `navigate` of its App tab to the App's own origin keeps the mark; `open-tab`, `new-tab`, `move` and the tab
   * menu's intents are refused for it. Its pages are kept as any conversation's left (webPreviewKeep.ts). Absent on
   * a shell from before: the web opens an App beside a conversation instead, as before.
   */
  railTabs?: true;
  /**
   * The shell keeps web page tabs' own browsers (workspace tabs, #proj-workspace:#478; pageTabOwner, `page:<tabId>`)
   * by the rail-owned browsers' rules above: one page alone, the pinned tabs never lead it nor count it, an `open` on
   * one that is there lands on its tab without loading it again, and `open-tab`, `new-tab`, `move` and the tab menu's
   * intents are refused for it; its page's browser keys stay the page's own. Absent on a shell from before: it keeps
   * such a browser as a conversation's (the pinned tabs lead its strip), and the web mirrors it so.
   */
  pageTabs?: true;
  /**
   * The shell reads `explicit` on an `open` (DesktopWebPreviewTabIntent): a link to an address sends a one-tab browser
   * that is already there to that address. Absent on a shell from before: the web sends the tab there itself.
   */
  explicitOpen?: true;
  /** Recently opened side-browser pages per Server (#proj-workspace:#445). Absent on shells that predate it. */
  recent?: DesktopWebPreviewRecentBridge;
}

/**
 * The built-in browser's tabs: one native view
 * per tab, each under the same rules as the single view (session partition,
 * http(s) only, not Raft's own hosts). The web names the tabs (1 to 64 of
 * A–Z a–z 0–9 _ -) and keeps their order and titles; the shell keeps the
 * pages. At most one view shows, and the shell caps how many exist per
 * window. Absent on shells that predate it: the web keeps the single view.
 */
export interface DesktopWebPreviewTabsBridge {
  /**
   * Load `url` in the tab, creating its view (hidden until activated) on
   * first use. `owner` is the conversation the browser belongs to: an open
   * for another owner first destroys every view of the one before.
   */
  open(owner: string, tabId: string, url: string): void;
  /** Show this tab's view and hide every other one; null hides them all (the browser is not in front). */
  activate(tabId: string | null): void;
  /** Destroy the tab's view. */
  close(tabId: string): void;
  /** Destroy every tab's view (the browser closed, or the window left its conversation). */
  closeAll(): void;
  back(tabId: string): void;
  forward(tabId: string): void;
  reload(tabId: string): void;
  /**
   * Find in page. `find` searches the tab's page for `text` (not empty):
   * `fresh` starts a search, else it moves to the match after (`forward`) or
   * before the one marked. `stopFind` ends the search and clears its marks;
   * `focusPage` hands the page the keyboard. `onFound` reports each search's
   * matches. All three absent on shells that predate find in page: the web
   * shows no find field.
   */
  find?(tabId: string, text: string, options: { forward: boolean; fresh: boolean }): void;
  stopFind?(tabId: string, focusPage: boolean): void;
  onFound?(handler: (found: DesktopWebPreviewFound) => void): () => void;
  /** Where the showing tab's view goes; every tab shares the one placeholder. */
  setBounds(bounds: DesktopWebPreviewBounds): void;
  /** As DesktopWebPreviewBridge.setVisible, for the active tab's view. */
  setVisible(visible: boolean, options?: DesktopWebPreviewHideOptions): Promise<string | null>;
  /** As DesktopWebPreviewBridge.capture, of the active tab's page. */
  capture?(): Promise<string | null>;
  /** As DesktopWebPreviewBridge.raisesPage. */
  raisesPage?: true;
  /** Each tab's page after each change. Returns unsubscribe. */
  onState(handler: (state: DesktopWebPreviewTabState) => void): () => void;
  /** What a tab's page asks the browser for. Returns unsubscribe. Absent on shells that predate it: a page's new windows go to the system browser. */
  onRequest?(handler: (request: DesktopWebPreviewTabRequest) => void): () => void;
  /**
   * The person's answer to the tab's device prompt (DesktopWebPreviewTabState.permissionPrompt, by its id): `allow`
   * and `block` are kept for the site, `dismiss` answers no this time only (the site asks again next time). Absent,
   * with `setSitePermission`, on shells that predate site permissions.
   */
  answerPermission?(tabId: string, promptId: string, answer: "allow" | "block" | "dismiss"): void;
  /**
   * The person changed what the tab's site may do with a device (the site settings at the address row's start). The
   * shell keeps it for the site the tab shows now, never one the web names; taking away a device the page was given
   * reloads the page, so it stops using it.
   */
  setSitePermission?(tabId: string, kind: DesktopWebPreviewMediaKind, setting: DesktopWebPreviewSiteSetting): void;
  /**
   * Mute or unmute the tab's page (the speaker on the tab, as Chrome's): kept for the tab across its navigations,
   * reported back as DesktopWebPreviewTabState.muted. Absent on shells that predate it: the web shows no speaker.
   */
  setMuted?(tabId: string, muted: boolean): void;
  /** The tab list as the shell's own state. Absent on shells that predate it: the web keeps the list and drives the views with the methods above. */
  list?: DesktopWebPreviewTabListBridge;
}

/**
 * The pane of the workspace grid that holds the keyboard focus in the app's own page: its kind (one the shell knows
 * a shortcut table for: "browser"), whose it is (the conversation), and its tab in front (null: none).
 */
export interface DesktopPaneFocus {
  kind: string;
  owner: string;
  tabId: string | null;
}

/**
 * Keys belong to the pane that holds the keyboard focus (apps/desktop paneKeys.ts): the shell offers each key to
 * that pane's shortcut table first, and only a key it does not claim reaches the window's menu. The web says which
 * pane that is (packages/web paneFocus.ts), and null as soon as none: the focus left every pane, the pane went.
 * The shell also drops it when this page reloads or navigates.
 */
export interface DesktopPaneFocusBridge {
  set(focus: DesktopPaneFocus | null): void;
  /**
   * This page's workspace tabs take the tab keys (true) or no longer do (false). While they do, in this window:
   * ⌘W / Ctrl+W never reaches the menu's Close Window (the shell keeps it and sends the host command `close-tab`,
   * which the web runs as that key pressed where the focus is, an embedded frame included); and in the page of a
   * browser whose tab is a workspace tab, ⌘W, ⌘⇧T / Ctrl+Shift+T, Ctrl+Tab, Ctrl+Shift+Tab (and on a Mac
   * ⌘⌥→ / ⌘⌥←) come as `workspace-tab` requests instead of staying the page's. The shell forgets it when this page
   * reloads or navigates. Absent on shells that predate it: ⌘W is the menu's there, as before.
   *
   * `appTabs`: the rail-owned browsers (`rail:…`) whose page shows as an App tab now, sent again whenever that
   * changes: an App's page takes the tab keys only then (in the main area it has no tab, and keeps them). A page
   * tab's own browser (`page:…`) only ever shows in its tab.
   */
  setTabKeys?(taken: boolean, appTabs?: readonly string[]): void;
}

/** A page of the built-in browser asked to sign in with Raft, and Raft's server accepted the request. */
export interface DesktopWebPreviewRaftSignInRequest {
  /** The shell's id for the request: what `complete` and `cancel` name. */
  requestId: string;
  /**
   * The query of the Login with Raft setup address the server answered with
   * (`?flow=oidc&client_id=…&return_to=…`): what the consent is fed, in place
   * of the setup page's own `window.location.search`.
   */
  setupSearch: string;
}

/**
 * "Sign in with Raft" from a page of the built-in browser, without a second
 * Raft sign-in: the shell stops the page's navigation to Raft's authorize
 * endpoint, asks the server about it, and has the web show Raft's consent in
 * the app's own window. The web approves with its own session and hands the
 * app's return address back; the shell loads it in the tab that asked, after
 * checking it. Absent on shells that predate it: that navigation is only
 * stopped, as before.
 */
export interface DesktopWebPreviewRaftSignInBridge {
  /**
   * The feature is on for what this window shows and `accountKey` (an opaque
   * id of the signed-in account) is signed in. An account other than the one
   * the browser's storage belongs to empties that storage first.
   */
  arm(accountKey: string): void;
  /**
   * `accountKey` is signed in, whether or not the feature is on: browser
   * storage the shell recorded as another account's is emptied, as at a
   * sign-out (an account can follow another with no signed-out state in
   * between, on a Server where the feature is off). Said before `arm`.
   * Absent on the first shells with this bridge.
   */
  account?(accountKey: string): void;
  /** The feature is off for what this window shows now: its pending requests are dropped. */
  disarm(): void;
  /** Nobody is signed in: every pending request is dropped and the browser's storage emptied (if this feature ever served it). */
  signedOut(): void;
  /** A request to show the consent for. Returns unsubscribe. */
  onRequest(handler: (request: DesktopWebPreviewRaftSignInRequest) => void): () => void;
  /** The shell dropped this request (its tab closed or navigated, it expired): close its consent. Returns unsubscribe. */
  onClosed(handler: (requestId: string) => void): () => void;
  /** The address the consent would have navigated to (the app's return address with the code, or with an error). One use. */
  complete(requestId: string, url: string): void;
  /**
   * The person dismissed the consent the web showed (only one it checked and showed: never one it would not show,
   * which is `refuse`). The shell tells the App as OAuth says: its tab loads the return address with
   * `error=access_denied` and the request's `state`. Shells that predate it leave the tab where it was.
   */
  cancel(requestId: string): void;
  /**
   * The web will not show the consent for this request (it names another return address than the App is registered
   * with, or carries what Raft has no words for): the request ends with nothing loaded in its tab, which says Raft's
   * sign-in was not available there. Absent on shells that predate it: `cancel` then.
   */
  refuse?(requestId: string): void;
}

/**
 * setVisible(false)'s options. `snapshot: false` hides without taking a snapshot (the web already shows its still).
 * `raise: true` (only where the bridge says `raisesPage`): nothing hides; the shell raises the window's page above the
 * view instead, so the web's overlay draws over the live page through the hole the web cut over its placeholder.
 */
export interface DesktopWebPreviewHideOptions {
  snapshot?: boolean;
  raise?: boolean;
}

/** What the person did inside the showing native browser view that the app's own document never sees. */
export type DesktopWebPreviewLeaveKind = "press";

/**
 * The web preview's real browser view: one
 * Electron WebContentsView per window, in its own session partition, laid
 * over the web panel's placeholder. The shell validates every input (http(s)
 * only, not Raft's own hosts; finite bounds). Absent on shells without it:
 * the web keeps the sandboxed frame.
 */
export interface DesktopWebPreviewBridge {
  /** Show `url` in the view, creating it on first use. */
  open(url: string): void;
  /** Destroy the view (the panel closed or unmounted). */
  close(): void;
  setBounds(bounds: DesktopWebPreviewBounds): void;
  back(): void;
  forward(): void;
  reload(): void;
  /**
   * Show or hide the view (it always draws above the page). Hiding resolves
   * with a snapshot of the page as a data URL, taken just before it hid, for
   * the placeholder to show while it is hidden (null when there is none);
   * showing resolves null. With `{ snapshot: false }` (shells that have
   * `capture`) hiding takes no snapshot: it hides at once and resolves null.
   */
  setVisible(visible: boolean, options?: DesktopWebPreviewHideOptions): Promise<string | null>;
  /**
   * A snapshot of the page as it shows now (a data URL, null when there is
   * none), without hiding the view. With it the web hides the view only once
   * that still is painted in the placeholder (setVisible(false, { snapshot:
   * false })), so the placeholder is never blank in between. Absent on shells
   * that predate it: the web hides with setVisible(false), which snapshots
   * and hides at once.
   */
  capture?(): Promise<string | null>;
  /**
   * The shell raises this page above its native views while an overlay
   * covers one (setVisible(false, { raise: true })), instead of hiding the
   * view: the web cuts a hole in its own layers over the placeholder and the
   * live page shows through it, under the overlay. Present only on the main
   * window's page of a shell whose main window holds its page in a view
   * (Canary's page-view window); absent everywhere else (Stable, older
   * shells, object windows): the web keeps the still.
   */
  raisesPage?: true;
  /** The view's page after each change. Returns unsubscribe. */
  onState(handler: (state: DesktopWebPreviewState) => void): () => void;
  /**
   * Called from a link's `contextmenu` event, before the shell's native menu
   * for that right-click: this http(s) link may open in Raft, so the menu
   * offers Open in Raft (once Open Beside) next to Open in Browser. One
   * right-click only. Absent on shells that predate it: the menu has no such item.
   */
  offerLinkMenu?(url: string): void;
  /** The person picked Open in Raft in that menu, for the address offered. Returns unsubscribe. */
  onOpenLinkBeside?(handler: (url: string) => void): () => void;
  /**
   * The person pressed inside the showing native browser view (`mouseDown` or `gestureTapDown` on
   * the single view or the active tab's view). Returns unsubscribe. Absent on shells that predate it.
   */
  onLeave?(handler: (kind: DesktopWebPreviewLeaveKind) => void): () => void;
  /** The built-in browser's tabs. Absent on shells that predate them: one page, through the methods above. */
  tabs?: DesktopWebPreviewTabsBridge;
  /** Sign in with Raft from a page of the built-in browser. Absent on shells that predate it. */
  raftSignIn?: DesktopWebPreviewRaftSignInBridge;
}

/**
 * In-memory account + server list snapshot shared across secondary server pages
 * so a newly opened server view renders immediately without waiting for
 * `/auth/me` and `/servers` first. Never persisted to disk or argv.
 */
export interface DesktopServerViewsBootstrapSnapshot {
  readonly tokenSubject: string;
  readonly user: unknown;
  readonly servers: readonly unknown[];
  readonly serverUnreadCounts?: Readonly<Record<string, unknown>>;
  readonly cachedAt: number;
}

/**
 * Steady macOS traffic-light start inset (`--raft-desktop-titlebar-start`)
 * captured from a spanning titlebar measurement and forwarded to cold views so
 * they render frame 0 with the exact titlebar offset.
 */
export interface DesktopServerViewsTitleBarStartInset {
  readonly x: number;
  readonly ratio: number;
}

/**
 * One page per server in the main window (#proj-desktop:#35). Present only
 * while the shell runs that way (on for this launch, see
 * DesktopServerViewsFlagBridge); absent otherwise, and the web then switches
 * servers the way it always has.
 */
export interface DesktopServerViewsBridge {
  /** After this server's destination content has painted. Older hosts switch immediately. */
  contentReady?(): void;
  /** The server this page is fixed to, known from its first frame; null on the window's own page, which follows the web's current server. */
  readonly serverId: string | null;
  /** True when main holds a live bootstrap snapshot for this secondary page to read synchronously at startup. */
  readonly hasBootstrapSnapshot?: boolean;
  /** Initial macOS steady titlebar start inset from the active view, when available. */
  readonly initialTitleBarStart?: DesktopServerViewsTitleBarStartInset | null;
  /** The window's own page says which server it shows: at boot and whenever that changes (null: none yet). Closes nothing. */
  reportRootServer(serverId: string | null): void;
  /** The window's own page says the person signed out or switched account: every other server's page closes, with its small windows. Sent while the window's own page is loading, it is applied when that load ends, to the pages open at the call. */
  signedOut(): void;
  /**
   * Bring `serverId`'s page to the front, making it if needed; `route` (an
   * in-app path) opens there (even when already warm). `initialRoute` is used
   * only when creating a cold view so an existing warm view keeps its route.
   * Resolves false when the shell did not take it over: the web then switches
   * in place, as before.
   */
  activate(serverId: string, route?: string, initialRoute?: string): Promise<boolean>;
  /** Speculatively create and warm `serverId` behind the active page without switching to it. */
  prewarm?(serverId: string, initialRoute?: string, kind?: "intent" | "startup"): void;
  /** Publish the signed-in session snapshot to main process memory for cold server views. */
  publishBootstrapSnapshot?(snapshot: DesktopServerViewsBootstrapSnapshot | null): void;
  /** Synchronously read the main-process bootstrap snapshot from a secondary server view. */
  getBootstrapSnapshot?(): DesktopServerViewsBootstrapSnapshot | null;
  /** Report the front view's steady macOS traffic-light start inset to main. */
  reportTitleBarStartInset?(inset: DesktopServerViewsTitleBarStartInset): void;
  /**
   * A route for this page from the shell (an activation of a page that already exists). Returns an unsubscribe.
   * Newer shells keep the last route that arrived before any handler subscribed and hand it to the first one.
   */
  onNavigate(handler: (route: string) => void): () => void;
  /**
   * Whether this page is the one in front of the window. A page staged behind the front one (warming, or being
   * repainted before a switch) is `visible` to Chromium, so the web must not treat it as read by the person.
   * Absent on older shells: callers fall back to visibility and focus alone.
   */
  isForeground?(): boolean;
  /** Called when `isForeground()` changes. Returns an unsubscribe. Absent on older shells. */
  onForegroundChange?(handler: (foreground: boolean) => void): () => void;
}

/**
 * What Raft Desktop says about the machine for the page's traces (main
 * machineInfo.ts): closed tokens and numbers only, no names, paths or ids.
 */
export interface DesktopMachineInfo {
  os_name: "macos" | "windows" | "linux" | "other";
  /** macOS major ("15"), Windows major.minor.build ("10.0.26100"), Linux kernel major.minor ("6.8"). */
  os_version: string | null;
  /** Total memory, whole GB. */
  memory_gb: number | null;
  /** Logical cores. */
  cores: number | null;
  /** app.isHardwareAccelerationEnabled(). */
  hardware_acceleration: boolean | null;
  /** app.getGPUFeatureStatus().gpu_compositing: `enabled`, `disabled_software` (Chromium fell back to software), … */
  gpu_compositing: string | null;
  /** The active GPU's PCI vendor as a name (`nvidia`, `amd`, `intel`, `apple`, `microsoft` for the basic render driver, `other`, …). */
  gpu_vendor: string | null;
  /** Its PCI device id, 4 hex digits (the model). */
  gpu_device: string | null;
  channel: "release" | "preview" | "canary";
}

/**
 * Where the web tells the shell the signed-in person's `desktop_server_views_v0`
 * (DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY, #proj-desktop:#56). The shell decides
 * whether to run one page per server before any page loads, so it keeps the
 * last answer (per person) and applies it at the NEXT launch, on and off alike.
 * Present on every shell that reads it, whether or not this launch runs that
 * way; absent on shells that predate it (the web then reports nothing).
 */
export interface DesktopServerViewsFlagBridge {
  /**
   * The flag's explicit answer for this signed-in person. Send only a definite on or off, never a failed or
   * undetermined evaluation. `reason` is the evaluation's reason as the server gave it (`lab_rule` when a Lab
   * turned it on, `user_rule` for a user allow rule, ...), so the shell's telemetry can tell them apart. Optional
   * both ways: a web that predates it omits it, and a shell that predates it ignores it.
   */
  report(userId: string, enabled: boolean, reason?: string): void;
  /** The person signed out or switched account: forget the kept answer, so it never applies to whoever signs in next. */
  clear(): void;
}

/**
 * The key a page's cached first paint is encrypted with (#proj-desktop:#72, step 0: shadow mode). One per
 * (environment, person), random, kept by main encrypted with the OS's safeStorage; the page imports it as a
 * non-extractable AES-GCM CryptoKey and drops the bytes.
 * - `ok`: the key's 32 bytes.
 * - `none`: no key yet (asked without `create`): nothing was cached for this person here.
 * - `no_key`: the OS offers no encryption for it (safeStorage unavailable, or Linux's `basic_text` backend):
 *   nothing is cached, and any key file is removed.
 */
export type DesktopCachedFirstPaintKey = { status: "ok"; key: Uint8Array<ArrayBuffer> } | { status: "none" } | { status: "no_key" };

/**
 * The desktop's cached first paint (docs/frontend/local-tables.md, "The boot conversation's latest page").
 * Present on every page of a shell that has it, whether or not this launch runs it (`enabled`), so a sign-out
 * still destroys the key; absent on shells that predate it.
 */
export interface DesktopCachedFirstPaintBridge {
  /** `desktop_cached_first_paint` for this launch (Canary default, the `cached-first-paint.json` override). */
  enabled: boolean;
  /** This person's key; `create` makes one where there is none. */
  key(environmentId: string, principalId: string, create: boolean): Promise<DesktopCachedFirstPaintKey>;
  /** Destroys this person's key: rows left on the device can no longer be read. */
  destroyKey(environmentId: string, principalId: string): Promise<void>;
}

export interface RaftDesktopBridge {
  isDesktop: true;
  facts: DesktopHostFacts;
  platform: string;
  /** How the shell draws the title bar; undefined when it did not say. */
  titleBar: DesktopTitleBarMode | undefined;
  /** How the shell opened this window. Absent on shells that predate it. */
  launch?: DesktopLaunchInfo;
  versions: { electron: string; chrome: string };
  window: {
    minimize(): void;
    toggleMaximize(): void;
    close(): void;
    /**
     * The web's top bar reports its colours and height: Windows / Linux paint the
     * caption-button overlay in them, and the shell keeps the last report for the
     * next window's first frame.
     */
    setTitleBarOverlay(overlay: DesktopTitleBarOverlay): void;
  };
  /** The desktop app's own version (e.g. "1.21.40"). */
  getAppVersion(): Promise<string>;
  /** Coarse facts about the machine for traces, once per launch (DesktopMachineInfo). Absent on shells that predate it. */
  getMachineInfo?(): Promise<DesktopMachineInfo | null>;
  /** Absent on shells that predate it, and on Preview / Canary builds' main it answers null. */
  installSource?: DesktopInstallSourceBridge;
  /** One page per server (DesktopServerViewsBridge); absent unless the shell runs that way. */
  serverViews?: DesktopServerViewsBridge;
  /** The per-person switch for serverViews, applied at the next launch (DesktopServerViewsFlagBridge). Absent on shells that predate it. */
  serverViewsFlag?: DesktopServerViewsFlagBridge;
  /** The cached first paint's key (DesktopCachedFirstPaintBridge). Absent on shells that predate it. */
  cachedFirstPaint?: DesktopCachedFirstPaintBridge;
  isFocused(): Promise<boolean>;
  onFocusChange(handler: (focused: boolean) => void): () => void;
  isFullScreen(): Promise<boolean>;
  onFullScreenChange(handler: (fullScreen: boolean) => void): () => void;
  getWindowActivity(): Promise<DesktopWindowActivity | null>;
  onWindowActivity(handler: (state: DesktopWindowActivity) => void): () => void;
  /** powerMonitor resume / unlock-screen (DesktopSystemResume). Absent in shells that predate it. */
  onSystemResume?(handler: (event: DesktopSystemResume) => void): () => void;
  /** Dock / taskbar unread badge (0 clears it). */
  setBadgeCount(count: number): void;
  focusWindow(): void;
  notifications: {
    /** Older shells return undefined; newer ones resolve once the OS showed it or refused. */
    show(request: DesktopNotificationRequest): Promise<DesktopNotificationShowResult> | void;
    /**
     * The conversation was read: retract its notifications. With throughSeq,
     * only those whose seq is <= it (older shells ignore the argument and clear all).
     */
    clearGroup(groupKey: string, throughSeq?: number | null): void;
  };
  /**
   * Windows / Linux: keep running in the tray after the last window closes
   * (default on). Absent on macOS shells and on shells from before the setting.
   */
  /**
   * Opens the OS notification settings for Raft: macOS System Settings ›
   * Notifications, Windows Settings › Notifications. Absent on Linux and on
   * shells from before it.
   */
  openNotificationSettings?(): void;
  runInBackground?: {
    /**
     * Whether keeping running in the background is possible here: false on a
     * Linux desktop with no tray host (no StatusNotifierWatcher), where closing
     * the last window quits. Resolves once the shell's tray probe finishes.
     * Shells before it lack the method (treat as available).
     */
    available?(): Promise<boolean>;
    get(): Promise<boolean>;
    set(enabled: boolean): Promise<boolean>;
  };
  /** Object windows (DesktopObjectWindowsBridge; facts.objectWindows). Absent on shells that predate them. */
  objectWindows?: DesktopObjectWindowsBridge;
  /**
   * Open an http(s) URL in the system browser, never as an in-app route (an
   * own-app link through window.open opens in the app). Absent on shells that
   * predate it.
   */
  openInSystemBrowser?(url: string): void;
  /** Native menus, gestures, deep links and notification clicks (see HostCommand). */
  commands: {
    /** Commands that arrived before the first subscriber (cold start) replay to it. Returns unsubscribe. */
    on(handler: (command: HostCommand) => void): () => void;
  };
  /** The web reports its servers (switcher order) and the current one, for the native Server menu. */
  setServerList(state: DesktopServerMenuState): void;
  startupMark(label: DesktopStartupMark): void;
  /** Report landed page content settled + optional startup long-task stats into local desktop.log. Absent on shells that predate it. */
  startupContentReady?(details?: DesktopStartupMarkDetails): void;
  /** Desktop sign-in's native half: the RFC 8252 loopback (the web runs the flow). */
  auth: DesktopAuthBridge;
  computer: DesktopComputerBridge;
  handoff: {
    listSessions(): Promise<unknown>;
    sessionExcerpt(input: { transcriptPath: string; tool: string }): Promise<unknown>;
    searchContent(query: string): Promise<unknown>;
  };
  appUpdate: {
    getStatus(): Promise<DesktopAppUpdateStatus>;
    onStatus(handler: (status: DesktopAppUpdateStatus) => void): () => void;
    restartToApply(): void;
    checkNow(): void;
    claimWhatsNew(): Promise<string | null>;
    downloadInstaller(): void;
    /** Update telemetry for this window to send (desktopUpdateTrace.ts). Records from before it subscribed replay. Absent on shells that predate it. */
    onTrace?(handler: (record: DesktopUpdateTraceRecord) => void): () => void;
  };
  /** The web preview's native browser view. Absent on shells that predate it. */
  webPreview?: DesktopWebPreviewBridge;
  /** Which pane of the workspace holds the keyboard focus, for its keys. Absent on shells that predate it. */
  paneFocus?: DesktopPaneFocusBridge;
  /** Downloads saved by the app itself into the Downloads folder. Absent on shells that predate it. */
  downloads?: DesktopDownloadsBridge;
  /** Optional system-output mute during voice dictation (#wg-live:#48). Absent on Windows and older shells. */
  dictationAudio?: DesktopDictationAudioBridge;
}

/**
 * Optional system-output mute while composer voice dictation is recording
 * (#wg-live:#48). Present on macOS and Linux shells (absent on Windows and on
 * shells that predate it); `available()` further checks whether an OS audio
 * control backend is usable on this machine.
 */
export interface DesktopDictationAudioBridge {
  /** Whether this machine has a working system-output mute backend (probed once). */
  available(): Promise<boolean>;
  /**
   * Mute system output for one recording session. Resolves `{ token: null }`
   * when unsupported, already muted by the user, unfocused, or the OS call
   * fails — recording proceeds normally either way.
   */
  beginMute(): Promise<{ token: string | null }>;
  /** Release one token from `beginMute()`; restores system output once the last token ends. */
  endMute(token: string): Promise<void>;
}

/** One download the desktop app saves itself (main/appDownloads.ts mints it); opaque to the web. */
export type DesktopDownloadId = string & { readonly __brand: "DesktopDownloadId" };

export type DesktopDownloadPhase = "progressing" | "completed" | "failed" | "cancelled";

/**
 * Where a download is, as main tells the page that started it. `filename`, while it runs and once completed, is the
 * name it is saved under in the Downloads folder (already made unique: `clip (1).mp4`); once failed or cancelled it
 * is the name it was asked under (`clip.mp4`), since nothing was saved. The folder and full path stay in main.
 * `totalBytes` is 0 while unknown. `openable` is false for a file the app won't open itself (an app, a script, a web
 * page): only Show in Folder.
 */
export interface DesktopDownloadState {
  id: DesktopDownloadId;
  filename: string;
  phase: DesktopDownloadPhase;
  receivedBytes: number;
  totalBytes: number;
  openable: boolean;
  /**
   * "browser": a page of the built-in browser started it (#proj-desktop:#58). No Raft button shows its loading state,
   * so its toast shows while it runs, with Cancel. Absent: the app's own (or a shell that predates it).
   */
  source?: "browser";
  /**
   * Why a failed one wasn't saved, when it is a refusal and not a failure: "rate", the built-in browser's tabs of a
   * window save one download every few seconds, and this one came sooner. Absent: it failed.
   */
  reason?: "rate";
  /** A refused one main can hand to the system browser (openInBrowser): an http(s) address; never a blob: or data:. */
  inBrowser?: boolean;
}

/**
 * In-app downloads (#proj-desktop:#55): the page never picks where a file goes. `start` hands main a Raft file's
 * address (a signed storage URL from the API, which a cross-origin `<a download>` can't save in place); main saves it
 * into the Downloads folder under a name that never overwrites. A blob the page saves (`<a download>` of a blob:)
 * goes the same way without `start`. Every one of them is reported through `onState` until it ends.
 */
export interface DesktopDownloadsBridge {
  /**
   * Resolves with the download's id, or null when main refused the address: not one of Raft's own sources (the
   * configured API origin, Raft's attachment storage), or credentials in it. The page then uses `<a download>`.
   */
  start(request: { url: string; filename: string; key?: DesktopDownloadKey }): Promise<DesktopDownloadId | null>;
  onState(handler: (state: DesktopDownloadState) => void): () => void;
  /** Shows the finished file in Finder / Explorer / the file manager. Says nothing when it can't: see `reveal`. */
  showInFolder(id: DesktopDownloadId): void;
  /**
   * As showInFolder (on macOS Finder also comes to the front), and answers how it went: "missing" when there is no
   * finished file there any more (moved or deleted), "failed" when the file manager couldn't show it. The page says
   * so; showInFolder can't. Absent on older shells: the page calls showInFolder.
   */
  reveal?(id: DesktopDownloadId): Promise<DesktopDownloadRevealResult>;
  /** Opens the finished file with its default app; resolves false when main won't (not openable, gone, failed). */
  open(id: DesktopDownloadId): Promise<boolean>;
  /**
   * Stops a running download (its toast's Cancel, #proj-desktop:#58): main removes what it had written and reports it
   * cancelled. Absent on shells that predate it.
   */
  cancel?(id: DesktopDownloadId): void;
  /** Hands a refused download (`inBrowser`) to the system browser; main keeps its address. Absent on older shells. */
  openInBrowser?(id: DesktopDownloadId): void;
  /**
   * The latest finished download this page started under `key` (start's `key`) whose file is still where main saved
   * it, or null: none, or it was moved or deleted. Main checks the file itself; the page never sees its path. The
   * card of what it saved then offers Open / Show in folder instead of Download (#triage:#786). Absent on older shells.
   */
  findSaved?(key: DesktopDownloadKey): Promise<DesktopSavedDownload | null>;
  /**
   * The Downloads panel (#triage:#786): every download main remembers (in progress, finished, failed, cancelled;
   * kept across restarts, at most 200), newest first, from any of the app's pages. Absent on older shells.
   */
  list?(): Promise<DesktopDownloadEntry[]>;
  /** Each change to what `list` answers, as it happens (a download starts, moves on, ends, or is cleared). */
  onEntries?(handler: (change: DesktopDownloadEntriesChange) => void): () => void;
  /** Takes a download that has ended off the list (`null`: every one that has ended). The file stays where it is. */
  clear?(id: DesktopDownloadId | null): void;
  /** Settings › Downloads (#triage:#786): where downloads go and whether each asks. Absent on older shells. */
  settings?: DesktopDownloadSettingsBridge;
}

/** How a download's Show in folder went (DesktopDownloadsBridge.reveal). */
export type DesktopDownloadRevealResult = "shown" | "missing" | "failed";

/** Where in-app downloads go (Settings › Downloads). */
export interface DesktopDownloadSettings {
  /** The folder downloads go to now, for showing: the chosen one, or the system Downloads folder. */
  folder: string;
  /** No folder chosen: the system Downloads folder, as before the setting. */
  isDefault: boolean;
  /** A folder was chosen but is gone or can't be written (an unplugged drive): downloads go to Downloads meanwhile. */
  unavailable?: boolean;
  /** Ask where to save each file (a Save dialog for each download); off by default. */
  ask: boolean;
}

/**
 * The page never names a folder: `chooseFolder` opens main's own folder picker (resolving with the settings, changed
 * or not when the person cancels), `resetFolder` goes back to the system Downloads folder.
 */
export interface DesktopDownloadSettingsBridge {
  get(): Promise<DesktopDownloadSettings>;
  chooseFolder(): Promise<DesktopDownloadSettings>;
  resetFolder(): Promise<DesktopDownloadSettings>;
  setAsk(ask: boolean): Promise<DesktopDownloadSettings>;
}

/** One row of the Downloads panel (list): as DesktopDownloadState, with when it ran and whether its file is still there. */
export interface DesktopDownloadEntry {
  id: DesktopDownloadId;
  /** As DesktopDownloadState's: the saved name, or the asked-for one once failed or cancelled. */
  filename: string;
  phase: DesktopDownloadPhase;
  receivedBytes: number;
  /** 0 while unknown. */
  totalBytes: number;
  openable: boolean;
  /** "browser": the built-in browser's. Absent: the app's own. */
  source?: "browser";
  /** What it saves, as the page named it (start's `key`): the web can download it again (Retry). */
  key?: DesktopDownloadKey;
  /** Epoch ms. */
  startedAt: number;
  /** Epoch ms; absent while it runs. */
  endedAt?: number;
  /** Finished, but its file is no longer where main saved it (moved or deleted): no Open, no Show in folder. */
  missing?: boolean;
}

/** What changed in the Downloads panel's list: rows new or changed, and rows gone (cleared, or the oldest dropped). */
export interface DesktopDownloadEntriesChange {
  entries: DesktopDownloadEntry[];
  removed: DesktopDownloadId[];
}

/**
 * What a download saves, as the page names it (`attachment:<id>`): at most 200 characters of letters, digits and
 * `:._-` (main/appDownloads.ts downloadKey drops any other). Main only keeps it beside the download to find it again
 * (findSaved); it is never a path.
 */
export type DesktopDownloadKey = string & { readonly __brand: "DesktopDownloadKey" };

/** A finished download whose file is still there (findSaved): Open (when `openable`) and Show in folder act on `id`. */
export interface DesktopSavedDownload {
  id: DesktopDownloadId;
  /** The name it was saved under (`clip (1).mp4`). */
  filename: string;
  openable: boolean;
}
