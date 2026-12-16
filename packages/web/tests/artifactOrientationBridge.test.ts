import assert from "node:assert/strict";
import "./helpers/domSetup";
import {
  attachArtifactOrientationBridge,
  BACK_INTERCEPT_CAPABILITY,
  HOST_BACK_REQUEST_TYPE,
  HOST_BACK_RESULT_TYPE,
  isArtifactOrientationBridgeEnabled,
  ORIENTATION_CAPABILITY_TYPE,
  ORIENTATION_QUERY_TYPE,
  OVERLAY_STATE_TYPE,
  TABLE_VIEWER_STATE_TYPE,
  VIEWPORT_ORIENTATION_CAPABILITY,
  VIEWPORT_ORIENTATION_TYPE,
} from "../src/apps/artifacts/artifactOrientationBridge";
import type { ArtifactOrientation, HostBackResult } from "../src/apps/artifacts/artifactOrientationBridge";
import { RAFT_HOST_BACK_EVENT } from "../src/embed/hostBridge";

function createFakeFrame(src: string): {
  root: HTMLElement;
  iframe: HTMLIFrameElement;
  frameWindow: Window;
  posted: Array<{ data: unknown; targetOrigin: string }>;
} {
  const root = document.createElement("div");
  const iframe = document.createElement("iframe");
  iframe.setAttribute("src", src);
  const posted: Array<{ data: unknown; targetOrigin: string }> = [];
  const frameWindow = {
    postMessage(data: unknown, targetOrigin: string) {
      posted.push({ data, targetOrigin });
    },
  } as unknown as Window;
  Object.defineProperty(iframe, "contentWindow", { value: frameWindow, configurable: true });
  root.appendChild(iframe);
  return { root, iframe, frameWindow, posted };
}

function dispatchFrameMessage(source: Window, origin: string, data: unknown): void {
  const event = new window.MessageEvent("message", { origin, data });
  Object.defineProperty(event, "source", { value: source });
  window.dispatchEvent(event);
}

test("advertises orientation capability, forwards valid landscape/auto messages, and resets on dispose", () => {
  const origin = "https://abc.w.raftusercontent.com";
  const { root, frameWindow, posted } = createFakeFrame(`${origin}/v1/doc.md.html`);
  const emitted: ArtifactOrientation[] = [];

  const dispose = attachArtifactOrientationBridge(root, window, {
    hasCapability: (cap) => cap === "viewport:orientation",
    emit: (orientation) => emitted.push(orientation),
  });

  assert.deepEqual(posted, [
    { data: { type: ORIENTATION_CAPABILITY_TYPE, supported: true, backIntercept: false }, targetOrigin: origin },
  ]);

  // Frame queries capability after load.
  dispatchFrameMessage(frameWindow, origin, { type: ORIENTATION_QUERY_TYPE });
  assert.equal(posted.length, 2);

  // Wrong origin is ignored.
  dispatchFrameMessage(frameWindow, "https://evil.example", {
    type: VIEWPORT_ORIENTATION_TYPE,
    orientation: "landscape",
  });
  assert.deepEqual(emitted, []);

  // Valid origin locks landscape; unknown value coerces to auto.
  dispatchFrameMessage(frameWindow, origin, {
    type: VIEWPORT_ORIENTATION_TYPE,
    orientation: "landscape",
  });
  dispatchFrameMessage(frameWindow, origin, {
    type: VIEWPORT_ORIENTATION_TYPE,
    orientation: "portrait-upside-down",
  });
  dispatchFrameMessage(frameWindow, origin, {
    type: VIEWPORT_ORIENTATION_TYPE,
    orientation: "landscape",
  });
  assert.deepEqual(emitted, ["landscape", "auto", "landscape"]);

  // Teardown while locked emits auto once.
  dispose();
  assert.deepEqual(emitted, ["landscape", "auto", "landscape", "auto"]);
});

test("when host lacks viewport:orientation capability, advertises supported=false and ignores orientation requests", () => {
  const origin = "https://abc.w.raftusercontent.com";
  const { root, frameWindow, posted } = createFakeFrame(`${origin}/v1/doc.md.html`);
  const emitted: ArtifactOrientation[] = [];

  const dispose = attachArtifactOrientationBridge(root, window, {
    hasCapability: () => false,
    emit: (orientation) => emitted.push(orientation),
  });

  assert.deepEqual(posted, [
    { data: { type: ORIENTATION_CAPABILITY_TYPE, supported: false, backIntercept: false }, targetOrigin: origin },
  ]);

  dispatchFrameMessage(frameWindow, origin, {
    type: VIEWPORT_ORIENTATION_TYPE,
    orientation: "landscape",
  });
  assert.deepEqual(emitted, []);

  dispose();
  assert.deepEqual(emitted, []);
});

