// #proj-raft-ui:#328: on a phone, a setup step's escape links are Buttons, not TextLinks (raft-design
// onboarding.md, "The footer on a phone"): alone, Switch server is an outline Button; two or three are one
// row of equal-width ghost Buttons. On a desktop they stay TextLinks.
import "./helpers/domSetup";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import SetupSessionFooter from "../src/components/onboarding/SetupSessionFooter";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const realMatchMedia = window.matchMedia;
const initialServerState = useServerStore.getState();

function mockViewport(width: number) {
  window.matchMedia = ((query: string) => ({
    matches: width <= Number(/max-width:\s*(\d+)px/.exec(query)?.[1] ?? -1),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
  useServerStore.setState(initialServerState, true);
  window.history.replaceState({}, "", "/");
});

function renderFooter(props: Parameters<typeof SetupSessionFooter>[0] = {}) {
  return render(
    <TestIntlProvider>
      <form onSubmit={(event) => { event.preventDefault(); throw new Error("Switch server submitted the step's form"); }}>
        <SetupSessionFooter {...props} />
      </form>
    </TestIntlProvider>,
  );
}

const switchServer = () => screen.getByRole("button", { name: "Switch server" });

it("on a phone, a lone Switch server is an outline Button that still leaves for the server list", () => {
  mockViewport(390);
  const clearCurrent = vi.fn();
  const onLeave = vi.fn();
  useServerStore.setState({ clearCurrent });
  renderFooter({ onLeave });

  const button = switchServer();
  expect(button.getAttribute("data-slot")).toBe("button");
  expect(button.getAttribute("type")).toBe("button");
  expect(button.className).toContain("w-full");
  fireEvent.click(button);

  expect(onLeave).toHaveBeenCalledWith("switch_server");
  expect(clearCurrent).toHaveBeenCalledTimes(1);
  expect(window.location.pathname).toBe("/servers");
});

it("on a phone, the lone Button is disabled while the step is busy", () => {
  mockViewport(390);
  renderFooter({ disabled: true });
  expect((switchServer() as HTMLButtonElement).disabled).toBe(true);
});

it("on a desktop, Switch server stays a TextLink", () => {
  mockViewport(1280);
  renderFooter();
  expect(switchServer().getAttribute("data-slot")).toBe("text-link");
});

const escapeLinks = [
  ["Server settings", { showServerSettings: true }, ["setup-switch-server", "setup-server-settings"]],
  ["Use cloud agent", { onUseCloudAgent: () => {} }, ["setup-switch-server", "setup-use-cloud-agent"]],
  [
    "both other links",
    { showServerSettings: true, onUseCloudAgent: () => {} },
    ["setup-switch-server", "setup-use-cloud-agent", "setup-server-settings"],
  ],
] as const;

function renderShared(props: Parameters<typeof SetupSessionFooter>[0]) {
  useServerStore.setState({ current: { id: "s1", slug: "acme" } as never });
  renderFooter(props);
  return screen.getAllByRole("button");
}

it.each(escapeLinks)("on a phone, with %s they are one row of equal ghost Buttons", (_name, props, testIds) => {
  mockViewport(390);
  const buttons = renderShared(props);
  expect(buttons.map((button) => button.getAttribute("data-testid"))).toEqual(testIds);
  for (const button of buttons) {
    expect(button.getAttribute("data-slot")).toBe("button");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.className).toContain("border-transparent");
  }
  const row = screen.getByTestId("setup-session-footer").className;
  expect(row).toContain("grid-flow-col");
  expect(row).toContain("auto-cols-fr");
});

it.each(escapeLinks)("on a desktop, with %s they stay TextLinks", (_name, props, testIds) => {
  mockViewport(1280);
  const links = renderShared(props);
  expect(links).toHaveLength(testIds.length);
  for (const link of links) expect(link.getAttribute("data-slot")).toBe("text-link");
});

it("on a phone, the row's Buttons still act and take their disabled states", () => {
  mockViewport(390);
  const onLeave = vi.fn();
  const onUseCloudAgent = vi.fn();
  renderShared({ showServerSettings: true, onUseCloudAgent, useCloudAgentBusy: true, onLeave });

  const cloud = screen.getByTestId("setup-use-cloud-agent") as HTMLButtonElement;
  expect(cloud.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Server settings" }));
  expect(onLeave).toHaveBeenCalledWith("server_settings");
  expect(window.location.pathname).toBe("/s/acme/settings/server");
});
