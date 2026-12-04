import "./helpers/domSetup";
import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { BrowserRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import type { FeedbackWorkspaceRoute } from "@botiverse/hands-feedback-react";
import { NavigationDepthTracker } from "../src/hooks/useAppNavigate";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { installFakeNavigation } from "./helpers/fakeNavigation";
import { renderWithIntl } from "./helpers/intl";

// A feedback ticket's Back (and New feedback's) lands on the feedback list,
// whichever page opened the ticket (#customer-support:#73): it used to step
// back through history, so a ticket opened from a channel's "View ticket"
// link went back to the channel. The Hands workspace is a stand-in whose Back
// asks for the inbox, as the real one does (FeedbackWorkspace `back`).

vi.mock("@botiverse/hands-feedback-react", () => ({
  FeedbackProvider: ({ children }: { children: unknown }) => children,
  FeedbackWorkspace: ({ route, onRouteChange }: {
    route: FeedbackWorkspaceRoute;
    onRouteChange: (route: FeedbackWorkspaceRoute) => void;
  }) => (
    <div data-testid={`workspace-${route.view}`}>
      {route.view === "inbox" && (
        <button type="button" data-testid="open-ticket" onClick={() => onRouteChange({ view: "ticket", ticketId: TICKET })} />
      )}
      {route.view !== "inbox" && (
        <button type="button" data-testid="workspace-back" onClick={() => onRouteChange({ view: "inbox" })} />
      )}
    </div>
  ),
}));
vi.mock("../src/components/settings/FeedbackTicketLinkAction", () => ({ FeedbackTicketLinkAction: () => null }));

const TICKET = "0b9e2c1a-6f4d-4a8b-9c3e-2d1f0a9b8c7d";
const BASE = "/s/acme";
const LIST = `${BASE}/settings/feedback`;
const TICKET_PATH = `${LIST}/ticket/${TICKET}`;
const CHANNEL = `${BASE}/channel/c1`;

const server: Server = {
  id: "server-1",
  name: "Acme",
  avatarUrl: null,
  slug: "acme",
  ownerId: "user-1",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "free",
  planDowngradedAt: null,
  role: "owner",
  createdAt: "2026-08-08T00:00:00.000Z",
};
const initialServerState = useServerStore.getState();
let teardown: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const undo of teardown.reverse()) undo();
  teardown = [];
  useServerStore.setState(initialServerState, true);
});

function Probe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <span data-testid="location">{`${location.pathname}${location.search}`}</span>
      <button type="button" data-testid="view-ticket" onClick={() => navigate(TICKET_PATH)} />
      <button type="button" data-testid="new-feedback" onClick={() => navigate(`${LIST}/new`)} />
      <button type="button" data-testid="browser-back" onClick={() => navigate(-1)} />
    </>
  );
}

const location = () => screen.getByTestId("location").textContent;

async function mount(start: string) {
  useServerStore.setState({ current: server, members: [] });
  window.history.replaceState(null, "", start);
  const { uninstall } = installFakeNavigation(window);
  teardown.push(uninstall);
  const { default: AboutFeedbackPanel } = await import("../src/components/settings/AboutFeedbackDialog");
  renderWithIntl(
    <BrowserRouter>
      <NavigationDepthTracker />
      <Probe />
      <Routes>
        <Route path="/s/:slug/settings/feedback/*" element={<AboutFeedbackPanel />} />
        <Route path="*" element={null} />
      </Routes>
    </BrowserRouter>,
  );
  await act(async () => {});
}

test("a ticket opened from a channel's View ticket link: Back lands on the list, and the browser's Back then leaves Feedback", async () => {
  await mount(CHANNEL);
  fireEvent.click(screen.getByTestId("view-ticket"));
  await waitFor(() => expect(location()).toBe(TICKET_PATH));
  fireEvent.click(screen.getByTestId("workspace-back"));
  await waitFor(() => expect(location()).toBe(LIST));
  screen.getByTestId("workspace-inbox");
  // The list took the ticket's entry: one step back is the channel, not the ticket again.
  fireEvent.click(screen.getByTestId("browser-back"));
  await waitFor(() => expect(location()).toBe(CHANNEL));
});

test("a ticket opened from the list: Back steps back to that list entry", async () => {
  await mount(CHANNEL);
  fireEvent.click(screen.getByTestId("view-ticket"));
  await waitFor(() => expect(location()).toBe(TICKET_PATH));
  fireEvent.click(screen.getByTestId("workspace-back"));
  await waitFor(() => expect(location()).toBe(LIST));
  fireEvent.click(screen.getByTestId("open-ticket"));
  await waitFor(() => expect(location()).toBe(TICKET_PATH));
  fireEvent.click(screen.getByTestId("workspace-back"));
  await waitFor(() => expect(location()).toBe(LIST));
  // Stepped back, not pushed: the entry behind the list is still the channel.
  fireEvent.click(screen.getByTestId("browser-back"));
  await waitFor(() => expect(location()).toBe(CHANNEL));
});

test("a deep link to a ticket opens it, and its Back lands on the list", async () => {
  await mount(TICKET_PATH);
  screen.getByTestId("workspace-ticket");
  fireEvent.click(screen.getByTestId("workspace-back"));
  await waitFor(() => expect(location()).toBe(LIST));
});

test("New feedback opened from a channel: Cancel lands on the list", async () => {
  await mount(CHANNEL);
  fireEvent.click(screen.getByTestId("new-feedback"));
  await waitFor(() => expect(location()).toBe(`${LIST}/new`));
  fireEvent.click(screen.getByTestId("workspace-back"));
  await waitFor(() => expect(location()).toBe(LIST));
});