test("reloading the iframe (raft:orientation-query while locked) releases landscape back to auto", () => {
  const origin = "https://abc.w.raftusercontent.com";
  const { root, frameWindow, posted } = createFakeFrame(`${origin}/v2/doc.md.html`);
  const emitted: ArtifactOrientation[] = [];

  const dispose = attachArtifactOrientationBridge(root, window, {
    hasCapability: () => true,
    emit: (orientation) => emitted.push(orientation),
  });

  dispatchFrameMessage(frameWindow, origin, {
    type: VIEWPORT_ORIENTATION_TYPE,
    orientation: "landscape",
  });
  assert.deepEqual(emitted, ["landscape"]);

  // Simulates iframe reload (e.g. version update or retry): fresh script queries capability.
  dispatchFrameMessage(frameWindow, origin, { type: ORIENTATION_QUERY_TYPE });
  assert.deepEqual(emitted, ["landscape", "auto"]);
  assert.equal(posted.length, 2);

  // Already unlocked: disposing does not emit a duplicate auto.
  dispose();
  assert.deepEqual(emitted, ["landscape", "auto"]);
});

test("HTML Artifacts never enable the orientation bridge and posting viewport:orientation does not emit", () => {
  assert.equal(isArtifactOrientationBridgeEnabled({ kind: "markdown", ready: true, occluded: false }), true);
  assert.equal(isArtifactOrientationBridgeEnabled({ kind: "markdown", ready: true, occluded: true }), false);
  assert.equal(isArtifactOrientationBridgeEnabled({ kind: "markdown", ready: false, occluded: false }), false);
  assert.equal(isArtifactOrientationBridgeEnabled({ kind: "html", ready: true, occluded: false }), false);

  const origin = "https://abc.w.raftusercontent.com";
  const { root, frameWindow } = createFakeFrame(`${origin}/v1/index.html`);
  const emitted: ArtifactOrientation[] = [];

  const dispose = isArtifactOrientationBridgeEnabled({ kind: "html", ready: true, occluded: false })
    ? attachArtifactOrientationBridge(root, window, {
        hasCapability: () => true,
        emit: (orientation) => emitted.push(orientation),
      })
    : null;
  assert.equal(dispose, null);

  dispatchFrameMessage(frameWindow, origin, {
    type: VIEWPORT_ORIENTATION_TYPE,
    orientation: "landscape",
  });
  assert.deepEqual(emitted, []);
});

test("re-emits landscape on visibilitychange (visible) and pageshow when cached viewer returns", () => {
  const origin = "https://abc.w.raftusercontent.com";
  const { root, frameWindow, posted } = createFakeFrame(`${origin}/v1/doc.md.html`);
  const emitted: ArtifactOrientation[] = [];
  let visibilityState: DocumentVisibilityState = "visible";
  const origDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });

  try {
    const dispose = attachArtifactOrientationBridge(root, window, {
      hasCapability: () => true,
      emit: (orientation) => emitted.push(orientation),
    });

    // Unlocked: hiding and showing does not emit landscape.
    visibilityState = "hidden";
    document.dispatchEvent(new window.Event("visibilitychange"));
    visibilityState = "visible";
    document.dispatchEvent(new window.Event("visibilitychange"));
    assert.deepEqual(emitted, []);

    // Lock landscape, then hide/re-show cached WebView: re-emits landscape on visible.
    dispatchFrameMessage(frameWindow, origin, {
      type: VIEWPORT_ORIENTATION_TYPE,
      orientation: "landscape",
    });
    assert.deepEqual(emitted, ["landscape"]);

    visibilityState = "hidden";
    document.dispatchEvent(new window.Event("visibilitychange"));
    assert.deepEqual(emitted, ["landscape"]);

    visibilityState = "visible";
    document.dispatchEvent(new window.Event("visibilitychange"));
    assert.deepEqual(emitted, ["landscape", "landscape"]);

    // pageshow while locked also re-emits landscape.
    window.dispatchEvent(new window.Event("pageshow"));
    assert.deepEqual(emitted, ["landscape", "landscape", "landscape"]);

    // pagehide releases lock -> pageshow re-advertises capability so an iframe can re-sync if needed.
    const postedBeforePageShow = posted.length;
    window.dispatchEvent(new window.Event("pagehide"));
    assert.deepEqual(emitted, ["landscape", "landscape", "landscape", "auto"]);
    window.dispatchEvent(new window.Event("pageshow"));
    assert.equal(posted.length, postedBeforePageShow + 1);
    assert.deepEqual(posted.at(-1), {
      data: { type: ORIENTATION_CAPABILITY_TYPE, supported: true, backIntercept: true },
      targetOrigin: origin,
    });

    dispose();
  } finally {
    if (origDescriptor) {
      Object.defineProperty(document, "visibilityState", origDescriptor);
    } else {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
  }
});

