import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { DesktopServerViewsBridge } from "@botiverse/raft-shared";

import { HostIntegration } from "../src/host/hostCommands";
import { ObjectWindowNavigation } from "../src/features/objectWindows/ObjectWindowNavigation";
import { applyBootServerTheme, writeCachedServerTheme } from "../src/theme/serverTheme";
import { useAuthStore } from "../src/store/authStore";
import type { User } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { webPreviewOpensBeside } from "../src/features/webPreview/useWebPreview";

const acme = { id: "s1", slug: "acme", name: "Acme" } as Server;
const beta = { id: "s2", slug: "beta", name: "Beta" } as Server;

function setDesktopServerViews(views: Partial<DesktopServerViewsBridge> | null) {
  if (!views) {
    delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
    return;
  }
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = {
    isDesktop: true,
    serverViews: {
      serverId: null,
      reportRootServer: () => {},
      activate: async () => true,
      signedOut: () => {},
      onNavigate: () => () => {},
      ...views,
    },
  };
}

afterEach(() => {
  cleanup();
  setDesktopServerViews(null);
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeDecor;
  useServerStore.setState({ servers: [], current: null, loading: true });
});

describe("HostIntegration and serverViews DOM wiring", () => {
  it("reports null at boot and updates reportRootServer on the root page only, while wiring onNavigate", () => {
    const reported: Array<string | null> = [];
    let navigateHandler: ((route: string) => void) | null = null;
    setDesktopServerViews({
      serverId: null,
      reportRootServer: (id) => reported.push(id),
      onNavigate: (fn) => {
        navigateHandler = fn;
        return () => { navigateHandler = null; };
      },
    });

    let currentPath = "";
    function LocationProbe() {
      const loc = useLocation();
      currentPath = `${loc.pathname}${loc.search}`;
      return null;
    }

    const view = render(
      <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>
        <HostIntegration />
        <LocationProbe />
      </MemoryRouter>,
    );

    assert.deepEqual(reported, [null]);

    act(() => {
      useServerStore.setState({ servers: [acme], current: acme, loading: false });
    });
    assert.deepEqual(reported, [null, "s1"]);

    act(() => {
      navigateHandler?.("/s/acme/channel/c2?thread=m9");
    });
    assert.equal(currentPath, "/s/acme/channel/c2?thread=m9");

    // Unsafe external URLs are rejected by desktopRouteFromPath.
    act(() => {
      navigateHandler?.("https://evil.example/phish");
    });
    assert.equal(currentPath, "/s/acme/channel/c2?thread=m9");

    view.unmount();
    assert.equal(navigateHandler, null);
  });

  it("never calls reportRootServer from a secondary server view", () => {
    const reported: Array<string | null> = [];
    setDesktopServerViews({
      serverId: "s2",
      reportRootServer: (id) => reported.push(id),
    });
    useServerStore.setState({ servers: [beta], current: beta, loading: false });

    render(
      <MemoryRouter initialEntries={["/s/beta/channel/c1"]}>
        <HostIntegration />
      </MemoryRouter>,
    );

    assert.deepEqual(reported, []);
  });

  it("applies the pinned server's cached theme on / before first paint", () => {
    writeCachedServerTheme("s2", { theme: "boring", decor: false }, "beta");
    setDesktopServerViews({ serverId: "s2" });

    applyBootServerTheme("/");

    assert.equal(document.documentElement.dataset.theme, "boring");
    assert.equal(document.documentElement.dataset.themeDecor, "off");
  });

  it("notifies root signedOut on root logout, account switch, and cross-view storage token clear", () => {
    let signedOutCalls = 0;
    setDesktopServerViews({
      serverId: null,
      signedOut: () => { signedOutCalls += 1; },
    });

    const userA = { id: "u-a", email: "a@example.com", name: "alice" } as User;
    const userB = { id: "u-b", email: "b@example.com", name: "bob" } as User;

    act(() => {
      useAuthStore.getState().applySignIn({ user: userA, accessToken: "at-a", refreshToken: "rt-a" });
    });
    assert.equal(signedOutCalls, 0);

    // Switching directly to another account resets useServerStore.current through null and notifies main to drop secondary views.
    useServerStore.setState({ servers: [acme], current: acme, loading: false });
    act(() => {
      useAuthStore.getState().applySignIn({ user: userB, accessToken: "at-b", refreshToken: "rt-b" });
    });
    assert.equal(signedOutCalls, 1);
    assert.equal(useServerStore.getState().current, null);

    // Secondary server view clearing tokens in shared storage clears root auth state and fires signedOut() from root.
    act(() => {
      localStorage.removeItem("slock_access_token");
      localStorage.removeItem("slock_refresh_token");
      window.dispatchEvent(new StorageEvent("storage", { key: "slock_access_token" }));
    });
    assert.equal(useAuthStore.getState().user, null);
    assert.equal(signedOutCalls, 2);

    // Explicit logout on root also fires signedOut().
    act(() => {
      useAuthStore.getState().applySignIn({ user: userA, accessToken: "at-a2", refreshToken: "rt-a2" });
      useAuthStore.getState().logout();
    });
    assert.equal(signedOutCalls, 3);
  });

  it("disables sandboxed web preview fallback on secondary server views", () => {
    setDesktopServerViews({ serverId: "s2" });
    assert.equal(webPreviewOpensBeside(), false);
    // The window's own page, and a browser: the frame opens beside.
    setDesktopServerViews({ serverId: null });
    assert.equal(webPreviewOpensBeside(), true);
    setDesktopServerViews(null);
    assert.equal(webPreviewOpensBeside(), true);
  });

  it("delegates cross-server object-window links to activateServerView and focuses mainWindow without raising the originating view", async () => {
    const activations: Array<{ serverId: string; route?: string }> = [];
    let focusWindowCalls = 0;
    let raiseMainCalls = 0;
    (window as unknown as { raftDesktop?: unknown }).raftDesktop = {
      isDesktop: true,
      focusWindow: () => { focusWindowCalls += 1; },
      objectWindows: {
        raise: async () => {
          raiseMainCalls += 1;
          return true;
        },
      },
      serverViews: {
        serverId: "s1",
        reportRootServer: () => {},
        activate: async (serverId: string, route?: string) => {
          activations.push({ serverId, route });
          return true;
        },
        signedOut: () => {},
        onNavigate: () => () => {},
      },
    };
    useServerStore.setState({ servers: [acme, beta], current: acme, loading: false });

    const childDoc = document.implementation.createHTMLDocument("object-win");
    const base = childDoc.createElement("base");
    base.href = window.location.origin;
    childDoc.head.appendChild(base);
    const link = childDoc.createElement("a");
    link.href = `${window.location.origin}/s/beta/channel/c9`;
    link.textContent = "Beta #c9";
    childDoc.body.appendChild(link);

    render(
      <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>
        <ObjectWindowNavigation doc={childDoc} />
      </MemoryRouter>,
    );

    await act(async () => {
      link.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.deepEqual(activations, [{ serverId: "s2", route: "/s/beta/channel/c9" }]);
    assert.equal(focusWindowCalls, 1);
    assert.equal(raiseMainCalls, 0);
  });
});
