import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";
import { asArtifactId } from "@botiverse/raft-shared";

vi.mock("../src/api/socket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/socket")>();
  const socket = { on: () => socket, off: () => socket, emit: () => socket, connected: false };
  return {
    ...actual,
    getSocket: () => socket,
    connectSocket: () => {},
    disconnectSocket: () => {},
  };
});

const { default: api } = await import("../src/api/client");
const { useChannelStore } = await import("../src/store/channelStore");
const { setArtifactSourceForTests } = await import("../src/apps/artifacts/artifactSource");
const { fakeArtifactSource, resetFakeArtifactSourceForTests } = await import("../src/apps/artifacts/fakeArtifactSource");
const { DeferredAppObjectWindows } = await import("../src/components/layout/DeferredAppObjectWindows");
const { ARTIFACT_OBJECT_WINDOW_KIND } = await import("../src/apps/artifacts/artifactWindowOpening");
const {
  CHAT_OBJECT_WINDOW_KIND,
  THREAD_OBJECT_WINDOW_KIND,
  openObjectWindow,
} = await import("../src/features/objectWindows");
const { resetObjectWindowsForTests, useObjectWindowStore } = await import("../src/features/objectWindows/objectWindowStore");
const { __resetDeferredUiForTest, armFirstScreenGate, openFirstScreenGate } = await import("../src/boot/deferredUi");
const { TestIntlProvider } = await import("./helpers/intl");

type BridgeHost = { raftDesktop?: unknown };
type ChildWindow = Window & typeof globalThis;

const originalApi = { get: api.get, post: api.post, put: api.put, patch: api.patch, delete: api.delete };
const originalEnsureChannel = useChannelStore.getState().ensureChannel;
const createdWindows: ChildWindow[] = [];

function installBridge(objectWindows: boolean) {
  const raise = vi.fn(async () => true);
  const setReusable = vi.fn();
  const setPinchZoom = vi.fn();
  (window as unknown as BridgeHost).raftDesktop = {
    platform: "darwin",
    facts: { canOpenNewWindow: false, objectWindows },
    objectWindows: { raise, setReusable, setPinchZoom },
  };
}

function stubWindowOpen() {
  vi.spyOn(window, "open").mockImplementation(() => {
    const child = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true }).window as unknown as ChildWindow;
    child.matchMedia = window.matchMedia;
    child.HTMLElement.prototype.scrollIntoView = () => {};
    child.HTMLElement.prototype.scrollTo = () => {};
    createdWindows.push(child);
    return child;
  });
}

afterEach(() => {
  cleanup();
  __resetDeferredUiForTest();
  resetObjectWindowsForTests();
  setArtifactSourceForTests(null);
  resetFakeArtifactSourceForTests();
  Object.assign(api, originalApi);
  useChannelStore.setState({ ensureChannel: originalEnsureChannel } as never);
  delete (window as unknown as BridgeHost).raftDesktop;
  vi.restoreAllMocks();
  for (const child of createdWindows.splice(0)) child.close();
});

