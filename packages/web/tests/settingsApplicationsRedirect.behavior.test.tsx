import assert from "node:assert/strict";
import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import api from "../src/api/client";
import { __testInternals } from "../src/components/layout/MainLayout";
import { __embedTestInternals, __setEmbedModeForTests } from "../src/embed";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// An old Settings › Applications link (#proj-apps task #22): a member's opens
// the server's Apps page; a guest has no Apps page, and their Applications held
// only their own link previews, so theirs opens Settings › App authorizations.
// The link's query and hash go with it either way. The native host shell's
// embedded settings page goes the same way: Settings has no Applications tab
// left (#wg-apps-ux:#32).

const SettingsRoute = __testInternals.SettingsRoute;

// Where the router is now; the App authorizations page itself may render below it.
let address = "";
function AddressProbe() {
  const location = useLocation();
  address = `${location.pathname}${location.search}${location.hash}`;
  return null;
}

function openAs(role: "guest" | "member", entry: string) {
  useServerStore.setState({ current: { id: "server-acme", slug: "acme", name: "Acme", role } } as never);
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={[entry]}>
        <AddressProbe />
        <Routes>
          <Route path="/s/:serverSlug/settings/:tab?/*" element={<SettingsRoute />} />
          <Route path="*" element={null} />
        </Routes>
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

// No request leaves this test.
const originalGet = api.get;
beforeEach(() => {
  api.get = (() => new Promise(() => {})) as typeof api.get;
});

afterEach(() => {
  cleanup();
  address = "";
  api.get = originalGet;
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("a guest's old Applications link opens App authorizations, with its query and hash", async () => {
  openAs("guest", "/s/acme/settings/applications?x=1#row");
  await waitFor(() => assert.equal(address, "/s/acme/settings/app-authorizations?x=1#row"));
});

test("a member's old Applications link opens the Apps page, with its query", async () => {
  openAs("member", "/s/acme/settings/applications?permission_updates=1");
  await waitFor(() => assert.equal(address, "/s/acme/apps?permission_updates=1"));
});

test("in the native host shell an old Applications link opens the Apps page too, and a guest's App authorizations", async () => {
  const restore = __setEmbedModeForTests(__embedTestInternals.parseEmbedMode("?embed=raft-settings-v1&shell=host"));
  try {
    openAs("member", "/s/acme/settings/applications?marketplace_app=notion");
    await waitFor(() => assert.equal(address, "/s/acme/apps?marketplace_app=notion"));
    cleanup();
    openAs("guest", "/s/acme/settings/applications");
    await waitFor(() => assert.equal(address, "/s/acme/settings/app-authorizations"));
  } finally {
    restore();
  }
});
