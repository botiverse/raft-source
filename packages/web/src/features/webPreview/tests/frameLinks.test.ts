// A link out of a frame Raft doesn't trust (an Artifact's page, an HTML attachment's preview) joins the one link
// decision (#proj-workspace:#506 PR 3b): frameLinks openLinkFromFrame, per source × How web links open × activation ×
// main or object window × Raft Desktop or a browser.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

import { frameActivation, openLinkFromFrame } from "../frameLinks";
import type { FrameLinkSource } from "../frameLinks";
import { resetInstalledApps, useInstalledAppsStore } from "../installedApps";
import { answerWebLinkChoice, useWebLinkChoiceStore } from "../pageLinkOpener";
import { WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, readWebLinkOpenPreference } from "../../../store/webLinkOpenPreference";
import type { WebLinkOpenPreference } from "../../../store/webLinkOpenPreference";
import { openObject, registerShellRouter } from "../../../workspace/openObject";
import type { OpenOptions, PaneObjectRef } from "../../../workspace/openObject";

const SITE = "https://example.com/guide?x=1";
const SOURCES: readonly FrameLinkSource[] = ["artifact", "attachment-preview"];

type FakeWindow = Window & { open: ReturnType<typeof vi.fn>; raftDesktop?: unknown };

function fakeWindow(activation?: { isActive: boolean }): FakeWindow {
  const store = new Map<string, string>();
  return {
    open: vi.fn(() => null),
    location: { hostname: "app.raft.build", origin: "https://app.raft.build" },
    navigator: activation ? { userActivation: activation } : {},
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as FakeWindow;
}

let main: FakeWindow;
let routed: { ref: PaneObjectRef; opts: OpenOptions }[];
let unregister: (() => void) | null;
const openInSystemBrowser = vi.fn();

function desktop({ systemBrowser = true }: { systemBrowser?: boolean } = {}): void {
  main.raftDesktop = { webPreview: {}, ...(systemBrowser ? { openInSystemBrowser } : null) };
}

function prefer(preference: WebLinkOpenPreference | null): void {
  if (preference) main.localStorage.setItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, preference);
}

/** The workspace tabs shell's router (layer 2): it takes every open it is handed. */
function shellTakesOpens(): void {
  unregister = registerShellRouter((ref, opts) => {
    routed.push({ ref, opts });
    return true;
  });
}

beforeEach(() => {
  main = fakeWindow();
  vi.stubGlobal("window", main);
  routed = [];
  unregister = null;
  openInSystemBrowser.mockClear();
  useWebLinkChoiceStore.setState({ asking: null });
  resetInstalledApps();
});

afterEach(() => {
  unregister?.();
  useInstalledAppsStore.setState({ serverId: null, origins: [], icons: {} });
  vi.unstubAllGlobals();
});

describe("frameActivation: only a real activation reads the setting", () => {
  test("the host window's navigator.userActivation.isActive", () => {
    assert.equal(frameActivation(fakeWindow({ isActive: true })), true);
    assert.equal(frameActivation(fakeWindow({ isActive: false })), false, "a page's script long after any click");
  });

  test("no User Activation API (jsdom): the caller's own gate is the activation", () => {
    assert.equal(frameActivation(fakeWindow()), true);
  });
});

