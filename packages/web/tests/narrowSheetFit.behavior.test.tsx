// #proj-mobile:#421: a phone sheet (NarrowDialog) is as tall as its content up to 90%, animates to a new content
// height, sits on the keyboard at most the space above it, and its footer link ends the body as a full-width
// outline Button (raft-design dialog.md, "The sheet"; artin, 2026-11-27).
import "./helpers/domSetup";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { Server } from "lucide-react";
import { Dialog, TextLink } from "@botiverse/raft-ui";
import DialogCard from "../src/components/ui/DialogCard";
import { DialogSheetFooterLink, NarrowDialogContent } from "../src/components/ui/NarrowDialog";
import { narrowSurfaceClass, useNarrowKeyboardBox, useNarrowSheetHeightMotion } from "../src/components/ui/narrowSheet";
import { TestIntlProvider } from "./helpers/intl";

const realMatchMedia = window.matchMedia;
const realResizeObserver = window.ResizeObserver;
const realVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");

function mockMedia({ phone = false, reducedMotion = false }: { phone?: boolean; reducedMotion?: boolean }) {
  window.matchMedia = ((query: string) => ({
    matches: (phone && query.includes("max-width")) || (reducedMotion && query.includes("prefers-reduced-motion")),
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
  vi.useRealTimers();
  window.matchMedia = realMatchMedia;
  window.ResizeObserver = realResizeObserver;
  if (realVisualViewport) Object.defineProperty(window, "visualViewport", realVisualViewport);
  else Reflect.deleteProperty(window, "visualViewport");
});

function renderInviteLike(onConnect: () => void) {
  return render(
    <TestIntlProvider>
      <DialogCard title="Invite people" onClose={() => {}} narrow="sheet">
        <p>One field</p>
        <DialogSheetFooterLink icon={Server}>
          <TextLink variant="muted" type="button" onClick={onConnect} className="me-auto" data-testid="connect-servers">
            Connect your servers
          </TextLink>
        </DialogSheetFooterLink>
      </DialogCard>
    </TestIntlProvider>,
  );
}

it("a phone sheet is as tall as its content, at most 90% of the screen", () => {
  const surface = narrowSurfaceClass();
  expect(surface).toContain("max-h-[90dvh]");
  expect(surface).toContain("h-(--narrow-sheet-height,auto)");
  expect(surface).not.toMatch(/(^|\s)h-\[90dvh\]/);
  mockMedia({ phone: true });
  renderInviteLike(() => {});
  const popup = screen.getByRole("dialog");
  expect(popup.getAttribute("data-narrow")).toBe("sheet");
  expect(popup.className).toContain("max-h-[90dvh]");
  expect(popup.className).toContain("h-(--narrow-sheet-height,auto)");
  // A size variant's or the keyboard lift's own height never wins over the content's.
  expect(popup.className).not.toMatch(/(^|\s)h-\[90dvh\]/);
  expect(popup.className).not.toContain("data-soft-keyboard:max-h-none");
});

it("a wide dialog (FormDialog) as a sheet drops its fixed desktop height for the content's", () => {
  mockMedia({ phone: true });
  render(
    <TestIntlProvider>
      <Dialog open>
        <NarrowDialogContent narrow="sheet" size="wide" header={null} title="Edit app" closeLabel="Close">
          <p>Fields</p>
        </NarrowDialogContent>
      </Dialog>
    </TestIntlProvider>,
  );
  const popup = screen.getByRole("dialog");
  expect(popup.className).not.toContain("h-[min(760px");
  expect(popup.className).toContain("h-(--narrow-sheet-height,auto)");
});

it("a footer link in a phone sheet ends the body as an \"or\" divider and a full-width row (icon, words, chevron) that keeps its click", () => {
  mockMedia({ phone: true });
  const onConnect = vi.fn();
  renderInviteLike(onConnect);
  const link = screen.getByTestId("connect-servers");
  expect(link.tagName).toBe("BUTTON");
  expect(link.getAttribute("data-slot")).toBe("button");
  expect(link.getAttribute("type")).toBe("button");
  expect(link.className).toContain("w-full");
  // The TextLink's text styling (muted variant, me-auto) is left behind.
  expect(link.className).not.toContain("me-auto");
  expect(link.textContent).toBe("Connect your servers");
  // A way out to somewhere else, not a centred commit (#triage:#802): "or" first, then icon, words at the start, chevron.
  expect(screen.getByTestId("sheet-footer-link-or").textContent).toBe("or");
  expect(link.className).toContain("justify-start");
  const marks = [...link.querySelectorAll("[data-testid^='sheet-footer-link-']")].map((el) => el.getAttribute("data-testid"));
  expect(marks).toEqual(["sheet-footer-link-icon", "sheet-footer-link-chevron"]);
  fireEvent.click(link);
  expect(onConnect).toHaveBeenCalledTimes(1);
});

it("on a desktop the sheet's footer link draws nothing (the footer shows the TextLink)", () => {
  mockMedia({ phone: false });
  renderInviteLike(() => {});
  expect(screen.queryByTestId("connect-servers")).toBeNull();
});

it("a footer note that isn't a TextLink stays footnote text", () => {
  mockMedia({ phone: true });
  render(
    <TestIntlProvider>
      <DialogCard title="Invite people" onClose={() => {}} narrow="sheet">
        <DialogSheetFooterLink><span data-testid="note">Only admins see this</span></DialogSheetFooterLink>
      </DialogCard>
    </TestIntlProvider>,
  );
  const note = screen.getByTestId("note");
  expect(note.parentElement?.className).toContain("text-footnote");
});

/** A ResizeObserver the test drives, and a popup whose measured height the test sets. */
function heightHarness() {
  let notify: (() => void) | null = null;
  const observed = new Set<Element>();
  window.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      notify = () => callback([], this as unknown as ResizeObserver);
    }
    observe(target: Element) { observed.add(target); }
    unobserve(target: Element) { observed.delete(target); }
    disconnect() { observed.clear(); }
  } as unknown as typeof ResizeObserver;
  const popup = document.createElement("div");
  document.body.append(popup);
  let height = 300;
  popup.getBoundingClientRect = () => ({ height, width: 390, top: 0, left: 0, right: 390, bottom: height, x: 0, y: 0, toJSON: () => ({}) });
  return {
    popup,
    observed,
    resize(next: number) {
      height = next;
      if (observed.has(popup)) notify?.();
    },
  };
}