test("bridges navigation:back-intercept state, forwards raft:host-back {id} and echoes navigation:back-result, and resets on reload/pagehide/dispose", () => {
  const origin = "https://abc.w.raftusercontent.com";
  const { root, frameWindow, posted } = createFakeFrame(`${origin}/v1/doc.md.html`);
  const backEmits: boolean[] = [];
  const backResults: HostBackResult[] = [];

  const dispose = attachArtifactOrientationBridge(root, window, {
    hasCapability: (cap) => cap === BACK_INTERCEPT_CAPABILITY,
    emit: () => {},
    emitBackIntercept: (active) => backEmits.push(active),
    emitBackResult: (result) => backResults.push(result),
  });

  // Works even when viewport:orientation is not advertised (e.g. tablet host).
  assert.deepEqual(posted, [
    { data: { type: ORIENTATION_CAPABILITY_TYPE, supported: false, backIntercept: true }, targetOrigin: origin },
  ]);

  // Host Back while inactive immediately replies handled=false without posting into iframe.
  window.dispatchEvent(new window.CustomEvent(RAFT_HOST_BACK_EVENT, { detail: { id: "idle-1" } }));
  assert.equal(posted.length, 1);
  assert.deepEqual(backResults, [{ id: "idle-1", handled: false }]);

  // Wrong origin is ignored.
  dispatchFrameMessage(frameWindow, "https://evil.example", {
    type: OVERLAY_STATE_TYPE,
    open: true,
  });
  assert.deepEqual(backEmits, []);

  // Opening overlay emits active=true once (idempotent against duplicate open:true).
  dispatchFrameMessage(frameWindow, origin, { type: OVERLAY_STATE_TYPE, open: true });
  dispatchFrameMessage(frameWindow, origin, { type: TABLE_VIEWER_STATE_TYPE, open: true });
  assert.deepEqual(backEmits, [true]);

  // Iframe cannot forge a back-result for an id the host never dispatched.
  dispatchFrameMessage(frameWindow, origin, {
    type: HOST_BACK_RESULT_TYPE,
    id: "forged-1",
    handled: true,
  });
  assert.deepEqual(backResults, [{ id: "idle-1", handled: false }]);

  // Host Back while active posts raft:host-back {id} to the Markdown iframe origin.
  window.dispatchEvent(new window.CustomEvent(RAFT_HOST_BACK_EVENT, { detail: { id: "req-1" } }));
  assert.deepEqual(posted.at(-1), {
    data: { type: HOST_BACK_REQUEST_TYPE, id: "req-1" },
    targetOrigin: origin,
  });

  // Iframe closes overlay and replies handled=true -> echoed once (duplicate result ignored).
  dispatchFrameMessage(frameWindow, origin, { type: OVERLAY_STATE_TYPE, open: false });
  dispatchFrameMessage(frameWindow, origin, { type: OVERLAY_STATE_TYPE, open: false });
  dispatchFrameMessage(frameWindow, origin, { type: HOST_BACK_RESULT_TYPE, id: "req-1", handled: true });
  dispatchFrameMessage(frameWindow, origin, { type: HOST_BACK_RESULT_TYPE, id: "req-1", handled: true });
  assert.deepEqual(backEmits, [true, false]);
  assert.deepEqual(backResults, [
    { id: "idle-1", handled: false },
    { id: "req-1", handled: true },
  ]);

  // Reopen, dispatch Back, then iframe reloads before replying -> releases active and resolves handled=false.
  dispatchFrameMessage(frameWindow, origin, { type: OVERLAY_STATE_TYPE, open: true });
  window.dispatchEvent(new window.CustomEvent(RAFT_HOST_BACK_EVENT, { detail: { id: "req-reload" } }));
  dispatchFrameMessage(frameWindow, origin, { type: ORIENTATION_QUERY_TYPE });
  assert.deepEqual(backEmits, [true, false, true, false]);
  assert.deepEqual(backResults.at(-1), { id: "req-reload", handled: false });

  // Reopen, then pagehide -> releases back-intercept; pageshow re-advertises so iframe can re-sync.
  dispatchFrameMessage(frameWindow, origin, { type: OVERLAY_STATE_TYPE, open: true });
  window.dispatchEvent(new window.Event("pagehide"));
  assert.deepEqual(backEmits, [true, false, true, false, true, false]);
  const postedBeforeShow = posted.length;
  window.dispatchEvent(new window.Event("pageshow"));
  assert.equal(posted.length, postedBeforeShow + 1);
  assert.deepEqual(posted.at(-1), {
    data: { type: ORIENTATION_CAPABILITY_TYPE, supported: false, backIntercept: true },
    targetOrigin: origin,
  });

  // Reopen, dispatch Back, then dispose before reply -> releases back-intercept and resolves handled=false.
  dispatchFrameMessage(frameWindow, origin, { type: OVERLAY_STATE_TYPE, open: true });
  window.dispatchEvent(new window.CustomEvent(RAFT_HOST_BACK_EVENT, { detail: { id: "req-dispose" } }));
  dispose();
  assert.deepEqual(backEmits, [true, false, true, false, true, false, true, false]);
  assert.deepEqual(backResults.at(-1), { id: "req-dispose", handled: false });
});

