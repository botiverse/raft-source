import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import api from "../src/api/client";
import ServerSetupProjectionGate from "../src/components/onboarding/ServerSetupProjectionGate";
import { hasOpenLayer, onlySwitchServerThroughLayerOpen } from "../src/components/topbar/layerGuard";
import { executeHostCommand } from "../src/host/hostCommands";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// Raft Desktop's Server menu on a setup step (host/hostCommands.ts): a menu
// switch is dropped while a layer is open, except when the only layer is a
// setup step whose own Switch server is enabled (the menu does what that link
// would). A busy step (the link disabled), or anything open on or in it (Start
// over's confirm, a popover or menu, another dialog), still drops the command.

const fresh = { id: "s-fresh", slug: "fresh", name: "Fresh", role: "owner" } as Server;
const done = { id: "s-done", slug: "done", name: "Done", role: "owner" } as Server;

// "Start your computer" (a computer that went offline), where Start over is offered.
const OFFLINE_STEP = {
  surface: "computer_runtime",
  phase: "in_progress",
  currentStep: "computer_runtime",
  blocksChat: true,
  allowedExits: ["reset", "return_to_server"],
  sideEffectState: { transitions: "enabled", completion: "disabled" },
  gateReason: "computer_offline",
  computerStatus: "offline",
  runtimeStatus: "unknown",
  hasConnectedComputer: true,
  offlineComputers: [{ id: "computer-1", name: "Nova's Mac", lastHeartbeat: null, isComputer: true }],
  postSetup: { surveyPending: false, upgradePending: false, handoffPending: false },
};

const originalGet = api.get.bind(api);

afterEach(() => {
  cleanup();
  api.get = originalGet;
  api.post = originalPost;
  useServerStore.setState(useServerStore.getInitialState(), true);
  window.history.replaceState(null, "", "/");
});

// The last step, Let's go: its press acknowledges the handoff (POST), and the step is busy until that answers.
const HANDOFF_STEP = {
  ...OFFLINE_STEP,
  surface: "complete",
  phase: "complete",
  currentStep: null,
  blocksChat: false,
  gateReason: "setup_complete",
  postSetup: { surveyPending: false, upgradePending: false, handoffPending: true },
};

const originalPost = api.post.bind(api);

async function showSetupStep(projection: object = OFFLINE_STEP) {
  api.get = (async (url: string) => (url.includes("/setup-projection") ? { data: projection } : { data: [] })) as typeof api.get;
  useServerStore.setState({ servers: [fresh, done], current: fresh, loading: false } as never);
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={[`/s/${fresh.slug}`]}>
        <ServerSetupProjectionGate serverId={fresh.id} serverSlug={fresh.slug} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  await screen.findByTestId("setup-switch-server", undefined, { timeout: 5000 });
}

/** The Server menu's "switch to Done", with the guards the app wires (useHostIntegration). */
function menuSwitchToDone(): string[] {
  const navigated: string[] = [];
  executeHostCommand({ type: "switch-server", serverId: done.id }, {
    navigate: (to) => { navigated.push(to); },
    stepHistory: () => {},
    layerOpen: () => hasOpenLayer(document),
    onlySwitchThroughLayerOpen: () => onlySwitchServerThroughLayerOpen(document),
  });
  return navigated;
}

test("the Server menu switches from a setup step when the step is the only layer open", async () => {
  await showSetupStep();
  assert.equal(hasOpenLayer(document), true, "the step is a layer");
  assert.equal(onlySwitchServerThroughLayerOpen(document), true);
  const navigated = menuSwitchToDone();
  assert.equal(navigated.length, 1, "the switch goes through");
  assert.match(navigated[0] ?? "", /^\/s\/done(\/|$)/);
});

test("the Server menu still does nothing while anything is stacked on the setup step (Start over's confirm)", async () => {
  await showSetupStep();
  await act(async () => {
    screen.getByRole("button", { name: "Start over" }).click();
  });
  await waitFor(() => assert.ok(screen.getByText("Start over?")));
  assert.equal(onlySwitchServerThroughLayerOpen(document), false);
  assert.deepEqual(menuSwitchToDone(), [], "dropped, as under any other layer");
  assert.equal(useServerStore.getState().current?.id, fresh.id);
});

test("any other layer on its own, or beside the setup step, still drops the menu switch", async () => {
  const other = document.createElement("div");
  other.setAttribute("role", "dialog");
  document.body.append(other);
  try {
    useServerStore.setState({ servers: [fresh, done], current: fresh, loading: false } as never);
    assert.equal(onlySwitchServerThroughLayerOpen(document), false, "no setup step open");
    assert.deepEqual(menuSwitchToDone(), []);
    other.remove();
    await showSetupStep();
    document.body.append(other);
    assert.equal(onlySwitchServerThroughLayerOpen(document), false, "another dialog beside the step");
    assert.deepEqual(menuSwitchToDone(), []);
  } finally {
    other.remove();
  }
});

test("the Server menu does nothing while the step is busy (its Switch server disabled)", async () => {
  // Let's go's acknowledgement never answers: the step stays busy.
  api.post = (() => new Promise(() => {})) as typeof api.post;
  await showSetupStep(HANDOFF_STEP);
  assert.equal(onlySwitchServerThroughLayerOpen(document), true, "idle: the switch would go through");
  await act(async () => {
    screen.getByTestId("server-setup-handoff-done").click();
  });
  await waitFor(() => assert.equal((screen.getByTestId("setup-switch-server") as HTMLButtonElement).disabled, true));
  assert.equal(onlySwitchServerThroughLayerOpen(document), false);
  assert.deepEqual(menuSwitchToDone(), [], "dropped: the step's request would land on the server switched to");
});

test("only the step's own backdrop may be open beside it: a popover or menu opened in the step drops the menu switch", async () => {
  await showSetupStep();
  const step = screen.getByTestId("server-setup-dialog");
  const portal = step.closest('[data-slot="dialog-portal"]');
  assert.ok(portal !== null, "the step's portal");
  const backdrop = document.createElement("div");
  backdrop.setAttribute("data-slot", "dialog-overlay");
  backdrop.setAttribute("data-open", "");
  portal.prepend(backdrop);
  assert.equal(onlySwitchServerThroughLayerOpen(document), true, "the step and its backdrop");
  // Base UI draws a popup opened inside the step (a Select, Popover, Menu) in the step's own portal.
  for (const slot of ["popover-content", "menu-popup", "select-popup"]) {
    const popup = document.createElement("div");
    popup.setAttribute("data-slot", slot);
    popup.setAttribute("data-open", "");
    portal.append(popup);
    assert.equal(onlySwitchServerThroughLayerOpen(document), false, `${slot} beside the step`);
    assert.deepEqual(menuSwitchToDone(), []);
    popup.remove();
    step.append(popup);
    assert.equal(onlySwitchServerThroughLayerOpen(document), false, `${slot} inside the step`);
    popup.remove();
  }
  backdrop.remove();
});
