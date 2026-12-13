// The rail's Help menu opens only once its code is in (#triage:#692). Its code
// is a separate download; while the menu's popup was still a Suspense
// fallback, a menu closed in that window (a hover passing over "?" on the way
// to another tab) never finished closing, and its popup appeared once the code
// arrived and stayed, over the next page, deaf to Escape and outside presses.
// Its own file: the first open needs the Help menu's module not loaded yet.
import "./helpers/installResizeObserver";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: api }));

// The Help menu's download, held until the test lets it finish. Each test
// starts from fresh modules (vi.resetModules, the mock registered again), so
// each one's first open downloads it again.
const download = vi.hoisted(() => {
  const state = { finish: () => {}, done: Promise.resolve() };
  return {
    state,
    hold() { state.done = new Promise<void>((resolve) => { state.finish = resolve; }); },
    finish: () => state.finish(),
  };
});

const SERVER = { id: "11111111-1111-4111-8111-111111111111", name: "Raft HQ", slug: "hq", avatarUrl: null, role: "owner" };

beforeEach(() => {
  vi.resetModules();
  download.hold();
  vi.doMock("../src/components/layout/HelpMenu", async (importOriginal) => {
    await download.state.done;
    return importOriginal();
  });
  api.get.mockResolvedValue({ data: {} });
});

afterEach(() => {
  cleanup();
});

/** The rail on fresh modules: its Help menu's code not loaded yet. */
async function renderRail() {
  const [{ LeftRail }, { useServerStore }, { TooltipProvider }, { TestIntlProvider }] = await Promise.all([
    import("../src/components/layout/LeftRail"),
    import("../src/store/serverStore"),
    import("@botiverse/raft-ui"),
    import("./helpers/intl"),
  ]);
  useServerStore.setState({ current: SERVER, servers: [] } as never);
  render(
    <MemoryRouter initialEntries={["/s/hq"]}>
      <TestIntlProvider>
        <TooltipProvider>
          <LeftRail />
        </TooltipProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  return screen.findByTestId("left-rail-help");
}

function hover(trigger: HTMLElement) {
  fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
  fireEvent.mouseEnter(trigger);
  fireEvent.pointerMove(trigger, { pointerType: "mouse" });
  fireEvent.mouseMove(trigger);
}

function unhover(trigger: HTMLElement) {
  fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
  fireEvent.mouseLeave(trigger);
}

const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

test("hovering Help opens nothing, before or after its code is in: it opens on a press (stdrc, #proj-raft-ui:#354)", async () => {
  const help = await renderRail();
  hover(help);
  await wait(200);
  unhover(help);
  download.finish();
  await wait(200);
  expect(screen.queryByTestId("left-rail-help-menu")).toBeNull();

  hover(help);
  await wait(200);
  expect(screen.queryByTestId("left-rail-help-menu")).toBeNull();
  expect(help.getAttribute("aria-expanded")).not.toBe("true");
  fireEvent.click(help);
  await screen.findByTestId("left-rail-help-menu");
});

test("a press before Help's code is in opens the menu once it arrives, though the pointer has left", async () => {
  const help = await renderRail();
  fireEvent.click(help);
  unhover(help);
  await wait(50);
  expect(screen.queryByTestId("left-rail-help-menu")).toBeNull();
  download.finish();
  await screen.findByTestId("left-rail-help-menu");
  expect(help.getAttribute("aria-expanded")).toBe("true");
});