describe("a browser (no Raft Desktop bridge): as before", () => {
  test("an Artifact's link: a new tab with noopener and noreferrer; nothing asked, whatever the setting", () => {
    for (const preference of ["beside", "browser", null] as const) {
      main = fakeWindow();
      vi.stubGlobal("window", main);
      prefer(preference);
      assert.equal(openLinkFromFrame(SITE, { source: "artifact", view: main, activated: true }), true);
      assert.deepEqual(main.open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
      assert.equal(useWebLinkChoiceStore.getState().asking, null);
    }
  });

  test("an attachment's link keeps its about:blank reservation; a blocked one is not opened (its fallback button)", () => {
    assert.equal(openLinkFromFrame(SITE, { source: "attachment-preview", view: main, activated: true }), false);
    assert.deepEqual(main.open.mock.calls, [["about:blank", "_blank"]]);

    const clicked: string[] = [];
    const popup = {
      opener: {},
      document: {
        createElement: (tag: string) => (tag === "a" ? { click: () => clicked.push("a") } : {}),
        head: { append: () => {} },
        body: { append: () => {} },
      },
    };
    main.open.mockImplementationOnce(() => popup);
    assert.equal(openLinkFromFrame(SITE, { source: "attachment-preview", view: main, activated: true }), true);
    assert.equal(popup.opener, null, "the opener is severed before the page loads");
    assert.deepEqual(clicked, ["a"]);
  });
});

describe("Raft Desktop, the main window, a real activation: the one decision for a plain click", () => {
  for (const source of SOURCES) {
    test(`${source}: In Raft opens the page through openObject, laid out by layer 2, never as an App`, () => {
      desktop();
      prefer("beside");
      shellTakesOpens();
      const from = { tagName: "BUTTON" } as unknown as HTMLElement;
      assert.equal(openLinkFromFrame(SITE, { source, view: main, activated: true, triggerEl: from }), true);
      assert.equal(routed.length, 1);
      assert.deepEqual(routed[0]!.ref, { kind: "page", url: SITE });
      assert.deepEqual(routed[0]!.opts.inRaft, { background: false, app: false });
      assert.equal(routed[0]!.opts.triggerEl, from);
      assert.equal(main.open.mock.calls.length, 0);
    });

    test(`${source}: In your browser goes to the system browser, with no about:blank reservation`, () => {
      desktop();
      prefer("browser");
      shellTakesOpens();
      assert.equal(openLinkFromFrame(SITE, { source, view: main, activated: true }), true);
      assert.deepEqual(main.open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
      assert.equal(routed.length, 0);
    });

    test(`${source}: not chosen yet asks the first-time question (no element), then opens as answered`, () => {
      desktop();
      shellTakesOpens();
      const from = { tagName: "DIV" } as unknown as HTMLElement;
      assert.equal(openLinkFromFrame(SITE, { source, view: main, activated: true, triggerEl: from }), true);
      const asking = useWebLinkChoiceStore.getState().asking;
      assert.equal(asking?.href, SITE);
      assert.equal(asking?.element, null);
      assert.equal(asking?.intent, "plain");
      assert.equal(main.open.mock.calls.length + routed.length, 0, "nothing opens before the answer");

      answerWebLinkChoice("beside");
      assert.equal(readWebLinkOpenPreference(), "beside", "the answer is kept");
      assert.equal(routed.length, 1);
      assert.deepEqual(routed[0]!.opts.inRaft, { background: false, app: false });
      assert.equal(routed[0]!.opts.triggerEl, from, "laid out from where the link came");
    });

    test(`${source}: In Raft where layer 2 can't take it falls back to the system browser`, () => {
      desktop();
      prefer("beside");
      unregister = registerShellRouter(() => false);
      assert.equal(openLinkFromFrame(SITE, { source, view: main, activated: true }), true);
      assert.deepEqual(main.open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
    });
  }
});

describe("Raft Desktop without a real activation, or in an object window: the system browser, as before", () => {
  for (const source of SOURCES) {
    for (const preference of ["beside", "browser", null] as const) {
      test(`${source}, ${String(preference)}: not activated reads and records nothing, asks nothing`, () => {
        desktop();
        prefer(preference);
        shellTakesOpens();
        assert.equal(openLinkFromFrame(SITE, { source, view: main, activated: false }), true);
        assert.deepEqual(main.open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
        assert.equal(routed.length, 0);
        assert.equal(useWebLinkChoiceStore.getState().asking, null);
        assert.equal(readWebLinkOpenPreference(), preference);
      });

      test(`${source}, ${String(preference)}: an object window opens it from its own window, never in Raft`, () => {
        desktop();
        prefer(preference);
        shellTakesOpens();
        const objectWindow = fakeWindow({ isActive: true });
        assert.equal(openLinkFromFrame(SITE, { source, view: objectWindow, activated: true }), true);
        assert.deepEqual(objectWindow.open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
        assert.equal(main.open.mock.calls.length + routed.length, 0);
        assert.equal(useWebLinkChoiceStore.getState().asking, null);
      });
    }
  }
});

describe("what a frame's address is: no App identity, never into Raft's own routes", () => {
  for (const source of SOURCES) {
    if (source === "attachment-preview") {
      test(`${source}: Raft's own page goes to the system browser by name, never window.open (an in-app route)`, () => {
        desktop();
        prefer("beside");
        shellTakesOpens();
        const raftPage = "https://app.raft.build/s/acme/channel/0f6c2a8e-0000-4000-8000-000000000001";
        assert.equal(openLinkFromFrame(raftPage, { source, view: main, activated: true }), true);
        assert.deepEqual(openInSystemBrowser.mock.calls, [[raftPage]]);
        assert.equal(main.open.mock.calls.length + routed.length, 0);
      });

      test(`${source}: on a shell without openInSystemBrowser a Raft page opens nothing`, () => {
        desktop({ systemBrowser: false });
        const raftPage = "https://app.raft.build/s/acme";
        assert.equal(openLinkFromFrame(raftPage, { source, view: fakeWindow(), activated: true }), false);
        assert.equal(main.open.mock.calls.length, 0);
      });
    } else {
      test(`${source}: Raft's own page (a link to another Artifact) opens as before, window.open for main's own-page route, not the system browser`, () => {
        desktop();
        prefer("browser");
        shellTakesOpens();
        const raftPage = "https://app.raft.build/s/acme/artifacts/0f6c2a8e-0000-4000-8000-000000000001";
        assert.equal(openLinkFromFrame(raftPage, { source, view: main, activated: true }), true);
        assert.deepEqual(main.open.mock.calls, [[raftPage, "_blank", "noopener,noreferrer"]]);
        assert.equal(openInSystemBrowser.mock.calls.length + routed.length, 0);
        assert.equal(useWebLinkChoiceStore.getState().asking, null, "never asked: How web links open is about other sites");
      });
    }

    test(`${source}: an installed App's address is a web page to the system browser, never the App's tab`, () => {
      desktop();
      prefer("beside");
      shellTakesOpens();
      useInstalledAppsStore.setState({ serverId: "s1", origins: ["https://stamp.build"], icons: {} });
      const appPage = "https://stamp.build/github/botiverse/slock/pull/1";
      assert.equal(openLinkFromFrame(appPage, { source, view: main, activated: true }), true);
      assert.deepEqual(main.open.mock.calls, [[appPage, "_blank", "noopener,noreferrer"]]);
      assert.equal(routed.length, 0);
    });
  }
});

describe("the first-time question's answer for a frame's link", () => {
  test("is decided with no App origins too: an App installed meanwhile doesn't take it into Raft as an App link", () => {
    main.raftDesktop = { webPreview: { tabs: { list: {} } }, openInSystemBrowser };
    shellTakesOpens();
    assert.equal(openLinkFromFrame(SITE, { source: "artifact", view: main, activated: true }), true);
    assert.equal(useWebLinkChoiceStore.getState().asking?.href, SITE);
    useInstalledAppsStore.setState({ serverId: "s1", origins: [new URL(SITE).origin], icons: {} });

    answerWebLinkChoice("browser");
    assert.deepEqual(main.open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
    assert.equal(routed.length, 0);
  });

  test("answered In Raft for an App installed meanwhile: the system browser, never laid out as the App's tab", () => {
    main.raftDesktop = { webPreview: { tabs: { list: {} } }, openInSystemBrowser };
    shellTakesOpens();
    assert.equal(openLinkFromFrame(SITE, { source: "artifact", view: main, activated: true }), true);
    assert.equal(useWebLinkChoiceStore.getState().asking?.href, SITE);
    useInstalledAppsStore.setState({ serverId: "s1", origins: [new URL(SITE).origin], icons: {} });

    answerWebLinkChoice("beside");
    assert.equal(readWebLinkOpenPreference(), "beside", "the answer is still remembered");
    assert.deepEqual(main.open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
    assert.equal(routed.length, 0);
  });
});

describe("layer 2 without the workspace tabs shell (the page's legacy opener)", () => {
  test("a page a frame's link sent to Raft is laid out even though its trigger isn't a marked content link", () => {
    desktop();
    // No conversation on screen to open it beside (no document here): the layout's own fallback, the system browser.
    assert.equal(openObject({ kind: "page", url: SITE }, { from: "conversation", triggerEl: null, inRaft: { background: false, app: false } }), true);
    assert.deepEqual(main.open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
  });
});
