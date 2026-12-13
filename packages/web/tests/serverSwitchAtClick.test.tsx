import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { BrowserRouter, Route, Router, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import type { Location, Navigator } from "react-router-dom";
import { useServerResolverSync } from "../src/boot/useServerResolverEffects";
import { adoptServerAtNavigation, navigateToServerInPlace } from "../src/navigation/serverSwitch";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";

// A switch to another server makes it current at the click
// (navigation/serverSwitch.ts), so its first requests go out then instead of
// after the old server's page was torn down; ServerResolver, still rendering
// the old URL, must not switch back.

const acme = { id: "s1", slug: "acme", name: "Acme" } as Server;
const beta = { id: "s2", slug: "beta", name: "Beta" } as Server;
const realSetCurrent = useServerStore.getState().setCurrent;

function fakeNavigator(pathname: string): Navigator {
  return { location: { pathname } } as unknown as Navigator;
}

function Harness({ server, current, setCurrent }: { server: Server; current: Server; setCurrent: (server: Server) => void }) {
  useServerResolverSync({
    loading: false,
    serverSlug: server.slug,
    server,
    servers: [acme, beta],
    current,
    location: { pathname: `/s/${server.slug}/settings`, search: "", hash: "", state: null, key: "k" } as Location,
    navigate: () => {},
    setCurrent,
  });
  return null;
}

afterEach(() => {
  cleanup();
  useServerStore.setState({ servers: [], current: null, loading: true, setCurrent: realSetCurrent });
  window.history.replaceState(null, "", "/");
});

test("the old URL's render does not switch back to its server while the router is on the way to the current one", () => {
  const switched: Server[] = [];
  render(
    <Router location="/s/acme/settings" navigator={fakeNavigator("/s/beta/settings")}>
      <Harness server={acme} current={beta} setCurrent={(server) => switched.push(server)} />
    </Router>,
  );
  assert.deepEqual(switched, [], "beta stays current; the new URL's render follows");
});

test("a URL on another server than the current one still makes it current (a pasted link, Back across servers)", () => {
  const switched: Server[] = [];
  render(
    <Router location="/s/acme/settings" navigator={fakeNavigator("/s/acme/settings")}>
      <Harness server={acme} current={beta} setCurrent={(server) => switched.push(server)} />
    </Router>,
  );
  assert.deepEqual(switched.map((server) => server.id), [acme.id]);
});

test("a URL the route matches with a different case (/S/acme) is not taken for one the router has left", () => {
  const switched: Server[] = [];
  render(
    <Router location="/S/acme/settings" navigator={fakeNavigator("/S/acme/settings")}>
      <Harness server={acme} current={beta} setCurrent={(server) => switched.push(server)} />
    </Router>,
  );
  assert.deepEqual(switched.map((server) => server.id), [acme.id]);
});

test("the old URL's render does not make its server current again while the router is on the way off any server (setup's Switch server)", () => {
  const switched: Server[] = [];
  function Left() {
    useServerResolverSync({
      loading: false,
      serverSlug: acme.slug,
      server: acme,
      servers: [acme, beta],
      current: null,
      location: { pathname: "/s/acme", search: "", hash: "", state: null, key: "k" } as Location,
      navigate: () => {},
      setCurrent: (server) => switched.push(server),
    });
    return null;
  }
  render(
    <Router location="/s/acme" navigator={fakeNavigator("/servers")}>
      <Left />
    </Router>,
  );
  assert.deepEqual(switched, [], "the server left stays left; /servers renders next");
});

test("adoptServerAtNavigation makes the navigated-to server current once the history entry is its path", () => {
  const switched: Server[] = [];
  useServerStore.setState({ servers: [acme, beta], current: acme, loading: false, setCurrent: (server: Server) => switched.push(server) });

  adoptServerAtNavigation(beta.id, "/s/beta/settings");
  assert.deepEqual(switched, [], "the navigation did not happen: nothing changes");

  window.history.pushState(null, "", "/s/beta/settings");
  adoptServerAtNavigation(beta.id, "/s/beta/settings");
  assert.deepEqual(switched.map((server) => server.id), [beta.id]);

  useServerStore.setState({ current: beta });
  adoptServerAtNavigation(beta.id, "/s/beta/settings");
  assert.equal(switched.length, 1, "already current");

  useServerStore.setState({ current: acme });
  adoptServerAtNavigation("not-in-the-list", "/s/beta/settings");
  useServerStore.setState({ loading: true });
  adoptServerAtNavigation(beta.id, "/s/beta/settings");
  assert.equal(switched.length, 1, "only a listed server, once the list is in");
});

function Resolver({ setCurrent }: { setCurrent: (server: Server) => void }) {
  const { serverSlug } = useParams<{ serverSlug: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const servers = useServerStore((s) => s.servers);
  const current = useServerStore((s) => s.current);
  const server = servers.find((candidate) => candidate.slug === serverSlug);
  useServerResolverSync({ loading: false, serverSlug, server, servers, current, location, navigate, setCurrent });
  return <span data-testid="shown">{current?.id === server?.id ? `on ${server?.slug}` : "pending"}</span>;
}

function SwitchButton() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigateToServerInPlace(beta, "/s/beta/settings", navigate)}>beta</button>;
}

test("a click switch through the real router makes the new server current once, at the click, and never switches back", async () => {
  const switched: string[] = [];
  const setCurrent = (server: Server) => {
    switched.push(server.slug);
    useServerStore.setState({ current: server });
  };
  window.history.replaceState(null, "", "/s/acme/settings");
  useServerStore.setState({ servers: [acme, beta], current: acme, loading: false, setCurrent });
  const view = render(
    <BrowserRouter>
      <SwitchButton />
      <Routes>
        <Route path="/s/:serverSlug/*" element={<Resolver setCurrent={setCurrent} />} />
      </Routes>
    </BrowserRouter>,
  );
  assert.equal(view.getByTestId("shown").textContent, "on acme");
  fireEvent.click(view.getByText("beta"));
  assert.deepEqual(switched, ["beta"], "current at the click, before the route rendered");
  await waitFor(() => assert.equal(view.getByTestId("shown").textContent, "on beta"));
  assert.deepEqual(switched, ["beta"], "the old URL's render did not switch back");
  assert.equal(window.location.pathname, "/s/beta/settings");
});
