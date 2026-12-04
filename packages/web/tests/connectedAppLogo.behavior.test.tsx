// An App's logo (ConnectedAppLogo, AvatarSlot type="app"): once its icon has loaded, the icon alone inside the
// sticker's ink edge, with no lavender behind it (a logo with transparent corners shows the surface there). Until it
// has loaded, and where it has none or it fails to load, the App's initials on the lavender identity sticker.
// People keep the lavender sticker. Needs a DOM: run with RAFT_WEB_TEST_DOM=1.
import "./helpers/domSetup";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { ConnectedAppLogo } from "../src/components/settings/ConnectedAppLogo";
import AvatarSlot from "../src/components/ui/AvatarSlot";

const LAVENDER = "bg-palette-lavender";
const ICON = "https://cdn.example.test/integration-logos/orbital.png";

afterEach(cleanup);

const sticker = () => document.querySelector<HTMLElement>('[data-slot="avatar"]')!;
const image = () => document.querySelector<HTMLImageElement>('[data-slot="avatar"] img');

it("a loaded App icon has no lavender behind it, and keeps the sticker's ink edge and corner", () => {
  render(<ConnectedAppLogo name="Orbital Notes" logoUrl={ICON} seed="orbital" />);
  // Still loading: the initials on the lavender sticker.
  expect(sticker().classList.contains(LAVENDER)).toBe(true);
  expect(sticker().textContent).toBe("ON");

  fireEvent.load(image()!);

  expect(sticker().classList.contains(LAVENDER)).toBe(false);
  expect(sticker().getAttribute("data-avatar-image")).toBe("loaded");
  expect(sticker().classList.contains("border-sticker-ink")).toBe(true);
  expect(sticker().classList.contains("rounded-sticker")).toBe(true);
  // The initials go, so they never show through a transparent icon either.
  expect(sticker().textContent).toBe("");
  expect(image()!.hidden).toBe(false);
});

it("an App icon already in the browser's cache counts as loaded on mount", () => {
  const complete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "complete");
  const naturalWidth = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "naturalWidth");
  Object.defineProperty(HTMLImageElement.prototype, "complete", { configurable: true, get: () => true });
  Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", { configurable: true, get: () => 64 });
  try {
    render(<ConnectedAppLogo name="Orbital" logoUrl={ICON} seed="orbital" />);
    expect(sticker().classList.contains(LAVENDER)).toBe(false);
  } finally {
    Object.defineProperty(HTMLImageElement.prototype, "complete", complete!);
    Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", naturalWidth!);
  }
});

it("an App with no icon, or one that fails to load, keeps its initials on the lavender sticker", () => {
  const { rerender } = render(<ConnectedAppLogo name="Orbital Notes" logoUrl={null} seed="orbital" />);
  expect(sticker().classList.contains(LAVENDER)).toBe(true);
  expect(sticker().getAttribute("data-avatar-image")).toBe("none");
  expect(sticker().textContent).toBe("ON");

  rerender(<ConnectedAppLogo name="Orbital Notes" logoUrl={ICON} seed="orbital" />);
  fireEvent.error(image()!);
  expect(image()!.hidden).toBe(true);
  expect(sticker().getAttribute("data-avatar-image")).toBe("failed");
  expect(sticker().classList.contains(LAVENDER)).toBe(true);
  expect(sticker().textContent).toBe("ON");
});

it("a new icon address starts over: the lavender placeholder until the new icon has loaded", () => {
  const { rerender } = render(<ConnectedAppLogo name="Orbital" logoUrl={ICON} seed="orbital" />);
  fireEvent.load(image()!);
  expect(sticker().classList.contains(LAVENDER)).toBe(false);

  rerender(<ConnectedAppLogo name="Orbital" logoUrl={`${ICON}?v=2`} seed="orbital" />);
  expect(sticker().classList.contains(LAVENDER)).toBe(true);
  expect(sticker().textContent).toBe("OR");
  fireEvent.load(image()!);
  expect(sticker().classList.contains(LAVENDER)).toBe(false);
});

it("a person's loaded avatar keeps the lavender sticker", () => {
  render(<AvatarSlot context="list-row" type="human" humanPlaceholder />);
  expect(sticker().classList.contains(LAVENDER)).toBe(true);
  expect(sticker().hasAttribute("data-avatar-image")).toBe(false);
});