test("DeferredAppObjectWindows renders nothing and registers no kinds in web browsers or pre-object-window shells", async () => {
  const view = render(
    <MemoryRouter initialEntries={["/s/acme"]}>
      <DeferredAppObjectWindows />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );
  await act(async () => {
    await Promise.resolve();
  });
  assert.ok(view.container.firstChild === null);
  assert.equal(useObjectWindowStore.getState().kinds.size, 0);

  installBridge(false);
  view.rerender(
    <MemoryRouter initialEntries={["/s/acme"]}>
      <DeferredAppObjectWindows />
    </MemoryRouter>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  assert.ok(view.container.firstChild === null);
  assert.equal(useObjectWindowStore.getState().kinds.size, 0);
});

test("DeferredAppObjectWindows lazily loads AppObjectWindows in Raft Desktop, survives parent rerenders, and closes windows on unmount", async () => {
  installBridge(true);
  stubWindowOpen();
  setArtifactSourceForTests(fakeArtifactSource);
  Object.assign(api, {
    get: async () => ({ data: {}, headers: {} }),
    post: async () => ({ data: {}, headers: {} }),
    put: async () => ({ data: {}, headers: {} }),
    patch: async () => ({ data: {}, headers: {} }),
    delete: async () => ({ data: {}, headers: {} }),
  });
  useChannelStore.setState({ ensureChannel: async () => null } as never);

  function ShellHarness({ tick }: { tick: number }) {
    return (
      <MemoryRouter initialEntries={["/s/acme/channel/ch-1"]}>
        <div data-tick={tick}>
          <DeferredAppObjectWindows />
        </div>
      </MemoryRouter>
    );
  }

  const view = render(<ShellHarness tick={0} />, { wrapper: TestIntlProvider });

  await waitFor(() => {
    const kinds = useObjectWindowStore.getState().kinds;
    assert.ok(kinds.has(ARTIFACT_OBJECT_WINDOW_KIND));
    assert.ok(kinds.has(CHAT_OBJECT_WINDOW_KIND));
    assert.ok(kinds.has(THREAD_OBJECT_WINDOW_KIND));
  }, { timeout: 10_000 });

  const artifactKindBefore = useObjectWindowStore.getState().kinds.get(ARTIFACT_OBJECT_WINDOW_KIND);
  let artifactKindDropped = false;
  const unsubscribe = useObjectWindowStore.subscribe((state) => {
    if (!state.kinds.has(ARTIFACT_OBJECT_WINDOW_KIND)) artifactKindDropped = true;
  });

  const artifactId = asArtifactId("pt_fake-bundle-report");
  await act(async () => {
    assert.equal(openObjectWindow(CHAT_OBJECT_WINDOW_KIND, { channelId: "ch-1" }, { key: "ch-1" }), true);
    assert.equal(openObjectWindow(ARTIFACT_OBJECT_WINDOW_KIND, { target: { id: artifactId, version: null }, source: "all" }, { key: artifactId }), true);
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 2);

  const closeSpy0 = vi.spyOn(createdWindows[0]!, "close");
  const closeSpy1 = vi.spyOn(createdWindows[1]!, "close");

  // Re-rendering the host parent (simulating AppShell state/route updates) must keep the
  // Suspense/boundary tree stable so open windows stay alive and kinds stay registered.
  await act(async () => {
    view.rerender(<ShellHarness tick={1} />);
  });
  await act(async () => {
    view.rerender(<ShellHarness tick={2} />);
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 2);
  assert.equal(closeSpy0.mock.calls.length, 0);
  assert.equal(closeSpy1.mock.calls.length, 0);
  assert.equal(artifactKindDropped, false);
  assert.equal(useObjectWindowStore.getState().kinds.get(ARTIFACT_OBJECT_WINDOW_KIND), artifactKindBefore);

  unsubscribe();
  await act(async () => {
    view.unmount();
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
  assert.equal(useObjectWindowStore.getState().kinds.size, 0);
  assert.equal(closeSpy0.mock.calls.length, 1);
  assert.equal(closeSpy1.mock.calls.length, 1);
});

test("DeferredAppObjectWindows waits for firstScreenDone on cold Desktop boot, or mounts immediately if an object window opens early", async () => {
  installBridge(true);
  stubWindowOpen();
  setArtifactSourceForTests(fakeArtifactSource);
  Object.assign(api, {
    get: async () => ({ data: {}, headers: {} }),
    post: async () => ({ data: {}, headers: {} }),
    put: async () => ({ data: {}, headers: {} }),
    patch: async () => ({ data: {}, headers: {} }),
    delete: async () => ({ data: {}, headers: {} }),
  });
  useChannelStore.setState({ ensureChannel: async () => null } as never);
  armFirstScreenGate();

  const view = render(
    <MemoryRouter initialEntries={["/s/acme/channel/ch-1"]}>
      <DeferredAppObjectWindows />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );

  await act(async () => {
    await Promise.resolve();
  });
  assert.equal(useObjectWindowStore.getState().kinds.size, 0, "must wait for firstScreenDone before mounting AppObjectWindows");

  // Opening an object window before firstScreenDone must wake and mount AppObjectWindows immediately.
  await act(async () => {
    assert.equal(openObjectWindow(CHAT_OBJECT_WINDOW_KIND, { channelId: "ch-1" }, { key: "ch-1" }), true);
  });
  await waitFor(() => {
    assert.ok(useObjectWindowStore.getState().kinds.has(CHAT_OBJECT_WINDOW_KIND));
  }, { timeout: 10_000 });

  await act(async () => {
    view.unmount();
  });

  // Also verify opening the first-screen gate mounts AppObjectWindows with no open windows.
  __resetDeferredUiForTest();
  resetObjectWindowsForTests();
  armFirstScreenGate();
  const view2 = render(
    <MemoryRouter initialEntries={["/s/acme/channel/ch-1"]}>
      <DeferredAppObjectWindows />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );
  await act(async () => {
    await Promise.resolve();
  });
  assert.equal(useObjectWindowStore.getState().kinds.size, 0);

  await act(async () => {
    openFirstScreenGate();
  });
  await waitFor(() => {
    assert.ok(useObjectWindowStore.getState().kinds.has(ARTIFACT_OBJECT_WINDOW_KIND));
    assert.ok(useObjectWindowStore.getState().kinds.has(CHAT_OBJECT_WINDOW_KIND));
    assert.ok(useObjectWindowStore.getState().kinds.has(THREAD_OBJECT_WINDOW_KIND));
  }, { timeout: 10_000 });

  await act(async () => {
    view2.unmount();
  });
});
