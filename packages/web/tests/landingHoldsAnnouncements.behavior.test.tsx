import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { cleanup, renderHook } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { useLandingHoldsAnnouncements } from "../src/components/deeplinks/deepLinksFlag";
import { resetPageLandingForTests } from "../src/utils/pageLanding";

// The announcement dialog waits only while an open-in-app offer is about the
// landed page (deepLinksFlag.ts useLandingHoldsAnnouncements). A computer
// opening the workspace from a bookmark gets no offer, so nothing waits: the
// e2e announcement-modal spec loads /s/<slug> exactly so.

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

function holds(userAgent: string, pathname: string, search = "", referrer?: string): boolean {
  Object.defineProperty(navigator, "userAgent", { configurable: true, get: () => userAgent });
  resetPageLandingForTests({ pathname, search, referrer, origin: window.location.origin });
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={[`${pathname}${search}`]}>{children}</MemoryRouter>;
  return renderHook(() => useLandingHoldsAnnouncements(), { wrapper }).result.current;
}

afterEach(() => {
  cleanup();
  resetPageLandingForTests();
  Reflect.deleteProperty(navigator, "userAgent");
});

test("a computer coming back from a bookmark: no offer, the announcement shows", () => {
  assert.equal(holds(MAC, "/s/acme"), false);
  assert.equal(holds(MAC, "/s/acme/channel/c1"), false);
});

test("a computer opening a message link from another site: Raft Desktop's offer, the announcement waits", () => {
  assert.equal(holds(MAC, "/s/acme/channel/c1", "?msg=m1", "https://mail.example.com/"), true);
});

test("a phone opening a message link from a chat app: the app's offer, the announcement waits", () => {
  assert.equal(holds(IPHONE, "/s/acme/channel/c1", "?msg=m1"), true);
});

test("no landing (a reload, Back/Forward): nothing waits", () => {
  Object.defineProperty(navigator, "userAgent", { configurable: true, get: () => IPHONE });
  resetPageLandingForTests();
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>{children}</MemoryRouter>;
  assert.equal(renderHook(() => useLandingHoldsAnnouncements(), { wrapper }).result.current, false);
});