it("a new content height animates: pinned from the old height to the new one, then unpinned", () => {
  vi.useFakeTimers();
  mockMedia({ phone: true });
  const sheet = heightHarness();
  const pins: string[] = [];
  const setProperty = sheet.popup.style.setProperty.bind(sheet.popup.style);
  sheet.popup.style.setProperty = (name: string, value: string | null) => {
    if (name === "--narrow-sheet-height" && value) pins.push(value);
    setProperty(name, value);
  };
  renderHook(() => useNarrowSheetHeightMotion(sheet.popup));
  sheet.resize(300); // the first size it is opened at: nothing to animate from
  expect(pins).toEqual([]);
  sheet.resize(520); // the next step is taller
  expect(pins).toEqual(["300px", "520px"]);
  expect(sheet.popup.style.getPropertyValue("--narrow-sheet-height")).toBe("520px");
  // Not watched while it moves (no ResizeObserver loop), watched again once there and unpinned.
  expect(sheet.observed.has(sheet.popup)).toBe(false);
  act(() => { vi.advanceTimersByTime(260); });
  expect(sheet.popup.style.getPropertyValue("--narrow-sheet-height")).toBe("");
  expect(sheet.observed.has(sheet.popup)).toBe(true);
  sheet.popup.remove();
});

it("with reduced motion a new content height is not animated", () => {
  mockMedia({ phone: true, reducedMotion: true });
  const sheet = heightHarness();
  renderHook(() => useNarrowSheetHeightMotion(sheet.popup));
  sheet.resize(300);
  sheet.resize(520);
  expect(sheet.popup.style.getPropertyValue("--narrow-sheet-height")).toBe("");
  sheet.popup.remove();
});

it("with the keyboard up the sheet sits on it and is at most the space above it", () => {
  const listeners = new Map<string, () => void>();
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: {
      height: 400,
      offsetTop: 0,
      addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
      removeEventListener: () => {},
    },
  });
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(844);
  const input = document.createElement("input");
  document.body.append(input);
  const { result } = renderHook(() => useNarrowKeyboardBox(true));
  act(() => {
    input.focus();
    listeners.get("resize")?.();
  });
  expect(result.current).toEqual({ top: "auto", bottom: "444px", maxHeight: "400px" });
  input.remove();
  vi.restoreAllMocks();
});