test("re-emits navigation:back-intercept on visibilitychange (visible) and pageshow, and fails safe if iframe detaches before raft:host-back", () => {
  const origin = "https://abc.w.raftusercontent.com";
  const { root, iframe, frameWindow } = createFakeFrame(`${origin}/v1/doc.md.html`);
  const backEmits: boolean[] = [];
  const backResults: HostBackResult[] = [];
  let visibilityState: DocumentVisibilityState = "visible";
  const origDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });

  try {
    const dispose = attachArtifactOrientationBridge(root, window, {
      hasCapability: (cap) => cap === VIEWPORT_ORIENTATION_CAPABILITY || cap === BACK_INTERCEPT_CAPABILITY,
      emit: () => {},
      emitBackIntercept: (active) => backEmits.push(active),
      emitBackResult: (result) => backResults.push(result),
    });

    dispatchFrameMessage(frameWindow, origin, { type: OVERLAY_STATE_TYPE, open: true });
    assert.deepEqual(backEmits, [true]);

    visibilityState = "hidden";
    document.dispatchEvent(new window.Event("visibilitychange"));
    visibilityState = "visible";
    document.dispatchEvent(new window.Event("visibilitychange"));
    assert.deepEqual(backEmits, [true, true]);

    window.dispatchEvent(new window.Event("pageshow"));
    assert.deepEqual(backEmits, [true, true, true]);

    // If iframe is removed before host dispatches Back, bridge clears active=false and replies handled=false.
    iframe.remove();
    window.dispatchEvent(new window.CustomEvent(RAFT_HOST_BACK_EVENT, { detail: { id: "detached-1" } }));
    assert.deepEqual(backEmits, [true, true, true, false]);
    assert.deepEqual(backResults, [{ id: "detached-1", handled: false }]);

    dispose();
  } finally {
    if (origDescriptor) {
      Object.defineProperty(document, "visibilityState", origDescriptor);
    } else {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
  }
});

test("when host lacks navigation:back-intercept capability, ignores overlay-state and raft:host-back", () => {
  const origin = "https://abc.w.raftusercontent.com";
  const { root, frameWindow, posted } = createFakeFrame(`${origin}/v1/doc.md.html`);
  const backEmits: boolean[] = [];
  const backResults: HostBackResult[] = [];

  const dispose = attachArtifactOrientationBridge(root, window, {
    hasCapability: (cap) => cap === VIEWPORT_ORIENTATION_CAPABILITY,
    emit: () => {},
    emitBackIntercept: (active) => backEmits.push(active),
    emitBackResult: (result) => backResults.push(result),
  });

  dispatchFrameMessage(frameWindow, origin, { type: OVERLAY_STATE_TYPE, open: true });
  assert.deepEqual(backEmits, []);
  const postedCount = posted.length;
  window.dispatchEvent(new window.CustomEvent(RAFT_HOST_BACK_EVENT, { detail: { id: "no-cap-1" } }));
  assert.equal(posted.length, postedCount);
  assert.deepEqual(backResults, []);

  dispose();
});
