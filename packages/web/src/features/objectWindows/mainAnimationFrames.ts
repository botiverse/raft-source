// The main page's animation frames while an object window shows what it draws
// (#proj-workspace:#517).
//
// An object window's document is driven by this page's code
// (objectWindowStore.ts), and so is every requestAnimationFrame that code asks
// for: the bare global, this page's, which Chromium runs only while this
// page's own window is shown. Raft Desktop's main window is hidden while it is
// not on screen (minimized, hidden on close on macOS, in another Space, as
// behind an object window in macOS full screen); its frames stop there, and
// with them whatever an object window waits a frame for. Base UI opens a menu
// a frame after the press on its trigger (floating-ui-react useClick,
// `mousedown`), so the Artifact window's ⋯ did nothing in full screen.
// visiblePoll.ts counts an object window's document as the page for the same
// reason.
//
// So while this page is hidden and an object window's document is visible,
// the page's frames come from that window's: once the first object window
// opens, the global requestAnimationFrame / cancelAnimationFrame go through
// here. With this page visible (or no object window visible) a frame is this
// page's own, as before. A frame waiting on a window that no longer ticks
// (it hid or closed, or this page showed again) moves to the one that ticks
// now, and one that a window has not run within FRAME_WATCHDOG_MS is asked
// for again (a window the shell destroyed without a pagehide or a
// visibilitychange never runs it): Base UI keeps one frame in flight for all of
// its frames, so a lost one would stop every later one. Its callback gets this
// page's clock (performance.now()), never the other document's timeline.

/** What the router needs of an object window. */
export interface FrameSourceWindow {
  readonly closed: boolean;
  readonly document: Pick<Document, "visibilityState">;
  requestAnimationFrame(callback: FrameRequestCallback): number;
  cancelAnimationFrame(handle: number): void;
}

/** This page's own frames, and whether it is shown. */
export interface MainFrames {
  request(callback: FrameRequestCallback): number;
  cancel(handle: number): void;
  visible(): boolean;
  now(): number;
  /** This page's timer (the watchdog): a hidden page's runs late, about once a second, but it runs. */
  later(callback: () => void, ms: number): unknown;
  cancelLater(handle: unknown): void;
}

export interface AnimationFrameRouter {
  request(callback: FrameRequestCallback): number;
  cancel(id: number): void;
  /** The page or a window was shown or hidden, or a window came or went: waiting frames move to the source that ticks. */
  reroute(): void;
}

/**
 * The first id a routed frame gets: past any id a window's own requestAnimationFrame hands out, so an id of either
 * kind is never taken for the other (a native cancel given a routed id cancels nothing, and the reverse).
 */
export const ROUTED_FRAME_FIRST_ID = 1_000_000_000;

/** A frame an object window has not run this long after it was asked for is asked for again, from the source that ticks then. */
export const FRAME_WATCHDOG_MS = 250;

interface PendingFrame {
  callback: FrameRequestCallback;
  /** The object window it waits on; null: this page's own frame. */
  source: FrameSourceWindow | null;
  handle: number;
  /** While it waits on a window: the timer that asks for it again (FRAME_WATCHDOG_MS). */
  watchdog: unknown;
}

function isShown(win: FrameSourceWindow): boolean {
  try {
    return !win.closed && win.document.visibilityState === "visible";
  } catch {
    return false;
  }
}

