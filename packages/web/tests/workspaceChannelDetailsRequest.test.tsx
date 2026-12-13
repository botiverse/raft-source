import assert from "node:assert/strict";
import { act, cleanup, render } from "@testing-library/react";
import { useState } from "react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useNavigate, useParams } from "react-router-dom";
import type { NavigateFunction } from "react-router-dom";
import { vi } from "vitest";
import {
  requestChannelDetails,
  useChannelDetailsRequest,
  useChannelDetailsRequestLocation,
  useChannelDetailsRequestStore,
} from "../src/workspace/channelDetailsRequest";

// openObject's channelDetails panel (#proj-workspace:#479): the opener
// navigates to the channel and, once it has, leaves a request; the ChatPanel
// showing that channel on the page the navigation landed on runs its own
// openOverflow for it, once, and clears it. Here: the router as the app has it
// (MainLayout ties the request to the address, the routes' panels take it).

afterEach(() => {
  cleanup();
  useChannelDetailsRequestStore.setState({ request: null });
});

let navigate!: NavigateFunction;

/** MainLayout's part: the navigation, and useShellLegacyOpeners tying the request to the address. */
function Shell({ children }: { children: ReactNode }) {
  navigate = useNavigate();
  useChannelDetailsRequestLocation();
  return <>{children}</>;
}

/** A ChatPanel's part: its channel, whether it has the details, and its openOverflow. */
function Panel({ channelId, enabled = true, open }: { channelId: string | null; enabled?: boolean; open: () => void }) {
  useChannelDetailsRequest(channelId, enabled, open);
  return null;
}

function ChannelRoute({ open, enabled }: { open: () => void; enabled?: boolean }) {
  const { channelId } = useParams();
  return <Panel channelId={channelId ?? null} enabled={enabled} open={open} />;
}

function App({ path, channelOpen, inboxOpen, enabled }: { path: string; channelOpen: () => void; inboxOpen?: () => void; enabled?: boolean }) {
  return (
    <MemoryRouter initialEntries={[path]}>
      <Shell>
        <Routes>
          <Route path="/c/:channelId" element={<ChannelRoute open={channelOpen} enabled={enabled} />} />
          {/* An Inbox slot showing ch-2 beside the list, as MainLayout's content slot does. */}
          <Route path="/inbox" element={<Panel channelId="ch-2" open={inboxOpen ?? (() => {})} />} />
          <Route path="/other" element={null} />
        </Routes>
      </Shell>
    </MemoryRouter>
  );
}

/** What the opener does: navigate, then (onNavigated) request. */
function openDetails(path: string, channelId: string) {
  act(() => {
    navigate(path);
    requestChannelDetails(channelId);
  });
}

test("a request for the channel shown opens its details once and is cleared", () => {
  const open = vi.fn();
  render(<App path="/c/ch-1" channelOpen={open} />);
  assert.equal(open.mock.calls.length, 0);
  openDetails("/c/ch-1", "ch-1");
  assert.equal(open.mock.calls.length, 1);
  assert.equal(useChannelDetailsRequestStore.getState().request, null);
});

test("navigating to another channel: its panel opens the details once it shows that channel", () => {
  const open = vi.fn();
  render(<App path="/c/ch-1" channelOpen={open} />);
  openDetails("/c/ch-2", "ch-2");
  assert.equal(open.mock.calls.length, 1);
  assert.equal(useChannelDetailsRequestStore.getState().request, null);
});

test("a second request for the same channel opens them again", () => {
  const open = vi.fn();
  render(<App path="/c/ch-1" channelOpen={open} />);
  openDetails("/c/ch-1", "ch-1");
  openDetails("/c/ch-1", "ch-1");
  assert.equal(open.mock.calls.length, 2);
});

test("the page being left, showing the same channel, does not take the request: the page navigated to does", () => {
  const inboxOpen = vi.fn();
  const channelOpen = vi.fn();
  render(<App path="/inbox" channelOpen={channelOpen} inboxOpen={inboxOpen} />);
  openDetails("/c/ch-2", "ch-2");
  assert.equal(inboxOpen.mock.calls.length, 0);
  assert.equal(channelOpen.mock.calls.length, 1);
});

test("a request no panel took there (no details on that page) is dropped when the address moves on, and a later visit opens nothing", () => {
  const open = vi.fn();
  const view = render(<App path="/other" channelOpen={open} enabled={false} />);
  openDetails("/c/ch-1", "ch-1");
  assert.equal(open.mock.calls.length, 0);
  assert.equal(useChannelDetailsRequestStore.getState().request?.channelId, "ch-1");
  act(() => navigate("/other"));
  assert.equal(useChannelDetailsRequestStore.getState().request, null);
  view.rerender(<App path="/other" channelOpen={open} enabled />);
  act(() => navigate("/c/ch-1"));
  assert.equal(open.mock.calls.length, 0);
});

test("two panels for the channel on the page, in one commit: one opens", () => {
  const first = vi.fn();
  const second = vi.fn();
  render(
    <MemoryRouter initialEntries={["/c/ch-1"]}>
      <Shell>
        <Panel channelId="ch-1" open={first} />
        <Panel channelId="ch-1" open={second} />
      </Shell>
    </MemoryRouter>,
  );
  openDetails("/c/ch-1", "ch-1");
  assert.equal(first.mock.calls.length + second.mock.calls.length, 1);
});

test("a panel mounting after the request is tied (its channel still loading), under Strict Mode's double effect run, opens them once", () => {
  const open = vi.fn();
  let showPanel!: (show: boolean) => void;
  function Late() {
    const [show, setShow] = useState(false);
    showPanel = setShow;
    return show ? <Panel channelId="ch-1" open={open} /> : null;
  }
  render(
    <MemoryRouter initialEntries={["/c/ch-1"]}>
      <Shell>
        <Late />
      </Shell>
    </MemoryRouter>,
    { reactStrictMode: true },
  );
  openDetails("/c/ch-1", "ch-1");
  assert.notEqual(useChannelDetailsRequestStore.getState().request?.locationKey ?? null, null, "tied to the entry");
  act(() => showPanel(true));
  assert.equal(open.mock.calls.length, 1);
  assert.equal(useChannelDetailsRequestStore.getState().request, null);
});

test("a panel without the details (an object window's, a headerless one) neither opens nor takes the request", () => {
  const open = vi.fn();
  render(<App path="/c/ch-1" channelOpen={open} enabled={false} />);
  openDetails("/c/ch-1", "ch-1");
  assert.equal(open.mock.calls.length, 0);
  assert.equal(useChannelDetailsRequestStore.getState().request?.channelId, "ch-1");
});