/** Frames from `main` while it is visible, else from the first of `companions` that is visible, else `main`'s. */
export function createAnimationFrameRouter(main: MainFrames, companions: () => Iterable<FrameSourceWindow>): AnimationFrameRouter {
  const pending = new Map<number, PendingFrame>();
  let nextId = ROUTED_FRAME_FIRST_ID;

  const currentSource = (): FrameSourceWindow | null => {
    if (main.visible()) return null;
    for (const win of companions()) {
      if (isShown(win)) return win;
    }
    return null;
  };

  const schedule = (id: number, frame: PendingFrame, source: FrameSourceWindow | null) => {
    const run = (time: number) => {
      if (pending.get(id) !== frame) return;
      pending.delete(id);
      disarm(frame);
      frame.callback(frame.source ? main.now() : time);
    };
    if (source) {
      try {
        frame.source = source;
        frame.handle = source.requestAnimationFrame(run);
        frame.watchdog = main.later(() => {
          frame.watchdog = null;
          if (pending.get(id) !== frame || frame.source !== source) return;
          unschedule(frame);
          schedule(id, frame, currentSource());
        }, FRAME_WATCHDOG_MS);
        return;
      } catch {
        // The window went meanwhile: this page's own frame.
      }
    }
    frame.source = null;
    frame.handle = main.request(run);
  };

  const disarm = (frame: PendingFrame) => {
    if (frame.watchdog === null) return;
    main.cancelLater(frame.watchdog);
    frame.watchdog = null;
  };

  const unschedule = (frame: PendingFrame) => {
    disarm(frame);
    try {
      if (frame.source) frame.source.cancelAnimationFrame(frame.handle);
      else main.cancel(frame.handle);
    } catch {
      // The window went: its frame never comes.
    }
  };

  return {
    request(callback) {
      const id = nextId;
      nextId += 1;
      const frame: PendingFrame = { callback, source: null, handle: 0, watchdog: null };
      pending.set(id, frame);
      schedule(id, frame, currentSource());
      return id;
    },
    cancel(id) {
      const frame = pending.get(id);
      if (frame) {
        pending.delete(id);
        unschedule(frame);
      } else if (id < ROUTED_FRAME_FIRST_ID) {
        // A frame asked for from this page's own requestAnimationFrame, kept from before the routing.
        main.cancel(id);
      }
    },
    reroute() {
      const source = currentSource();
      for (const [id, frame] of pending) {
        if (frame.source === source) continue;
        unschedule(frame);
        schedule(id, frame, source);
      }
    },
  };
}

/**
 * Route the global requestAnimationFrame / cancelAnimationFrame (createAnimationFrameRouter) over this page and the
 * object windows `companions` lists, until the returned stop. `watch` tells of a change to that list; each listed
 * window's visibilitychange, and this page's, reroute too. Nothing where the global has no animation frames.
 */
export function routeMainAnimationFrames(
  companions: () => FrameSourceWindow[],
  watch: (onChange: () => void) => () => void,
): () => void {
  const scope = globalThis;
  const nativeRequest = scope.requestAnimationFrame;
  const nativeCancel = scope.cancelAnimationFrame;
  if (typeof nativeRequest !== "function" || typeof nativeCancel !== "function") return () => {};
  let routing = true;
  const router = createAnimationFrameRouter({
    request: (callback) => nativeRequest.call(scope, callback),
    cancel: (handle) => nativeCancel.call(scope, handle),
    visible: () => document.visibilityState !== "hidden",
    now: () => performance.now(),
    later: (callback, ms) => setTimeout(callback, ms),
    cancelLater: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }, () => (routing ? companions() : []));

  const watched = new Set<FrameSourceWindow>();
  const listen = (win: FrameSourceWindow, on: boolean) => {
    try {
      const doc = win.document as Document;
      if (on) doc.addEventListener("visibilitychange", router.reroute);
      else doc.removeEventListener("visibilitychange", router.reroute);
    } catch {
      // A window already gone fires nothing.
    }
  };
  const sync = () => {
    const now = new Set(routing ? companions() : []);
    for (const win of watched) {
      if (!now.has(win)) { listen(win, false); watched.delete(win); }
    }
    for (const win of now) {
      if (!watched.has(win)) { listen(win, true); watched.add(win); }
    }
    router.reroute();
  };

  const request = (callback: FrameRequestCallback) => router.request(callback);
  const cancel = (id: number) => router.cancel(id);
  scope.requestAnimationFrame = request;
  scope.cancelAnimationFrame = cancel;
  document.addEventListener("visibilitychange", router.reroute);
  const unwatch = watch(sync);
  sync();

  return () => {
    unwatch();
    document.removeEventListener("visibilitychange", router.reroute);
    routing = false;
    // What still waits on a window: this page's own frames from now on.
    sync();
    if (scope.requestAnimationFrame === request) scope.requestAnimationFrame = nativeRequest;
    if (scope.cancelAnimationFrame === cancel) scope.cancelAnimationFrame = nativeCancel;
  };
}
